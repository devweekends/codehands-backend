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
  checkAndEnforceSpendCap,
  DEFAULT_BUDGET_USD,
  type Session,
} from "../src/watcher.ts";
import type { ModelPreferences } from "../../../src/models/model-preferences.types.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function createTestDb(): Database.Database {
  const db = new Database(":memory:");
  const schemaPath = join(__dirname, "../migrations/001_init.sql");
  const schema = readFileSync(schemaPath, "utf8");
  db.exec(schema);

  // Insert a test project
  db.prepare(
    "insert into projects (id, name, repo_id, path) values (?, ?, ?, ?)",
  ).run("proj-1", "Test Project", "repo-hash-1", "/tmp/repo");

  return db;
}

const defaultPreferences: ModelPreferences = {
  modelPerPhase: {
    analyze: {
      primary: "claude-haiku-4-5",
      backups: [],
    },
    plan: {
      primary: "claude-sonnet-5-5",
      backups: ["claude-haiku-4-5"],
    },
    implement: {
      primary: "claude-opus-5-5",
      backups: ["claude-sonnet-5-5"],
    },
    review: {
      primary: "claude-sonnet-5-5",
      backups: [],
    },
  },
};

describe("Daemon watcher: Model routing, Spend Cap & Crash Safety", () => {
  it("claims tasks using pickModel('implement') and populates sessions.model with routed model", () => {
    const db = createTestDb();

    // 1. Task without models field - uses defaultPreferences router
    db.prepare(
      `insert into tasks (id, project_id, prompt, agent, models, created_by)
       values (?, ?, ?, ?, ?, ?)`,
    ).run("task-1", "proj-1", "Write auth", "claude-code", "{}", "user-1");

    claimTasks(db, defaultPreferences);

    const session1 = db
      .prepare("select * from sessions where task_id = ?")
      .get("task-1") as any;

    assert.ok(session1, "Session was created");
    assert.equal(session1.model, "claude-opus-5-5", "Routed to implement primary model");
    assert.equal(session1.status, "queued");
    assert.equal(session1.cost_usd, 0);

    // Verify task.claimed event
    const events = db
      .prepare("select * from events where session_id = ? order by seq")
      .all(session1.id) as any[];
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "task.claimed");
    const payload = JSON.parse(events[0].payload);
    assert.equal(payload.model, "claude-opus-5-5");
    assert.ok(payload.modelsByPhase, "modelsByPhase must be present");
    assert.equal(payload.modelsByPhase.implement, "claude-opus-5-5");
    assert.equal(payload.modelsByPhase.plan, "claude-sonnet-5-5");
    assert.equal(payload.modelsByPhase.analyze, "claude-haiku-4-5");
    assert.equal(payload.modelsByPhase.test, "claude-haiku-4-5");
    assert.equal(payload.modelsByPhase.review, "claude-sonnet-5-5");

    // 2. Task with specific model preferences configured
    const taskPrefs: ModelPreferences = {
      modelPerPhase: {
        analyze: { primary: "claude-haiku-4-5", backups: [] },
        plan: { primary: "claude-haiku-4-5", backups: [] },
        implement: { primary: "claude-sonnet-5-5", backups: ["claude-haiku-4-5"] },
        review: { primary: "claude-haiku-4-5", backups: [] },
      },
    };

    db.prepare(
      `insert into tasks (id, project_id, prompt, agent, models, created_by)
       values (?, ?, ?, ?, ?, ?)`,
    ).run(
      "task-2",
      "proj-1",
      "Write docs",
      "claude-code",
      JSON.stringify(taskPrefs),
      "user-1",
    );

    claimTasks(db);

    const session2 = db
      .prepare("select * from sessions where task_id = ?")
      .get("task-2") as any;

    assert.ok(session2);
    assert.equal(session2.model, "claude-sonnet-5-5", "Routed using task-specified preferences");
  });

  it("tracks cumulative session cost in SQLite (sessions.cost_usd) from task events", () => {
    const db = createTestDb();

    db.prepare(
      `insert into tasks (id, project_id, prompt, agent, models, created_by)
       values (?, ?, ?, ?, ?, ?)`,
    ).run("task-cost-1", "proj-1", "Fix bug", "claude-code", "{}", "user-1");

    claimTasks(db, defaultPreferences);

    const session = db
      .prepare("select * from sessions where task_id = ?")
      .get("task-cost-1") as any;

    // Start session
    db.prepare(
      "insert into commands (id, session_id, project_id, kind, created_by) values (?, ?, ?, ?, ?)",
    ).run("cmd-start", session.id, "proj-1", "start", "user-1");
    processCommands(db);

    // Record step 1 cost: $0.15
    recordSessionCost(db, session.id, 0.15, "implement", 0.50, { step: "codegen-1" });

    let updatedSession = db
      .prepare("select * from sessions where id = ?")
      .get(session.id) as Session;
    assert.equal(updatedSession.cost_usd, 0.15);
    assert.equal(updatedSession.status, "running");

    // Record step 2 cost: $0.20
    recordSessionCost(db, session.id, 0.20, "implement", 0.50, { step: "codegen-2" });

    updatedSession = db
      .prepare("select * from sessions where id = ?")
      .get(session.id) as Session;
    assert.equal(Number(updatedSession.cost_usd.toFixed(2)), 0.35);
    assert.equal(updatedSession.status, "running");

    // Verify events recorded
    const costEvents = db
      .prepare("select * from events where session_id = ? and type = 'cost.recorded' order by seq")
      .all(session.id) as any[];
    assert.equal(costEvents.length, 2);
  });

  it("enforces budget spend cap: transitions running session to 'stopped' when cost_usd >= budgetUsd ($0.50)", () => {
    const db = createTestDb();

    db.prepare(
      `insert into tasks (id, project_id, prompt, agent, models, created_by)
       values (?, ?, ?, ?, ?, ?)`,
    ).run("task-budget-1", "proj-1", "Build feature", "claude-code", "{}", "user-1");

    claimTasks(db, defaultPreferences);

    const session = db
      .prepare("select * from sessions where task_id = ?")
      .get("task-budget-1") as any;

    // Start session -> running
    db.prepare(
      "insert into commands (id, session_id, project_id, kind, created_by) values (?, ?, ?, ?, ?)",
    ).run("cmd-start", session.id, "proj-1", "start", "user-1");
    processCommands(db);

    // Add cost bringing total to $0.45 (< $0.50)
    recordSessionCost(db, session.id, 0.45, "implement", DEFAULT_BUDGET_USD);

    let sessionState = db
      .prepare("select * from sessions where id = ?")
      .get(session.id) as any;
    assert.equal(sessionState.status, "running");

    // Add cost bringing total to $0.52 (>= $0.50)
    recordSessionCost(db, session.id, 0.07, "implement", DEFAULT_BUDGET_USD);

    sessionState = db
      .prepare("select * from sessions where id = ?")
      .get(session.id) as any;
    assert.equal(sessionState.status, "stopped", "Session transitioned to stopped");
    assert.equal(
      sessionState.reason,
      "budget $0.50 reached at implement",
      "Reason matches required contract",
    );

    // Verify status_changed event
    const statusEvents = db
      .prepare(
        "select * from events where session_id = ? and type = 'session.status_changed' order by seq desc",
      )
      .all(session.id) as any[];
    const lastEvent = JSON.parse(statusEvents[0].payload);
    assert.equal(lastEvent.from, "running");
    assert.equal(lastEvent.to, "stopped");
    assert.equal(lastEvent.reason, "budget $0.50 reached at implement");

    // Attempting to resume a session at or above budget should refuse with the reason
    db.prepare(
      "insert into commands (id, session_id, project_id, kind, created_by) values (?, ?, ?, ?, ?)",
    ).run("cmd-resume", session.id, "proj-1", "resume", "user-1");
    processCommands(db);

    const receipt = db
      .prepare("select * from command_receipts where command_id = ?")
      .get("cmd-resume") as any;
    assert.equal(receipt.outcome, "refused");
    assert.equal(receipt.reason, "budget $0.50 reached at implement");
  });

  it("verifies crash safety: recoverSessions() preserves stopped sessions across daemon restarts", () => {
    const db = createTestDb();

    // Setup 3 sessions in different states:
    // 1. Session A: was 'stopped' (e.g. by spend cap)
    // 2. Session B: was actively 'running' when crash happened
    // 3. Session C: was 'queued'

    db.prepare(
      `insert into tasks (id, project_id, prompt, agent, models, created_by)
       values (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)`,
    ).run(
      "task-a", "proj-1", "task a", "claude-code", "{}", "u1",
      "task-b", "proj-1", "task b", "claude-code", "{}", "u1",
      "task-c", "proj-1", "task c", "claude-code", "{}", "u1",
    );

    // Claim them
    claimTasks(db, defaultPreferences);

    const sA = db.prepare("select id from sessions where task_id = 'task-a'").get() as any;
    const sB = db.prepare("select id from sessions where task_id = 'task-b'").get() as any;
    const sC = db.prepare("select id from sessions where task_id = 'task-c'").get() as any;

    // Start sA and stop it due to budget
    db.prepare("update sessions set status = 'running' where id = ?").run(sA.id);
    db.prepare(
      "update sessions set cost_usd = 0.55, status = 'stopped', reason = 'budget $0.50 reached at implement' where id = ?",
    ).run(sA.id);

    // Start sB (running during crash)
    db.prepare("update sessions set status = 'running' where id = ?").run(sB.id);

    // sC remains queued

    // Simulate daemon crash and restart: call recoverSessions()
    recoverSessions(db);

    const resA = db.prepare("select status, reason, cost_usd from sessions where id = ?").get(sA.id) as any;
    const resB = db.prepare("select status, reason from sessions where id = ?").get(sB.id) as any;
    const resC = db.prepare("select status, reason from sessions where id = ?").get(sC.id) as any;

    // Session A must PRESERVE stopped status and its spend-cap reason
    assert.equal(resA.status, "stopped", "Stopped session remains stopped");
    assert.equal(resA.reason, "budget $0.50 reached at implement");
    assert.equal(resA.cost_usd, 0.55);

    // Session B (was running) must be marked failed
    assert.equal(resB.status, "failed", "Running session recovered to failed");
    assert.equal(resB.reason, "Daemon restarted while session was running");

    // Session C (queued) must remain queued
    assert.equal(resC.status, "queued", "Queued session remains queued");
  });
});
