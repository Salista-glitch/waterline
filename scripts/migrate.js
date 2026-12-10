import { readdir, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { makePool } from "../src/db.js";

const migrationDirectory = new URL("../db/migrations/", import.meta.url);

export async function migrate(pool) {
  const filenames = (await readdir(migrationDirectory))
    .filter((filename) => filename.endsWith(".sql"))
    .sort();
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    // Two migration commands must not both try to apply the same file.
    await client.query("SELECT pg_advisory_xact_lock(24136017)");
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    for (const filename of filenames) {
      const result = await client.query(
        "SELECT filename FROM schema_migrations WHERE filename = $1",
        [filename],
      );

      if (result.rowCount > 0) {
        continue;
      }

      const sql = await readFile(new URL(filename, migrationDirectory), "utf8");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [filename]);
      console.log(`Applied ${filename}`);
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pool = makePool(process.env.DATABASE_URL);
  try {
    await migrate(pool);
    console.log("Database is up to date.");
  } finally {
    await pool.end();
  }
}
