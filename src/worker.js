import { claimNext, finishAttempt } from "./db.js";
import { attemptOutcome } from "./rules.js";

export async function runNext(pool, workspaceId = null) {
  const job = await claimNext(pool, workspaceId);
  if (!job) return null;

  // This is an in-database simulator. A real gateway belongs at this boundary.
  const outcome = attemptOutcome(job.mode, job.attempts);
  const saved = await finishAttempt(pool, job, outcome);
  if (!saved) return { id: job.id, status: "lease_lost", attempt: job.attempts };

  return { id: job.id, status: outcome.status, attempt: job.attempts };
}
