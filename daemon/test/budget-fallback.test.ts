import { describe, it } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  claimTasks,
  processCommands,
  recordModelCallCost,
  selectModelForPhase,
} from "../src/watcher.js";
import { loadModelRegistry } from "../../src/models/model-registry.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function createTestDb(): Database.Database {
  const db = new Database(":memory:");
  const schemaPath = join(__dirname, "../migrations/001_init.sql");
  const schema = readFileSync(schemaPath, "utf8");
  db.exec(schema);

  db.prepare(
    "insert into projects (id, name, repo_id, path) values (?, ?, ?, ?)",
  ).run("proj-fallback", "Fallback Project", "repo-hash-fb", "/tmp/fb-repo");

  return db;
}

describe("Budget-Aware Fallback & costOf() Watcher Integration", () => {
  it("re-derives cost from raw token usage via costOf() and matches real Claude Code bill ($0.2768164) in sessions.cost_usd", async () => {
    const db = createTestDb();
    const registry = await loadModelRegistry();

    db.prepare(
      `insert into tasks (id, project_id, prompt, agent, models, created_by)
       values (?, ?, ?, ?, ?, ?)`,
    ).run("task-audit-1", "proj-fallback", "Audit real run cost", "codehands", "{}", "user-1");

    claimTasks(db);

    const session = db
      .prepare("select id, status, cost_usd from sessions where task_id = ?")
      .get("task-audit-1") as { id: string; status: string; cost_usd: number };

    db.prepare(
      "insert into commands (id, session_id, project_id, kind, created_by) values (?, ?, ?, ?, ?)",
    ).run("cmd-start-audit", session.id, "proj-fallback", "start", "user-1");
    processCommands(db, 1.0);

    // Real Claude Code recorded token usage from spike test
    const usage = {
      input: 10,
      outputTokens: 1092,
      cacheRead: 225842,
      cacheWrite1h: 26221,
    };

    const result = await recordModelCallCost(db, {
      sessionId: session.id,
      modelId: "claude-opus-5-5",
      phase: "implement",
      usage,
      registry,
      budgetUsd: 1.0,
      reportedCostUsd: 0.2768164,
    });

    assert.equal(result.derivedCostUsd, 0.2768164);
    assert.equal(result.stopped, false);
    assert.ok(result.cacheSavingsUsd > 0, "Cache savings should be recorded");

    const updated = db
      .prepare("select status, cost_usd from sessions where id = ?")
      .get(session.id) as { status: string; cost_usd: number };

    assert.equal(updated.status, "running");
    assert.equal(updated.cost_usd, 0.2768164);

    // Verify cost.recorded event contains token & cache metadata for CostBreakdown UI
    const events = db
      .prepare("select type, payload from events where session_id = ? order by seq")
      .all(session.id) as Array<{ type: string; payload: string }>;

    const costEvent = events.find((e) => e.type === "cost.recorded");
    assert.ok(costEvent, "cost.recorded event must exist");
    const payload = JSON.parse(costEvent.payload);
    assert.equal(payload.modelId, "claude-opus-5-5");
    assert.equal(payload.phase, "implement");
    assert.equal(payload.cacheHit, true);
    assert.equal(payload.cachedTokens, 225842);
    assert.equal(payload.tokens.input, 10);
    assert.equal(payload.tokens.outputTokens, 1092);
    assert.equal(payload.reportedCostUsd, 0.2768164);
  });

  it("downgrades model tier on low remaining budget instead of hard-stopping, and completes under cap", async () => {
    const db = createTestDb();
    const registry = await loadModelRegistry();
    const budgetUsd = 0.20; // Low threshold in router.yaml is $0.15

    db.prepare(
      `insert into tasks (id, project_id, prompt, agent, models, created_by)
       values (?, ?, ?, ?, ?, ?)`,
    ).run("task-fb-1", "proj-fallback", "Fix bug under tight budget", "codehands", "{}", "user-1");

    claimTasks(db, undefined, budgetUsd);

    const session = db
      .prepare("select id from sessions where task_id = ?")
      .get("task-fb-1") as { id: string };

    db.prepare(
      "insert into commands (id, session_id, project_id, kind, created_by) values (?, ?, ?, ?, ?)",
    ).run("cmd-start-fb", session.id, "proj-fallback", "start", "user-1");
    processCommands(db, budgetUsd);

    // 1. Analyze phase (remaining $0.20 >= $0.15 -> cheap tier claude-haiku-4-5)
    const analyzePick = selectModelForPhase(db, session.id, "analyze", budgetUsd);
    assert.equal(analyzePick.modelId, "claude-haiku-4-5");
    assert.equal(analyzePick.downgraded, false);

    // Spend $0.02 in analyze -> remaining = $0.18
    await recordModelCallCost(db, {
      sessionId: session.id,
      modelId: analyzePick.modelId,
      phase: "analyze",
      usage: { input: 10000, outputTokens: 2000 }, // 10k*$1/M + 2k*$5/M = $0.02
      registry,
      budgetUsd,
    });

    // 2. Plan phase (remaining $0.18 >= $0.15 -> strong tier claude-sonnet-5-5)
    const planPick = selectModelForPhase(db, session.id, "plan", budgetUsd);
    assert.equal(planPick.modelId, "claude-sonnet-5-5");
    assert.equal(planPick.downgraded, false);

    // Spend $0.09 in plan -> total = $0.11, remaining = $0.09 (< $0.15 threshold!)
    await recordModelCallCost(db, {
      sessionId: session.id,
      modelId: planPick.modelId,
      phase: "plan",
      usage: { input: 10000, outputTokens: 4000 }, // 10k*$3/M + 4k*$15/M = $0.09
      registry,
      budgetUsd,
    });

    // 3. Implement phase: remaining budget is $0.09 (< $0.15), so it MUST downgrade from claude-opus-5-5 to cheap tier (claude-haiku-4-5) instead of hard-stopping!
    const implementPick = selectModelForPhase(db, session.id, "implement", budgetUsd);
    assert.equal(implementPick.modelId, "claude-haiku-4-5", "Should downgrade implement to cheap tier");
    assert.equal(implementPick.downgraded, true);
    assert.ok(implementPick.remainingBudget < 0.15);

    // Run implement on downgraded claude-haiku-4-5 ($0.03) -> total = $0.14 (< $0.20)
    const implCost = await recordModelCallCost(db, {
      sessionId: session.id,
      modelId: implementPick.modelId,
      phase: "implement",
      usage: { input: 15000, outputTokens: 3000 }, // 15k*$1/M + 3k*$5/M = $0.03
      registry,
      budgetUsd,
    });

    assert.equal(implCost.stopped, false, "Session must NOT stop; downgrade kept it under budget");

    const midSession = db
      .prepare("select status, cost_usd from sessions where id = ?")
      .get(session.id) as { status: string; cost_usd: number };

    assert.equal(midSession.status, "running");
    assert.equal(midSession.cost_usd, 0.14);

    // Verify router.downgraded event was logged
    const events = db
      .prepare("select type, payload from events where session_id = ? order by seq")
      .all(session.id) as Array<{ type: string; payload: string }>;
    const downgradeEvent = events.find((e) => e.type === "router.downgraded");
    assert.ok(downgradeEvent, "router.downgraded event must be recorded");
    const dgPayload = JSON.parse(downgradeEvent.payload);
    assert.equal(dgPayload.fromModel, "claude-opus-5-5");
    assert.equal(dgPayload.toModel, "claude-haiku-4-5");

    // 4. Only if a subsequent call actually exceeds $0.20 does it hard-stop
    const overCost = await recordModelCallCost(db, {
      sessionId: session.id,
      modelId: "claude-haiku-4-5",
      phase: "review",
      usage: { input: 20000, outputTokens: 10000 }, // $0.07 -> total $0.21 >= $0.20
      registry,
      budgetUsd,
    });

    assert.equal(overCost.stopped, true);
    const finalSession = db
      .prepare("select status, reason, cost_usd from sessions where id = ?")
      .get(session.id) as { status: string; reason: string; cost_usd: number };

    assert.equal(finalSession.status, "stopped");
    assert.equal(finalSession.reason, "budget $0.20 reached at review");
  });
});
