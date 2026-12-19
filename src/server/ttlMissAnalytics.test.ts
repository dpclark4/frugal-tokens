import { test } from "vitest";
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { aggregateTtlMisses } from "./ttlMissAnalytics.ts";
import type { StoredCacheMiss, StoredCacheMissAggregate } from "./conversationRepository.ts";
import type { UsageCall } from "./usage.ts";

const MINUTE = 60 * 1_000;
const start = Date.UTC(2026, 0, 1);

function call(
  session: string,
  startedAt: number,
  options: {
    root?: string;
    chain?: string;
    sessionStartedAt?: number;
    followsCompaction?: boolean;
    model?: string;
    thinking?: string;
  } = {},
): UsageCall {
  const root = options.root ?? session;
  const result: UsageCall = {
    harness: "claude-code",
    session: { id: session, rootID: root },
    cacheChainID: options.chain ?? session,
    turnID: `${session}:${startedAt}`,
    turnOrdinal: 1,
    sessionStartedAt: options.sessionStartedAt ?? start,
    provider: "anthropic",
    model: options.model ?? "claude-sonnet-4-5",
    startedAt,
    followsCompaction: options.followsCompaction,
    tokens: {
      uncachedInput: 0,
      cacheRead: 0,
      cacheWrite: 100,
      cacheWrite5m: 100,
      cacheWrite1h: 0,
      freshPrompt: 0,
      output: 0,
      reasoning: 0,
      processed: 100,
    },
  };
  if (options.thinking !== undefined) {
    result.reasoningSetting = {
      settingName: "thinkingLevel",
      settingValue: options.thinking,
      provenance: "inherited",
    };
  }
  return result;
}

function emptyCategory() {
  return {
    affectedSessions: 0,
    misses: 0,
    attributedCost: 0,
    expectedReadCost: 0,
    estimatedExtraCost: 0,
    missedTokens: 0,
    unpriced: 0,
  };
}

function emptySubagents() {
  return {
    affectedSessions: 0,
    misses: 0,
    attributedCost: 0,
    missedTokens: 0,
    unpriced: 0,
    ttl: emptyCategory(),
    compaction: emptyCategory(),
    thinkingChange: emptyCategory(),
    modelChange: emptyCategory(),
    unexpected: {
      full: emptyCategory(),
      partial: emptyCategory(),
    },
    full: emptyCategory(),
    partial: emptyCategory(),
  };
}

