import "dotenv/config";
import pg from "pg";
import { runMigrations } from "./migrations.js";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set. Copy .env.example to .env, then run: docker compose up -d");
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
  const applied = await runMigrations(pool);
  if (applied.length === 0) console.log("Nothing to do: the database is up to date.");
  for (const file of applied) console.log("applied", file);
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}