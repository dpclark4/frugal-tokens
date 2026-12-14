import { test } from "vitest";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import type { TokenUsage } from "../shared/sessionSchemas.ts";
import {
  type ModelRateCard,
  modelRateCard,
  pricedModelIDs,
} from "../shared/modelPricing.ts";
import { canonicalModelId } from "../shared/modelNames.ts";
import { computeModelCallCost, estimateModelCacheMissCost } from "./pricing.ts";

const timestamp = Date.parse("2026-07-15T00:00:00Z");

function tokens(values: Partial<TokenUsage>): TokenUsage {
  return {
    uncachedInput: 0,
    cacheRead: 0,
    freshPrompt: 0,
    output: 0,
    reasoning: 0,
    processed: 0,
    ...values,
  };
}

function closeTo(actual: number | undefined, expected: number) {
  strictEqual(
    actual !== undefined && Math.abs(actual - expected) < 1e-10,
    true,
  );
}

test("free model markers have zero cost regardless of case or token coverage", () => {
  for (
    const model of [
      "muse-spark-1.3-contributor-free",
      "minimax-m2.5-FREE",
      "kimi-k2.5-Free",
      "provider/unknown:free",
      "X Preview F Free",
      "unknown_free",
    ]
  ) {
    for (
      const usage of [
        tokens({
          uncachedInput: 1_000_000,
          cacheRead: 500_000,
          cacheWrite: 100_000,
          output: 1_000,
          reasoning: 500,
        }),
        tokens({ processed: 500 }),
      ]
    ) {
      strictEqual(computeModelCallCost(usage, model, timestamp), 0);
    }
    const miss = estimateModelCacheMissCost(
      tokens({ uncachedInput: 100_000 }),
      tokens({ uncachedInput: 100_000, cacheWrite: 1_000 }),
      model,
      timestamp,
    );
    strictEqual(miss?.actualMissedCost, 0);
    strictEqual(miss?.expectedReadCost, 0);
    strictEqual(miss?.estimatedExtraCost, 0);
  }
  for (const model of ["freedom-model", "carefree-model", "freeform"]) {
    strictEqual(
      computeModelCallCost(tokens({ uncachedInput: 1_000 }), model, timestamp),
      undefined,
    );
  }
});

test("each comparison model is canonical and priced through provider aliases", () => {
  for (const model of pricedModelIDs) {
    strictEqual(canonicalModelId(model), model);
    const rates = modelRateCard(model, timestamp, 0);
    ok(rates, model);
    deepStrictEqual(
      modelRateCard(`provider/${model}`, timestamp, 0),
      rates,
      model,
    );
  }
  for (
    const id of ["claude-sonnet-4", "claude-opus-4", "gemini-3.1-pro-preview"]
  ) {
    strictEqual(pricedModelIDs.includes(id), true);
  }
  strictEqual(pricedModelIDs.includes("grok-4.6"), false);
  strictEqual(modelRateCard("constructor", timestamp, 0), undefined);
});

test("Cursor routing suffixes never override an exact match", () => {
  const id = "gpt-5.1-codex-max";
  for (const model of [id, `${id}-high`]) {
    strictEqual(modelRateCard(model, timestamp, 0, "cursor")?.cacheRead, 0.125);
  }
  strictEqual(modelRateCard("gpt-6.3-astra-high", timestamp, 0), undefined);
  strictEqual(
    modelRateCard("claude-opus-4.7-high", timestamp, 0, "cursor")?.input,
    5,
  );
});

test("GPT short-only cards stop at 272k, including provider aliases", () => {
  const expected = {
    "gpt-6.3-astra": { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 },
    "gpt-6.2-astra": { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 },
    "gpt-6.2-sol": { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 },
  } satisfies Record<string, ModelRateCard>;
  for (const [model, rates] of Object.entries(expected)) {
    strictEqual(pricedModelIDs.includes(model), true);
    for (const id of [model, `openai/${model}`]) {
      deepStrictEqual(modelRateCard(id, timestamp, 271_999), rates);
      closeTo(
        computeModelCallCost(
          tokens({
            uncachedInput: 1_000,
            cacheRead: 1_000,
            cacheWrite: 1_000,
            output: 800,
            reasoning: 200,
          }),
          id,
          timestamp,
        ),
        (rates.input + rates.cacheRead + rates.cacheWrite + rates.output) /
          1_000,
      );
      strictEqual(modelRateCard(id, timestamp, 272_000), undefined);
      strictEqual(
        computeModelCallCost(tokens({ uncachedInput: 272_000 }), id, timestamp),
        undefined,
      );
    }
  }
});

