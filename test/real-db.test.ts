// The only test that uses a real Postgres. Run it with: docker compose up -d && pnpm test:db
// It makes a throwaway database, builds the tables with the real migrations, starts the real server
// (src/server.ts, the same file as `pnpm dev`) against it and calls the main routes over HTTP.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { runMigrations } from "../src/migrations.js";

const adminUrl =
  process.env.TEST_DATABASE_URL ??
  `postgres://codehands:codehands@localhost:${process.env.POSTGRES_PORT ?? 5434}/codehands`;
const dbName = `codehands_test_${randomBytes(4).toString("hex")}`;
const testUrl = (() => {
  const u = new URL(adminUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
})();

let admin: pg.Pool;
let pool: pg.Pool;
let server: ChildProcess | undefined;
let base = "";
let serverLog = "";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

async function call(path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
  const res = await fetch(base + path, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

async function signUp(email: string) {
  const r = await call("/auth/signup", { body: { email, password: "pw-for-tests", deviceName: `laptop-${email}` } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body as { userId: string; deviceToken: string; device: { id: string } };
}

before(async () => {
  admin = new pg.Pool({ connectionString: adminUrl });
  try {
    await admin.query("select 1");
  } catch (err) {
    await admin.end().catch(() => {});
    throw new Error(
      `Cannot reach Postgres at ${new URL(adminUrl).host} (${(err as Error).message}). Start it with: docker compose up -d`,
    );
  }
  await admin.query(`create database ${dbName}`);
  pool = new pg.Pool({ connectionString: testUrl });
});

after(async () => {
  server?.kill();
  await pool?.end();
  await admin?.query(`drop database if exists ${dbName} with (force)`);
  await admin?.end();
});

describe("migrations on a real Postgres", () => {
  it("builds every table from the numbered files and remembers what ran", async () => {
    const applied = await runMigrations(pool);
    assert.deepEqual(applied, [
      "001_start.sql",
      "002_email_accounts.sql",
      "003_device_tokens.sql",
      "004_synced_records.sql",
    ]);

    const tables = await pool.query("select tablename from pg_tables where schemaname = 'public' order by 1");
    assert.deepEqual(
      tables.rows.map((r) => r.tablename),
      ["commands", "devices", "events", "records", "schema_migrations", "sessions", "users"],
    );
    const rows = await pool.query("select version, name from schema_migrations order by version");
    assert.deepEqual(rows.rows.map((r) => r.version), [1, 2, 3, 4]);
  });

  it("runs nothing the second time", async () => {
    assert.deepEqual(await runMigrations(pool), []);
  });

  it("rolls a failing file back completely and does not record it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codehands-migrations-"));
    try {
      writeFileSync(join(dir, "001_start.sql"), "select 1;");
      writeFileSync(join(dir, "005_broken.sql"), "create table half_done (id int); select * from no_such_table;");
      await assert.rejects(runMigrations(pool, dir), /005_broken\.sql failed/);
      const half = await pool.query("select to_regclass('public.half_done') as t");
      assert.equal(half.rows[0].t, null);
      const rows = await pool.query("select count(*)::int as n from schema_migrations where version = 5");
      assert.equal(rows.rows[0].n, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the real server on that database", () => {
  before(async () => {
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
      env: { ...process.env, DATABASE_URL: testUrl, PORT: String(port), DEV_TOKEN: "test-token" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout?.on("data", (d) => (serverLog += d));
    server.stderr?.on("data", (d) => (serverLog += d));

    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null) break;
      try {
        if ((await fetch(`${base}/health`)).ok) return;
      } catch {
        // not listening yet
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`server did not start:\n${serverLog.slice(-2000)}`);
  });

  it("GET /health reaches the database", async () => {
    const r = await call("/health");
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.ok(r.body.db_time);
  });

  it("signs up, lists the device, then logout revokes the token", async () => {
    const me = await signUp("ada@example.com");
    assert.ok(me.deviceToken.length >= 32);

    const devices = await call("/devices", { token: me.deviceToken });
    assert.equal(devices.status, 200);
    assert.deepEqual(devices.body.devices.map((d: { id: string }) => d.id), [me.device.id]);

    assert.equal((await call("/devices")).status, 401);
    assert.equal((await call("/auth/logout", { method: "POST", token: me.deviceToken })).status, 200);
    assert.equal((await call("/devices", { token: me.deviceToken })).status, 401);
  });

  it("sync push then pull returns the record, and another account sees nothing", async () => {
    const ada = await signUp("sync-ada@example.com");
    const bob = await signUp("sync-bob@example.com");

    const push = await call("/sync/push", {
      token: ada.deviceToken,
      body: { changes: [{ kind: "project", id: "repo-1", version: 1, data: { name: "demo" } }] },
    });
    assert.deepEqual(push.body, { accepted: ["repo-1"], rejected: [] });

    const stale = await call("/sync/push", {
      token: ada.deviceToken,
      body: { changes: [{ kind: "project", id: "repo-1", version: 0, data: { name: "old" } }] },
    });
    assert.deepEqual(stale.body.rejected, [{ id: "repo-1", reason: "stale" }]);

    const pull = await call("/sync/pull?cursor=0", { token: ada.deviceToken });
    assert.equal(pull.status, 200);
    assert.deepEqual(pull.body.changes, [
      { kind: "project", id: "repo-1", version: 1, deleted: false, data: { name: "demo" } },
    ]);

    const other = await call("/sync/pull?cursor=0", { token: bob.deviceToken });
    assert.deepEqual(other.body.changes, []);
  });

  it("POST /sessions and GET /sessions store and list a session", async () => {
    const me = await signUp("sessions@example.com");
    const created = await call("/sessions", { body: { deviceId: me.device.id, status: "running" } });
    assert.equal(created.status, 200);
    assert.equal(created.body.device_id, me.device.id);

    const list = await call("/sessions");
    assert.ok(list.body.sessions.some((s: { id: string }) => s.id === created.body.id));
  });

  it("POST /commands stores a command for a laptop that is not connected", async () => {
    const me = await signUp("commands@example.com");
    const r = await call("/commands", { body: { deviceId: me.device.id, type: "start" } });
    assert.equal(r.status, 202);
    assert.equal(r.body.delivered, false);
    const row = await pool.query("select status from commands where id = $1", [r.body.commandId]);
    assert.equal(row.rows[0].status, "queued");
  });
});
