import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { openDb } from "./db.js";
import { canTransition } from "../../../codehands-contracts/src/session.ts";
import type { SessionStatus } from "../../../codehands-contracts/src/session.ts";
import {
  pickModel,
  choose,
  routeAllPhases,
  ROUTER_PHASES,
  type RouterPhase,
} from "../../src/models/model-router.ts";
import type { ModelPreferences } from "../../src/models/model-preferences.types.ts";
import { costOf, type TokenUsage } from "../../src/models/cost-ledger.ts";
import { loadModelRegistry } from "../../src/models/model-registry.ts";
import type { ModelRegistry } from "../../src/models/model.types.ts";
import { calculateCacheSavings } from "../../src/models/cache.ts";

export const DEFAULT_BUDGET_USD = 0.5;
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

export type Task = {
  id: string;
  project_id: string;
  agent: string;
  models: string;
};

export type Session = {
  id: string;
  status: SessionStatus;
  cost_usd: number;
};

export type Command = {
  id: string;
  session_id: string | null;
  kind: string;
};

export function recordEvent(
  db: Database.Database,
  sessionId: string,
  type: string,
  payload: object = {},
) {
  const row = db
    .prepare(
      "select coalesce(max(seq), 0) + 1 as seq from events where session_id = ?",
    )
    .get(sessionId) as { seq: number };

  db.prepare(
    "insert into events (session_id, seq, type, payload) values (?, ?, ?, ?)",
  ).run(sessionId, row.seq, type, JSON.stringify(payload));
}

export function transitionSession(
  db: Database.Database,
  sessionId: string,
  from: SessionStatus,
  to: SessionStatus,
  reason: string | null = null,
) {
  if (!canTransition(from, to)) {
    throw new Error(`Illegal transition: ${from} -> ${to}`);
  }

  const result = db
    .prepare(
      `update sessions
     set status = ?, reason = ?, updated_at = ${NOW}
     where id = ? and status = ?`,
    )
    .run(to, reason, sessionId, from);

  if (result.changes !== 1) {
    throw new Error("Session status changed concurrently");
  }

  recordEvent(db, sessionId, "session.status_changed", {
    from,
    to,
    reason,
  });
}

export function checkAndEnforceSpendCap(
  db: Database.Database,
  sessionId: string,
  budgetUsd: number = DEFAULT_BUDGET_USD,
  phase: string = "implement",
): boolean {
  const session = db
    .prepare("select id, status, cost_usd from sessions where id = ?")
    .get(sessionId) as Session | undefined;

  if (!session) return false;

  if (session.cost_usd >= budgetUsd && session.status === "running") {
    const reason = `budget $${budgetUsd.toFixed(2)} reached at ${phase}`;
    transitionSession(db, session.id, "running", "stopped", reason);
    return true;
  }

  return false;
}

export function recordSessionCost(
  db: Database.Database,
  sessionId: string,
  costAmount: number,
  phase: string = "implement",
  budgetUsd: number = DEFAULT_BUDGET_USD,
  payload: object = {},
) {
  return db.transaction(() => {
    db.prepare(
      `update sessions
       set cost_usd = cost_usd + ?, updated_at = ${NOW}
       where id = ?`,
    ).run(costAmount, sessionId);

    recordEvent(db, sessionId, "cost.recorded", {
      phase,
      costAmount,
      ...payload,
    });

    checkAndEnforceSpendCap(db, sessionId, budgetUsd, phase);
  })();
}

export interface RecordModelCallCostOptions {
  sessionId: string;
  modelId: string;
  phase?: string;
  usage: TokenUsage;
  registry?: ModelRegistry;
  budgetUsd?: number;
  reportedCostUsd?: number;
  cacheHit?: boolean;
}

/**
 * Re-derives exact USD cost from raw token usage via costOf() and atomically
 * updates sessions.cost_usd, records a cost.recorded event (including token &
 * cache metadata for the CostBreakdown UI), and enforces the spend cap.
 */
