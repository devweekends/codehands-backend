import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";

const defaultDir = fileURLToPath(new URL("../db/migrations/", import.meta.url));

// Arbitrary constant: two migrations started at once take turns instead of both creating tables.
const LOCK_ID = 727_001;

// Runs every db/migrations/NNN_name.sql that this database has not seen yet, in number order.
// Each file and its schema_migrations row commit together, so a failing file leaves nothing behind.
export async function runMigrations(pool: pg.Pool, dir = defaultDir): Promise<string[]> {
  const files = readdirSync(dir).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query("select pg_advisory_lock($1)", [LOCK_ID]);
    await client.query(`create table if not exists schema_migrations (
      version integer primary key,
      name text not null,
      applied_at timestamptz not null default now())`);
    const done = new Set(
      (await client.query<{ version: number }>("select version from schema_migrations")).rows.map((r) => r.version),
    );

    for (const file of files) {
      const version = parseInt(file, 10);
      if (done.has(version)) continue;
      try {
        await client.query("begin");
        await client.query(readFileSync(join(dir, file), "utf8"));
        await client.query("insert into schema_migrations (version, name) values ($1, $2)", [version, file]);
        await client.query("commit");
      } catch (err) {
        await client.query("rollback");
        throw new Error(`migration ${file} failed: ${(err as Error).message}`);
      }
      applied.push(file);
    }
  } finally {
    await client.query("select pg_advisory_unlock($1)", [LOCK_ID]).catch(() => {});
    client.release();
  }
  return applied;
}
