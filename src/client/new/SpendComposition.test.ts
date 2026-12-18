import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { SpendCompositionData } from "../../shared/sessionSchemas.ts";
import {
  CompositionTooltip,
  formatContextCostRate,
  NewContextRateTooltip,
} from "./SpendComposition.tsx";
import { otherModelColor } from "./modelColors.ts";

const data: SpendCompositionData = {
  spend: 999,
  processedInput: 999_000,
  hasUnpricedCost: false,
  models: [],
  other: { spend: 999, processedInput: 999_000, hasUnpricedCost: false },
  days: [],
};
const source = {
  date: "2026-07-13",
  endDate: "2026-07-19",
  models: [],
  otherSpend: 12,
  otherProcessedInput: 300,
  otherHasUnpricedCost: false,
  otherModels: [{
    model: "gpt-5.6-sol",
    provider: "openai" as const,
    tier: "sol",
    tierRank: 0,
    spend: 12,
    processedInput: 300,
    hasUnpricedCost: false,
  }],
};

function render(metric: "spend" | "tokens", bucket = source) {
  return renderToStaticMarkup(createElement(CompositionTooltip, {
    active: true,
    data,
    metric,
    payload: [{
      payload: {
        index: 0,
        date: bucket.date,
        source: bucket,
        total: 12,
      },
    }],
  }));
}

for (const metric of ["spend", "tokens"] as const) {
  test(`${metric} tooltip shows the bucket's gray Other subtotal and uncolored children`, () => {
    const html = render(metric);
    expect(html).toContain(`background-color:${otherModelColor}`);
    expect(html).toContain(
      `<span>Other</span><strong>${
        metric === "spend" ? "$12.00" : "300"
      }</strong>`,
    );
    expect(html).toContain(
      'class="composition-tooltip-other-model"><span>GPT 5.6 Sol</span>',
    );
    expect(html.match(/<i /g)).toHaveLength(1);
    expect(html).not.toContain("999");
  });
}

test("omits Other when the hovered bucket has no Other usage", () => {
  expect(render("spend", {
    ...source,
    otherSpend: 0,
    otherProcessedInput: 0,
    otherModels: [],
  })).not.toContain("composition-tooltip-other");
});

test("new context rate tooltip renders simplified structure, 3-sig-fig chars, and $0.00 / <$0.01 / — states", () => {
  const html = renderToStaticMarkup(createElement(NewContextRateTooltip, {
    model: "claude-fable-5-2",
    economics: {
      costPer100kNewChars: 2.29,
      newChars: 2_970_000,
      processedChars: 149_094_000,
      replayMultiplier: 50.2,
      sessions: 9,
      calls: 436,
      costBreakdownPer100k: {
        input: 0.002,
        cacheWrite: 1.19,
        cacheRead: 0.5,
        output: 0.6,
      },
    },
  }));
  expect(html).toContain("Claude Fable 5.2");
  expect(html).not.toContain("Cost / 100K new chars");
  expect(html).toContain("2.97M");
  expect(html).toContain("Processed / new chars");
  expect(html).toContain("50.2×");
  expect(html).toContain("Cost per 100K new chars");
  expect(html).toContain("&lt; $0.01");
  expect(html).toContain("$1.19");
  expect(html).toContain("$0.50");
  expect(html).toContain("$0.60");
  expect(html).toContain("9 sessions · 436 calls");

  const geminiHtml = renderToStaticMarkup(createElement(NewContextRateTooltip, {
    model: "gemini-4-neon",
    economics: {
      costPer100kNewChars: 1.04,
      newChars: 14_400_000,
      processedChars: 695_520_000,
      replayMultiplier: 48.3,
      sessions: 51,
      calls: 3013,
      costBreakdownPer100k: {
        input: 0.5,
        cacheWrite: undefined,
        cacheRead: 0.31,
        output: 0.23,
      },
    },
  }));
  expect(geminiHtml).toContain("14.4M");
  expect(geminiHtml).toContain("<span>Cache writes</span><strong>—</strong>");

  const astraHtml = renderToStaticMarkup(createElement(NewContextRateTooltip, {
    model: "gpt-6.3-astra",
    economics: {
      costPer100kNewChars: 1.51,
      newChars: 1_000_000,
      processedChars: 39_100_000,
      replayMultiplier: 39.1,
      sessions: 6,
      calls: 272,
      costBreakdownPer100k: {
        input: 0.5,
        cacheWrite: 0,
        cacheRead: 0.53,
        output: 0.48,
      },
    },
  }));
  expect(astraHtml).toContain(
    "<span>Cache writes</span><strong>$0.00</strong>",
  );
  expect(formatContextCostRate(undefined)).toBe("—");
  expect(formatContextCostRate(0)).toBe("$0.00");
  expect(formatContextCostRate(0.002)).toBe("< $0.01");
  expect(formatContextCostRate(1.04)).toBe("$1.04");
});
