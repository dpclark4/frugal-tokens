const brandNames = new Map([
  ["gpt", "GPT"],
  ["openai", "OpenAI"],
  ["glm", "GLM"],
  ["deepseek", "DeepSeek"],
  ["moonshotai", "MoonshotAI"],
  ["minimax", "MiniMax"],
  ["ai", "AI"],
]);

/** Normalize provider aliases for lookup and aggregation, never for storage. */
export function canonicalModelId(model: string) {
  // Includes routed Bedrock IDs such as us.anthropic.claude-opus-4-7-v1:0.
  const normalized = model.toLowerCase();
  const id = normalized.match(
    /(?:claude|gemini|gpt|grok|kimi|glm|minimax|muse|deepseek)-.*/,
  )?.[0];
  if (!id) return normalized;
  const base = id.startsWith("gemini-")
    ? id.replace(/@\d+(?:\.\d+)?[km]$/, "")
    : id;
  return base
    .replace(/[-_]\d{8}(?:-v\d+(?::\d+)?)?$/, "")
    .replace(/-v\d+(?::\d+)?$/, "")
    .replace(/^(claude-[a-z]+-\d+|grok-\d+)\.(\d+)$/, "$1-$2");
}

/** Format versions without maintaining a second list of supported models. */
export function displayModelName(model: string) {
  if (model === "all") return "All models";
  if (model === "Other") return model;

  return canonicalModelId(model)
    .replace(/^(claude-[a-z]+-\d+|grok-\d+)-(\d+)$/, "$1.$2")
    .split(/[-_/]/)
    .map((part) =>
      brandNames.get(part) ?? part.charAt(0).toUpperCase() + part.slice(1)
    )
    .join(" ");
}
