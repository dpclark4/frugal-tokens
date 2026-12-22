import type { TokenUsage } from "./sessionSchemas.ts";
import { contextSize } from "./contextMetrics.ts";
import { canonicalModelId } from "./modelNames.ts";
import { computeCacheWriteCost } from "./cacheWritePricing.ts";

export type ModelRateCard = {
  input: number;
  cacheRead: number;
  output: number;
} & (
  | { cacheWrite?: number; cacheWrite5m?: never; cacheWrite1h?: never }
  | { cacheWrite?: never; cacheWrite5m: number; cacheWrite1h: number }
);

const freeRates: ModelRateCard = {
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
};

// Flat cards apply at every context size. A tier with no published long
// rate is deliberately unpriced from the first long-context token onward.
type Rates =
  | ModelRateCard
  | {
      standard: ModelRateCard;
      longFrom: number;
      long?: ModelRateCard;
    };

function gpt(standard: ModelRateCard, long?: ModelRateCard): Rates {
  return { standard, longFrom: 272_000, long };
}

function change(effectiveAt: string, before: Rates, after: Rates) {
  return { from: Date.parse(effectiveAt), before, after };
}

type Pricing = Rates | ReturnType<typeof change>;

// USD per million tokens. Share cards, not model identities.
const astra = gpt({ input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 });
const sol = { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 };
const terraLunaCut = "2026-07-30T20:00:00Z";
const pro = gpt({ input: 30, cacheRead: 0, output: 180 }, { input: 60, cacheRead: 0, output: 270 });
const codex = { input: 1.75, cacheRead: 0.175, output: 14 };
const codex5 = { input: 1.25, cacheRead: 0.125, output: 10 };
const mini = { input: 0.25, cacheRead: 0.025, output: 2 };

const openai = {
  "gpt-6.3-astra": astra,
  "gpt-6.2-astra": astra,
  "gpt-6.2-sol": gpt(sol),
  "gpt-6-astra": gpt(
    { input: 10, cacheRead: 1, cacheWrite: 12.5, output: 50 },
    { input: 20, cacheRead: 2, cacheWrite: 25, output: 75 },
  ),
  "gpt-6.1-sol": gpt(sol, {
    input: 4,
    cacheRead: 0.2,
    cacheWrite: 5,
    output: 15,
  }),
  "gpt-6.1-terra": gpt(
    { input: 1, cacheRead: 0.05, cacheWrite: 1.25, output: 5 },
    { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 7.5 },
  ),
  "gpt-6-sol": gpt(
    { input: 2, cacheRead: 0.2, cacheWrite: 2.5, output: 10 },
    { input: 4, cacheRead: 0.4, cacheWrite: 5, output: 15 },
  ),
  "gpt-6-luna": gpt(
    { input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5 },
    { input: 0.2, cacheRead: 0.02, cacheWrite: 0.25, output: 0.75 },
  ),
  "gpt-5.6-sol": change(
    "2026-08-21T21:00:00Z",
    gpt(
      { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 30 },
      { input: 10, cacheRead: 1, cacheWrite: 12.5, output: 45 },
    ),
    gpt(
      { input: 4, cacheRead: 0.4, cacheWrite: 5, output: 20 },
      { input: 8, cacheRead: 0.8, cacheWrite: 10, output: 30 },
    ),
  ),
  "gpt-5.6-terra": change(
    terraLunaCut,
    gpt(
      { input: 2.5, cacheRead: 0.25, cacheWrite: 3.125, output: 15 },
      { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 22.5 },
    ),
    gpt(
      { input: 2, cacheRead: 0.2, cacheWrite: 2.5, output: 12 },
      { input: 4, cacheRead: 0.4, cacheWrite: 5, output: 18 },
    ),
  ),
  "gpt-5.6-luna": change(
    terraLunaCut,
    gpt(
      { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 6 },
      { input: 2, cacheRead: 0.2, cacheWrite: 2.5, output: 9 },
    ),
    gpt(
      { input: 0.2, cacheRead: 0.02, cacheWrite: 0.25, output: 1.2 },
      { input: 0.4, cacheRead: 0.04, cacheWrite: 0.5, output: 1.8 },
    ),
  ),
  "gpt-5.5": gpt({ input: 5, cacheRead: 0.5, output: 30 }, { input: 10, cacheRead: 1, output: 45 }),
  "gpt-5.5-pro": pro,
  "gpt-5.4": gpt(
    { input: 2.5, cacheRead: 0.25, output: 15 },
    { input: 5, cacheRead: 0.5, output: 22.5 },
  ),
  "gpt-5.4-mini": gpt({ input: 0.75, cacheRead: 0.075, output: 4.5 }),
  "gpt-5.4-nano": gpt({ input: 0.2, cacheRead: 0.02, output: 1.25 }),
  "gpt-5.4-pro": pro,
  "gpt-5.3-codex": codex,
  "gpt-5.2": gpt(codex),
  "gpt-5.2-codex": codex,
  "gpt-5.1": gpt(codex5),
  "gpt-5.1-codex-max": codex5,
  "gpt-5.1-codex": { input: 1.25, cacheRead: 0.13, output: 10 },
  "gpt-5.1-codex-mini": mini,
  "gpt-5": gpt(codex5),
  "gpt-5-codex": codex5,
  "gpt-5-mini": gpt(mini),
  "gpt-5-nano": gpt({ input: 0.05, cacheRead: 0.005, output: 0.4 }),
} satisfies Record<string, Pricing>;

