import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import { createWorkspace, enqueue, findWorkspace, listJobs, makePool } from "./src/db.js";
import { kinds, modes, readAlert, zones } from "./src/rules.js";
import { runNext } from "./src/worker.js";

const publicDirectory = fileURLToPath(new URL("./public/", import.meta.url));
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const day = 24 * 60 * 60 * 1000;

function fail(response, status, code, message) {
  return response.status(status).json({ code, message });
}

function hash(token) {
  return createHash("sha256").update(token).digest("hex");
}

function acceptsWrite(request, secureCookies) {
  const fetchSite = request.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin") return false;
  const origin = request.get("origin");
  if (!origin) return true;

  const host = request.get("host");
  return origin === `https://${host}` || (!secureCookies && origin === `http://${host}`);
}

export function createApp({ pool, secureCookies = false }) {
  const app = express();
  const cookieName = secureCookies ? "__Host-waterline" : "waterline";
  app.disable("x-powered-by");

  async function workspaceFor(request) {
    for (const part of (request.get("cookie") ?? "").split(";")) {
      const [name, token] = part.trim().split("=");
      if (name === cookieName && tokenPattern.test(token ?? "")) {
        return findWorkspace(pool, hash(token));
      }
    }
    return null;
  }

  app.use((_request, response, next) => {
    response.set({
      "Content-Security-Policy": "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
    });
    next();
  });

  app.use("/api", (request, response, next) => {
    response.set("Cache-Control", "no-store");
    if (!pool) return fail(response, 503, "database_unavailable", "The Waterline database is unavailable.");
    if (request.method === "POST" && !acceptsWrite(request, secureCookies)) {
      return fail(response, 403, "wrong_origin", "Open Waterline directly to use the demo.");
    }
    next();
  });
  app.use("/api", express.json({ limit: "4kb" }));

  app.get("/api/health", async (_request, response) => {
    await pool.query("SELECT id FROM jobs LIMIT 1");
    response.json({ status: "ok" });
  });

  app.get("/api/state", async (request, response) => {
    const workspace = await workspaceFor(request);
    const jobs = workspace ? await listJobs(pool, workspace.id) : [];
    response.json({ jobs, zones, kinds, modes, now: new Date().toISOString() });
  });

  app.post("/api/session", async (request, response) => {
    if (!await workspaceFor(request)) {
      const token = randomBytes(32).toString("base64url");
      await createWorkspace(pool, hash(token));
      response.cookie(cookieName, token, {
        httpOnly: true, sameSite: "strict", secure: secureCookies, path: "/", maxAge: day,
      });
    }
    response.sendStatus(204);
  });

  app.post("/api/alerts", async (request, response) => {
    const alert = readAlert(request.body);
    if (!alert) return fail(response, 400, "invalid_alert", "Choose a service zone, update, and simulation mode.");

    const workspace = await workspaceFor(request);
    if (!workspace) return fail(response, 401, "demo_expired", "Start a fresh demo session before queuing an alert.");

    const result = await enqueue(pool, workspace.id, alert);
    if (result.conflict) {
      return fail(response, 409, "event_conflict", "That event ID belongs to a different update.");
    }
    response.status(result.replayed ? 200 : 201).json(result);
  });

  app.post("/api/worker/run", async (request, response) => {
    const workspace = await workspaceFor(request);
    if (!workspace) return fail(response, 401, "demo_expired", "Queue an alert to start your demo.");
    const job = await runNext(pool, workspace.id);
    response.json({ job });
  });

  app.use("/api", (_request, response) => fail(response, 404, "not_found", "This API route does not exist."));
  app.use(express.static(publicDirectory));
  app.use((error, _request, response, next) => {
    if (response.headersSent) return next(error);
    if (error.type === "entity.parse.failed") return fail(response, 400, "bad_json", "This request could not be read.");
    if (error.type === "entity.too.large") return fail(response, 413, "too_large", "This request is too large.");
    console.error("Waterline request failed.", error.code ?? error.name);
    return fail(response, 503, "request_failed", "Waterline is temporarily unavailable. Try again.");
  });

  return app;
}

const connectionString = process.env.DATABASE_URL;
const app = createApp({
  pool: connectionString ? makePool(connectionString) : null,
  secureCookies: process.env.VERCEL === "1" || process.env.NODE_ENV === "production",
});
export default app;
