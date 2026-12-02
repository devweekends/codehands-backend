import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  choose,
  routeAllPhases,
  pickModel,
  loadRouterConfig,
  getTierModels,
  ROUTER_PHASES,
  DEFAULT_ROUTER_CONFIG,
} from "../src/models/model-router.js";
import type { ModelPreferences } from "../src/models/model-preferences.types.js";

describe("Step 3 (Wed): Per-phase static routing across all 5 phases", () => {
  it("verifies router.yaml configuration loads all 5 phases and tiers", () => {
    const config = loadRouterConfig();

    assert.ok(getTierModels(config, "strong").length > 0);
    assert.ok(getTierModels(config, "mid").length > 0);
    assert.ok(getTierModels(config, "cheap").length > 0);

    for (const phase of ROUTER_PHASES) {
      assert.ok(config.phases[phase], `Phase ${phase} must exist in router configuration`);
      assert.ok(config.phases[phase].primary);
      assert.ok(Array.isArray(config.phases[phase].backups));
    }
  });

  it("routes plan phase to strong tier, implement to mid tier, analyze/test/review to cheap tier", () => {
    // No failed models, standard budget
    const planModel = choose("plan", "bugfix", 0.5);
    const implementModel = choose("implement", "bugfix", 0.5);
    const analyzeModel = choose("analyze", "bugfix", 0.5);
    const testModel = choose("test", "bugfix", 0.5);
    const reviewModel = choose("review", "bugfix", 0.5);

    // Verify tier assignments
    assert.equal(planModel, "claude-sonnet-5-5", "Plan uses strong tier primary model");
    assert.equal(implementModel, "claude-opus-5-5", "Implement uses mid/strong primary model");
    assert.equal(analyzeModel, "claude-haiku-4-5", "Analyze uses cheap tier primary model");
    assert.equal(testModel, "claude-haiku-4-5", "Test uses cheap tier primary model");
    assert.equal(reviewModel, "claude-haiku-4-5", "Review uses cheap tier primary model");
  });

  it("handles fallback to backups when primary model fails", () => {
    // If claude-sonnet-5-5 has failed for plan, it falls back to claude-haiku-4-5
    const fallbackPlan = choose("plan", "feature", 0.5, ["claude-sonnet-5-5"]);
    assert.equal(fallbackPlan, "claude-haiku-4-5");

    // If claude-opus-5-5 has failed for implement, it falls back to claude-sonnet-5-5
    const fallbackImplement = choose("implement", "feature", 0.5, ["claude-opus-5-5"]);
    assert.equal(fallbackImplement, "claude-sonnet-5-5");
  });

  it("downgrades tier when remaining budget is below threshold ($0.15)", () => {
    // With budget $0.05 (below $0.15 threshold):
    // Plan phase (normally strong) downgrades to mid tier models
    const lowBudgetPlan = choose("plan", "feature", 0.05);
    assert.ok(
      DEFAULT_ROUTER_CONFIG.tiers.mid.includes(lowBudgetPlan) ||
      DEFAULT_ROUTER_CONFIG.tiers.cheap.includes(lowBudgetPlan),
      `Expected downgraded model for low budget, got ${lowBudgetPlan}`,
    );

    // Implement phase (normally mid) downgrades to cheap tier
    const lowBudgetImplement = choose("implement", "feature", 0.05);
    assert.ok(
      DEFAULT_ROUTER_CONFIG.tiers.cheap.includes(lowBudgetImplement) ||
      lowBudgetImplement === "claude-haiku-4-5",
      `Expected cheap tier for low budget implement, got ${lowBudgetImplement}`,
    );
  });

  it("routeAllPhases returns a complete 5-phase mapping", () => {
    const allPhases = routeAllPhases(undefined, 0.5);

    assert.equal(Object.keys(allPhases).length, 5);
    assert.equal(allPhases.analyze, "claude-haiku-4-5");
    assert.equal(allPhases.plan, "claude-sonnet-5-5");
    assert.equal(allPhases.implement, "claude-opus-5-5");
    assert.equal(allPhases.test, "claude-haiku-4-5");
    assert.equal(allPhases.review, "claude-haiku-4-5");

    // Confirm three distinct model IDs across the 5 phases
    const uniqueModels = new Set(Object.values(allPhases));
    assert.equal(uniqueModels.size, 3, "All 5 phases span across 3 distinct models");
  });

  it("preserves custom user preferences over default static routing", () => {
    const userPrefs: ModelPreferences = {
      modelPerPhase: {
        analyze: { primary: "custom-analyzer", backups: [] },
        plan: { primary: "custom-planner", backups: [] },
        implement: { primary: "custom-coder", backups: [] },
        review: { primary: "custom-reviewer", backups: [] },
      },
    };

    const model = choose("plan", undefined, 0.5, [], userPrefs);
    assert.equal(model, "custom-planner");

    // pickModel also respects custom preferences
    const picked = pickModel("implement", [], userPrefs);
    assert.equal(picked, "custom-coder");
  });
});
