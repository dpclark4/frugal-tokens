import { canonicalModelId } from "./modelNames.ts";

export const modelProviderValues = [
  "anthropic",
  "openai",
  "google",
  "xai",
  "moonshot",
  "other",
] as const;

export type ModelProvider = (typeof modelProviderValues)[number];

export type ModelMetadata = {
  provider: ModelProvider;
  tier: string;
  tierRank: number;
  generation?: string;
  variant?: string;
};

function versionAfter(value: string, marker: RegExp) {
  return value.match(marker)?.[1]?.replaceAll("-", ".");
}

// Default to rank 1, or Sonnet (rank 2) for Claude.
const tierRanks = new Map([
  ["fable", 0],
  ["mythos", 0],
  ["astra", 0],
  ["pro", 0],
  ["neon", 0],
  ["opus", 1],
  ["terra", 2],
  ["mini", 2],
  ["hydrogen", 2],
  ["flash", 2],
  ["haiku", 3],
  ["luna", 3],
  ["nano", 3],
]);

/** Normalize model identity for analytics without assigning presentation colors. */
export function modelMetadata(model: string): ModelMetadata {
  const id = canonicalModelId(model).toLowerCase();

  if (id.startsWith("claude-")) {
    const match = id.match(
      /^claude-(fable|mythos|opus|sonnet|haiku)-(\d+(?:-\d+)?)?/,
    );
    const tier = match?.[1] ?? "other";
    return {
      provider: "anthropic",
      tier,
      tierRank: tierRanks.get(tier) ?? 2,
      generation: match?.[2]?.replaceAll("-", "."),
    };
  }

  if (/^(?:gpt|o\d|chatgpt)-/.test(id)) {
    const namedTier = id.match(/-(astra|sol|terra|luna)(?:-|$)/)?.[1];
    const variant = id.match(/-(pro|max|mini|nano)(?:-|$)/)?.[1];
    const tier = namedTier ?? variant ??
      (id.includes("codex") ? "codex" : "standard");
    return {
      provider: "openai",
      tier,
      tierRank: tierRanks.get(tier) ?? 1,
      generation: versionAfter(id, /^(?:gpt|o|chatgpt)-?(\d+(?:[.-]\d+)?)/),
      variant,
    };
  }

  if (id.startsWith("gemini-")) {
    const tier = id.match(/-(neon|carbon|argon|hydrogen|pro|flash)(?:-|$)/)
      ?.[1] ?? "other";
    return {
      provider: "google",
      tier,
      tierRank: tierRanks.get(tier) ?? 1,
      generation: versionAfter(id, /^gemini-(\d+(?:[.-]\d+)?)/),
    };
  }

  const grok = id.startsWith("grok-");
  if (grok || /^(?:kimi|moonshot)-/.test(id)) {
    const variant = id.includes("mini") ? "mini" : undefined;
    return {
      provider: grok ? "xai" : "moonshot",
      tier: variant ?? (grok ? "grok" : "kimi"),
      tierRank: variant ? 2 : 1,
      generation: grok
        ? versionAfter(id, /^grok-(\d+(?:[.-]\d+)?)/)
        : id.match(/^(?:kimi|moonshot)-([^-/]+)/)?.[1],
      variant,
    };
  }

  return { provider: "other", tier: "other", tierRank: 1 };
}