export async function recordModelCallCost(
  db: Database.Database,
  options: RecordModelCallCostOptions,
): Promise<{ derivedCostUsd: number; stopped: boolean; cacheSavingsUsd: number }> {
  const {
    sessionId,
    modelId,
    phase = "implement",
    usage,
    budgetUsd = DEFAULT_BUDGET_USD,
    reportedCostUsd,
    cacheHit = (usage.cacheRead ?? 0) > 0,
  } = options;

  const registry = options.registry ?? (await loadModelRegistry());
  const derivedCostUsd = costOf(modelId, usage, registry);
  const cachedTokens = usage.cacheRead ?? 0;
  const cacheSavingsUsd = calculateCacheSavings(modelId, cachedTokens, registry);

  let stopped = false;
  db.transaction(() => {
    db.prepare(
      `update sessions
       set cost_usd = cost_usd + ?, updated_at = ${NOW}
       where id = ?`,
    ).run(derivedCostUsd, sessionId);

    recordEvent(db, sessionId, "cost.recorded", {
      phase,
      modelId,
      costAmount: derivedCostUsd,
      costUsd: derivedCostUsd,
      tokens: {
        input: usage.input,
        outputTokens: usage.outputTokens ?? usage.output ?? 0,
        cacheRead: cachedTokens,
        cacheWrite5m: usage.cacheWrite5m ?? 0,
        cacheWrite1h: usage.cacheWrite1h ?? 0,
      },
      cacheHit,
      cachedTokens,
      costSavingsUsd: cacheSavingsUsd,
      ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}),
    });

    stopped = checkAndEnforceSpendCap(db, sessionId, budgetUsd, phase);
  })();

  return { derivedCostUsd, stopped, cacheSavingsUsd };
}

/**
 * Dynamically selects the model for a phase based on the session's remaining budget.
 * When remaining budget drops below the router's low-budget threshold, it downgrades
 * the model tier instead of hard-stopping the session.
 */
export function selectModelForPhase(
  db: Database.Database,
  sessionId: string,
  phase: RouterPhase,
  budgetUsd: number = DEFAULT_BUDGET_USD,
  failedModels: string[] = [],
  preferences?: ModelPreferences,
): { modelId: string; remainingBudget: number; downgraded: boolean } {
  const session = db
    .prepare("select id, status, cost_usd from sessions where id = ?")
    .get(sessionId) as Session | undefined;

  const spent = session?.cost_usd ?? 0;
  const remainingBudget = Math.max(0, Number((budgetUsd - spent).toFixed(7)));

  const normalModel = choose(phase, undefined, budgetUsd, failedModels, preferences);
  const selectedModel = choose(phase, undefined, remainingBudget, failedModels, preferences);
  const downgraded = selectedModel !== normalModel;

  if (downgraded && session) {
    recordEvent(db, sessionId, "router.downgraded", {
      phase,
      fromModel: normalModel,
      toModel: selectedModel,
      remainingBudget,
      budgetUsd,
    });
  }

  return { modelId: selectedModel, remainingBudget, downgraded };
}

export function claimTasks(
  db: Database.Database,
  defaultPreferences?: ModelPreferences,
  budgetUsd: number = DEFAULT_BUDGET_USD,
) {
  const tasks = db
    .prepare(
      `select t.id, t.project_id, t.agent, t.models
     from tasks t
     where not exists (
       select 1 from sessions s where s.task_id = t.id
     )
     order by t.created_at`,
    )
    .all() as Task[];

  for (const task of tasks) {
    db.transaction(() => {
      let selectedModel = "unspecified";
      let modelsByPhase: Record<string, string> = {};

      try {
        const parsed = JSON.parse(task.models || "{}");
        let effectivePreferences: ModelPreferences | undefined = defaultPreferences;

        if (parsed?.modelPerPhase) {
          effectivePreferences = parsed as ModelPreferences;
        } else if (parsed?.implement?.primary) {
          effectivePreferences = {
            modelPerPhase: {
              analyze: parsed.analyze ?? { primary: parsed.implement.primary, backups: [] },
              plan: parsed.plan ?? { primary: parsed.implement.primary, backups: [] },
              implement: parsed.implement,
              review: parsed.review ?? { primary: parsed.implement.primary, backups: [] },
            },
          };
        } else if (typeof parsed?.implement === "string") {
          effectivePreferences = {
            modelPerPhase: {
              analyze: { primary: parsed.implement, backups: [] },
              plan: { primary: parsed.implement, backups: [] },
              implement: { primary: parsed.implement, backups: [] },
              review: { primary: parsed.implement, backups: [] },
            },
          };
        } else if (Object.values(parsed)[0]) {
          const first = String(Object.values(parsed)[0]);
          effectivePreferences = {
            modelPerPhase: {
              analyze: { primary: first, backups: [] },
              plan: { primary: first, backups: [] },
              implement: { primary: first, backups: [] },
              review: { primary: first, backups: [] },
            },
          };
        }

        // Route all 5 phases: analyze, plan, implement, test, review
        modelsByPhase = routeAllPhases(effectivePreferences, budgetUsd);
        selectedModel = modelsByPhase.implement || "unspecified";
      } catch {
        selectedModel = "unspecified";
      }

      const sessionId = randomUUID();

      const result = db
        .prepare(
          `insert or ignore into sessions
         (id, task_id, project_id, agent, model, status, cost_usd)
         values (?, ?, ?, ?, ?, 'queued', 0)`,
        )
        .run(sessionId, task.id, task.project_id, task.agent, String(selectedModel));

      if (result.changes === 1) {
        recordEvent(db, sessionId, "task.claimed", {
          taskId: task.id,
          model: selectedModel,
          modelsByPhase,
          phases: ROUTER_PHASES,
        });
        console.log("Claimed task:", task.id.slice(0, 8), "with model:", selectedModel, "phases:", modelsByPhase);
      }
    })();
  }
}