test("counts every root TTL miss in its elapsed-time bucket", () => {
  const calls = [
    call("affected", start),
    call("affected", start + 60 * MINUTE),
    call("affected", start + 3 * 60 * MINUTE),
    call("affected", start + 11 * 60 * MINUTE),
    call("clean", start),
  ];

  const result = aggregateTtlMisses(calls, start, 90);
  strictEqual(Math.abs(result.totalCost - 0.001875) < 1e-12, true);
  strictEqual(Math.abs(result.totalSessionCost - 0.001875) < 1e-12, true);
  strictEqual(Math.abs(result.affectedSessionCost - 0.0015) < 1e-12, true);
  strictEqual(Math.abs(result.misses.attributedCost - 0.001125) < 1e-12, true);
  strictEqual(Math.abs(result.misses.underTwoHoursCost - 0.000375) < 1e-12, true);
  strictEqual(Math.abs(result.misses.twoToEightHoursCost - 0.000375) < 1e-12, true);
  strictEqual(Math.abs(result.misses.eightHoursOrMoreCost - 0.000375) < 1e-12, true);
  deepStrictEqual(
    {
      ...result,
      totalCost: 0,
      totalSessionCost: 0,
      affectedSessionCost: 0,
      misses: {
        ...result.misses,
        attributedCost: 0,
        underThirtyMinutesCost: 0,
        thirtyMinutesToTwoHoursCost: 0,
        underTwoHoursCost: 0,
        twoToEightHoursCost: 0,
        eightHoursOrMoreCost: 0,
      },
    },
    {
      rangeDays: 90,
      sessions: 2,
      totalCost: 0,
      hasUnpricedTotalCost: false,
      totalSessionCost: 0,
      hasUnpricedSessionCost: false,
      affectedSessions: 1,
      affectedSessionCost: 0,
      hasUnpricedAffectedSessionCost: false,
      misses: {
        total: 3,
        attributedCost: 0,
        unpriced: 0,
        underThirtyMinutes: 0,
        underThirtyMinutesSessions: 0,
        underThirtyMinutesCost: 0,
        thirtyMinutesToTwoHours: 1,
        thirtyMinutesToTwoHoursSessions: 1,
        thirtyMinutesToTwoHoursCost: 0,
        underTwoHours: 1,
        underTwoHoursSessions: 1,
        underTwoHoursCost: 0,
        twoToEightHours: 1,
        twoToEightHoursSessions: 1,
        twoToEightHoursCost: 0,
        eightHoursOrMore: 1,
        eightHoursOrMoreSessions: 1,
        eightHoursOrMoreCost: 0,
      },
      combined: {
        affectedSessions: 1,
        misses: 3,
        attributedCost: 0.0011250000000000001,
        missedTokens: 300,
        unpriced: 0,
      },
      subagents: emptySubagents(),
      cacheMisses: {
        affectedSessions: 1,
        otherAffectedSessions: 0,
        affectedSessionCost: 0.0015,
        hasUnpricedAffectedSessionCost: false,
        modelChange: {
          affectedSessions: 0,
          misses: 0,
          attributedCost: 0,
          expectedReadCost: 0,
          estimatedExtraCost: 0,
          missedTokens: 0,
          unpriced: 0,
        },
        compaction: {
          affectedSessions: 0,
          misses: 0,
          attributedCost: 0,
          expectedReadCost: 0,
          estimatedExtraCost: 0,
          missedTokens: 0,
          unpriced: 0,
        },
        thinkingChange: {
          affectedSessions: 0,
          misses: 0,
          attributedCost: 0,
          expectedReadCost: 0,
          estimatedExtraCost: 0,
          missedTokens: 0,
          unpriced: 0,
        },
        unexpected: {
          affectedSessions: 0,
          affectedSessionCost: 0,
          hasUnpricedAffectedSessionCost: false,
          full: {
            affectedSessions: 0,
            misses: 0,
            attributedCost: 0,
            expectedReadCost: 0,
            estimatedExtraCost: 0,
            missedTokens: 0,
            unpriced: 0,
          },
          partial: {
            affectedSessions: 0,
            misses: 0,
            attributedCost: 0,
            expectedReadCost: 0,
            estimatedExtraCost: 0,
            missedTokens: 0,
            unpriced: 0,
          },
        },
        full: {
          affectedSessions: 1,
          misses: 3,
          attributedCost: 0.0011250000000000001,
          expectedReadCost: 0.00009,
          estimatedExtraCost: 0.001035,
          missedTokens: 300,
          unpriced: 0,
        },
        partial: {
          affectedSessions: 0,
          misses: 0,
          attributedCost: 0,
          expectedReadCost: 0,
          estimatedExtraCost: 0,
          missedTokens: 0,
          unpriced: 0,
        },
      },
    },
  );
});

test("aggregates precomputed cache misses without reclassifying them", () => {
  const stored: StoredCacheMiss = {
    harness: "claude-code",
    sessionID: "stored",
    rootID: "stored",
    sessionStartedAt: start,
    modelCallID: 2,
    previousModelCallID: 1,
    turnID: 1,
    gap: 60 * MINUTE,
    status: "full-miss",
    cause: "ttl",
    previousContextTokens: 100,
    currentContextTokens: 100,
    actualCacheReadTokens: 0,
    missedTokens: 100,
    actualMissedCost: 0.001,
    expectedReadCost: 0.0001,
    estimatedExtraCost: 0.0009,
  };
  const result = aggregateTtlMisses([], start, 90, [stored], {
    totalCost: 3,
    hasUnpricedTotalCost: false,
    totalSessionCost: 2,
    hasUnpricedSessionCost: false,
    sessions: [
      {
        harness: "claude-code",
        rootID: "stored",
        sessionStartedAt: start,
        rootCost: 2,
        hasUnpricedRootCost: false,
      },
    ],
  });

  strictEqual(result.totalCost, 3);
  strictEqual(result.totalSessionCost, 2);
  strictEqual(result.misses.total, 1);
  strictEqual(result.cacheMisses.full.misses, 1);
  strictEqual(result.cacheMisses.full.missedTokens, 100);
  strictEqual(result.cacheMisses.unexpected.full.misses, 0);
});