test("uses the first long-context token for each model", () => {
  const cases = [
    { model: "gpt-5.6-sol", from: 272_000, short: 5, long: 10 },
    { model: "gemini-3.1-pro", from: 200_001, short: 2, long: 4 },
    { model: "gemini-3.1-pro-preview", from: 200_001, short: 2, long: 4 },
    { model: "grok-4.5", from: 200_000, short: 2, long: 4 },
    { model: "grok-4.6", from: 200_000, short: 2, long: 4 },
    { model: "xai/grok-build-0.1", from: 200_000, short: 1, long: 2 },
    { model: "minimax/minimax-m3", from: 512_000, short: 0.3, long: 0.6 },
  ];
  for (const { model, from, short, long } of cases) {
    strictEqual(modelRateCard(model, timestamp, from - 1)?.input, short, model);
    strictEqual(modelRateCard(model, timestamp, from)?.input, long, model);
  }
});

function cost(model: string, usage: Partial<TokenUsage>, at = timestamp) {
  return computeModelCallCost(tokens(usage), model, at);
}

function equalUsage(count: number) {
  return { uncachedInput: count, cacheRead: count, output: count };
}

test("charges input, reads, writes, and output at the applicable tier", () => {
  const cases = {
    "gpt-6-astra": { short: 73.5, long: 122 },
    "gpt-6.1-sol": { short: 14.6, long: 24.2 },
    "gpt-6.1-terra": { short: 7.3, long: 12.1 },
    "gpt-6-sol": { short: 14.7, long: 24.4 },
    "gpt-6-luna": { short: 0.735, long: 1.22 },
  };
  for (const [model, expected] of Object.entries(cases)) {
    closeTo(
      cost(model, { ...equalUsage(50_000), cacheWrite: 50_000 }),
      expected.short / 20,
    );
    closeTo(
      cost(model, { ...equalUsage(1_000_000), cacheWrite: 1_000_000 }),
      expected.long,
    );
  }
  closeTo(
    cost("gpt-5.6-sol", {
      uncachedInput: 100_000,
      cacheRead: 100_000,
      cacheWrite: 72_000,
      output: 8_000,
      reasoning: 2_000,
    }),
    2.45,
  );
});

test("switches GPT-6.1 Sol rates at the long-context boundary", () => {
  for (const model of ["gpt-6.1-sol", "openai/gpt-6.1-sol"]) {
    deepStrictEqual(modelRateCard(model, timestamp, 271_999), {
      input: 2,
      cacheRead: 0.1,
      cacheWrite: 2.5,
      output: 10,
    });
    deepStrictEqual(modelRateCard(model, timestamp, 272_000), {
      input: 4,
      cacheRead: 0.2,
      cacheWrite: 5,
      output: 15,
    });
  }
});

test("uses published long-context input and output rates", () => {
  const expected = {
    "gpt-5.6-sol": 55,
    "gpt-5.6-terra": 27.5,
    "gpt-5.6-luna": 11,
    "gpt-5.5": 55,
    "gpt-5.5-pro": 330,
    "gpt-5.4": 27.5,
    "gpt-5.4-pro": 330,
    "gemini-3.1-pro": 22,
    "gemini-3.1-pro-preview": 22,
  };
  for (const [model, total] of Object.entries(expected)) {
    closeTo(
      cost(model, { uncachedInput: 1_000_000, output: 1_000_000 }),
      total,
    );
  }
});

test("applies historical GPT price cuts at the exact instant in both tiers", () => {
  const cases = [
    {
      model: "gpt-5.6-terra",
      from: "2026-07-30T20:00:00Z",
      before: { short: 2.5, long: 5 },
      after: { short: 2, long: 4 },
    },
    {
      model: "gpt-5.6-luna",
      from: "2026-07-30T20:00:00Z",
      before: { short: 1, long: 2 },
      after: { short: 0.2, long: 0.4 },
    },
    {
      model: "gpt-5.6-sol",
      from: "2026-08-21T21:00:00Z",
      before: { short: 5, long: 10 },
      after: { short: 4, long: 8 },
    },
  ];
  for (const { model, from, before, after } of cases) {
    const at = Date.parse(from);
    strictEqual(modelRateCard(model, at - 1, 0)?.input, before.short);
    strictEqual(modelRateCard(model, at, 0)?.input, after.short);
    strictEqual(modelRateCard(model, at - 1, 272_000)?.input, before.long);
    strictEqual(modelRateCard(model, at, 272_000)?.input, after.long);
  }
  const at = Date.parse("2026-08-21T21:00:00Z");
  const short = {
    uncachedInput: 100_000,
    cacheRead: 50_000,
    cacheWrite: 50_000,
    output: 100_000,
  };
  const long = { ...short, uncachedInput: 300_000 };
  closeTo(cost("gpt-5.6-sol", short, at - 1), 3.8375);
  closeTo(cost("gpt-5.6-sol", short, at), 2.67);
  closeTo(cost("gpt-5.6-sol", long, at - 1), 8.175);
  closeTo(cost("gpt-5.6-sol", long, at), 5.94);
});

