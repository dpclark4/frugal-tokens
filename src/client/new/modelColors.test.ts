import { test } from "vitest";
import { modelMetadata } from "../../shared/modelMetadata.ts";
import { modelColor } from "./modelColors.ts";

function color(model: string) {
  return modelColor({ model, ...modelMetadata(model) });
}

function lightness(model: string) {
  return Number(color(model).match(/^oklch\((\S+)/)?.[1]);
}

function hue(model: string) {
  return Number(color(model).match(/^oklch\(\S+\s+\S+\s+(\S+)\)$/)?.[1]);
}

test("reference pricing makes Astra darker than Sol and Sol darker than Luna", () => {
  if (
    !(lightness("gpt-6-astra") < lightness("gpt-6-sol")) ||
    !(lightness("gpt-6-sol") < lightness("gpt-6-luna"))
  )
    throw new Error("OpenAI shades must follow reference prices");
});

test("Astra and Sol have a stronger lightness separation", () => {
  if (lightness("gpt-6.2-sol") - lightness("gpt-6.2-astra") < 0.12) {
    throw new Error("Astra and Sol need distinct lightness levels");
  }
  if (Math.abs(lightness("gpt-5.5-pro") - 0.55) > 1e-10) {
    throw new Error("Prices at or above the peak must clamp to the darkest shade");
  }
});

test("reference pricing compares Anthropic families with visible separation", () => {
  if (lightness("claude-opus-5-6") - lightness("claude-fable-5-2") < 0.08) {
    throw new Error("Fable and Opus must have a clearly visible lightness separation");
  }
});

test("older generations within the same tier step lighter", () => {
  if (!(lightness("gpt-6.2-astra") < lightness("gpt-6-astra"))) {
    throw new Error("Older GPT Astra generation must be lighter than newer");
  }
  if (!(lightness("claude-fable-5-2") < lightness("claude-fable-5-1"))) {
    throw new Error("Older Claude Fable generation must be lighter than newer");
  }
  if (!(lightness("claude-opus-5-6") < lightness("claude-opus-5-5"))) {
    throw new Error("Older Claude Opus 5.x generation must be lighter than newer");
  }
  if (!(lightness("claude-sonnet-5-6") < lightness("claude-sonnet-5-5"))) {
    throw new Error("Older Claude Sonnet 5.x generation must be lighter than newer");
  }
  if (!(lightness("grok-4-7") < lightness("grok-4-6"))) {
    throw new Error("Older Grok generation must be lighter than newer");
  }
  if (
    !(lightness("claude-opus-4-7") < lightness("claude-opus-4-6")) ||
    !(lightness("claude-opus-4-6") < lightness("claude-opus-4-5"))
  ) {
    throw new Error("Multiple older Opus generations must remain distinct");
  }
  if (!(lightness("kimi-k3") < lightness("kimi-k2.7-code"))) {
    throw new Error("Kimi K3 must parse as newer and darker than K2.7");
  }
});

test("budget models at different price points remain distinct", () => {
  const budgetModels = ["gpt-6.1-terra", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-6-luna"];
  const uniqueColors = new Set(budgetModels.map(color));
  if (uniqueColors.size !== budgetModels.length) {
    throw new Error("Budget OpenAI models must not collapse to identical shades");
  }
});

test("Google Gemini models use the green provider hue family", () => {
  const neonHue = hue("gemini-4-neon");
  if (!(neonHue >= 135 && neonHue <= 165)) {
    throw new Error(`Expected Gemini to use green hue, got ${neonHue}`);
  }
  if (color("gemini-4-neon") === "oklch(0.68 0.025 210)") {
    throw new Error("Gemini must not fall back to the neutral Other palette");
  }
});

test("Cursor routing and quality aliases use the base model shade", () => {
  for (const base of ["claude-sonnet-4-6", "gpt-5.1-codex-max"]) {
    for (const suffix of ["high", "medium", "low", "max", "fast", "slow"]) {
      if (color(`${base}-${suffix}`) !== color(base)) {
        throw new Error(`${base}-${suffix} must use its base model's rates`);
      }
    }
  }
  if (color("gpt-99-unknown-high") !== "oklch(0.68 0.025 254)") {
    throw new Error("Unsupported Cursor aliases must keep the fallback shade");
  }
});

test("unknown rates use a muted provider hue", () => {
  if (color("gpt-99-unknown") !== "oklch(0.68 0.025 254)") {
    throw new Error("Unknown OpenAI models must retain a muted blue hue");
  }
});

test("free and expensive models remain on the bounded scale", () => {
  if (lightness("gpt-free") !== 0.86) {
    throw new Error("Free models must use the lightest shade");
  }
  for (const model of ["gpt-6-luna", "gpt-6-astra", "gpt-5.5-pro"]) {
    const value = lightness(model);
    if (!(value >= 0.55 && value <= 0.86)) {
      throw new Error(`${model} is outside the fixed lightness range`);
    }
  }
});

test("colors are independent of selection, order, and tier metadata", () => {
  const models = ["gpt-6-astra", "gpt-6-sol", "gpt-6-luna"];
  const all = models.map(color);
  const filtered = models.toReversed().filter((model) => model !== "gpt-6-sol");
  for (const model of filtered) {
    if (color(model) !== all[models.indexOf(model)]) {
      throw new Error("Filtering must not change model colors");
    }
  }
  const model = { model: "gpt-6-astra", ...modelMetadata("gpt-6-astra") };
  const changedTier = { ...model, tier: "nano", tierRank: 3, generation: "1" };
  if (modelColor(model) !== modelColor(changedTier)) {
    throw new Error("Only provider and reference pricing should determine color");
  }
});
