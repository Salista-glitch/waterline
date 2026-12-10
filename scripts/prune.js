import { makePool } from "../src/db.js";

const pool = makePool(process.env.DATABASE_URL);
try {
  const result = await pool.query("DELETE FROM workspaces WHERE expires_at <= now()");
  console.log(`Removed ${result.rowCount} expired demo workspaces and their queue records.`);
} finally {
  await pool.end();
}