test("counts each session once per TTL return-gap bucket", () => {
  const result = aggregateTtlMisses(
    [
      call("affected", start),
      call("affected", start + 20 * MINUTE),
      call("affected", start + 60 * MINUTE),
      call("affected", start + 4 * 60 * MINUTE),
    ],
    start,
    90,
  );

  strictEqual(result.misses.underThirtyMinutes, 1);
  strictEqual(result.misses.underThirtyMinutesSessions, 1);
  strictEqual(result.misses.thirtyMinutesToTwoHours, 1);
  strictEqual(result.misses.thirtyMinutesToTwoHoursSessions, 1);
  strictEqual(result.misses.underTwoHours, 2);
  strictEqual(result.misses.underTwoHoursSessions, 1);
  strictEqual(result.misses.twoToEightHours, 1);
  strictEqual(result.misses.twoToEightHoursSessions, 1);
  strictEqual(result.misses.eightHoursOrMoreSessions, 0);
});

test("counts a session once across other miss causes", () => {
  const result = aggregateTtlMisses(
    [
      call("affected", start),
      call("affected", start + MINUTE, { followsCompaction: true }),
      call("affected", start + 2 * MINUTE),
    ],
    start,
    90,
  );

  strictEqual(result.cacheMisses.compaction.misses, 1);
  strictEqual(result.cacheMisses.unexpected.full.misses, 1);
  strictEqual(result.cacheMisses.otherAffectedSessions, 1);
});

test("separates thinking-change misses from unexpected metrics", () => {
  const result = aggregateTtlMisses(
    [
      call("thinking", start, { thinking: "high" }),
      call("thinking", start + MINUTE, { thinking: "off" }),
    ],
    start,
    90,
  );

  strictEqual(result.cacheMisses.thinkingChange.misses, 1);
  strictEqual(result.cacheMisses.unexpected.full.misses, 0);
  strictEqual(result.cacheMisses.otherAffectedSessions, 1);
});

test("keeps a recent model-switch full miss out of unexpected metrics", () => {
  const result = aggregateTtlMisses(
    [
      call("switched", start, { model: "gpt-5.6-terra" }),
      call("switched", start + 2 * MINUTE, { model: "gpt-5.6-luna" }),
    ],
    start,
    90,
  );

  strictEqual(result.cacheMisses.full.misses, 1);
  strictEqual(result.cacheMisses.modelChange.misses, 1);
  strictEqual(result.cacheMisses.unexpected.full.misses, 0);
  strictEqual(result.cacheMisses.otherAffectedSessions, 1);
});

