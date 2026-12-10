import { setTimeout as delay } from "node:timers/promises";
import { makePool } from "../src/db.js";
import { runNext } from "../src/worker.js";

const pool = makePool(process.env.DATABASE_URL);
const once = process.argv.includes("--once");
let stopping = false;
process.on("SIGINT", () => { stopping = true; });
process.on("SIGTERM", () => { stopping = true; });

try {
  if (!once) console.log("Waterline worker is polling for due jobs.");
  while (!stopping) {
    try {
      const result = await runNext(pool);
      if (result) console.log(`${result.id} · attempt ${result.attempt} · ${result.status}`);
      if (once) {
        if (!result) console.log("No jobs are due.");
        break;
      }
      if (!result) await delay(1000);
    } catch (error) {
      console.error("Worker could not finish its poll.", error.code ?? error.name);
      if (once) {
        process.exitCode = 1;
        break;
      }
      await delay(1000);
    }
  }
} finally {
  await pool.end();
}
