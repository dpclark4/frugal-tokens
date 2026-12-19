import { fileURLToPath } from "node:url";
import { z } from "zod";
import { type JsonValue, jsonValueSchema } from "../shared/json.ts";
import { modelMetadata } from "../shared/modelMetadata.ts";
import { modelRateCard } from "../shared/modelPricing.ts";
import type { TokenUsage } from "../shared/sessionSchemas.ts";
import {
  numberCheckpointItems,
  objectValue,
  stringValue,
  textCheckpointItem,
} from "./compactionImport.ts";
import type {
  CompactionDetailImport,
  ConversationCallImport,
  ConversationContentImport,
  ConversationContextEventImport,
  ConversationToolImport,
  ConversationTurnImport,
  LinearConversationImport,
  ReasoningSettingImport,
} from "./conversationImportTypes.ts";
import type { ProjectionCheckpoint } from "./sourceArtifactRepository.ts";

const contentPreviewLimit = 2_048;

const ampContentBlockSchema = z
  .object({
    type: z.string(),
    text: z.string().optional(),
    hidden: z.boolean().optional(),
    thinking: z.string().optional(),
    summary: z
      .union([
        z.string(),
        z
          .object({
            type: z.string().nullish(),
            summary: z.string().nullish(),
          })
          .passthrough(),
      ])
      .nullish(),
    startTime: z.union([z.number(), z.string()]).nullish(),
    finalTime: z.union([z.number(), z.string()]).nullish(),
    source: z
      .object({
        type: z.string().optional(),
        media_type: z.string().optional(),
        mimeType: z.string().optional(),
        url: z.string().optional(),
      })
      .passthrough()
      .nullish(),
    id: z.string().optional(),
    name: z.string().optional(),
    input: jsonValueSchema.optional(),
    toolUseID: z.string().optional(),
    run: z
      .object({
        status: z.string().nullish(),
        result: jsonValueSchema.optional(),
        error: jsonValueSchema.optional(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

const ampUsageSchema = z
  .object({
    model: z.string().nullish(),
    timestamp: z.string().nullish(),
    inputTokens: z.number().int().nonnegative().nullish(),
    outputTokens: z.number().int().nonnegative().nullish(),
    cacheReadInputTokens: z.number().int().nonnegative().nullish(),
    cacheCreationInputTokens: z.number().int().nonnegative().nullish(),
  })
  .passthrough();

const ampMessageSchema = z
  .object({
    role: z.string(),
    messageId: z.union([z.number(), z.string()]).nullish(),
    protocolMessageID: z.string().nullish(),
    createdAt: z.string().nullish(),
    meta: z
      .object({
        sentAt: z.number().nullish(),
        fromExecutorThreadID: z.string().nullish(),
        fromToolUseID: z.string().nullish(),
      })
      .passthrough()
      .nullish(),
    state: z
      .object({
        type: z.string().nullish(),
        stopReason: z.string().nullish(),
      })
      .passthrough()
      .nullish(),
    usage: ampUsageSchema.nullish(),
    content: z.union([z.string(), z.array(ampContentBlockSchema)]).nullish(),
  })
  .passthrough();

const ampAgentStateSchema = z.union([
  z.string(),
  z.object({ state: z.string().nullish() }).passthrough(),
]);

export const ampThreadExportSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().nullish(),
    created: z.number().nullish(),
    updatedAt: z.string().nullish(),
    agentMode: z.string().nullish(),
    env: z
      .object({
        initial: z
          .object({
            workingDirectory: z.string().nullish(),
          })
          .passthrough()
          .nullish(),
      })
      .passthrough()
      .nullish(),
    meta: z
      .object({
        agentMode: z.string().nullish(),
        lastKnownAgentState: ampAgentStateSchema.nullish(),
        threadModel: z
          .object({
            model: z.string().nullish(),
            reasoningEffort: z.string().nullish(),
          })
          .passthrough()
          .nullish(),
      })
      .passthrough()
      .nullish(),
    messages: z.array(ampMessageSchema).default([]),
  })
  .passthrough();

export type AmpThreadExport = z.infer<typeof ampThreadExportSchema>;
type AmpMessage = z.infer<typeof ampMessageSchema>;
type AmpContentBlock = z.infer<typeof ampContentBlockSchema>;

function parseTimestamp(value: string | null | undefined, fallback: number): number {
  if (value !== undefined && value !== null) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function messageTimestamp(message: AmpMessage, fallback: number): number {
  if (message.createdAt !== undefined && message.createdAt !== null) {
    const parsed = Date.parse(message.createdAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  const sentAt = message.meta?.sentAt;
  if (sentAt !== undefined && sentAt !== null && Number.isFinite(sentAt)) {
    return sentAt;
  }
  return fallback;
}

function contentBlocks(message: AmpMessage): AmpContentBlock[] {
  if (Array.isArray(message.content)) return message.content;
  const text = stringValue(message.content);
  if (text !== undefined) {
    return [{ type: "text", text }];
  }
  return [];
}

function truncateText(text: string): Omit<ConversationContentImport, "kind"> {
  const truncated = text.length > contentPreviewLimit;
  return {
    preview: truncated ? text.slice(0, contentPreviewLimit) : text,
    originalLength: text.length,
    truncated,
  };
}

function serializedPreview(
  value: JsonValue | undefined,
): Omit<ConversationContentImport, "kind" | "mimeType" | "contentHash"> | undefined {
  if (value === undefined || value === null) return undefined;
  const text = stringValue(value) ?? JSON.stringify(value);
  if (!text) return undefined;
  return truncateText(text);
}

const numberSchema = z.number();

function parseOptionalTimestamp(value: number | string | null | undefined): number | undefined {
  if (value === undefined || value === null) return undefined;
  const numeric = numberSchema.safeParse(value);
  const parsed = numeric.success ? numeric.data : Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function visibleUserTexts(blocks: AmpContentBlock[]): string[] {
  return blocks.flatMap((block) =>
    block.type === "text" &&
    block.hidden !== true &&
    block.text !== undefined &&
    block.text.trim().length > 0
      ? [block.text]
      : [],
  );
}

function userImageBlocks(blocks: AmpContentBlock[]): AmpContentBlock[] {
  return blocks.filter((block) => block.type === "image");
}

function resolveProviderAndModel(
  rawUsageModel: string | null | undefined,
  threadModel: string | null | undefined,
) {
  const usageModel = rawUsageModel?.trim();
  const fallbackModel = threadModel?.trim();
  const raw = usageModel || fallbackModel || "unknown";
  const slashIndex = raw.indexOf("/");
  const explicitPrefix = slashIndex > 0 ? raw.slice(0, slashIndex) : undefined;
  const model = slashIndex > 0 ? raw.slice(slashIndex + 1) : raw;
  const inferred = modelMetadata(model).provider;
  if (inferred !== "other") {
    return { provider: inferred, model };
  }
  if (explicitPrefix) {
    return { provider: explicitPrefix, model };
  }
  if (fallbackModel?.includes("/")) {
    const threadSlash = fallbackModel.indexOf("/");
    const prefix = fallbackModel.slice(0, threadSlash);
    const threadModelName = fallbackModel.slice(threadSlash + 1);
    if (prefix && (!usageModel || threadModelName === model)) {
      return { provider: prefix, model };
    }
  }
  return { provider: "other", model };
}

function normalizeToolStatus(status: string | null | undefined): string {
  switch (status) {
    case "done":
    case "complete":
    case "completed":
      return "completed";
    case "error":
    case "failed":
      return "error";
    case "cancelled":
    case "canceled":
      return "cancelled";
    default:
      return status ?? "completed";
  }
}

function emptyTokens(): TokenUsage {
  return {
    uncachedInput: 0,
    cacheRead: 0,
    freshPrompt: 0,
    output: 0,
    reasoning: 0,
    processed: 0,
  };
}

function addTokens(target: TokenUsage, delta: TokenUsage) {
  target.uncachedInput += delta.uncachedInput;
  target.cacheRead += delta.cacheRead;
  if (delta.cacheWrite !== undefined) {
    target.cacheWrite = (target.cacheWrite ?? 0) + delta.cacheWrite;
  }
  target.freshPrompt += delta.freshPrompt;
  target.output += delta.output;
  target.reasoning += delta.reasoning;
  target.processed += delta.processed;
}

function threadReasoningSetting(
  thread: AmpThreadExport,
  observedAt: number,
): ReasoningSettingImport | undefined {
  const effort = thread.meta?.threadModel?.reasoningEffort?.trim();
  if (!effort) return undefined;
  return {
    settingName: "reasoningEffort",
    settingValue: effort,
    sourceFieldPath: "meta.threadModel.reasoningEffort",
    observedAt,
    provenance: "session_fallback",
  };
}

function normalizeWorkingDirectory(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

const summaryTextSchema = z.string();
const summaryObjectSchema = z.object({ summary: z.string().nullish() });

function ampCompactionDetails(
  blocks: AmpContentBlock[],
  sourceEntryID: string | undefined,
): CompactionDetailImport {
  for (const block of blocks) {
    if (block.type !== "summary") continue;
    const direct = summaryTextSchema.safeParse(block.summary);
    const nested = summaryObjectSchema.safeParse(block.summary);
    const summaryText = (
      direct.success
        ? direct.data
        : nested.success
          ? (nested.data.summary ?? undefined)
          : block.text
    )?.trim();
    if (summaryText) {
      return numberCheckpointItems({
        trigger: "unknown",
        resultKind: "plaintext-summary",
        checkpointCompleteness: "summary-only",
        checkpointItems: [
          textCheckpointItem({
            kind: "summary",
            role: "info",
            text: summaryText,
            sourceEntryID,
          }),
        ],
      });
    }
  }
  return numberCheckpointItems({
    trigger: "unknown",
    resultKind: "unavailable",
    checkpointCompleteness: "unknown",
    checkpointItems: [],
  });
}

function normalizeAgentMode(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  // When a thread is launched directly on a model from the picker, Amp stores
  // the `provider/model` ID in agentMode; skip it so it does not duplicate Models.
  if (!trimmed || trimmed.includes("/")) return undefined;
  return trimmed;
}

export function parseAmpThreadExport(text: string): AmpThreadExport {
  return ampThreadExportSchema.parse(JSON.parse(text));
}

export function ampThreadParentLink(
  thread: AmpThreadExport,
): { parentExternalID: string; toolUseID?: string } | undefined {
  const firstMeta = thread.messages[0]?.meta;
  const parentExternalID = firstMeta?.fromExecutorThreadID?.trim();
  if (!parentExternalID || parentExternalID === thread.id) return undefined;
  const toolUseID = firstMeta?.fromToolUseID?.trim() || undefined;
  return toolUseID === undefined ? { parentExternalID } : { parentExternalID, toolUseID };
}

export function ampThreadSpawnedChildIDs(thread: AmpThreadExport): string[] {
  const createThreadToolIDs = new Set<string>();
  const childIDs = new Set<string>();
  for (const message of thread.messages) {
    for (const block of contentBlocks(message)) {
      if (block.type === "tool_use" && block.name === "create_thread" && block.id) {
        createThreadToolIDs.add(block.id);
      } else if (
        block.type === "tool_result" &&
        block.toolUseID !== undefined &&
        createThreadToolIDs.has(block.toolUseID)
      ) {
        const childID = stringValue(objectValue(block.run?.result)?.threadID)?.trim();
        if (childID && childID !== thread.id) {
          childIDs.add(childID);
        }
      }
    }
  }
  return [...childIDs];
}

export function normalizeAmpThread(options: {
  thread: AmpThreadExport;
  sourceID: number;
  observedAt: number;
  checkpoint: ProjectionCheckpoint;
}): LinearConversationImport {
  const { thread } = options;
  const createdAt =
    thread.created !== undefined && thread.created !== null && Number.isFinite(thread.created)
      ? thread.created
      : parseTimestamp(thread.updatedAt, options.observedAt);
  const updatedAt = parseTimestamp(thread.updatedAt, createdAt);
  const fallbackReasoning = threadReasoningSetting(thread, createdAt);

  const turns: ConversationTurnImport[] = [];
  const contextEvents: ConversationContextEventImport[] = [];
  let pendingCompactionEvents: ConversationContextEventImport[] = [];
  const turnImageCounts = new WeakMap<ConversationTurnImport, number>();
  const toolsByID = new Map<string, ConversationToolImport>();
  const providers = new Set<string>();
  const models = new Set<string>();
  const tokens = emptyTokens();
  let firstPromptText: string | undefined;
  let lastTimestamp = createdAt;
  let lastUserMessageTimestamp: number | undefined;
  let lastConversationRole: "user" | "assistant" | undefined;

  for (const [messageIndex, message] of thread.messages.entries()) {
    const order = messageIndex + 1;
    const timestamp = messageTimestamp(message, lastTimestamp);
    lastTimestamp = Math.max(lastTimestamp, timestamp);
    const protocolID = message.protocolMessageID?.trim() || undefined;
    const sourceID =
      protocolID ??
      (message.messageId !== undefined && message.messageId !== null
        ? `msg:${message.messageId}`
        : undefined);
    const blocks = contentBlocks(message);

    if (message.role === "info") {
      if (blocks.some((block) => block.type === "summary")) {
        pendingCompactionEvents.push({
          type: "compaction",
          sourceOrder: order,
          occurredAt: timestamp,
          compaction: ampCompactionDetails(blocks, sourceID),
        });
      }
      continue;
    }

    if (message.role === "user") {
      lastUserMessageTimestamp = timestamp;
      const visibleTexts = visibleUserTexts(blocks);
      const images = userImageBlocks(blocks);
      const hasToolResults = blocks.some((block) => block.type === "tool_result");
      const hasUserInput = visibleTexts.length > 0 || images.length > 0;
      const startsOrExtendsTurn = hasUserInput || (!hasToolResults && turns.length === 0);

      if (startsOrExtendsTurn) {
        const inputs: ConversationContentImport[] = [
          ...visibleTexts.map((text, textIndex) => {
            const item: ConversationContentImport = {
              kind: "text",
              ...truncateText(text),
              sourceOrder: order,
            };
            if (sourceID !== undefined) {
              item.sourceID = `${sourceID}:input:${textIndex + 1}`;
            }
            return item;
          }),
          ...images.map((image, imageIndex) => {
            const item: ConversationContentImport = {
              kind: "image",
              sourceOrder: order,
            };
            const mimeType = image.source?.media_type ?? image.source?.mimeType;
            if (mimeType !== undefined) {
              item.mimeType = mimeType;
            }
            if (sourceID !== undefined) {
              item.sourceID = `${sourceID}:image:${imageIndex + 1}`;
            }
            return item;
          }),
        ];
        if (firstPromptText === undefined && visibleTexts.length > 0) {
          firstPromptText = visibleTexts[0];
        }

        // Consecutive user messages before an assistant reply (multiplayer or
        // queued messages) belong to the same turn so earlier prompts are kept.
        const currentTurn = turns.at(-1);
        if (
          lastConversationRole === "user" &&
          currentTurn !== undefined &&
          currentTurn.calls.length === 0
        ) {
          currentTurn.sourceOrderEnd = order;
          if (inputs.length > 0) {
            currentTurn.inputs = [...(currentTurn.inputs ?? []), ...inputs];
          }
          if (images.length > 0) {
            turnImageCounts.set(
              currentTurn,
              (turnImageCounts.get(currentTurn) ?? 0) + images.length,
            );
          }
        } else {
          const turn: ConversationTurnImport = {
            number: turns.length + 1,
            sourceID,
            sourceOrderStart: order,
            sourceOrderEnd: order,
            identityBasis: sourceID === undefined ? "unresolved" : "stable-id",
            startedAt: timestamp,
            inputs: inputs.length === 0 ? undefined : inputs,
            reasoningSetting: fallbackReasoning,
            calls: [],
          };
          if (images.length > 0) {
            turnImageCounts.set(turn, images.length);
          }
          turns.push(turn);
        }
      }

      for (const block of blocks) {
        if (block.type !== "tool_result" || !block.toolUseID) continue;
        const tool = toolsByID.get(block.toolUseID);
        if (!tool) continue;
        tool.status = normalizeToolStatus(
          block.run?.status ?? (block.run?.error !== undefined ? "error" : undefined),
        );
        if (tool.startedAt !== undefined && timestamp >= tool.startedAt) {
          tool.completedAt = timestamp;
        }
        const output = serializedPreview(block.run?.result ?? block.run?.error);
        if (output !== undefined) {
          tool.output = output;
          tool.outputPreview = output.preview;
        }
        if (tool.name === "create_thread") {
          const childThreadID = stringValue(objectValue(block.run?.result)?.threadID)?.trim();
          if (childThreadID && childThreadID !== thread.id) {
            tool.childExternalID = childThreadID;
            tool.sourceChildSessionID = childThreadID;
          }
        }
        tool.outputSourceEntryID = sourceID;
        tool.sourceOrderEnd = order;
      }
      lastConversationRole = "user";
      continue;
    }

    if (message.role !== "assistant") continue;
    lastConversationRole = "assistant";
    if (!message.usage) continue;

    const usage = message.usage;
    const rawUncachedInput = usage.inputTokens ?? 0;
    const cacheRead = usage.cacheReadInputTokens ?? 0;
    const rawCacheWrite = usage.cacheCreationInputTokens ?? 0;
    const output = usage.outputTokens ?? 0;
    const processed = rawUncachedInput + cacheRead + rawCacheWrite + output;
    if (processed === 0) continue;

    if (turns.length === 0) {
      turns.push({
        number: 1,
        sourceID,
        sourceOrderStart: order,
        sourceOrderEnd: order,
        identityBasis: "unresolved",
        startedAt: timestamp,
        reasoningSetting: fallbackReasoning,
        calls: [],
      });
    }

    const turn = turns.at(-1)!;
    const callID = sourceID ?? `${thread.id}:call:${order}`;
    const usageTimestamp = parseTimestamp(usage.timestamp, timestamp);
    lastTimestamp = Math.max(lastTimestamp, usageTimestamp);
    // Amp stamps assistant messages at completion time. Derive the call's
    // wall-clock window from the preceding user prompt or tool_result message
    // (same boundary heuristic Codex uses), falling back to thinking.startTime.
    const thinkingStart = blocks
      .filter((block) => block.type === "thinking")
      .map((block) => parseOptionalTimestamp(block.startTime))
      .find((value) => value !== undefined && value < usageTimestamp);
    const boundaryStart =
      lastUserMessageTimestamp !== undefined && lastUserMessageTimestamp < usageTimestamp
        ? lastUserMessageTimestamp
        : thinkingStart;
    const callStartedAt = boundaryStart ?? timestamp;
    const callCompletedAt = boundaryStart !== undefined ? usageTimestamp : undefined;
    lastUserMessageTimestamp = undefined;
    const { provider, model } = resolveProviderAndModel(
      usage.model,
      thread.meta?.threadModel?.model,
    );

    // Amp places non-cached input tokens in cacheCreationInputTokens for
    // implicit-cache providers too. Keep them as cacheWrite only when the
    // model's rate card defines a paid cache-write rate (or Anthropic fallback).
    const rates = modelRateCard(
      model,
      usageTimestamp,
      rawUncachedInput + cacheRead + rawCacheWrite,
      provider,
    );
    const hasPaidCacheWrite =
      rates !== undefined
        ? (rates.cacheWrite ?? 0) > 0 ||
          (rates.cacheWrite5m ?? 0) > 0 ||
          (rates.cacheWrite1h ?? 0) > 0
        : provider === "anthropic";
    const uncachedInput = hasPaidCacheWrite ? rawUncachedInput : rawUncachedInput + rawCacheWrite;
    const cacheWrite = hasPaidCacheWrite && rawCacheWrite > 0 ? rawCacheWrite : undefined;

    const callTokens: TokenUsage = {
      uncachedInput,
      cacheRead,
      freshPrompt: rawUncachedInput + rawCacheWrite,
      output,
      reasoning: 0,
      processed,
    };
    if (cacheWrite !== undefined) {
      callTokens.cacheWrite = cacheWrite;
    }

    const callContent: ConversationContentImport[] = [];
    const callTools: ConversationToolImport[] = [];
    let hasText = false;
    let hasReasoning = false;
    let previewText: string | undefined;

    for (const [blockIndex, block] of blocks.entries()) {
      if (block.type === "text" && block.text !== undefined) {
        hasText = true;
        previewText ??= block.text;
        const item: ConversationContentImport = {
          kind: "text",
          ...truncateText(block.text),
          sourceOrder: order,
        };
        if (sourceID !== undefined) {
          item.sourceID = `${sourceID}:content:${blockIndex + 1}`;
        }
        callContent.push(item);
      } else if (block.type === "thinking") {
        hasReasoning = true;
        callContent.push({
          kind: "reasoning",
          sourceOrder: order,
        });
      } else if (block.type === "tool_use" && block.name && block.id) {
        const input = serializedPreview(block.input);
        const tool: ConversationToolImport = {
          sourceID: block.id,
          sourceEntryID: sourceID,
          sourceOrderStart: order,
          name: block.name,
          status: "pending",
          startedAt: usageTimestamp,
          input,
          inputPreview: input?.preview,
        };
        callTools.push(tool);
        toolsByID.set(block.id, tool);
      }
    }

    const turnImages = turn.calls.length === 0 ? turnImageCounts.get(turn) : undefined;
    const call: ConversationCallImport = {
      id: callID,
      sourceID: callID,
      sourceOrderStart: order,
      sourceOrderEnd: order,
      identityBasis: sourceID === undefined ? "unresolved" : "stable-id",
      callWithinTurn: turn.calls.length + 1,
      preview: previewText,
      provider,
      model,
      startedAt: callStartedAt,
      completedAt: callCompletedAt,
      tokens: callTokens,
      activity: {
        finishReason: message.state?.stopReason ?? undefined,
        hasText,
        hasReasoning,
        tools: callTools,
      },
      content: callContent,
      reasoningSetting: fallbackReasoning,
    };
    if (turnImages !== undefined && turnImages > 0) {
      call.activity.images = turnImages;
    }

    if (pendingCompactionEvents.length > 0) {
      for (const event of pendingCompactionEvents) {
        contextEvents.push({
          ...event,
          affectedCall: { turn: turn.number, call: call.callWithinTurn },
        });
      }
      pendingCompactionEvents = [];
    }

    turn.calls.push(call);
    turn.sourceOrderEnd = order;
    providers.add(provider);
    models.delete(model);
    models.add(model);
    addTokens(tokens, callTokens);
  }
  contextEvents.push(...pendingCompactionEvents);

  const turnNumberRemap = new Map<number, number>();
  const nonEmptyTurns: ConversationTurnImport[] = [];
  for (const turn of turns) {
    if (turn.calls.length === 0) continue;
    const nextNumber = nonEmptyTurns.length + 1;
    turnNumberRemap.set(turn.number, nextNumber);
    nonEmptyTurns.push({ ...turn, number: nextNumber });
  }
  const normalizedContextEvents = contextEvents.map((event) => {
    if (event.affectedCall === undefined) return event;
    const mappedTurn = turnNumberRemap.get(event.affectedCall.turn);
    if (mappedTurn === undefined) return event;
    return {
      ...event,
      affectedCall: { turn: mappedTurn, call: event.affectedCall.call },
    };
  });

  const allCalls = nonEmptyTurns.flatMap((turn) => turn.calls);
  const startedAt = nonEmptyTurns[0]?.startedAt ?? createdAt;
  const endedAt = allCalls.reduce(
    (latest, call) => Math.max(latest, call.completedAt ?? call.startedAt),
    startedAt,
  );
  const effectiveUpdatedAt = Math.max(updatedAt, endedAt);
  const fallbackTitle = firstPromptText?.replace(/\s+/g, " ").trim().slice(0, 100);
  const title = thread.title?.trim() || fallbackTitle || `Amp thread ${thread.id.slice(0, 10)}`;

  const parentLink = ampThreadParentLink(thread);

  return {
    sourceID: options.sourceID,
    externalID: thread.id,
    parentExternalID: parentLink?.parentExternalID,
    artifactPath: `thread:${thread.id}`,
    workingDirectory: normalizeWorkingDirectory(thread.env?.initial?.workingDirectory),
    observedAt: options.observedAt,
    checkpoint: options.checkpoint,
    session: {
      title,
      agent: normalizeAgentMode(thread.meta?.agentMode ?? thread.agentMode),
      updatedAt: effectiveUpdatedAt,
      startedAt,
      endedAt,
      providers: [...providers],
      models: [...models],
      userTurns: nonEmptyTurns.length,
      modelCalls: allCalls.length,
      tokens,
      turns: nonEmptyTurns,
      contextEvents: normalizedContextEvents.length === 0 ? undefined : normalizedContextEvents,
    },
  };
}
