import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import YAML from "yaml";
import type {
  ModelPhase,
  ModelPreferences,
} from "./model-preferences.types.js";

export const ROUTER_PHASES = [
  "analyze",
  "plan",
  "implement",
  "test",
  "review",
] as const;

export type RouterPhase = (typeof ROUTER_PHASES)[number];

export type ModelTier = "strong" | "mid" | "cheap";

export interface PhaseRouteConfig {
  tier: ModelTier;
  primary: string;
  backups: string[];
}

export type TierDefinition = string[] | { models: string[] };

export interface RouterConfig {
  version: string;
  tiers: Record<ModelTier, TierDefinition>;
  phases: Record<RouterPhase, PhaseRouteConfig>;
  budget_fallbacks?: {
    low_budget_threshold_usd: number;
    downgrades: Record<ModelTier, ModelTier>;
  };
}

export const DEFAULT_ROUTER_CONFIG: RouterConfig = {
  version: "1.0.0",
  tiers: {
    strong: ["claude-opus-5-5", "claude-sonnet-5-5"],
    mid: ["claude-sonnet-5-5", "claude-haiku-4-5"],
    cheap: ["claude-haiku-4-5"],
  },
  phases: {
    analyze: {
      tier: "cheap",
      primary: "claude-haiku-4-5",
      backups: [],
    },
    plan: {
      tier: "strong",
      primary: "claude-sonnet-5-5",
      backups: ["claude-haiku-4-5"],
    },
    implement: {
      tier: "mid",
      primary: "claude-opus-5-5",
      backups: ["claude-sonnet-5-5", "claude-haiku-4-5"],
    },
    test: {
      tier: "cheap",
      primary: "claude-haiku-4-5",
      backups: [],
    },
    review: {
      tier: "cheap",
      primary: "claude-haiku-4-5",
      backups: ["claude-sonnet-5-5"],
    },
  },
  budget_fallbacks: {
    low_budget_threshold_usd: 0.15,
    downgrades: {
      strong: "mid",
      mid: "cheap",
      cheap: "cheap",
    },
  },
};

let cachedRouterConfig: RouterConfig | null = null;

export function getTierModels(config: RouterConfig, tier: ModelTier): string[] {
  const t = config.tiers?.[tier];
  if (Array.isArray(t)) return t;
  if (t && typeof t === "object" && Array.isArray((t as any).models)) return (t as any).models;
  return [];
}

/**
 * Loads router.yaml from disk or returns default configuration
 */
export function loadRouterConfig(filePath?: string): RouterConfig {
  if (cachedRouterConfig && !filePath) {
    return cachedRouterConfig;
  }

  try {
    let targetPath = filePath;
    if (!targetPath) {
      const currentDir = dirname(fileURLToPath(import.meta.url));
      targetPath = join(currentDir, "./router.yaml");
    }

    const content = readFileSync(targetPath, "utf8");
    const parsed = YAML.parse(content) as RouterConfig;
    if (parsed && parsed.phases && parsed.tiers) {
      if (!filePath) cachedRouterConfig = parsed;
      return parsed;
    }
  } catch {
    // If file cannot be read, fall back to programmatic defaults
  }

  return DEFAULT_ROUTER_CONFIG;
}

/**
 * Preserves the original pickModel signature for backward compatibility,
 * while expanding support to all 5 execution phases.
 */
export function pickModel(
  phase: ModelPhase | RouterPhase,
  failedModels: string[] = [],
  preferences?: ModelPreferences | Record<string, unknown>,
): string {
  // If task or preferences define an explicit preference for this phase
  const prefObj = preferences as any;
  const phasePref =
    prefObj?.modelPerPhase?.[phase] ||
    prefObj?.[phase];

  const failedModelIds = new Set(failedModels);

  if (phasePref) {
    const candidates = [phasePref.primary, ...(phasePref.backups || [])].filter(Boolean);
    const selected = candidates.find((m) => !failedModelIds.has(m));
    if (selected) return selected;

    throw new Error(
      `All candidate models for phase "${phase}" have failed: ${candidates.join(", ")}`,
    );
  }

  // Fallback to static router mapping
  const config = loadRouterConfig();
  const phaseCfg = config.phases[phase as RouterPhase];

  if (!phaseCfg) {
    throw new Error(`No preferences configured for phase: ${phase}`);
  }

  const candidates = [phaseCfg.primary, ...(phaseCfg.backups || [])];
  const selected = candidates.find((m) => !failedModelIds.has(m));

  if (!selected) {
    throw new Error(
      `All candidate models for phase "${phase}" have failed: ${candidates.join(", ")}`,
    );
  }

  return selected;
}

