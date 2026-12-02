

import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { DatabaseSync } from "node:sqlite";

import { dbPath, inTransaction, openDb } from "./db.js";
import { acquireDaemonLock } from "./lock.js";

import {
  canTransition,
  type SessionStatus,
} from "../../../codehands-contracts/src/session.ts";

import type {
  Runner,
  RunnerEvent,
} from "../../../codehands-contracts/src/runner.ts";

import {
  createFakeRunner,
  createRunner,
  type RecoverableRunner,
} from "../../../codehands-agent/runner/src/index.ts";

import {
  checkProvider,
  getActiveProviderLimit,
} from "./preflight.js";

import {
  decideRecovery,
  runnerSessionFolder,
  type RecoveryAction,
} from "./recovery.js";

import { buildStartOptions } from "./start-options.js";
import { saveRunnerEvent } from "./runner-events.js";

import {
  choose,
  routeAllPhases,
  ROUTER_PHASES,
  type RouterPhase,
} from "../../src/models/model-router.ts";

import type { ModelPreferences } from "../../src/models/model-preferences.types.ts";

import {
  costOf,
  type TokenUsage,
} from "../../src/models/cost-ledger.ts";

import { loadModelRegistry } from "../../src/models/model-registry.ts";
import type { ModelRegistry } from "../../src/models/model.types.ts";
import { calculateCacheSavings } from "../../src/models/cache.ts";

export const DEFAULT_BUDGET_USD = 0.5;

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

const fakeMode = process.env.CODEHANDS_FAKE === "true";

const db = openDb();

const realRunner: RecoverableRunner | undefined = fakeMode
  ? undefined
  : createRunner({
      sessionRoot: runnerSessionFolder(dbPath()),
    });

const runner: Runner =
  realRunner ?? createFakeRunner({ delayMs: 300 });

const activeRuns = new Set<string>();

type Agent = "codex" | "claude-code";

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

function isSupportedAgent(agent: string): agent is Agent {
  return agent === "codex" || agent === "claude-code";
}

// --------------------------------------------------
// Events and session transitions
// --------------------------------------------------

export function recordEvent(
  database: DatabaseSync,
  sessionId: string,
  type: string,
  payload: object = {},
): void {
  const row = database.prepare(`
    SELECT COALESCE(MAX(seq), 0) + 1 AS seq
    FROM events
    WHERE session_id = ?
  `).get(sessionId) as { seq: number };

  database.prepare(`
    INSERT INTO events (session_id, seq, type, payload)
    VALUES (?, ?, ?, ?)
  `).run(
    sessionId,
    row.seq,
    type,
    JSON.stringify(payload),
  );
}

export function transitionSession(
  database: DatabaseSync,
  sessionId: string,
  from: SessionStatus,
  to: SessionStatus,
  reason: string | null = null,
): void {
  if (!canTransition(from, to)) {
    throw new Error(`Illegal transition: ${from} -> ${to}`);
  }

  inTransaction(database, () => {
    const result = database.prepare(`
      UPDATE sessions
      SET status = ?,
          reason = ?,
          updated_at = ${NOW}
      WHERE id = ?
        AND status = ?
    `).run(to, reason, sessionId, from);

    if (result.changes !== 1) {
      throw new Error(
        `Session status changed concurrently: ${sessionId}`,
      );
    }

    recordEvent(database, sessionId, "session.status_changed", {
      from,
      to,
      reason,
    });
  });
}

function event(
  sessionId: string,
  type: string,
  payload: object = {},
): void {
  recordEvent(db, sessionId, type, payload);
}

function transition(
  sessionId: string,
  from: SessionStatus,
  to: SessionStatus,
  reason: string | null = null,
): void {
  transitionSession(db, sessionId, from, to, reason);
}

function getSession(sessionId: string): Session | undefined {
  return db.prepare(`
    SELECT id, status, cost_usd
    FROM sessions
    WHERE id = ?
  `).get(sessionId) as Session | undefined;
}