test("prices Claude Sonnet 5.5 at its published rates through aliases", () => {
  for (
    const model of [
      "claude-sonnet-5-5",
      "anthropic/claude-sonnet-5.5",
      "us.anthropic.claude-sonnet-5-5-v1:0",
    ]
  ) {
    deepStrictEqual(modelRateCard(model, timestamp, 1_000_000), {
      input: 2,
      cacheWrite5m: 2.5,
      cacheWrite1h: 4,
      cacheRead: 0.1,
      output: 10,
    });
    closeTo(
      computeModelCallCost(
        tokens({
          uncachedInput: 1_000_000,
          cacheRead: 1_000_000,
          cacheWrite: 2_000_000,
          cacheWrite5m: 1_000_000,
          cacheWrite1h: 1_000_000,
          output: 1_000_000,
        }),
        model,
        timestamp,
      ),
      18.6,
    );
  }
});

test("prices Haiku 5.5 aliases with higher rates only above 100k", () => {
  for (
    const model of [
      "claude-haiku-5-5",
      "anthropic/claude-haiku-5.5",
      "us.anthropic.claude-haiku-5-5-v1:0",
    ]
  ) {
    const shortRates = {
      input: 0.1,
      cacheWrite5m: 0.125,
      cacheWrite1h: 0.2,
      cacheRead: 0.01,
      output: 0.5,
    };
    deepStrictEqual(modelRateCard(model, timestamp, 99_999), shortRates);
    deepStrictEqual(modelRateCard(model, timestamp, 100_000), shortRates);
    deepStrictEqual(modelRateCard(model, timestamp, 100_001), {
      input: 0.5,
      cacheWrite5m: 0.625,
      cacheWrite1h: 1,
      cacheRead: 0.05,
      output: 2.5,
    });

    const usage = tokens({
      uncachedInput: 25_000,
      cacheRead: 25_000,
      cacheWrite: 50_000,
      cacheWrite5m: 25_000,
      cacheWrite1h: 25_000,
      output: 1_000_000,
    });
    // Output does not count toward the threshold; both cache categories do.
    closeTo(computeModelCallCost(usage, model, timestamp), 0.510875);
    closeTo(
      computeModelCallCost(
        { ...usage, cacheRead: 25_001 },
        model,
        timestamp,
      ),
      2.55437505,
    );
    closeTo(
      computeModelCallCost(
        { ...usage, cacheWrite: 50_001, cacheWrite1h: 25_001 },
        model,
        timestamp,
      ),
      2.554376,
    );
  }
});

test("prices both Claude cache durations and provider aliases", () => {
  const expected = {
    "claude-opus-5-5": 37.2,
    "claude-opus-5": 46.75,
    "claude-fable-5-2": 74.2,
    "anthropic/claude-fable-5.2": 74.2,
    "claude-fable-5-1": 92.75,
    "claude-mythos-5.1": 92.75,
  };
  for (const [model, total] of Object.entries(expected)) {
    closeTo(
      cost(model, {
        ...equalUsage(1_000_000),
        cacheWrite: 2_000_000,
        cacheWrite5m: 1_000_000,
        cacheWrite1h: 1_000_000,
      }),
      total,
    );
  }
  closeTo(
    cost("openrouter/anthropic/claude-haiku-4.5", {
      ...equalUsage(1_000_000),
      cacheWrite: 1_000_000,
      cacheWrite5m: 1_000_000,
      cacheWrite1h: 0,
    }),
    7.35,
  );
  closeTo(
    cost("anthropic/claude-haiku-4-5-20251001", { uncachedInput: 1_000_000 }),
    1,
  );
  closeTo(
    cost("claude-haiku-4-5", {
      uncachedInput: 1_000_000,
      cacheWrite: 1_000_000,
      output: 1_000_000,
    }),
    7.25,
  );
});

test("changes only the affected Gemini models on each effective date", () => {
  const usage = equalUsage(1_000_000);
  const december = Date.parse("2026-12-01T00:00:00Z");
  const january = Date.parse("2027-01-01T00:00:00Z");
  for (
    const model of [
      "gemini-4-argon",
      "google/gemini-4-argon",
      "gemini-4-carbon",
    ]
  ) {
    closeTo(cost(model, usage, december - 1), 12.1);
    closeTo(cost(model, usage, december), 24.2);
    closeTo(cost(model, usage, january), 24.2);
  }
  for (
    const model of [
      "gemini-3.8-flash",
      "google/gemini-3.7-flash",
      "gemini-3.6-flash",
    ]
  ) {
    closeTo(cost(model, usage, january - 1), 4.575);
    closeTo(cost(model, usage, january), 9.15);
  }
  for (const at of [timestamp, january]) {
    closeTo(cost("gemini-4-neon", usage, at), 18.15);
    closeTo(cost("gemini-4-hydrogen", usage, at), 9.075);
  }
});

