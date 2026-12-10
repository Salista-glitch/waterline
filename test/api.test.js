import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { createApp } from "../app.js";
import { claimNext, finishAttempt, makePool } from "../src/db.js";
import { attemptOutcome } from "../src/rules.js";
import { runNext } from "../src/worker.js";
import { migrate } from "../scripts/migrate.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || databaseUrl === process.env.DATABASE_URL) {
  throw new Error("Set TEST_DATABASE_URL to a separate PostgreSQL database.");
}

const pool = makePool(databaseUrl);
const workspaces = new Set();
let server;
let base;

before(async () => {
  await migrate(pool);
  server = createApp({ pool }).listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try {
    await pool.query("DELETE FROM workspaces WHERE token_hash = ANY($1::text[])", [[...workspaces]]);
  } finally {
    await pool.end();
  }
});

function request(path, { cookie, body, headers = {} } = {}) {
  if (cookie) headers.Cookie = cookie;
  if (body === undefined) return fetch(base + path, { headers });
  return fetch(base + path, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function demo() {
  const response = await request("/api/session", { body: {} });
  assert.equal(response.status, 204);
  const header = response.headers.get("set-cookie");
  assert.match(header, /HttpOnly/);
  const cookie = header.split(";")[0];
  const token = cookie.slice(cookie.indexOf("=") + 1);
  const hash = createHash("sha256").update(token).digest("hex");
  workspaces.add(hash);
  const { rows } = await pool.query("SELECT id FROM workspaces WHERE token_hash = $1", [hash]);
  return { cookie, workspaceId: rows[0].id };
}

function sample(mode = "fail-once") {
  return { eventId: randomUUID(), zone: "westbank", kind: "outage", mode };
}

function enqueue(cookie, alert) {
  return request("/api/alerts", { body: alert, cookie });
}

async function queue(cookie, alert = sample()) {
  const response = await enqueue(cookie, alert);
  assert.equal(response.status, 201);
  return (await response.json()).jobId;
}

async function jobs(cookie) {
  const response = await request("/api/state", { cookie });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return (await response.json()).jobs;
}

async function worker(cookie) {
  const response = await request("/api/worker/run", { cookie, body: {} });
  assert.equal(response.status, 200);
  return (await response.json()).job;
}

async function due(jobId) {
  await pool.query("UPDATE jobs SET available_at = now() - interval '1 second' WHERE id = $1", [jobId]);
}

async function receipts(jobId) {
  const { rows } = await pool.query("SELECT count(*)::int AS total FROM delivery_receipts WHERE job_id = $1", [jobId]);
  return rows[0].total;
}

test("the dashboard starts empty, validates input and rejects unscoped or cross-origin writes", async () => {
  assert.equal((await request("/api/health")).status, 200);
  assert.deepEqual(await jobs(), []);
  assert.equal((await enqueue(null, sample())).status, 401);
  assert.equal((await enqueue(null, { ...sample(), zone: "outside-demo" })).status, 400);
  const foreign = await request("/api/session", {
    body: {}, headers: { Origin: "https://another.example", "Sec-Fetch-Site": "cross-site" },
  });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.get("set-cookie"), null);
});

test("simultaneous delivery of one event returns the same job and rejects a changed payload", async () => {
  const { cookie } = await demo();
  const alert = sample();
  const responses = await Promise.all([enqueue(cookie, alert), enqueue(cookie, alert)]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 201]);
  const results = await Promise.all(responses.map((response) => response.json()));
  assert.equal(results[0].jobId, results[1].jobId);
  assert.equal(results.filter((result) => result.replayed).length, 1);
  assert.equal((await enqueue(cookie, { ...alert, kind: "restored" })).status, 409);
  const stored = await jobs(cookie);
  assert.equal(stored.length, 1);
  assert.deepEqual(stored[0].history.map((event) => event.action), ["queued"]);
});

test("a failed attempt schedules a future retry and success creates one receipt", async () => {
  const { cookie } = await demo();
  const id = await queue(cookie);
  const result = await worker(cookie);
  assert.deepEqual(result, { id, status: "retry", attempt: 1 });
  assert.equal((await jobs(cookie))[0].status, "retry");
  const { rows } = await pool.query(`
    SELECT EXTRACT(EPOCH FROM (jobs.available_at - h.created_at))::int AS delay
    FROM jobs JOIN job_history h ON h.job_id = jobs.id
    WHERE jobs.id = $1 AND h.action = 'retry_scheduled'
  `, [id]);
  assert.equal(rows[0].delay, 4);
  await pool.query("UPDATE jobs SET available_at = now() + interval '1 minute' WHERE id = $1", [id]);
  assert.equal(await worker(cookie), null);
  await due(id);
  assert.deepEqual(await worker(cookie), { id, status: "delivered", attempt: 2 });
  assert.equal(await worker(cookie), null);
  assert.equal(await receipts(id), 1);
  assert.deepEqual((await jobs(cookie))[0].history.map((event) => event.action), [
    "queued", "claimed", "retry_scheduled", "claimed", "delivered",
  ]);
});

test("two workers can only complete one attempt and cannot see other demo workspaces", async () => {
  const first = await demo();
  const second = await demo();
  const id = await queue(first.cookie, sample("success"));
  assert.deepEqual(await jobs(second.cookie), []);
  assert.equal(await worker(second.cookie), null);
  const results = await Promise.all([worker(first.cookie), worker(first.cookie)]);
  assert.deepEqual(results.filter(Boolean), [{ id, status: "delivered", attempt: 1 }]);
  assert.equal(await receipts(id), 1);
});

test("an expired lease can be reclaimed and its old owner cannot finish the job", async () => {
  const { cookie, workspaceId } = await demo();
  const id = await queue(cookie, sample("success"));
  const old = await claimNext(pool, workspaceId);
  assert.equal(old.attempts, 1);
  assert.equal(await claimNext(pool, workspaceId), null);
  await pool.query("UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = $1", [id]);
  const next = await claimNext(pool, workspaceId);
  assert.equal(next.attempts, 2);
  const delivered = attemptOutcome("success", 2);
  assert.equal(await finishAttempt(pool, old, delivered), false);
  assert.equal(await finishAttempt(pool, next, delivered), true);
  assert.equal(await receipts(id), 1);
  assert.deepEqual((await jobs(cookie))[0].history.map((event) => event.action), [
    "queued", "claimed", "lease_reclaimed", "delivered",
  ]);
});

test("a permanent failure stops after three attempts and creates no receipt", async () => {
  const { cookie } = await demo();
  const id = await queue(cookie, sample("always-fail"));
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await due(id);
    assert.deepEqual(await worker(cookie), {
      id, status: attempt === 3 ? "failed" : "retry", attempt,
    });
  }
  assert.equal(await worker(cookie), null);
  assert.equal(await receipts(id), 0);
  assert.equal((await jobs(cookie))[0].history.at(-1).action, "failed");
});

test("a crash during the last lease leaves an inspectable terminal failure", async () => {
  const { cookie, workspaceId } = await demo();
  const id = await queue(cookie);
  await pool.query("UPDATE jobs SET attempts = 2 WHERE id = $1", [id]);
  const claimed = await claimNext(pool, workspaceId);
  assert.equal(claimed.attempts, 3);
  await pool.query("UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = $1", [id]);
  assert.equal(await runNext(pool, workspaceId), null);
  const [record] = await jobs(cookie);
  assert.equal(record.status, "failed");
  assert.equal(record.history.at(-1).action, "lease_exhausted");
});