export function processCommands(
  db: Database.Database,
  budgetUsd: number = DEFAULT_BUDGET_USD,
) {
  const commands = db
    .prepare(
      `select c.id, c.session_id, c.kind
     from commands c
     where not exists (
       select 1 from command_receipts r
       where r.command_id = c.id
     )
     order by c.created_at`,
    )
    .all() as Command[];

  for (const command of commands) {
    db.transaction(() => {
      const existing = db
        .prepare("select command_id from command_receipts where command_id = ?")
        .get(command.id);

      if (existing) return;

      let outcome: "done" | "refused" = "refused";
      let reason: string | null = null;

      const session = command.session_id
        ? (db
            .prepare("select id, status, cost_usd from sessions where id = ?")
            .get(command.session_id) as Session | undefined)
        : undefined;

      if (!session) {
        reason = "Session not found or missing";
      } else if (command.kind === "start") {
        if (canTransition(session.status, "running")) {
          transitionSession(db, session.id, session.status, "running");
          outcome = "done";
          checkAndEnforceSpendCap(db, session.id, budgetUsd, "implement");
        } else {
          reason = `Cannot start from ${session.status}`;
        }
      } else if (command.kind === "stop") {
        if (canTransition(session.status, "stopped")) {
          transitionSession(db, session.id, session.status, "stopped", "Stopped by command");
          outcome = "done";
        } else {
          reason = `Cannot stop from ${session.status}`;
        }
      } else if (command.kind === "resume") {
        if (canTransition(session.status, "running")) {
          // If already at or above budget, resume will immediately stop or be blocked
          if (session.cost_usd >= budgetUsd) {
            outcome = "refused";
            reason = `budget $${budgetUsd.toFixed(2)} reached at implement`;
          } else {
            transitionSession(db, session.id, session.status, "running");
            outcome = "done";
          }
        } else {
          reason = `Cannot resume from ${session.status}`;
        }
      } else if (command.kind === "approve" || command.kind === "reject") {
        const next: SessionStatus =
          command.kind === "approve" ? "approved" : "rejected";

        if (canTransition(session.status, next)) {
          transitionSession(db, session.id, session.status, next);
          outcome = "done";
        } else {
          reason = `Cannot ${command.kind} from ${session.status}`;
        }
      } else {
        reason = `${command.kind} requires runner integration`;
      }

      db.prepare(
        `insert into command_receipts
         (command_id, outcome, reason)
         values (?, ?, ?)`
      ).run(command.id, outcome, reason);

      console.log("Command:", command.kind, outcome, reason ?? "");
    })();
  }
}

export function recoverSessions(db: Database.Database) {
  db.transaction(() => {
    // Only recover sessions that were 'running' when the daemon crashed/restarted.
    // 'stopped', 'queued', 'awaiting_approval', etc. must NOT be transitioned to 'failed'.
    const sessions = db
      .prepare("select id, status, cost_usd from sessions where status = 'running'")
      .all() as Session[];

    for (const session of sessions) {
      transitionSession(
        db,
        session.id,
        session.status,
        "failed",
        "Daemon restarted while session was running",
      );
      console.log("Recovered interrupted session:", session.id);
    }
  })();
}

export async function runWatcherLoop(
  db: Database.Database,
  defaultPreferences?: ModelPreferences,
  budgetUsd: number = DEFAULT_BUDGET_USD,
  intervalMs: number = 500,
) {
  console.log("CodeHands watcher starting...");
  recoverSessions(db);

  console.log(`Watching SQLite database every ${intervalMs}ms`);

  while (true) {
    try {
      claimTasks(db, defaultPreferences, budgetUsd);
      processCommands(db, budgetUsd);
    } catch (err) {
      console.error("Watcher error:", err);
    }

    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// Default execution when invoked as entrypoint
if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}`) {
  const db = openDb();
  try {
    await runWatcherLoop(db);
  } finally {
    db.close();
  }
}
