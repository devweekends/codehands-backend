import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { packPrompt } from "../src/models/packager.js";
import {
  hashStablePrefix,
  applyPromptCacheControl,
  calculateCacheSavings,
  PromptCacheManager,
} from "../src/models/cache.js";
import type { ModelRegistry } from "../src/models/model.types.js";

const testRegistry: ModelRegistry = {
  models: [
    {
      id: "claude-sonnet-5-5",
      provider: "anthropic",
      pricing: {
        inputPerMillion: 3.0,
        outputPerMillion: 15.0,
        cacheReadPerMillion: 0.3, // 90% discount on cache read!
      },
      contextSize: 200000,
      capabilities: ["coding", "analysis", "tool_format:anthropic"],
      pricingSource: "https://example.com",
      pricingVerifiedAt: "2026-11-08",
    },
    {
      id: "claude-haiku-4-5",
      provider: "anthropic",
      pricing: {
        inputPerMillion: 1.0,
        outputPerMillion: 5.0,
        cacheReadPerMillion: 0.1,
      },
      contextSize: 200000,
      capabilities: ["coding", "tool_format:anthropic"],
      pricingSource: "https://example.com",
      pricingVerifiedAt: "2026-11-08",
    },
  ],
};

describe("Step 2 (Tue): Prompt caching – stable-prefix, cache hit rate, token savings", () => {
  it("generates deterministic hashes for identical stable prefixes", () => {
    const hash1 = hashStablePrefix("System: Instructions\nTools: list_dir", "claude-sonnet-5-5");
    const hash2 = hashStablePrefix("System: Instructions\nTools: list_dir", "claude-sonnet-5-5");
    const diffHash = hashStablePrefix("System: Different\nTools: list_dir", "claude-sonnet-5-5");

    assert.equal(hash1, hash2);
    assert.notEqual(hash1, diffHash);
    assert.equal(hash1.length, 64); // SHA-256 hex
  });

  it("applies Anthropic ephemeral cache_control to system blocks", () => {
    const packed = packPrompt({
      phase: "analyze",
      modelId: "claude-sonnet-5-5",
      userPrompt: "Find memory leak",
      registry: testRegistry,
    });

    const cachedPrompt = applyPromptCacheControl(packed);

    assert.equal(cachedPrompt.cacheControl.type, "ephemeral");
    assert.equal(cachedPrompt.cacheControl.target, "system");
    assert.ok(cachedPrompt.systemBlocks.length > 0);
    assert.deepEqual(cachedPrompt.systemBlocks[0].cache_control, { type: "ephemeral" });
  });

  it("calculates exact USD savings for cached tokens using registry prices", () => {
    // 100,000 cached tokens on claude-sonnet-5-5
    // input is $3.00/M, cache read is $0.30/M -> savings of $2.70/M
    // For 100,000 tokens: (100,000 * 2.70) / 1,000,000 = $0.27
    const savings = calculateCacheSavings("claude-sonnet-5-5", 100_000, testRegistry);
    assert.equal(savings, 0.27);
  });

  it("spike test: running analyze phase twice on the same repo yields a cache hit on the second run", () => {
    const manager = new PromptCacheManager();

    const repoContext = {
      language: "TypeScript",
      packageManager: "pnpm",
      files: ["src/index.ts", "src/auth.ts", "package.json"],
    };

    const packed1 = packPrompt({
      phase: "analyze",
      modelId: "claude-sonnet-5-5",
      userPrompt: "Analyze the authentication flow",
      repoContext,
      registry: testRegistry,
    });

    // Run 1: Cache Miss
    const response1 = manager.processPrompt(
      packed1,
      1500, // input tokens
      200,  // output tokens
      testRegistry,
    );

    assert.equal(response1.cacheHit, false, "Run 1 must be a cache miss");
    assert.equal(response1.cachedTokens, 0);
    assert.equal(response1.tokensSaved, 0);
    assert.ok(response1.costUsd > 0);

    // Run 2: Exact same repoContext and phase -> Cache Hit
    const packed2 = packPrompt({
      phase: "analyze",
      modelId: "claude-sonnet-5-5",
      userPrompt: "Analyze the authentication flow again",
      repoContext,
      registry: testRegistry,
    });

    const response2 = manager.processPrompt(
      packed2,
      1500, // input tokens
      200,  // output tokens
      testRegistry,
    );

    assert.equal(response2.cacheHit, true, "Run 2 must be a cache hit");
    assert.ok(response2.cachedTokens > 0, "Cached tokens must be > 0 on hit");
    assert.equal(response2.tokensSaved, response2.cachedTokens);
    assert.ok(response2.costSavingsUsd > 0, "Cost savings must be positive");

    // Cost of call 2 should be noticeably lower than call 1 because cached tokens are discounted!
    assert.ok(
      response2.costUsd < response1.costUsd,
      `Expected call 2 cost (${response2.costUsd}) to be less than call 1 (${response1.costUsd})`,
    );

    // Verify cumulative stats
    const stats = manager.getStats();
    assert.equal(stats.totalRequests, 2);
    assert.equal(stats.cacheHits, 1);
    assert.equal(stats.cacheMisses, 1);
    assert.equal(stats.hitRate, 0.5);
    assert.ok(stats.cachedTokensTotal > 0);
    assert.ok(stats.tokensSavedTotal > 0);
    assert.ok(stats.costSavingsUsdTotal > 0);
  });
});
