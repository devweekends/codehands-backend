import { describe, it } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  claimTasks,
  processCommands,
  recoverSessions,
  recordSessionCost,
  DEFAULT_BUDGET_USD,
  type Session,
} from "../src/watcher.ts";
import {
  createSyncClient,
  SyncAuthError,
  SyncRequestError,
  type SyncChange,
} from "../../src/sync-client.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function createTestDb(): Database.Database {
  const db = new Database(":memory:");
  const schemaPath = join(__dirname, "../migrations/001_init.sql");
  const schema = readFileSync(schemaPath, "utf8");
  db.exec(schema);

  db.prepare(
    "insert into projects (id, name, repo_id, path) values (?, ?, ?, ?)",
  ).run("proj-crash", "Crash Test Project", "repo-hash-crash", "/tmp/repo");

  return db;
}

describe("Block 6: Crash Safety & Push Retries", () => {
  describe("Server push retry with exponential backoff & idempotency", () => {
    it("retries on 5xx server errors and succeeds when the server recovers", async () => {
      let attempts = 0;
      const fakeFetch: typeof fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        attempts++;
        if (attempts < 3) {
          // First 2 attempts fail with 503 Service Unavailable (retryable)
          return new Response(JSON.stringify({ error: "temporary server outage" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        // 3rd attempt succeeds
        const body = JSON.parse(init?.body as string);
        return new Response(
          JSON.stringify({
            accepted: body.changes.map((c: any) => c.id),
            rejected: [],
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }) as any;

      const client = createSyncClient({
        baseUrl: "http://fake-server:3000",
        getToken: () => "valid-token-12345",
        fetchImpl: fakeFetch,
        retries: 3,
        retryDelayMs: 10, // short delay for fast tests
      });

      const changes: SyncChange[] = [
        {
          kind: "preference",
          id: "model-preferences",
          version: 1,
          data: { theme: "dark" },
        },
      ];

      const res = await client.push(changes);
      assert.equal(attempts, 3, "Took exactly 3 attempts to succeed");
      assert.deepEqual(res.accepted, ["model-preferences"]);
      assert.deepEqual(res.rejected, []);
    });

    it("fails immediately without retry on 401 Unauthorized (SyncAuthError)", async () => {
      let attempts = 0;
      const fakeFetch: typeof fetch = (async () => {
        attempts++;
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }) as any;

      const client = createSyncClient({
        baseUrl: "http://fake-server:3000",
        getToken: () => "expired-or-bad-token",
        fetchImpl: fakeFetch,
        retries: 3,
        retryDelayMs: 10,
      });

      await assert.rejects(
        async () => {
          await client.push([
            { kind: "preference", id: "pref-1", version: 1, data: {} },
          ]);
        },
        SyncAuthError,
        "Rejects with SyncAuthError on 401 without retrying",
      );

      assert.equal(attempts, 1, "Should not retry on 401");
    });

    it("server push retry idempotency: resending same records returns accepted without duplicates", async () => {
      const serverDatabase = new Map<string, any>();
      let pushCount = 0;

      const fakeFetch: typeof fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        pushCount++;
        const body = JSON.parse(init?.body as string);
        const accepted: string[] = [];

        for (const change of body.changes) {
          const key = `${change.kind}:${change.id}`;
          const existing = serverDatabase.get(key);
          // Idempotent: same version or higher is recorded; re-send is accepted safely
          if (!existing || change.version >= existing.version) {
            serverDatabase.set(key, change);
          }
          accepted.push(change.id);
        }

        return new Response(
          JSON.stringify({ accepted, rejected: [] }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }) as any;

      const client = createSyncClient({
        baseUrl: "http://fake-server:3000",
        getToken: () => "valid-token-12345",
        fetchImpl: fakeFetch,
        retries: 3,
        retryDelayMs: 10,
      });

      const change: SyncChange = {
        kind: "preference",
        id: "model-preferences",
        version: 2,
        data: { active: true },
      };

      // 1st push
      const firstRes = await client.push([change]);
      assert.deepEqual(firstRes.accepted, ["model-preferences"]);

      // 2nd push (network retry or re-send)
      const secondRes = await client.push([change]);
      assert.deepEqual(secondRes.accepted, ["model-preferences"]);
      assert.equal(pushCount, 2);
      assert.equal(serverDatabase.size, 1, "No duplicate records stored on repeated push");
    });
  });

  describe("Daemon restart crash safety & session recovery", () => {
    it("preserves 'stopped' sessions across multiple restarts", () => {
      const db = createTestDb();

      // Create a task and session
      db.prepare(
        `insert into tasks (id, project_id, prompt, agent, models, created_by)
         values (?, ?, ?, ?, ?, ?)`,
      ).run("t-crash-1", "proj-crash", "Crash test prompt", "claude-code", "{}", "u1");

      claimTasks(db);

      const s = db.prepare("select id from sessions where task_id = 't-crash-1'").get() as any;

      // Start session -> running
      db.prepare("update sessions set status = 'running' where id = ?").run(s.id);

      // Transition session to stopped due to budget cap
      recordSessionCost(db, s.id, 0.55, "implement", DEFAULT_BUDGET_USD);

      let row = db.prepare("select status, reason, cost_usd from sessions where id = ?").get(s.id) as any;
      assert.equal(row.status, "stopped");
      assert.equal(row.reason, "budget $0.50 reached at implement");
      assert.equal(row.cost_usd, 0.55);

      // Restart 1: recoverSessions()
      recoverSessions(db);
      row = db.prepare("select status, reason, cost_usd from sessions where id = ?").get(s.id) as any;
      assert.equal(row.status, "stopped", "Still stopped after 1st restart");
      assert.equal(row.reason, "budget $0.50 reached at implement");

      // Restart 2: recoverSessions() again
      recoverSessions(db);
      row = db.prepare("select status, reason, cost_usd from sessions where id = ?").get(s.id) as any;
      assert.equal(row.status, "stopped", "Still stopped after 2nd restart");
      assert.equal(row.reason, "budget $0.50 reached at implement");
      assert.equal(row.cost_usd, 0.55);
    });

    it("marks only active 'running' sessions as 'failed' upon daemon restart, leaving 'queued' untouched", () => {
      const db = createTestDb();

      db.prepare(
        `insert into tasks (id, project_id, prompt, agent, models, created_by)
         values (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)`,
      ).run(
        "t-active", "proj-crash", "active task", "claude-code", "{}", "u1",
        "t-queued", "proj-crash", "queued task", "claude-code", "{}", "u1",
      );

      claimTasks(db);

      const activeS = db.prepare("select id from sessions where task_id = 't-active'").get() as any;
      const queuedS = db.prepare("select id from sessions where task_id = 't-queued'").get() as any;

      // Make active session 'running'
      db.prepare("update sessions set status = 'running' where id = ?").run(activeS.id);
      // Queued session stays 'queued'

      // Crash & restart
      recoverSessions(db);

      const activeAfter = db.prepare("select status, reason from sessions where id = ?").get(activeS.id) as any;
      const queuedAfter = db.prepare("select status, reason from sessions where id = ?").get(queuedS.id) as any;

      assert.equal(activeAfter.status, "failed", "Interrupted running session marked failed");
      assert.equal(activeAfter.reason, "Daemon restarted while session was running");

      assert.equal(queuedAfter.status, "queued", "Queued session remained queued");
      assert.equal(queuedAfter.reason, null);
    });
  });
});
