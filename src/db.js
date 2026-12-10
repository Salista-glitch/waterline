import pg from "pg";
import { leaseSeconds, maxAttempts } from "./rules.js";

export function makePool(connectionString) {
  if (!connectionString) throw new Error("Set DATABASE_URL before starting Waterline.");
  const pool = new pg.Pool({
    connectionString, max: 5, connectionTimeoutMillis: 15000, idleTimeoutMillis: 10000,
  });
  pool.on("error", (error) => console.error("Database connection closed.", error.code ?? error.name));
  return pool;
}

async function transaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function findWorkspace(pool, tokenHash) {
  const { rows } = await pool.query(`
    SELECT id FROM workspaces WHERE token_hash = $1 AND expires_at > now()
  `, [tokenHash]);
  return rows[0] ?? null;
}

export async function createWorkspace(pool, tokenHash) {
  await pool.query("INSERT INTO workspaces (token_hash) VALUES ($1)", [tokenHash]);
}

async function addHistory(client, jobId, action, attempt) {
  await client.query(`
    INSERT INTO job_history (job_id, action, attempt) VALUES ($1, $2, $3)
  `, [jobId, action, attempt]);
}

export async function enqueue(pool, workspaceId, alert) {
  return transaction(pool, async (client) => {
    const { eventId, zone, kind, mode } = alert;
    const saved = await client.query(`
      INSERT INTO alerts (workspace_id, event_id, zone, kind, mode)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (workspace_id, event_id) DO NOTHING
      RETURNING event_id
    `, [workspaceId, eventId, zone, kind, mode]);

    if (saved.rowCount === 0) {
      // A concurrent sender might have committed the first copy while we waited.
      const { rows } = await client.query(`
        SELECT jobs.id, alerts.zone, alerts.kind, alerts.mode
        FROM alerts
        JOIN jobs USING (workspace_id, event_id)
        WHERE alerts.workspace_id = $1 AND alerts.event_id = $2
      `, [workspaceId, eventId]);
      const existing = rows[0];
      if (!existing || existing.zone !== zone || existing.kind !== kind || existing.mode !== mode) {
        return { conflict: true };
      }
      return { jobId: existing.id, replayed: true };
    }

    const { rows } = await client.query(`
      INSERT INTO jobs (workspace_id, event_id) VALUES ($1, $2) RETURNING id
    `, [workspaceId, eventId]);
    const jobId = rows[0].id;
    await addHistory(client, jobId, "queued", 0);
    return { jobId, replayed: false };
  });
}

export async function listJobs(pool, workspaceId) {
  const { rows } = await pool.query(`
    SELECT jobs.id, jobs.event_id AS "eventId", alerts.zone, alerts.kind, alerts.mode,
      jobs.status, jobs.attempts, jobs.available_at AS "availableAt", jobs.created_at AS "createdAt",
      jobs.delivered_at AS "deliveredAt", COALESCE(history.items, '[]'::json) AS history
    FROM jobs
    JOIN alerts USING (workspace_id, event_id)
    LEFT JOIN LATERAL (
      SELECT json_agg(
        json_build_object('action', action, 'attempt', attempt, 'createdAt', created_at)
        ORDER BY id
      ) AS items
      FROM job_history
      WHERE job_history.job_id = jobs.id
    ) AS history ON true
    WHERE jobs.workspace_id = $1
    ORDER BY jobs.created_at DESC, jobs.id DESC
    LIMIT 30
  `, [workspaceId]);
  return rows;
}

export async function claimNext(pool, workspaceId = null) {
  return transaction(pool, async (client) => {
    // A worker that stopped during its final attempt cannot leave a permanent lease.
    await client.query(`
      WITH expired AS (
        UPDATE jobs
        SET status = 'failed', lease_token = NULL, lease_until = NULL
        WHERE status = 'processing' AND lease_until <= now() AND attempts >= $2
          AND ($1::uuid IS NULL OR workspace_id = $1)
        RETURNING id, attempts
      )
      INSERT INTO job_history (job_id, action, attempt)
      SELECT id, 'lease_exhausted', attempts FROM expired
    `, [workspaceId, maxAttempts]);

    const { rows } = await client.query(`
      WITH candidate AS (
        SELECT jobs.id, jobs.status
        FROM jobs
        JOIN workspaces ON workspaces.id = jobs.workspace_id
        WHERE workspaces.expires_at > now()
          AND ($1::uuid IS NULL OR jobs.workspace_id = $1)
          AND jobs.attempts < $2
          AND (
            (jobs.status IN ('queued', 'retry') AND jobs.available_at <= now()) OR
            (jobs.status = 'processing' AND jobs.lease_until <= now())
          )
        ORDER BY COALESCE(jobs.lease_until, jobs.available_at), jobs.id
        LIMIT 1
        FOR UPDATE OF jobs SKIP LOCKED
      )
      UPDATE jobs
      SET status = 'processing', attempts = jobs.attempts + 1,
        lease_token = gen_random_uuid(), lease_until = now() + make_interval(secs => $3)
      FROM candidate, alerts
      WHERE jobs.id = candidate.id
        AND alerts.workspace_id = jobs.workspace_id AND alerts.event_id = jobs.event_id
      RETURNING jobs.id, jobs.lease_token AS "leaseToken", jobs.attempts, alerts.mode,
        candidate.status AS "previousStatus"
    `, [workspaceId, maxAttempts, leaseSeconds]);

    const job = rows[0];
    if (!job) return null;
    const action = job.previousStatus === "processing" ? "lease_reclaimed" : "claimed";
    await addHistory(client, job.id, action, job.attempts);
    return job;
  });
}

export async function finishAttempt(pool, job, outcome) {
  return transaction(pool, async (client) => {
    // A worker from an older lease cannot acknowledge the newer worker's attempt.
    const result = await client.query(`
      UPDATE jobs
      SET status = $3,
        available_at = CASE WHEN $3 = 'retry'
          THEN now() + make_interval(secs => $4) ELSE available_at END,
        delivered_at = CASE WHEN $3 = 'delivered' THEN now() ELSE NULL END,
        lease_token = NULL, lease_until = NULL
      WHERE id = $1 AND lease_token = $2 AND status = 'processing' AND lease_until > now()
      RETURNING attempts
    `, [job.id, job.leaseToken, outcome.status, outcome.delay]);

    if (result.rowCount === 0) return false;
    if (outcome.status === "delivered") {
      await client.query(`
        INSERT INTO delivery_receipts (job_id) VALUES ($1) ON CONFLICT (job_id) DO NOTHING
      `, [job.id]);
    }
    await addHistory(client, job.id, outcome.action, result.rows[0].attempts);
    return true;
  });
}
