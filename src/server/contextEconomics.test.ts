import { strictEqual } from "node:assert";
import { test } from "vitest";
import {
  aggregateContextEconomics,
  type LineageCallRow,
  type LineageTurnRow,
} from "./contextEconomics.ts";

function makeTokens(overrides: Partial<LineageCallRow["tokens"]> = {}) {
  return {
    uncachedInput: 0,
    cacheRead: 0,
    cacheWrite: undefined,
    cacheWrite5m: undefined,
    cacheWrite1h: undefined,
    freshPrompt: 0,
    output: 0,
    reasoning: 0,
    processed: 0,
    ...overrides,
  };
}

test("per-model lineage novelty handles model switching without double counting", () => {
  const t0 = Date.UTC(2026, 7, 1, 12, 0, 0);
  // Turn 1 (Fable): A = 10K
  // Turn 2 (Fable): B = 20K
  // Turn 3 (Astra): C = 5K -> sees A, B, C (35K new to Astra)
  // Turn 4 (Astra): D = 15K -> sees D (15K new to Astra)
  // Turn 5 (Fable): E = 10K -> sees C, D, E (30K new to Fable; A, B already seen)
  const turns: LineageTurnRow[] = [
    {
      id: 1,
      conversationId: 10,
      rootConversationId: 10,
      parentTurnId: null,
      ordinal: 1,
      startedAt: t0,
      userChars: 10_000,
    },
    {
      id: 2,
      conversationId: 10,
      rootConversationId: 10,
      parentTurnId: 1,
      ordinal: 2,
      startedAt: t0 + 1_000,
      userChars: 20_000,
    },
    {
      id: 3,
      conversationId: 10,
      rootConversationId: 10,
      parentTurnId: 2,
      ordinal: 3,
      startedAt: t0 + 2_000,
      userChars: 5_000,
    },
    {
      id: 4,
      conversationId: 10,
      rootConversationId: 10,
      parentTurnId: 3,
      ordinal: 4,
      startedAt: t0 + 3_000,
      userChars: 15_000,
    },
    {
      id: 5,
      conversationId: 10,
      rootConversationId: 10,
      parentTurnId: 4,
      ordinal: 5,
      startedAt: t0 + 4_000,
      userChars: 10_000,
    },
  ];
  const calls: LineageCallRow[] = [
    {
      id: 1,
      conversationId: 10,
      turnId: 1,
      ordinal: 1,
      callWithinTurn: 1,
      provider: "anthropic",
      model: "claude-fable-5-2",
      startedAt: t0,
      reportedCost: 0.8,
      computedCost: 0.8,
      tokens: makeTokens({
        cacheWrite: 80_000,
        cacheWrite5m: 80_000,
        cacheWrite1h: 0,
      }),
      toolInputChars: 0,
      toolOutputChars: 0,
    },
    {
      id: 2,
      conversationId: 10,
      turnId: 2,
      ordinal: 2,
      callWithinTurn: 1,
      provider: "anthropic",
      model: "claude-fable-5-2",
      startedAt: t0 + 1_000,
      reportedCost: 0.8,
      computedCost: 0.8,
      tokens: makeTokens({
        cacheWrite: 80_000,
        cacheWrite5m: 80_000,
        cacheWrite1h: 0,
      }),
      toolInputChars: 0,
      toolOutputChars: 0,
    },
    {
      id: 3,
      conversationId: 10,
      turnId: 3,
      ordinal: 3,
      callWithinTurn: 1,
      provider: "openai",
      model: "gpt-6.3-astra",
      startedAt: t0 + 2_000,
      reportedCost: 0.5,
      computedCost: 0.5,
      tokens: makeTokens({ uncachedInput: 62_500 }),
      toolInputChars: 0,
      toolOutputChars: 0,
    },
    {
      id: 4,
      conversationId: 10,
      turnId: 4,
      ordinal: 4,
      callWithinTurn: 1,
      provider: "openai",
      model: "gpt-6.3-astra",
      startedAt: t0 + 3_000,
      reportedCost: 0.5,
      computedCost: 0.5,
      tokens: makeTokens({ uncachedInput: 62_500 }),
      toolInputChars: 0,
      toolOutputChars: 0,
    },
    {
      id: 5,
      conversationId: 10,
      turnId: 5,
      ordinal: 5,
      callWithinTurn: 1,
      provider: "anthropic",
      model: "claude-fable-5-2",
      startedAt: t0 + 4_000,
      reportedCost: 0.8,
      computedCost: 0.8,
      tokens: makeTokens({
        cacheWrite: 80_000,
        cacheWrite5m: 80_000,
        cacheWrite1h: 0,
      }),
      toolInputChars: 0,
      toolOutputChars: 0,
    },
  ];

  const result = aggregateContextEconomics(turns, calls, t0, t0 + 10_000);
  const fable = result.get("claude-fable-5-2")!;
  const astra = result.get("gpt-6.3-astra")!;

  // Fable: 10K + 20K + 30K = 60K new chars; processed = 10K + 30K + 60K = 100K
  strictEqual(fable.newChars, 60_000);
  strictEqual(fable.processedChars, 100_000);
  strictEqual(
    Number(fable.costPer100kNewChars?.toFixed(6)),
    Number((2.4 / 60_000 * 100_000).toFixed(6)),
  );
  strictEqual(fable.replayMultiplier, 100_000 / 60_000);
  strictEqual(fable.sessions, 1);
  strictEqual(fable.calls, 3);
  strictEqual(fable.costBreakdownPer100k?.input, 0);
  strictEqual(
    Number(fable.costBreakdownPer100k?.cacheWrite.toFixed(6)),
    4,
  );
  strictEqual(fable.costBreakdownPer100k?.cacheRead, 0);
  strictEqual(fable.costBreakdownPer100k?.output, 0);

  // Astra: 35K + 15K = 50K new chars; processed = 35K + 50K = 85K
  strictEqual(astra.newChars, 50_000);
  strictEqual(astra.processedChars, 85_000);
  strictEqual(astra.costPer100kNewChars, 1 / 50_000 * 100_000);
  strictEqual(astra.replayMultiplier, 85_000 / 50_000);
  strictEqual(astra.sessions, 1);
  strictEqual(astra.calls, 2);
});