function transitionIfAllowed(
  sessionId: string,
  to: SessionStatus,
  reason: string | null = null,
): boolean {
  const session = getSession(sessionId);

  if (!session || !canTransition(session.status, to)) {
    return false;
  }

  transition(sessionId, session.status, to, reason);
  return true;
}

// --------------------------------------------------
// Cost ledger and budget enforcement
// --------------------------------------------------

export function checkAndEnforceSpendCap(
  database: DatabaseSync,
  sessionId: string,
  budgetUsd: number = DEFAULT_BUDGET_USD,
  phase: string = "implement",
): boolean {
  const session = database.prepare(`
    SELECT id, status, cost_usd
    FROM sessions
    WHERE id = ?
  `).get(sessionId) as Session | undefined;

  if (!session) return false;

  if (
    session.cost_usd >= budgetUsd &&
    session.status === "running"
  ) {
    const reason =
      `budget $${budgetUsd.toFixed(2)} reached at ${phase}`;

    transitionSession(
      database,
      session.id,
      "running",
      "stopped",
      reason,
    );

    return true;
  }

  return false;
}

export function recordSessionCost(
  database: DatabaseSync,
  sessionId: string,
  costAmount: number,
  phase: string = "implement",
  budgetUsd: number = DEFAULT_BUDGET_USD,
  payload: object = {},
): void {
  inTransaction(database, () => {
    database.prepare(`
      UPDATE sessions
      SET cost_usd = cost_usd + ?,
          updated_at = ${NOW}
      WHERE id = ?
    `).run(costAmount, sessionId);

    recordEvent(database, sessionId, "cost.recorded", {
      phase,
      costAmount,
      ...payload,
    });

    checkAndEnforceSpendCap(
      database,
      sessionId,
      budgetUsd,
      phase,
    );
  });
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

export async function recordModelCallCost(
  database: DatabaseSync,
  options: RecordModelCallCostOptions,
): Promise<{
  derivedCostUsd: number;
  stopped: boolean;
  cacheSavingsUsd: number;
}> {
  const {
    sessionId,
    modelId,
    phase = "implement",
    usage,
    budgetUsd = DEFAULT_BUDGET_USD,
    reportedCostUsd,
    cacheHit = (usage.cacheRead ?? 0) > 0,
  } = options;

  const registry =
    options.registry ?? await loadModelRegistry();

  const derivedCostUsd = costOf(modelId, usage, registry);

  const cachedTokens = usage.cacheRead ?? 0;

  const cacheSavingsUsd = calculateCacheSavings(
    modelId,
    cachedTokens,
    registry,
  );

  let stopped = false;

  inTransaction(database, () => {
    database.prepare(`
      UPDATE sessions
      SET cost_usd = cost_usd + ?,
          updated_at = ${NOW}
      WHERE id = ?
    `).run(derivedCostUsd, sessionId);

    recordEvent(database, sessionId, "cost.recorded", {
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
      ...(reportedCostUsd !== undefined
        ? { reportedCostUsd }
        : {}),
    });

    stopped = checkAndEnforceSpendCap(
      database,
      sessionId,
      budgetUsd,
      phase,
    );
  });

  return {
    derivedCostUsd,
    stopped,
    cacheSavingsUsd,
  };
}

// --------------------------------------------------
// Model routing
// --------------------------------------------------

export function selectModelForPhase(
  database: DatabaseSync,
  sessionId: string,
  phase: RouterPhase,
  budgetUsd: number = DEFAULT_BUDGET_USD,
  failedModels: string[] = [],
  preferences?: ModelPreferences,
): {
  modelId: string;
  remainingBudget: number;
  downgraded: boolean;
} {
  const session = database.prepare(`
    SELECT id, status, cost_usd
    FROM sessions
    WHERE id = ?
  `).get(sessionId) as Session | undefined;

  const spent = session?.cost_usd ?? 0;

  const remainingBudget = Math.max(
    0,
    Number((budgetUsd - spent).toFixed(7)),
  );

  const normalModel = choose(
    phase,
    undefined,
    budgetUsd,
    failedModels,
    preferences,
  );

  const selectedModel = choose(
    phase,
    undefined,
    remainingBudget,
    failedModels,
    preferences,
  );

  const downgraded = selectedModel !== normalModel;

  if (downgraded && session) {
    recordEvent(database, sessionId, "router.downgraded", {
      phase,
      fromModel: normalModel,
      toModel: selectedModel,
      remainingBudget,
      budgetUsd,
    });
  }

  return {
    modelId: selectedModel,
    remainingBudget,
    downgraded,
  };
}

function resolveTaskPreferences(
  taskModels: string,
  defaultPreferences?: ModelPreferences,
): ModelPreferences | undefined {
  const parsed = JSON.parse(taskModels || "{}");

  if (parsed?.modelPerPhase) {
    return parsed as ModelPreferences;
  }

  if (parsed?.implement?.primary) {
    return {
      modelPerPhase: {
        analyze: parsed.analyze ?? {
          primary: parsed.implement.primary,
          backups: [],
        },
        plan: parsed.plan ?? {
          primary: parsed.implement.primary,
          backups: [],
        },
        implement: parsed.implement,
        review: parsed.review ?? {
          primary: parsed.implement.primary,
          backups: [],
        },
      },
    } as ModelPreferences;
  }

  if (typeof parsed?.implement === "string") {
    const preference = {
      primary: parsed.implement,
      backups: [],
    };

    return {
      modelPerPhase: {
        analyze: preference,
        plan: preference,
        implement: preference,
        review: preference,
      },
    } as ModelPreferences;
  }

  const firstValue = Object.values(parsed ?? {})[0];

  if (firstValue) {
    const preference = {
      primary: String(firstValue),
      backups: [],
    };

    return {
      modelPerPhase: {
        analyze: preference,
        plan: preference,
        implement: preference,
        review: preference,
      },
    } as ModelPreferences;
  }

  return defaultPreferences;
}

// --------------------------------------------------
// Runner events
// --------------------------------------------------

function providerStateToDb(state: unknown): string | null {
  switch (state) {
    case "rate_limited":
      return "rate_limited";

    case "usage_limit":
    case "subscription_inactive":
      return "usage_limited";

    case "auth_expired":
      return "not_logged_in";

    case "down":
      return "outage";

    default:
      return null;
  }
}

async function consumeRunnerEvents(
  sessionId: string,
  stream: AsyncIterable<RunnerEvent>,
): Promise<void> {
  for await (const runnerEvent of stream) {
    if (runnerEvent.sessionId !== sessionId) {
      throw new Error(
        `Runner event session mismatch: ${runnerEvent.sessionId}`,
      );
    }

    const dbSeq = saveRunnerEvent(runnerEvent);

    console.log(
      "Runner event:",
      sessionId.slice(0, 8),
      runnerEvent.type,
      "DB seq:",
      dbSeq,
    );

    const payload = runnerEvent.payload as Record<string, unknown>;

    if (runnerEvent.type === "provider.status") {
      const state = providerStateToDb(payload.state);

      const session = db.prepare(`
        SELECT agent
        FROM sessions
        WHERE id = ?
      `).get(sessionId) as { agent: string } | undefined;

      if (state && session && isSupportedAgent(session.agent)) {
        db.prepare(`
          INSERT INTO provider_status (
            agent, state, reason, retry_at, checked_at
          )
          VALUES (?, ?, ?, ?, ${NOW})
          ON CONFLICT(agent) DO UPDATE SET
            state = excluded.state,
            reason = excluded.reason,
            retry_at = excluded.retry_at,
            checked_at = excluded.checked_at
        `).run(
          session.agent,
          state,
          typeof payload.message === "string"
            ? payload.message
            : null,
          typeof payload.retryAt === "string"
            ? payload.retryAt
            : null,
        );
      }
    }

    if (runnerEvent.type === "approval.requested") {
      const changed = transitionIfAllowed(
        sessionId,
        "awaiting_approval",
      );

      console.log(
        "Approval transition:",
        changed ? "SUCCESS" : "FAILED",
        sessionId,
      );
    }

    if (runnerEvent.type === "task.failed") {
      const reason =
        typeof payload.reason === "string"
          ? payload.reason
          : "Runner failed";

      transitionIfAllowed(sessionId, "failed", reason);
    }

    if (runnerEvent.type === "task.stopped") {
      transitionIfAllowed(sessionId, "stopped");
    }

    if (runnerEvent.type === "task.finished") {
      console.log(
        "Runner finished work; waiting for approval:",
        sessionId,
      );
    }
  }
}

// --------------------------------------------------
// Runner execution
// --------------------------------------------------

async function runSession(
  sessionId: string,
  resume = false,
): Promise<void> {
  if (activeRuns.has(sessionId)) {
    console.log("Session already running:", sessionId);
    return;
  }

  activeRuns.add(sessionId);

  try {
    const stream = resume
      ? runner.resume(sessionId)
      : runner.start(buildStartOptions(sessionId));

    await consumeRunnerEvents(sessionId, stream);
  } catch (error) {
    console.error("Runner failed:", sessionId, error);

    const reason =
      error instanceof Error
        ? error.message
        : String(error);

    transitionIfAllowed(sessionId, "failed", reason);
  } finally {
    activeRuns.delete(sessionId);
  }
}

// --------------------------------------------------
// Task claiming and model selection
// --------------------------------------------------

export function claimTasks(
  database: DatabaseSync,
  defaultPreferences?: ModelPreferences,
  budgetUsd: number = DEFAULT_BUDGET_USD,
): void {
  const tasks = database.prepare(`
    SELECT t.id, t.project_id, t.agent, t.models
    FROM tasks t
    WHERE NOT EXISTS (
      SELECT 1
      FROM sessions s
      WHERE s.task_id = t.id
    )
    ORDER BY t.created_at
  `).all() as Task[];

  for (const task of tasks) {
    try {
      let providerState: string;
      let providerReason: string | null = null;
      let retryAt: string | null = null;

      if (!isSupportedAgent(task.agent)) {
        providerState = "not_installed";
        providerReason = `Unsupported agent: ${task.agent}`;
      } else if (fakeMode) {
        providerState = "ok";
      } else {
        const activeLimit = getActiveProviderLimit(task.agent);

        if (activeLimit) {
          providerState = activeLimit.state;
          providerReason = activeLimit.reason;
          retryAt = activeLimit.retry_at;
        } else {
          const provider = checkProvider(task.agent);

          providerState = provider.state;
          providerReason = provider.reason;
          retryAt = provider.retry_at;
        }
      }

      let modelsByPhase: Record<string, string> = {};
      let selectedModel = "unspecified";

      try {
        const preferences = resolveTaskPreferences(
          task.models,
          defaultPreferences,
        );

        modelsByPhase = routeAllPhases(
          preferences,
          budgetUsd,
        );

        selectedModel =
          modelsByPhase.implement || "unspecified";
      } catch (error) {
        console.error(
          "Model preference parsing failed:",
          task.id,
          error,
        );
      }

      const claimedSessionId = inTransaction(
        database,
        (): string | null => {
          if (isSupportedAgent(task.agent) && !fakeMode) {
            database.prepare(`
              INSERT INTO provider_status (
                agent, state, reason, retry_at, checked_at
              )
              VALUES (?, ?, ?, ?, ${NOW})
              ON CONFLICT(agent) DO UPDATE SET
                state = excluded.state,
                reason = excluded.reason,
                retry_at = excluded.retry_at,
                checked_at = excluded.checked_at
            `).run(
              task.agent,
              providerState,
              providerReason,
              retryAt,
            );
          }

          const sessionId = randomUUID();

          const result = database.prepare(`
            INSERT OR IGNORE INTO sessions (
              id,
              task_id,
              project_id,
              agent,
              model,
              status,
              cost_usd
            )
            VALUES (?, ?, ?, ?, ?, 'queued', 0)
          `).run(
            sessionId,
            task.id,
            task.project_id,
            task.agent,
            selectedModel,
          );

          if (result.changes !== 1) {
            return null;
          }

          recordEvent(database, sessionId, "task.claimed", {
            taskId: task.id,
            model: selectedModel,
            modelsByPhase,
            phases: ROUTER_PHASES,
          });

          console.log(
            "Claimed task:",
            task.id.slice(0, 8),
            "with model:",
            selectedModel,
            "phases:",
            modelsByPhase,
          );

          if (providerState !== "ok") {
            const reason =
              providerReason ??
              `Provider unavailable: ${providerState}`;

            transitionSession(
              database,
              sessionId,
              "queued",
              "failed",
              reason,
            );

            recordEvent(
              database,
              sessionId,
              "provider.preflight_refused",
              {
                agent: task.agent,
                state: providerState,
                reason,
                retry_at: retryAt,
              },
            );

            return null;
          }

          recordEvent(
            database,
            sessionId,
            "provider.preflight_passed",
            {
              agent: task.agent,
              state: providerState,
            },
          );

          transitionSession(
            database,
            sessionId,
            "queued",
            "running",
          );

          return sessionId;
        },
      );

      if (claimedSessionId) {
        void runSession(claimedSessionId);
      }
    } catch (error) {
      console.error(
        "Failed to claim task:",
        task.id,
        error,
      );
    }
  }
}

// --------------------------------------------------
// Commands
// --------------------------------------------------

function saveCommandReceipt(
  commandId: string,
  outcome: "done" | "refused",
  reason: string | null,
): void {
  db.prepare(`
    INSERT OR IGNORE INTO command_receipts (
      command_id, outcome, reason
    )
    VALUES (?, ?, ?)
  `).run(commandId, outcome, reason);
}

export async function processCommands(
  database: DatabaseSync,
  budgetUsd: number = DEFAULT_BUDGET_USD,
): Promise<void> {
  const commands = database.prepare(`
    SELECT c.id, c.session_id, c.kind
    FROM commands c
    WHERE NOT EXISTS (
      SELECT 1
      FROM command_receipts r
      WHERE r.command_id = c.id
    )
    ORDER BY c.created_at
  `).all() as Command[];

  for (const command of commands) {
    let outcome: "done" | "refused" = "refused";
    let reason: string | null = null;

    try {
      if (!command.session_id) {
        reason = "Session not found or missing";
      } else {
        const session = database.prepare(`
          SELECT id, status, cost_usd
          FROM sessions
          WHERE id = ?
        `).get(command.session_id) as Session | undefined;

        if (!session) {
          reason = "Session not found";
        } else {
          switch (command.kind) {
            case "start": {
              if (!canTransition(session.status, "running")) {
                reason = `Cannot start from ${session.status}`;
                break;
              }

              if (session.cost_usd >= budgetUsd) {
                reason =
                  `budget $${budgetUsd.toFixed(2)} reached at implement`;
                break;
              }

              transitionSession(
                database,
                session.id,
                session.status,
                "running",
              );

              void runSession(session.id);
              outcome = "done";
              break;
            }

            case "stop": {
              if (session.status !== "running") {
                reason = `Cannot stop from ${session.status}`;
                break;
              }

              await runner.stop(session.id);

              transitionSession(
                database,
                session.id,
                "running",
                "stopped",
              );

              outcome = "done";
              break;
            }

            case "resume": {
              if (session.status !== "stopped") {
                reason = `Cannot resume from ${session.status}`;
                break;
              }

              if (session.cost_usd >= budgetUsd) {
                reason =
                  `budget $${budgetUsd.toFixed(2)} reached at implement`;
                break;
              }

              if (activeRuns.has(session.id)) {
                reason = "Runner is still active";
                break;
              }

              transitionSession(
                database,
                session.id,
                "stopped",
                "running",
              );

              void runSession(session.id, true);
              outcome = "done";
              break;
            }

            case "approve": {
              if (!canTransition(session.status, "approved")) {
                reason = `Cannot approve from ${session.status}`;
                break;
              }

              const result = await runner.approve(
                session.id,
                "",
              );

              database.prepare(`
                UPDATE sessions
                SET branch = ?,
                    updated_at = ${NOW}
                WHERE id = ?
              `).run(result.branch, session.id);

              transitionSession(
                database,
                session.id,
                session.status,
                "approved",
              );

              outcome = "done";
              break;
            }

            case "reject": {
              if (!canTransition(session.status, "rejected")) {
                reason = `Cannot reject from ${session.status}`;
                break;
              }

              await runner.reject(session.id);

              transitionSession(
                database,
                session.id,
                session.status,
                "rejected",
              );

              outcome = "done";
              break;
            }

            default:
              reason = `Unsupported command: ${command.kind}`;
          }
        }
      }
    } catch (error) {
      reason =
        error instanceof Error
          ? error.message
          : String(error);

      console.error(
        "Command failed:",
        command.kind,
        error,
      );
    }

    saveCommandReceipt(command.id, outcome, reason);

    console.log(
      "Command:",
      command.kind,
      outcome,
      reason ?? "",
    );
  }
}

// --------------------------------------------------
// Recovery
// --------------------------------------------------

function closeFinishedCommands(
  sessionId: string,
  kind: "approve" | "reject",
): void {
  db.prepare(`
    INSERT OR IGNORE INTO command_receipts (
      command_id, outcome, reason
    )
    SELECT c.id, 'done', 'Finished before the daemon restarted'
    FROM commands c
    WHERE c.session_id = ?
      AND c.kind = ?
      AND NOT EXISTS (
        SELECT 1
        FROM command_receipts r
        WHERE r.command_id = c.id
      )
  `).run(sessionId, kind);
}

function applyRecovery(
  session: Session,
  action: RecoveryAction,
): void {
  if (action.kind === "unchanged") return;

  if (action.kind === "warn") {
    console.warn("Recovery:", session.id, action.message);
    return;
  }

  inTransaction(db, () => {
    transition(
      session.id,
      session.status,
      action.to,
      action.reason,
    );

    if (
      action.to === "approved" ||
      action.to === "rejected"
    ) {
      closeFinishedCommands(
        session.id,
        action.to === "approved" ? "approve" : "reject",
      );
    }
  });

  console.log(
    "Recovered session:",
    session.id,
    `${session.status} -> ${action.to}`,
  );
}

export async function recoverSessions(
  database: DatabaseSync = db,
): Promise<void> {
  if (realRunner) {
    const report = await realRunner.recover({
      keep: () => true,
    });

    for (const problem of report.cleanupErrors) {
      console.error(
        "Runner could not clean up:",
        problem.sessionId,
        problem.reason,
      );
    }
  }

  const sessions = database.prepare(`
    SELECT id, status, cost_usd
    FROM sessions
    WHERE status IN (
      'running',
      'stopped',
      'awaiting_approval'
    )
  `).all() as Session[];

  for (const session of sessions) {
    if (!realRunner && session.status !== "running") {
      continue;
    }

    applyRecovery(
      session,
      decideRecovery(
        session.status,
        realRunner?.status(session.id),
      ),
    );
  }
}

// --------------------------------------------------
// Main watcher loop
// --------------------------------------------------

export async function runWatcherLoop(
  database: DatabaseSync = db,
  defaultPreferences?: ModelPreferences,
  budgetUsd: number = DEFAULT_BUDGET_USD,
  intervalMs: number = 500,
): Promise<void> {
  console.log("CodeHands watcher starting...");

  await recoverSessions(database);

  console.log(
    `Watching SQLite database every ${intervalMs}ms`,
  );

  while (true) {
    try {
      claimTasks(database, defaultPreferences, budgetUsd);
      await processCommands(database, budgetUsd);
    } catch (error) {
      console.error("Watcher error:", error);
    }

    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, intervalMs);
    });
  }
}

async function main(): Promise<void> {
  console.log("CodeHands watcher starting...");

  console.log(
    "Runner mode:",
    fakeMode ? "FAKE" : "REAL",
  );

  if (!acquireDaemonLock()) {
    console.error(
      `Another daemon is already running for ${dbPath()}. Exiting.`,
    );

    process.exitCode = 1;
    return;
  }

  try {
    await recoverSessions(db);

    await runWatcherLoop(
      db,
      undefined,
      DEFAULT_BUDGET_USD,
      500,
    );
  } finally {
    db.close();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(
    resolve(process.argv[1]),
  ).href;

if (isEntrypoint) {
  await main();
}
