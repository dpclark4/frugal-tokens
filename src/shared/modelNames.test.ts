import { strictEqual } from "node:assert/strict";
import { test } from "vitest";
import { canonicalModelId, displayModelName } from "./modelNames.ts";

test("normalizes aliases without merging distinct variants", () => {
  const cases = {
    "us.anthropic.claude-opus-4-7-v1:0": "claude-opus-4-7",
    "anthropic/claude-opus-4.7": "claude-opus-4-7",
    "claude-opus-4-7-20260101": "claude-opus-4-7",
    "openai/gpt-6.3-astra": "gpt-6.3-astra",
    "google/gemini-4-neon@1m": "gemini-4-neon",
    "gemini-3.1-pro-preview": "gemini-3.1-pro-preview",
    "xai/grok-4.7": "grok-4-7",
    "xai/grok-4.6": "grok-4-6",
    "grok-build-0.1": "grok-build-0.1",
    "custom/Future-v1": "custom/future-v1",
    "Qwen/Qwen3-Max": "qwen/qwen3-max",
    "gpt-5.1-codex-max": "gpt-5.1-codex-max",
  };
  for (const [alias, id] of Object.entries(cases)) {
    strictEqual(canonicalModelId(alias), id, alias);
    strictEqual(canonicalModelId(id), id);
    strictEqual(displayModelName(alias), displayModelName(id));
  }
});

test("formats model families and unseen generations without a registry", () => {
  const cases = {
    all: "All models",
    Other: "Other",
    "gpt-6.3-astra": "GPT 6.3 Astra",
    "openai/gpt-6.3-astra": "GPT 6.3 Astra",
    "gpt-9.1-future": "GPT 9.1 Future",
    "claude-opus-9-12": "Claude Opus 9.12",
    "grok-8-10": "Grok 8.10",
    "us.anthropic.claude-opus-4-7-v1:0": "Claude Opus 4.7",
    "anthropic/claude-opus-4.8": "Claude Opus 4.8",
    "z-ai/glm-5.1": "GLM 5.1",
    "claude-opus-5-6": "Claude Opus 5.6",
    "anthropic/claude-opus-5.6": "Claude Opus 5.6",
    "claude-opus-5-5": "Claude Opus 5.5",
    "claude-opus-5": "Claude Opus 5",
    "claude-fable-5.2": "Claude Fable 5.2",
    "claude-fable-5.1": "Claude Fable 5.1",
    "claude-mythos-5-1": "Claude Mythos 5.1",
    "claude-sonnet-5-6": "Claude Sonnet 5.6",
    "anthropic/claude-sonnet-5.6": "Claude Sonnet 5.6",
    "claude-sonnet-5-5": "Claude Sonnet 5.5",
    "anthropic/claude-sonnet-5.5": "Claude Sonnet 5.5",
    "claude-sonnet-5": "Claude Sonnet 5",
    "claude-haiku-5-5": "Claude Haiku 5.5",
    "anthropic/claude-haiku-5.5": "Claude Haiku 5.5",
    "us.anthropic.claude-haiku-5-5-v1:0": "Claude Haiku 5.5",
    "claude-haiku-4-5": "Claude Haiku 4.5",
    "claude-haiku-4-5-20251001": "Claude Haiku 4.5",
    "claude-haiku-4-5-20251201": "Claude Haiku 4.5",
    "gpt-6.2-astra": "GPT 6.2 Astra",
    "openai/gpt-6.2-astra": "GPT 6.2 Astra",
    "gpt-6.2-sol": "GPT 6.2 Sol",
    "openai/gpt-6.2-sol": "GPT 6.2 Sol",
    "gpt-6-astra": "GPT 6 Astra",
    "gpt-6.1-sol": "GPT 6.1 Sol",
    "openai/gpt-6.1-sol": "GPT 6.1 Sol",
    "gpt-6.1-terra": "GPT 6.1 Terra",
    "openai/gpt-6.1-terra": "GPT 6.1 Terra",
    "gpt-6-sol": "GPT 6 Sol",
    "gpt-6-luna": "GPT 6 Luna",
    "gpt-5.6-terra": "GPT 5.6 Terra",
    "grok-4-5": "Grok 4.5",
    "grok-4-6": "Grok 4.6",
    "grok-4.6": "Grok 4.6",
    "grok-4-7": "Grok 4.7",
    "grok-4.7": "Grok 4.7",
    "kimi-k3": "Kimi K3",
    "moonshotai/kimi-k3": "Kimi K3",
    "kimi-k2.7-code": "Kimi K2.7 Code",
    "minimax/minimax-m3": "MiniMax M3",
    "deepseek/deepseek-v4.1-flash-1017": "DeepSeek V4.1 Flash 1017",
    "deepseek-v4.1-flash-1017": "DeepSeek V4.1 Flash 1017",
    "grok-build-0.1": "Grok Build 0.1",
    "muse-spark-1.2": "Muse Spark 1.2",
    "muse-spark-1.3": "Muse Spark 1.3",
    "meta/muse-spark-1.3": "Muse Spark 1.3",
    "muse-spark-1.3-contributor": "Muse Spark 1.3 Contributor",
    "meta/muse-spark-1.3-contributor": "Muse Spark 1.3 Contributor",
    "gemini-4-argon": "Gemini 4 Argon",
    "google/gemini-4-argon": "Gemini 4 Argon",
    "gemini-3.8-flash": "Gemini 3.8 Flash",
    "google/gemini-3.7-flash": "Gemini 3.7 Flash",
    "gemini-3.6-flash": "Gemini 3.6 Flash",
    "gemini-4-neon": "Gemini 4 Neon",
    "gemini-4-neon@300k": "Gemini 4 Neon",
    "gemini-4-neon@1m": "Gemini 4 Neon",
    "gemini-4-carbon": "Gemini 4 Carbon",
    "gemini-4-hydrogen": "Gemini 4 Hydrogen",
    "gemini-3.1-pro": "Gemini 3.1 Pro",
    "grok-4.7@500k": "Grok 4.7@500k",
  };
  for (const [id, expected] of Object.entries(cases)) {
    strictEqual(displayModelName(id), expected, id);
  }
});