test("separates subagent misses and keeps compactions outside TTL", () => {
  const calls = [
    call("root", start),
    call("root", start + 10 * MINUTE, { followsCompaction: true }),
    call("child", start, { root: "root" }),
    call("child", start + 10 * MINUTE, { root: "root" }),
    call("old", start - 2 * MINUTE, {
      sessionStartedAt: start - 2 * MINUTE,
    }),
    call("old", start + 10 * MINUTE, {
      sessionStartedAt: start - 2 * MINUTE,
    }),
  ];

  deepStrictEqual(aggregateTtlMisses(calls, start, 90), {
    rangeDays: 90,
    sessions: 1,
    totalCost: 0.001875,
    hasUnpricedTotalCost: false,
    totalSessionCost: 0.00075,
    hasUnpricedSessionCost: false,
    affectedSessions: 0,
    affectedSessionCost: 0,
    hasUnpricedAffectedSessionCost: false,
    misses: {
      total: 0,
      attributedCost: 0,
      unpriced: 0,
      underThirtyMinutes: 0,
      underThirtyMinutesSessions: 0,
      underThirtyMinutesCost: 0,
      thirtyMinutesToTwoHours: 0,
      thirtyMinutesToTwoHoursSessions: 0,
      thirtyMinutesToTwoHoursCost: 0,
      underTwoHours: 0,
      underTwoHoursSessions: 0,
      underTwoHoursCost: 0,
      twoToEightHours: 0,
      twoToEightHoursSessions: 0,
      twoToEightHoursCost: 0,
      eightHoursOrMore: 0,
      eightHoursOrMoreSessions: 0,
      eightHoursOrMoreCost: 0,
    },
    combined: {
      affectedSessions: 1,
      misses: 2,
      attributedCost: 0.00075,
      missedTokens: 200,
      unpriced: 0,
    },
    subagents: {
      ...emptySubagents(),
      affectedSessions: 1,
      misses: 1,
      attributedCost: 0.000375,
      missedTokens: 100,
      ttl: {
        affectedSessions: 1,
        misses: 1,
        attributedCost: 0.000375,
        expectedReadCost: 0.00003,
        estimatedExtraCost: 0.000345,
        missedTokens: 100,
        unpriced: 0,
      },
      full: {
        affectedSessions: 1,
        misses: 1,
        attributedCost: 0.000375,
        expectedReadCost: 0.00003,
        estimatedExtraCost: 0.000345,
        missedTokens: 100,
        unpriced: 0,
      },
    },
    cacheMisses: {
      affectedSessions: 1,
      otherAffectedSessions: 1,
      affectedSessionCost: 0.00075,
      hasUnpricedAffectedSessionCost: false,
      modelChange: {
        affectedSessions: 0,
        misses: 0,
        attributedCost: 0,
        expectedReadCost: 0,
        estimatedExtraCost: 0,
        missedTokens: 0,
        unpriced: 0,
      },
      compaction: {
        affectedSessions: 1,
        misses: 1,
        attributedCost: 0.000375,
        expectedReadCost: 0.00003,
        estimatedExtraCost: 0.000345,
        missedTokens: 100,
        unpriced: 0,
      },
      thinkingChange: {
        affectedSessions: 0,
        misses: 0,
        attributedCost: 0,
        expectedReadCost: 0,
        estimatedExtraCost: 0,
        missedTokens: 0,
        unpriced: 0,
      },
      unexpected: {
        affectedSessions: 0,
        affectedSessionCost: 0,
        hasUnpricedAffectedSessionCost: false,
        full: {
          affectedSessions: 0,
          misses: 0,
          attributedCost: 0,
          expectedReadCost: 0,
          estimatedExtraCost: 0,
          missedTokens: 0,
          unpriced: 0,
        },
        partial: {
          affectedSessions: 0,
          misses: 0,
          attributedCost: 0,
          expectedReadCost: 0,
          estimatedExtraCost: 0,
          missedTokens: 0,
          unpriced: 0,
        },
      },
      full: {
        affectedSessions: 1,
        misses: 1,
        attributedCost: 0.000375,
        expectedReadCost: 0.00003,
        estimatedExtraCost: 0.000345,
        missedTokens: 100,
        unpriced: 0,
      },
      partial: {
        affectedSessions: 0,
        misses: 0,
        attributedCost: 0,
        expectedReadCost: 0,
        estimatedExtraCost: 0,
        missedTokens: 0,
        unpriced: 0,
      },
    },
  });
});

