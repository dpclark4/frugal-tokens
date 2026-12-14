import {
  counterfactualModelIDs,
  modelRateCard,
} from "../../shared/modelPricing.ts";
import { modelMetadata } from "../../shared/modelMetadata.ts";
import type { SpendCompositionData } from "../../shared/sessionSchemas.ts";

type CompositionModel = SpendCompositionData["models"][number];
export type ModelColorIdentity = Pick<CompositionModel, "model" | "provider">;

const providers = {
  openai: { hue: 254, chroma: 0.125, hueDrift: -18 },
  anthropic: { hue: 46, chroma: 0.145, hueDrift: 20 },
  google: { hue: 154, chroma: 0.12, hueDrift: -12 },
  xai: { hue: 315, chroma: 0.1, hueDrift: -12 },
  moonshot: { hue: 190, chroma: 0.095, hueDrift: 10 },
  other: { hue: 210, chroma: 0.025, hueDrift: 0 },
} satisfies Record<
  CompositionModel["provider"],
  { hue: number; chroma: number; hueDrift: number }
>;

const kneeDoublings = Math.log2(18 / 4);
const cheapSpanDoublings = Math.log2(4 / 0.1);

function parseGeneration(generation?: string): number[] {
  if (!generation) return [0];
  return generation.split(".").map((part) => {
    const match = part.match(/\d+/);
    return match ? Number.parseInt(match[0], 10) : 0;
  });
}

function compareGenerationDesc(a?: string, b?: string): number {
  const left = parseGeneration(a);
  const right = parseGeneration(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const diff = (right[i] ?? 0) - (left[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

const generationAgeByTier = (() => {
  const buckets = new Map<string, Set<string>>();
  for (const id of counterfactualModelIDs) {
    const meta = modelMetadata(id);
    if (!meta.generation) continue;
    const key = `${meta.provider}:${meta.tier}`;
    let generations = buckets.get(key);
    if (!generations) {
      generations = new Set();
      buckets.set(key, generations);
    }
    generations.add(meta.generation);
  }
  const index = new Map<string, number>();
  for (const [key, generations] of buckets) {
    const sorted = [...generations].toSorted(compareGenerationDesc);
    sorted.forEach((generation, rank) =>
      index.set(`${key}:${generation}`, rank)
    );
  }
  return index;
})();

function generationAge(model: string): number {
  const meta = modelMetadata(model);
  if (!meta.generation) return 0;
  return generationAgeByTier.get(
    `${meta.provider}:${meta.tier}:${meta.generation}`,
  ) ?? 0;
}

/**
 * Provider owns the hue family; reference token price owns lightness (each 2x
 * cheaper step lifts lightness by 0.10 from a 0.55 floor to 0.86) with subtle
 * analogous hue drift as shades lighten. Within the same provider tier, older
 * generations step lighter so adjacent models remain distinct even after price
 * cuts, while staying independent of selection or visible peers.
 */
export function modelColor(model: ModelColorIdentity) {
  const palette = providers[model.provider];
  // Composition retains model IDs, but not the originating Cursor provider.
  // Prefer exact rates so real suffixes (such as codex-max) remain intact.
  const rates = modelRateCard(model.model, Number.POSITIVE_INFINITY, 0) ??
    modelRateCard(model.model, Number.POSITIVE_INFINITY, 0, "cursor");
  if (!rates) return `oklch(0.68 0.025 ${palette.hue})`;

  const price = Math.max(0.1, 0.75 * rates.input + 0.25 * rates.output);
  const doublingsBelowPeak = Math.max(0, Math.log2(18 / price));
  // Steep ramp above $4/M (0.55 -> 0.75) for clear frontier separation,
  // then a gentler ramp down to $0.10/M (0.75 -> 0.86) so cheap tiers stay distinct.
  const baseLightness = doublingsBelowPeak <= kneeDoublings
    ? 0.55 + doublingsBelowPeak * (0.2 / kneeDoublings)
    : 0.75 +
      Math.min(1, (doublingsBelowPeak - kneeDoublings) / cheapSpanDoublings) *
        0.11;
  const age = generationAge(model.model);
  // Limit the shift for dark models so older generations retain tier contrast.
  const lightness = baseLightness +
    Math.min(0.05 * age, (0.86 - baseLightness) * (1 - Math.pow(0.7, age)));
  const t = Math.max(0, Math.min(1, (lightness - 0.55) / (0.86 - 0.55)));
  const chroma = palette.chroma * (1 - t * 0.34);
  const hue = palette.hue + t * palette.hueDrift;
  return `oklch(${lightness} ${chroma} ${hue})`;
}

export const otherModelColor = "oklch(0.68 0.025 210)";

const minorModelSlateHues = [195, 210, 225, 235] as const;

/** Give unknown models stable tooltip markers without promoting them to chart colors. */
export function minorModelColor(model: string) {
  let hash = 0;
  for (const character of model) {
    hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  }
  const hue = minorModelSlateHues[hash % minorModelSlateHues.length];
  const lightness = 0.62 + (hash % 4) * 0.035;
  return `oklch(${lightness} 0.03 ${hue})`;
}