test("tool inputs count on producing call, tool outputs count on subsequent call, and date range preserves prior seen state", () => {
  const before = Date.UTC(2026, 6, 30, 12, 0, 0);
  const inRange = Date.UTC(2026, 7, 1, 12, 0, 0);
  const turns: LineageTurnRow[] = [
    {
      id: 1,
      conversationId: 20,
      rootConversationId: 20,
      parentTurnId: null,
      ordinal: 1,
      startedAt: before,
      userChars: 10_000,
    },
    {
      id: 2,
      conversationId: 20,
      rootConversationId: 20,
      parentTurnId: 1,
      ordinal: 2,
      startedAt: inRange,
      userChars: 5_000,
    },
  ];
  const calls: LineageCallRow[] = [
    {
      id: 1,
      conversationId: 20,
      turnId: 1,
      ordinal: 1,
      callWithinTurn: 1,
      provider: "openai",
      model: "gpt-6.3-astra",
      startedAt: before,
      reportedCost: 1,
      computedCost: 1,
      tokens: makeTokens({ uncachedInput: 125_000 }),
      toolInputChars: 2_000,
      toolOutputChars: 3_000,
    },
    {
      id: 2,
      conversationId: 20,
      turnId: 2,
      ordinal: 2,
      callWithinTurn: 1,
      provider: "openai",
      model: "gpt-6.3-astra",
      startedAt: inRange,
      reportedCost: 0.4,
      computedCost: 0.4,
      tokens: makeTokens({ uncachedInput: 50_000 }),
      toolInputChars: 1_000,
      toolOutputChars: 4_000,
    },
    {
      id: 3,
      conversationId: 20,
      turnId: 2,
      ordinal: 3,
      callWithinTurn: 2,
      provider: "openai",
      model: "gpt-6.3-astra",
      startedAt: inRange + 500,
      reportedCost: 0.6,
      computedCost: 0.6,
      tokens: makeTokens({ uncachedInput: 75_000 }),
      toolInputChars: 0,
      toolOutputChars: 0,
    },
  ];

  const result = aggregateContextEconomics(
    turns,
    calls,
    inRange,
    inRange + 10_000,
  );
  const astra = result.get("gpt-6.3-astra")!;

  // Turn 1 (before range): Astra already saw u:1 (10K) and ci:1 (2K); co:1 (3K) was NOT yet seen.
  // Turn 2 Call 2: sees co:1 (3K) + u:2 (5K) + ci:2 (1K) = 9K new; processed = 15K + 5K + 1K = 21K
  // Turn 2 Call 3: sees co:2 (4K) = 4K new; processed = 15K + 5K + 5K = 25K
  strictEqual(astra.newChars, 13_000);
  strictEqual(astra.processedChars, 46_000);
  strictEqual(astra.costPer100kNewChars, 1 / 13_000 * 100_000);
  strictEqual(astra.calls, 2);
  strictEqual(astra.sessions, 1);
});

test("zero new characters and unpriced calls avoid Infinity and NaN", () => {
  const t0 = Date.UTC(2026, 7, 1, 12, 0, 0);
  const turns: LineageTurnRow[] = [{
    id: 1,
    conversationId: 30,
    rootConversationId: 30,
    parentTurnId: null,
    ordinal: 1,
    startedAt: t0,
    userChars: 0,
  }];
  const calls: LineageCallRow[] = [{
    id: 1,
    conversationId: 30,
    turnId: 1,
    ordinal: 1,
    callWithinTurn: 1,
    provider: "openai",
    model: "gpt-6.3-astra",
    startedAt: t0,
    reportedCost: 0.5,
    computedCost: 0.5,
    tokens: makeTokens({ uncachedInput: 62_500 }),
    toolInputChars: 0,
    toolOutputChars: 0,
  }];

  const result = aggregateContextEconomics(turns, calls, t0, t0 + 1_000);
  const astra = result.get("gpt-6.3-astra")!;
  strictEqual(astra.costPer100kNewChars, undefined);
  strictEqual(astra.replayMultiplier, undefined);
  strictEqual(astra.costBreakdownPer100k, undefined);
  strictEqual(astra.newChars, 0);
  strictEqual(astra.calls, 1);
});