test("reports incomplete affected-session and miss pricing", () => {
  const result = aggregateTtlMisses(
    [
      call("unknown", start, { model: "unknown-model" }),
      call("unknown", start + 10 * MINUTE, { model: "unknown-model" }),
    ],
    start,
    90,
  );

  strictEqual(result.affectedSessions, 1);
  strictEqual(result.totalCost, 0);
  strictEqual(result.hasUnpricedTotalCost, true);
  strictEqual(result.totalSessionCost, 0);
  strictEqual(result.hasUnpricedSessionCost, true);
  strictEqual(result.affectedSessionCost, 0);
  strictEqual(result.hasUnpricedAffectedSessionCost, true);
  strictEqual(result.misses.total, 1);
  strictEqual(result.misses.attributedCost, 0);
  strictEqual(result.misses.unpriced, 1);
  strictEqual(result.cacheMisses.full.misses, 1);
  strictEqual(result.cacheMisses.full.unpriced, 1);
});

test("aggregates every subagent cause from stored summary rows", () => {
  const aggregate = (overrides: Partial<StoredCacheMissAggregate>): StoredCacheMissAggregate => ({
    harness: "claude-code",
    rootID: "root",
    scope: "subagent",
    status: "full-miss",
    gapBucket: "under-thirty",
    misses: 1,
    attributedCost: 1,
    expectedReadCost: 0.1,
    estimatedExtraCost: 0.9,
    missedTokens: 100,
    unpriced: 0,
    ...overrides,
  });
  const stored = [
    aggregate({ cause: "ttl" }),
    aggregate({ cause: "compaction" }),
    aggregate({ cause: "thinking-change" }),
    aggregate({ reason: "model-change" }),
    aggregate({}),
    aggregate({
      status: "partial-hit",
      attributedCost: 0,
      expectedReadCost: 0,
      estimatedExtraCost: 0,
      unpriced: 1,
    }),
    aggregate({ scope: "root", cause: "compaction" }),
  ];
  const result = aggregateTtlMisses(
    [],
    start,
    90,
    undefined,
    {
      totalCost: 20,
      hasUnpricedTotalCost: false,
      totalSessionCost: 10,
      hasUnpricedSessionCost: false,
      sessions: [
        {
          harness: "claude-code",
          rootID: "root",
          sessionStartedAt: start,
          rootCost: 10,
          hasUnpricedRootCost: false,
        },
      ],
    },
    stored,
  );

  strictEqual(result.subagents.misses, 6);
  strictEqual(result.subagents.affectedSessions, 1);
  strictEqual(result.subagents.attributedCost, 5);
  strictEqual(result.subagents.unpriced, 1);
  strictEqual(result.subagents.ttl.misses, 1);
  strictEqual(result.subagents.compaction.misses, 1);
  strictEqual(result.subagents.thinkingChange.misses, 1);
  strictEqual(result.subagents.modelChange.misses, 1);
  strictEqual(result.subagents.unexpected.full.misses, 1);
  strictEqual(result.subagents.unexpected.partial.misses, 1);
  strictEqual(result.combined.misses, 7);
  strictEqual(result.combined.affectedSessions, 1);
  strictEqual(result.combined.attributedCost, 6);
  strictEqual(result.combined.missedTokens, 700);
  strictEqual(result.combined.unpriced, 1);
});

test("separates full and partial miss costs", () => {
  const before = call("mixed", start);
  before.tokens.cacheRead = 900;
  before.tokens.cacheWrite = 100;
  before.tokens.cacheWrite5m = 100;
  before.tokens.processed = 1_000;
  const partial = call("mixed", start + MINUTE);
  partial.tokens.cacheRead = 500;
  partial.tokens.cacheWrite = 500;
  partial.tokens.cacheWrite5m = 500;
  partial.tokens.processed = 1_000;
  const full = call("mixed", start + 2 * MINUTE);
  full.tokens.cacheWrite = 1_000;
  full.tokens.cacheWrite5m = 1_000;
  full.tokens.processed = 1_000;

  const result = aggregateTtlMisses([before, partial, full], start, 90);

  strictEqual(result.cacheMisses.affectedSessions, 1);
  strictEqual(result.cacheMisses.partial.misses, 1);
  strictEqual(result.cacheMisses.partial.missedTokens, 500);
  strictEqual(result.cacheMisses.full.misses, 1);
  strictEqual(result.cacheMisses.full.missedTokens, 1_000);
});