const fable = {
  input: 10,
  cacheRead: 1,
  cacheWrite5m: 12.5,
  cacheWrite1h: 20,
  output: 50,
};
const fable51 = { ...fable, cacheRead: 0.25 };
const opus55 = {
  input: 4,
  cacheRead: 0.2,
  cacheWrite5m: 5,
  cacheWrite1h: 8,
  output: 20,
};
const opus = {
  input: 5,
  cacheRead: 0.5,
  cacheWrite5m: 6.25,
  cacheWrite1h: 10,
  output: 25,
};
const opus4 = {
  input: 15,
  cacheRead: 1.5,
  cacheWrite5m: 18.75,
  cacheWrite1h: 30,
  output: 75,
};
const sonnet = {
  input: 2,
  cacheRead: 0.2,
  cacheWrite5m: 2.5,
  cacheWrite1h: 4,
  output: 10,
};
const sonnet55 = { ...sonnet, cacheRead: 0.1 };
const sonnet4 = {
  input: 3,
  cacheRead: 0.3,
  cacheWrite5m: 3.75,
  cacheWrite1h: 6,
  output: 15,
};

const anthropic = {
  "claude-fable-5-2": {
    input: 8,
    cacheRead: 0.2,
    cacheWrite5m: 10,
    cacheWrite1h: 16,
    output: 40,
  },
  "claude-fable-5": fable,
  "claude-fable-5-1": fable51,
  "claude-mythos-5": fable,
  "claude-mythos-5-1": fable51,
  "claude-opus-5-6": opus55,
  "claude-opus-5-5": opus55,
  "claude-opus-5": opus,
  "claude-opus-4-8": opus,
  "claude-opus-4-7": opus,
  "claude-opus-4-6": opus,
  "claude-opus-4-5": opus,
  "claude-opus-4-1": opus4,
  "claude-opus-4": opus4,
  "claude-sonnet-5-6": sonnet55,
  "claude-sonnet-5-5": sonnet55,
  "claude-sonnet-5": sonnet,
  "claude-sonnet-4-6": sonnet4,
  "claude-sonnet-4-5": sonnet4,
  "claude-sonnet-4": sonnet4,
  "claude-haiku-5-5": {
    standard: {
      input: 0.1,
      cacheRead: 0.01,
      cacheWrite5m: 0.125,
      cacheWrite1h: 0.2,
      output: 0.5,
    },
    longFrom: 100_001,
    long: {
      input: 0.5,
      cacheRead: 0.05,
      cacheWrite5m: 0.625,
      cacheWrite1h: 1,
      output: 2.5,
    },
  },
  "claude-haiku-4-5": {
    input: 1,
    cacheRead: 0.1,
    cacheWrite5m: 1.25,
    cacheWrite1h: 2,
    output: 5,
  },
  "claude-haiku-3-5": {
    input: 0.8,
    cacheRead: 0.08,
    cacheWrite5m: 1,
    cacheWrite1h: 1.6,
    output: 4,
  },
} satisfies Record<string, Pricing>;

const carbon = change(
  "2026-12-01T00:00:00Z",
  {
    input: 2,
    cacheRead: 0.1,
    output: 10,
  },
  { input: 4, cacheRead: 0.2, output: 20 },
);
const flash = change(
  "2027-01-01T00:00:00Z",
  {
    input: 0.75,
    cacheRead: 0.075,
    output: 3.75,
  },
  { input: 1.5, cacheRead: 0.15, output: 7.5 },
);
const geminiPro = {
  standard: { input: 2, cacheRead: 0.2, output: 12 },
  longFrom: 200_001,
  long: { input: 4, cacheRead: 0.4, output: 18 },
};
const grokWrites = { cacheWrite5m: 0, cacheWrite1h: 0 };
const grok46 = {
  standard: { input: 2, cacheRead: 0.5, output: 6, ...grokWrites },
  longFrom: 200_000,
  long: { input: 4, cacheRead: 1, output: 12, ...grokWrites },
};
const glm = { input: 1.4, cacheRead: 0.26, output: 4.4 };
const spark = { input: 1.25, cacheRead: 0.15, output: 4.25 };

