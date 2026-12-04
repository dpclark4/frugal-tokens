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

function anthropicTierRank(family?: string) {
  switch (family) {
    case "fable":
    case "mythos":
      return 0;
    case "opus":
      return 1;
    case "haiku":
      return 3;
    default:
      return 2;
  }
}

function openAITierRank(tier: string) {
  switch (tier) {
    case "pro":
    case "astra":
      return 0;
    case "sol":
    case "max":
    case "codex":
    case "standard":
      return 1;
    case "terra":
    case "mini":
      return 2;
    case "luna":
    case "nano":
      return 3;
    default:
      return 1;
  }
}

function googleTierRank(tier?: string) {
  switch (tier) {
    case "neon":
    case "pro":
      return 0;
    case "carbon":
    case "argon":
      return 1;
    case "hydrogen":
    case "flash":
      return 2;
    default:
      return 1;
  }
}

/** Normalize model identity for analytics without assigning presentation colors. */
export function modelMetadata(model: string): ModelMetadata {
  const id = canonicalModelId(model);

  if (id.startsWith("claude-")) {
    const family = id.match(/^claude-(fable|mythos|opus|sonnet|haiku)-/)?.[1];
    return {
      provider: "anthropic",
      tier: family ?? "other",
      tierRank: anthropicTierRank(family),
      generation: versionAfter(
        id,
        /^claude-(?:fable|mythos|opus|sonnet|haiku)-(\d+(?:-\d+)?)/,
      ),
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
      tierRank: openAITierRank(tier),
      generation: versionAfter(id, /^(?:gpt|o|chatgpt)-?(\d+(?:[.-]\d+)?)/),
      variant,
    };
  }

  if (id.startsWith("gemini-")) {
    const tier = id.match(/-(neon|carbon|argon|hydrogen|pro|flash)(?:-|$)/)
      ?.[1];
    return {
      provider: "google",
      tier: tier ?? "other",
      tierRank: googleTierRank(tier),
      generation: versionAfter(id, /^gemini-(\d+(?:[.-]\d+)?)/),
    };
  }

  if (id.startsWith("grok-")) {
    return {
      provider: "xai",
      tier: id.includes("mini") ? "mini" : "grok",
      tierRank: id.includes("mini") ? 2 : 1,
      generation: versionAfter(id, /^grok-(\d+(?:[.-]\d+)?)/),
      variant: id.includes("mini") ? "mini" : undefined,
    };
  }

  if (/^(?:kimi|moonshot)-/.test(id)) {
    return {
      provider: "moonshot",
      tier: id.includes("mini") ? "mini" : "kimi",
      tierRank: id.includes("mini") ? 2 : 1,
      generation: id.match(/^(?:kimi|moonshot)-([^-/]+)/)?.[1],
      variant: id.includes("mini") ? "mini" : undefined,
    };
  }

  return { provider: "other", tier: "other", tierRank: 1 };
}
