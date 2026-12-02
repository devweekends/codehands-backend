import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  packPrompt,
  formatToolForAnthropic,
  formatToolForOpenAI,
  formatToolForGemini,
  resolveModelCapabilities,
  buildPhaseSystemPrompt,
  DEFAULT_CODING_TOOLS,
} from "../src/models/packager.js";
import type { ModelRegistry } from "../src/models/model.types.js";

const testRegistry: ModelRegistry = {
  models: [
    {
      id: "claude-haiku-4-5",
      provider: "anthropic",
      pricing: { inputPerMillion: 1.0, outputPerMillion: 5.0 },
      contextSize: 200000,
      capabilities: ["coding", "tool_format:anthropic"],
      pricingSource: "https://example.com",
      pricingVerifiedAt: "2026-11-08",
    },
    {
      id: "claude-sonnet-5-5",
      provider: "anthropic",
      pricing: { inputPerMillion: 3.0, outputPerMillion: 15.0 },
      contextSize: 200000,
      capabilities: ["coding", "analysis", "tool_format:anthropic"],
      pricingSource: "https://example.com",
      pricingVerifiedAt: "2026-11-08",
    },
    {
      id: "claude-opus-5-5",
      provider: "anthropic",
      pricing: { inputPerMillion: 4.0, outputPerMillion: 20.0 },
      contextSize: 1000000,
      capabilities: ["coding", "reasoning", "tool_format:anthropic"],
      pricingSource: "https://example.com",
      pricingVerifiedAt: "2026-11-08",
    },
    {
      id: "gpt-4o-mini",
      provider: "openai",
      pricing: { inputPerMillion: 0.15, outputPerMillion: 0.6 },
      contextSize: 128000,
      capabilities: ["coding", "json_mode", "tool_format:openai"],
      pricingSource: "https://example.com",
      pricingVerifiedAt: "2026-11-08",
    },
    {
      id: "gemini-1.5-flash",
      provider: "gemini",
      pricing: { inputPerMillion: 0.075, outputPerMillion: 0.3 },
      contextSize: 1000000,
      capabilities: ["coding", "tool_format:gemini"],
      pricingSource: "https://example.com",
      pricingVerifiedAt: "2026-11-08",
    },
  ],
};

describe("Step 1 (Mon): Prompt packager – per-model system prompt & tool schema format", () => {
  it("packages analyze prompt on a cheap model (claude-haiku-4-5)", () => {
    const packed = packPrompt({
      phase: "analyze",
      modelId: "claude-haiku-4-5",
      userPrompt: "Find the root cause of the date parsing bug",
      repoContext: {
        language: "TypeScript",
        testCommand: "pnpm test",
        files: ["src/date.ts", "test/date.test.ts"],
      },
      registry: testRegistry,
    });

    assert.equal(packed.phase, "analyze");
    assert.equal(packed.modelId, "claude-haiku-4-5");
    assert.equal(packed.provider, "anthropic");
    assert.equal(packed.toolFormat, "anthropic");
    assert.match(packed.system, /CodeHands Analysis Agent/);
    assert.match(packed.system, /DO NOT apply patches/);
    assert.match(packed.system, /<instructions>/);
    assert.ok(packed.tools.length >= 4);

    // Verify Anthropic tool shape: { name, description, input_schema }
    const applyPatchTool = (packed.tools as any[]).find((t) => t.name === "apply_patch");
    assert.ok(applyPatchTool);
    assert.ok(applyPatchTool.input_schema);
    assert.equal(typeof applyPatchTool.input_schema, "object");
    assert.equal(applyPatchTool.parameters, undefined); // Anthropic does not use top-level parameters
    assert.ok(packed.stablePrefix.length > 50);
  });

  it("packages plan prompt on a strong model (claude-opus-5-5)", () => {
    const packed = packPrompt({
      phase: "plan",
      modelId: "claude-opus-5-5",
      userPrompt: "Plan architectural refactor for task queue",
      repoContext: {
        language: "TypeScript",
        conventions: "Clean Architecture, immutable events",
      },
      registry: testRegistry,
    });

    assert.equal(packed.phase, "plan");
    assert.equal(packed.modelId, "claude-opus-5-5");
    assert.equal(packed.provider, "anthropic");
    assert.match(packed.system, /CodeHands Planning Agent/);
    assert.match(packed.system, /design an implementation plan/);
    assert.match(packed.system, /Clean Architecture/);
    assert.equal(packed.messages.length, 1);
    assert.equal(packed.messages[0].content, "Plan architectural refactor for task queue");
  });

  it("packages implement prompt on a mid model (claude-sonnet-5-5)", () => {
    const packed = packPrompt({
      phase: "implement",
      modelId: "claude-sonnet-5-5",
      userPrompt: "Fix date leap year calculation",
      registry: testRegistry,
    });

    assert.equal(packed.phase, "implement");
    assert.equal(packed.modelId, "claude-sonnet-5-5");
    assert.match(packed.system, /CodeHands Implementation Agent/);
    assert.match(packed.system, /apply_patch/);
    assert.equal(packed.toolFormat, "anthropic");
  });

  it("formats tools properly across Anthropic, OpenAI, and Gemini formats", () => {
    const sampleTool = DEFAULT_CODING_TOOLS[0]; // list_dir

    const anthropicFormat = formatToolForAnthropic(sampleTool);
    assert.equal(anthropicFormat.name, "list_dir");
    assert.ok(anthropicFormat.input_schema);
    assert.equal((anthropicFormat as any).parameters, undefined);

    const openaiFormat = formatToolForOpenAI(sampleTool);
    assert.equal(openaiFormat.type, "function");
    assert.equal(openaiFormat.function.name, "list_dir");
    assert.ok(openaiFormat.function.parameters);

    const geminiFormat = formatToolForGemini(sampleTool);
    assert.equal(geminiFormat.name, "list_dir");
    assert.ok(geminiFormat.parameters);
    assert.equal((geminiFormat as any).input_schema, undefined);
  });

  it("handles OpenAI models with Markdown system prompt and JSON mode", () => {
    const packed = packPrompt({
      phase: "implement",
      modelId: "gpt-4o-mini",
      userPrompt: "Implement sorting helper",
      registry: testRegistry,
    });

    assert.equal(packed.provider, "openai");
    assert.equal(packed.toolFormat, "openai");
    assert.equal(packed.jsonMode, true);
    assert.match(packed.system, /# System Instructions/);

    const tool = (packed.tools as any[])[0];
    assert.equal(tool.type, "function");
    assert.ok(tool.function.parameters);
  });
});