const other = {
  "gemini-4-carbon": carbon,
  "gemini-4-neon": { input: 3, cacheRead: 0.15, output: 15 },
  "gemini-4-hydrogen": { input: 1.5, cacheRead: 0.075, output: 7.5 },
  "gemini-4-argon": carbon,
  "gemini-3.1-pro": geminiPro,
  "gemini-3.1-pro-preview": geminiPro,
  "gemini-3.8-flash": flash,
  "gemini-3.7-flash": flash,
  "gemini-3.6-flash": flash,
  "grok-4-7": grok46,
  "grok-4-6": grok46,
  "grok-4-5": {
    standard: { input: 2, cacheRead: 0.3, output: 6, ...grokWrites },
    longFrom: 200_000,
    long: { input: 4, cacheRead: 0.6, output: 12, ...grokWrites },
  },
  "grok-build-0.1": {
    standard: { input: 1, cacheRead: 0.2, output: 2, ...grokWrites },
    longFrom: 200_000,
    long: { input: 2, cacheRead: 0.4, output: 4, ...grokWrites },
  },
  "kimi-k3": { input: 3, cacheRead: 0.3, cacheWrite: 3, output: 15 },
  "kimi-k2.7-code": {
    input: 0.95,
    cacheRead: 0.19,
    cacheWrite: 0.95,
    output: 4,
  },
  "kimi-k2.6": { input: 0.95, cacheRead: 0.16, cacheWrite: 0.95, output: 4 },
  "kimi-k2.5": { input: 0.6, cacheRead: 0.1, cacheWrite: 0.6, output: 3 },
  "glm-5.3": glm,
  "glm-5.2": glm,
  "glm-5.1": glm,
  "glm-5": { input: 1, cacheRead: 0.2, output: 3.2 },
  "minimax-m3": {
    standard: { input: 0.3, cacheRead: 0.06, cacheWrite: 0.3, output: 1.2 },
    longFrom: 512_000,
    long: { input: 0.6, cacheRead: 0.12, cacheWrite: 0.6, output: 2.4 },
  },
  "minimax-m2.7": {
    input: 0.3,
    cacheRead: 0.06,
    cacheWrite: 0.375,
    output: 1.2,
  },
  "minimax-m2.5": {
    input: 0.3,
    cacheRead: 0.03,
    cacheWrite: 0.375,
    output: 1.2,
  },
  "muse-spark-1.3-contributor": { input: 0.1, cacheRead: 0.002, output: 0.2 },
  "muse-spark-1.3": spark,
  "muse-spark-1.2": spark,
} satisfies Record<string, Pricing>;

const catalog = new Map<string, Pricing>(Object.entries({ ...openai, ...anthropic, ...other }));
export const pricedModelIDs = [...catalog.keys()];
export const modelGroups = {
  OpenAI: Object.keys(openai),
  Anthropic: Object.keys(anthropic),
  Other: Object.keys(other),
};

export function modelRateCard(
  model: string,
  timestamp: number,
  inputTokens: number,
  provider?: string,
): ModelRateCard | undefined {
  if (/(?:^|[^a-z0-9])free(?:$|[^a-z0-9])/i.test(model)) return freeRates;
  const id = canonicalModelId(model);
  let pricing = catalog.get(id);
  // Prefer real model suffixes like codex-max over Cursor routing options.
  if (!pricing && provider?.toLowerCase() === "cursor") {
    pricing = catalog.get(canonicalModelId(id.replace(/-(?:high|medium|low|max|fast|slow)$/, "")));
  }
  if (!pricing) return undefined;
  const rates =
    "from" in pricing ? (timestamp >= pricing.from ? pricing.after : pricing.before) : pricing;
  if ("longFrom" in rates) {
    return inputTokens >= rates.longFrom ? rates.long : rates.standard;
  }
  return rates;
}

export type ModelCallCostBreakdown = {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
};

export function computeModelCallCostBreakdown(
  tokens: TokenUsage,
  model: string,
  timestamp: number,
  provider?: string,
): ModelCallCostBreakdown | undefined {
  const rates = modelRateCard(model, timestamp, contextSize(tokens), provider);
  if (!rates) return undefined;
  if (rates === freeRates) {
    return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  }
  const categorizedTokens =
    tokens.uncachedInput +
    tokens.cacheRead +
    (tokens.cacheWrite ?? 0) +
    tokens.output +
    tokens.reasoning;
  if (tokens.processed > 0 && categorizedTokens === 0) return undefined;

  const cacheWrite = computeCacheWriteCost(tokens, rates);
  if (cacheWrite === undefined) return undefined;
  return {
    input: (tokens.uncachedInput * rates.input) / 1_000_000,
    cacheRead: (tokens.cacheRead * rates.cacheRead) / 1_000_000,
    cacheWrite,
    output: ((tokens.output + tokens.reasoning) * rates.output) / 1_000_000,
  };
}

export function computeModelCallCost(
  tokens: TokenUsage,
  model: string,
  timestamp: number,
  provider?: string,
) {
  const breakdown = computeModelCallCostBreakdown(tokens, model, timestamp, provider);
  return breakdown === undefined
    ? undefined
    : breakdown.input + breakdown.cacheRead + breakdown.cacheWrite + breakdown.output;
}