/**
 * choose(phase, taskClass, budget, history, preferences, routerConfig)
 *
 * Implements two-tier static routing across all 5 phases:
 * - strong tier -> plan
 * - mid tier -> implement
 * - cheap tier -> analyze, test, review
 *
 * Automatically handles budget degradation and backup fallbacks.
 */
export function choose(
  phase: RouterPhase | ModelPhase | string,
  taskClass?: string,
  budget?: number,
  history: string[] = [],
  preferences?: ModelPreferences,
  routerConfig: RouterConfig = loadRouterConfig(),
): string {
  const normPhase = phase as RouterPhase;
  const failedModelIds = new Set(history);

  // 1. Check if user provided an explicit preference for this phase
  const userPhasePref = preferences?.modelPerPhase?.[normPhase as ModelPhase];
  if (userPhasePref) {
    const userCandidates = [userPhasePref.primary, ...(userPhasePref.backups || [])];
    const userSelected = userCandidates.find((m) => !failedModelIds.has(m));
    if (userSelected) return userSelected;
  }

  // 2. Check static router configuration
  const phaseConfig = routerConfig.phases[normPhase];
  if (!phaseConfig) {
    throw new Error(`Unknown phase requested for routing: ${phase}`);
  }

  let effectiveTier = phaseConfig.tier;

  // 3. Budget-aware tier downgrade:
  // If budget is low, downgrade tier to prevent session exhaustion
  const fallbackRules = routerConfig.budget_fallbacks;
  if (
    budget !== undefined &&
    fallbackRules &&
    budget < fallbackRules.low_budget_threshold_usd
  ) {
    effectiveTier = fallbackRules.downgrades[effectiveTier] || effectiveTier;
  }

  // 4. Assemble candidate models in order:
  // If downgraded due to budget, prioritize lower-tier candidate models first
  const tierModels = getTierModels(routerConfig, effectiveTier);
  const isDowngraded = effectiveTier !== phaseConfig.tier;
  const candidateList = isDowngraded
    ? [...tierModels, ...phaseConfig.backups, phaseConfig.primary]
    : [phaseConfig.primary, ...phaseConfig.backups, ...tierModels];

  // Deduplicate candidates preserving order
  const candidates = Array.from(new Set(candidateList));

  // 5. Select first candidate not present in failed history
  const selectedModel = candidates.find((m) => !failedModelIds.has(m));

  if (!selectedModel) {
    // If all models in the target tier have failed, attempt fallback to cheap tier
    const cheapModels = getTierModels(routerConfig, "cheap");
    const cheapFallback = cheapModels.find((m) => !failedModelIds.has(m));
    if (cheapFallback) return cheapFallback;

    throw new Error(
      `All routing candidates for phase "${phase}" have failed: ${candidates.join(", ")}`,
    );
  }

  return selectedModel;
}

/**
 * Routes all 5 phases at once, returning a full mapping of { analyze, plan, implement, test, review }
 */
export function routeAllPhases(
  preferences?: ModelPreferences,
  budget?: number,
  failedModelsByPhase: Partial<Record<RouterPhase, string[]>> = {},
  routerConfig: RouterConfig = loadRouterConfig(),
): Record<RouterPhase, string> {
  const result = {} as Record<RouterPhase, string>;

  for (const phase of ROUTER_PHASES) {
    result[phase] = choose(
      phase,
      undefined,
      budget,
      failedModelsByPhase[phase] || [],
      preferences,
      routerConfig,
    );
  }

  return result;
}
