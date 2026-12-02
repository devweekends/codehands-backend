import { createHash } from "node:crypto";
import type { PackedPrompt } from "./packager.js";
import type { ModelRegistry } from "./model.types.js";
import { costOf, type TokenUsage } from "./cost-ledger.js";

export interface CacheEntry {
  key: string;
  modelId: string;
  phase: string;
  prefixTokens: number;
  cachedAt: string;
  hitCount: number;
}

export interface CacheStats {
  totalRequests: number;
  cacheHits: number;
  cacheMisses: number;
  cachedTokensTotal: number;
  tokensSavedTotal: number;
  costSavingsUsdTotal: number;
  hitRate: number;
}

export interface ModelResponse {
  text: string;
  modelId: string;
  phase: string;
  usage: TokenUsage;
  costUsd: number;
  cacheHit: boolean;
  cachedTokens: number;
  tokensSaved: number;
  costSavingsUsd: number;
  latencyMs: number;
}

export interface PromptCacheOptions {
  ttlMs?: number;
}

/**
 * Generates an SHA-256 fingerprint for a stable prompt prefix and model
 */
export function hashStablePrefix(stablePrefix: string, modelId: string): string {
  return createHash("sha256").update(`${modelId}:${stablePrefix}`).digest("hex");
}

/**
 * Conservative token count estimator for English text & code (~4 chars per token)
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Injects provider-appropriate cache control markers into a PackedPrompt
 */
export function applyPromptCacheControl(packed: PackedPrompt): PackedPrompt & {
  cacheControl: { type: "ephemeral"; target: "system" | "prefix" };
  systemBlocks: Array<{ type: "text"; text: string; cache_control?: { type: "ephemeral" } }>;
} {
  const isAnthropic = packed.toolFormat === "anthropic" || packed.provider === "anthropic";

  const systemBlocks: Array<{
    type: "text";
    text: string;
    cache_control?: { type: "ephemeral" };
  }> = [
    {
      type: "text",
      text: packed.system,
      ...(isAnthropic ? { cache_control: { type: "ephemeral" as const } } : {}),
    },
  ];

  return {
    ...packed,
    cacheControl: {
      type: "ephemeral",
      target: isAnthropic ? "system" : "prefix",
    },
    systemBlocks,
  };
}

/**
 * Calculates USD cost savings when cached tokens are read instead of billed as full input tokens
 */
export function calculateCacheSavings(
  modelId: string,
  cachedTokens: number,
  registry?: ModelRegistry,
): number {
  if (cachedTokens <= 0) return 0;

  const modelDef = registry?.models?.find((m) => m.id === modelId);
  const inputPerM = modelDef?.pricing?.inputPerMillion ?? 3.0; // default $3/M
  // Anthropic prompt caching discount is 90% (cache read is 10% of base input)
  const cacheReadPerM = modelDef?.pricing?.cacheReadPerMillion ?? inputPerM * 0.1;

  const savingsPerMillion = Math.max(0, inputPerM - cacheReadPerM);
  const totalSavings = (cachedTokens * savingsPerMillion) / 1e6;

  return Number(totalSavings.toFixed(7));
}

/**
 * Prompt Cache Manager:
 * Maintains in-memory cache entries for prompt prefixes,
 * identifies cache hits, and tracks cumulative token and financial savings.
 */
export class PromptCacheManager {
  private cache = new Map<string, CacheEntry>();
  private totalRequests = 0;
  private cacheHits = 0;
  private cacheMisses = 0;
  private cachedTokensTotal = 0;
  private tokensSavedTotal = 0;
  private costSavingsUsdTotal = 0;

  constructor(private options: PromptCacheOptions = {}) {}

  /**
   * Evaluates a packed prompt against the cache layer and computes execution metadata
   */
  processPrompt(
    packed: PackedPrompt,
    actualInputTokens: number,
    actualOutputTokens: number,
    registry?: ModelRegistry,
    simulatedLatencyMs: number = 250,
    simulatedText: string = "Processed output",
  ): ModelResponse {
    this.totalRequests++;

    const key = hashStablePrefix(packed.stablePrefix, packed.modelId);
    const existing = this.cache.get(key);

    const prefixTokens = estimateTokens(packed.stablePrefix);
    let cacheHit = false;
    let cachedTokens = 0;
    let tokensSaved = 0;
    let costSavingsUsd = 0;

    let effectiveInput = actualInputTokens;
    let cacheReadTokens = 0;

    if (existing) {
      // CACHE HIT
      cacheHit = true;
      existing.hitCount++;
      this.cacheHits++;

      cachedTokens = existing.prefixTokens;
      tokensSaved = cachedTokens;
      this.cachedTokensTotal += cachedTokens;
      this.tokensSavedTotal += tokensSaved;

      costSavingsUsd = calculateCacheSavings(packed.modelId, cachedTokens, registry);
      this.costSavingsUsdTotal += costSavingsUsd;

      cacheReadTokens = cachedTokens;
      effectiveInput = Math.max(0, actualInputTokens - cachedTokens);
    } else {
      // CACHE MISS: Store in cache
      this.cacheMisses++;
      this.cache.set(key, {
        key,
        modelId: packed.modelId,
        phase: packed.phase,
        prefixTokens,
        cachedAt: new Date().toISOString(),
        hitCount: 0,
      });
    }

    const usage: TokenUsage = {
      input: effectiveInput,
      outputTokens: actualOutputTokens,
      cacheRead: cacheReadTokens,
    };

    let costUsd = 0;
    if (registry) {
      try {
        costUsd = costOf(packed.modelId, usage, registry);
      } catch {
        // Fallback calculation if model not in registry
        costUsd = Number(((effectiveInput * 3.0 + actualOutputTokens * 15.0) / 1e6).toFixed(7));
      }
    }

    return {
      text: simulatedText,
      modelId: packed.modelId,
      phase: packed.phase,
      usage,
      costUsd,
      cacheHit,
      cachedTokens,
      tokensSaved,
      costSavingsUsd,
      latencyMs: cacheHit ? Math.round(simulatedLatencyMs * 0.6) : simulatedLatencyMs,
    };
  }

  /**
   * Returns cumulative cache performance statistics
   */
  getStats(): CacheStats {
    const hitRate =
      this.totalRequests > 0
        ? Number((this.cacheHits / this.totalRequests).toFixed(4))
        : 0;

    return {
      totalRequests: this.totalRequests,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      cachedTokensTotal: this.cachedTokensTotal,
      tokensSavedTotal: this.tokensSavedTotal,
      costSavingsUsdTotal: Number(this.costSavingsUsdTotal.toFixed(7)),
      hitRate,
    };
  }

  /**
   * Clear cache entries and reset metrics
   */
  reset(): void {
    this.cache.clear();
    this.totalRequests = 0;
    this.cacheHits = 0;
    this.cacheMisses = 0;
    this.cachedTokensTotal = 0;
    this.tokensSavedTotal = 0;
    this.costSavingsUsdTotal = 0;
  }
}