test("ignores Cursor context selections that do not change the rate", () => {
  const usage = tokens({ uncachedInput: 1_000_000, output: 100_000 });
  for (const model of ["gemini-4-neon@300k", "gemini-4-neon@1m"]) {
    closeTo(computeModelCallCost(usage, model, timestamp, "cursor"), 4.5);
  }
});

test("prices standard GPT calls and flat-rate Codex calls", () => {
  const standard = {
    "gpt-5.2": 1.5925,
    "gpt-5.1": 1.1375,
    "gpt-5": 1.1375,
    "gpt-5-mini": 0.2275,
    "gpt-5-nano": 0.0455,
  };
  const flat = {
    "gpt-5.3-codex": 15.925,
    "gpt-5.2-codex": 15.925,
    "gpt-5-codex": 11.375,
    "gpt-5.1-codex-max": 11.375,
    "gpt-5.1-codex": 11.38,
    "gpt-5.1-codex-mini": 2.275,
  };
  for (const [model, total] of Object.entries(standard)) {
    closeTo(cost(model, equalUsage(100_000)), total);
  }
  for (const [model, total] of Object.entries(flat)) {
    closeTo(cost(model, equalUsage(1_000_000)), total);
    closeTo(cost(model, equalUsage(100_000)), total / 10);
  }
});

test("prices input, cached input, output and supported writes", () => {
  const expected = {
    "glm-5": 4.4,
    "z-ai/glm-5.1": 6.06,
    "glm-5.2": 6.06,
    "z-ai/glm-5.2": 6.06,
    "glm-5.3": 6.06,
    "kimi-k2.6": 5.11,
    "kimi-k2.5": 3.7,
    "muse-spark-1.2": 5.65,
    "grok-4.6": 17,
  };
  for (const [model, total] of Object.entries(expected)) {
    closeTo(cost(model, equalUsage(1_000_000)), total);
  }
  const withWrites = {
    "moonshotai/kimi-k3": 21.3,
    "moonshotai/kimi-k2.7-code": 6.09,
    "minimax-m2.7": 1.935,
    "minimax-m2.5": 1.905,
  };
  for (const [model, total] of Object.entries(withWrites)) {
    closeTo(
      cost(model, { ...equalUsage(1_000_000), cacheWrite: 1_000_000 }),
      total,
    );
  }
  closeTo(
    cost("grok-4.5", { ...equalUsage(1_000_000), uncachedInput: 50_000 }),
    12.8,
  );
});

test("keeps Muse Spark contributor pricing separate", () => {
  const expected = {
    "muse-spark-1.3": { input: 1.25, cacheRead: 0.15, output: 4.25 },
    "muse-spark-1.3-contributor": { input: 0.1, cacheRead: 0.002, output: 0.2 },
  } satisfies Record<string, ModelRateCard>;
  for (const [model, rates] of Object.entries(expected)) {
    for (const id of [model, `meta/${model}`]) {
      deepStrictEqual(modelRateCard(id, timestamp, 0), rates);
      closeTo(
        cost(id, {
          uncachedInput: 100_000,
          cacheRead: 900_000,
          output: 10_000,
        }),
        rates.input * 0.1 + rates.cacheRead * 0.9 + rates.output * 0.01,
      );
    }
  }
});

test("keeps Claude Sonnet 5 at its published $2/$10 rates", () => {
  for (
    const at of [
      Date.parse("2026-08-31T23:59:59.999Z"),
      Date.parse("2026-09-01T00:00:00Z"),
    ]
  ) {
    closeTo(
      computeModelCallCost(
        tokens({ uncachedInput: 1_000_000 }),
        "openrouter/anthropic/claude-sonnet-5",
        at,
      ),
      2,
    );
  }
});

test("leaves models without long-context rates unpriced", () => {
  for (
    const model of ["gpt-5.4-mini", "gpt-5.4-nano", "gpt-5.2", "gpt-5-nano"]
  ) {
    strictEqual(
      computeModelCallCost(
        tokens({ uncachedInput: 272_000 }),
        model,
        timestamp,
      ),
      undefined,
    );
  }
});

test("leaves aggregate-only usage unpriced", () => {
  strictEqual(
    computeModelCallCost(
      tokens({ processed: 7_963 }),
      "gpt-5.6-sol",
      timestamp,
    ),
    undefined,
  );
});

test("prices each call from its own effective context size", () => {
  closeTo(cost("gpt-5.6-sol", { uncachedInput: 300_000 }), 3);
  closeTo(cost("gpt-5.6-sol", { uncachedInput: 100_000 }), 0.5);
});
