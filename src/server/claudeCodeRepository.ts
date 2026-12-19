import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { z } from "zod";
import {
  type SessionDetail,
  sessionDetailSchema,
  sessionListResponseSchema,
  type SessionSummary,
  type TokenUsage,
} from "../shared/sessionSchemas.ts";
import { type JsonObject, type JsonValue, jsonValueSchema } from "../shared/json.ts";
import { usageCallsFromSession } from "./usage.ts";
import type {
  CompactionCheckpointItemImport,
  CompactionDetailImport,
  ConversationCallImport,
  ConversationContentImport,
  ConversationContextEventImport,
  ConversationToolImport,
  ConversationTurnImport,
  LinearConversationImport,
} from "./conversationImportTypes.ts";
import type { ProjectionCheckpoint } from "./sourceArtifactRepository.ts";
import {
  contentText,
  messageCheckpointItem,
  nonnegativeInteger,
  numberCheckpointItems,
  objectValue,
  serializedJsonValue,
  stringArray,
  stringValue,
  textCheckpointItem,
} from "./compactionImport.ts";

const contentPreviewLimit = 2_048;

const contentBlockSchema = z
  .object({
    type: z.string(),
    text: z.string().optional(),
    thinking: z.string().optional(),
    id: z.string().optional(),
    name: z.string().optional(),
    tool_use_id: z.string().optional(),
    is_error: z.boolean().optional(),
    input: jsonValueSchema.optional(),
    content: jsonValueSchema.optional(),
    source: z
      .object({
        media_type: z.string().optional(),
      })
      .catchall(jsonValueSchema)
      .optional(),
  })
  .catchall(jsonValueSchema);

const recordSchema = z
  .object({
    type: z.string(),
    subtype: z.string().optional(),
    uuid: z.string().optional(),
    sessionId: z.string().optional(),
    session_id: z.string().optional(),
    parentUuid: z.string().nullable().optional(),
    timestamp: z.string().optional(),
    aiTitle: z.string().optional(),
    customTitle: z.string().optional(),
    isMeta: z.boolean().optional(),
    isSidechain: z.boolean().optional(),
    isCompactSummary: jsonValueSchema.optional(),
    compactMetadata: jsonValueSchema.optional(),
    content: jsonValueSchema.optional(),
    promptSource: z.string().optional(),
    promptId: z.string().nullable().optional(),
    userType: z.string().optional(),
    cwd: z.string().optional(),
    origin: z.object({ kind: z.string().optional() }).passthrough().optional(),
    message: z
      .object({
        id: z.string().optional(),
        role: z.string().optional(),
        model: z.string().optional(),
        stop_reason: z.string().nullable().optional(),
        content: z.union([z.string(), z.array(contentBlockSchema)]).optional(),
        usage: z
          .object({
            input_tokens: z.number().int().nonnegative().default(0),
            cache_read_input_tokens: z.number().int().nonnegative().default(0),
            cache_creation_input_tokens: z.number().int().nonnegative().default(0),
            output_tokens: z.number().int().nonnegative().default(0),
            cache_creation: z
              .object({
                ephemeral_5m_input_tokens: z.number().int().nonnegative().default(0),
                ephemeral_1h_input_tokens: z.number().int().nonnegative().default(0),
              })
              .optional(),
          })
          .optional(),
      })
      .passthrough()
      .optional(),
    toolUseResult: z
      .union([
        z.string(),
        z.array(contentBlockSchema),
        z
          .object({
            agentId: z.string().optional(),
          })
          .catchall(jsonValueSchema),
      ])
      .optional(),
  })
  .passthrough();

type Record = z.infer<typeof recordSchema>;
type IndexEntry = { summary?: string; firstPrompt?: string };

const indexSchema = z.object({
  entries: z.array(
    z.object({
      sessionId: z.string(),
      summary: z.string().optional(),
      firstPrompt: z.string().optional(),
    }),
  ),
});
const agentMetaSchema = z
  .object({
    description: z.string().optional(),
    agentType: z.string().optional(),
  })
  .passthrough();

export type ClaudeCodeDependency = {
  path: string;
  artifactPath: string;
  size: number;
  updatedAt: number;
};

export type ClaudeCodeSessionCandidate = {
  id: string;
  path: string;
  artifactPath: string;
  dependencies: ClaudeCodeDependency[];
  size: number;
  updatedAt: number;
  changeHint: number;
};

const emptyTokens = (): TokenUsage => ({
  uncachedInput: 0,
  cacheRead: 0,
  cacheWrite: undefined,
  cacheWrite5m: undefined,
  cacheWrite1h: undefined,
  freshPrompt: 0,
  output: 0,
  reasoning: 0,
  processed: 0,
});

function addTokens(total: TokenUsage, usage: TokenUsage) {
  total.uncachedInput += usage.uncachedInput;
  total.cacheRead += usage.cacheRead;
  total.freshPrompt += usage.freshPrompt;
  total.output += usage.output;
  total.reasoning += usage.reasoning;
  total.processed += usage.processed;
  if (usage.cacheWrite !== undefined) {
    total.cacheWrite = (total.cacheWrite ?? 0) + usage.cacheWrite;
  }
  if (usage.cacheWrite5m !== undefined) {
    total.cacheWrite5m = (total.cacheWrite5m ?? 0) + usage.cacheWrite5m;
  }
  if (usage.cacheWrite1h !== undefined) {
    total.cacheWrite1h = (total.cacheWrite1h ?? 0) + usage.cacheWrite1h;
  }
}

function readRecords(path: string) {
  const records: Record[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const result = recordSchema.safeParse(JSON.parse(line));
      if (result.success) records.push(result.data);
    } catch {
      // A partially written final line should not hide the rest of the session.
    }
  }
  return records;
}

export function claudeCodeSourceArtifactMetadata(text: string) {
  const records = readRecordsFromText(text, true);
  const sourceIdentity = records.find((record) => record.sessionId)?.sessionId;
  if (sourceIdentity === undefined) return {};

  // A fork preserves the original source session ID on its copied provider
  // records, then resumes with its own ID. This is structural provenance, not
  // a content-based similarity guess.
  const recordOrigins = records.flatMap((record) =>
    record.session_id === undefined ? [] : [record.session_id],
  );
  const firstOwnRecord = recordOrigins.indexOf(sourceIdentity);
  const copiedOrigin = recordOrigins[0];
  const parentSourceIdentity =
    copiedOrigin !== undefined &&
    copiedOrigin !== sourceIdentity &&
    firstOwnRecord > 0 &&
    recordOrigins.slice(0, firstOwnRecord).every((origin) => origin === copiedOrigin)
      ? copiedOrigin
      : undefined;
  return { sourceIdentity, parentSourceIdentity };
}

function readRecordsFromText(text: string, strict = false) {
  const records: Record[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const result = recordSchema.safeParse(JSON.parse(line));
      if (result.success) records.push(result.data);
      else if (strict) throw result.error;
    } catch (error) {
      if (strict) throw error;
    }
  }
  return records;
}

function preview(value: string): ConversationContentImport {
  return {
    kind: "text",
    preview: value.slice(0, contentPreviewLimit),
    originalLength: value.length,
    truncated: value.length > contentPreviewLimit,
  };
}

function serializedPreview(value: JsonValue | undefined) {
  if (value === undefined) return undefined;
  const text = serializedJsonValue(value);
  if (text === undefined) return undefined;
  const valuePreview = preview(text);
  return {
    preview: valuePreview.preview,
    originalLength: valuePreview.originalLength,
    truncated: valuePreview.truncated,
  };
}

function blocks(record: Record) {
  return Array.isArray(record.message?.content) ? record.message.content : [];
}

function userText(record: Record) {
  const content = record.message?.content;
  if (Array.isArray(content)) {
    return content.find((block) => block.type === "text")?.text;
  }
  return content;
}

function userInputs(record: Record, sourceOrder: number): ConversationContentImport[] {
  const source = record.uuid === undefined ? {} : { sourceID: `${record.uuid}:input:1` };
  const text = userText(record);
  const inputs: ConversationContentImport[] =
    text === undefined
      ? []
      : [
          {
            ...preview(text),
            ...source,
            sourceOrder,
          },
        ];
  for (const [index, block] of blocks(record).entries()) {
    if (block.type === "image") {
      const input: ConversationContentImport = {
        kind: "image",
        mimeType: block.source?.media_type,
        sourceOrder,
      };
      if (record.uuid !== undefined) {
        input.sourceID = `${record.uuid}:input:${index + 1}`;
      }
      inputs.push(input);
    }
  }
  return inputs;
}

function startsTurn(record: Record, hasTurns: boolean) {
  if (record.type !== "user" || record.isMeta) return false;
  const text = userText(record);
  if (!text) return false;
  return (
    record.origin?.kind === "human" ||
    record.promptSource === "typed" ||
    record.promptSource === "sdk" ||
    text.startsWith("❯ ") ||
    (record.isSidechain === true && !hasTurns) ||
    (record.userType === "external" && record.promptId != null)
  );
}

function claudeCheckpointItem(record: Record): CompactionCheckpointItemImport | undefined {
  const role = record.message?.role ?? (record.type === "system" ? "system" : undefined);
  const content = record.message?.content ?? record.content;
  if (role === undefined && contentText(content) === undefined) {
    return undefined;
  }
  return messageCheckpointItem({
    sourceEntryID: record.uuid,
    role,
    content,
    kind: role === "system" ? "system-message" : undefined,
    nativeMetadata:
      record.subtype === undefined
        ? { sourceType: record.type }
        : { sourceType: record.type, sourceSubtype: record.subtype },
  });
}

function claudeCompactionDetails(records: Record[], markerIndex: number): CompactionDetailImport {
  const marker = records[markerIndex];
  const issues: string[] = [];
  const metadata = objectValue(marker.compactMetadata);
  if (marker.compactMetadata !== undefined && metadata === undefined) {
    issues.push("compact-metadata-not-object");
  }
  const triggerValue = stringValue(metadata?.trigger);
  const trigger =
    triggerValue === "manual"
      ? ("manual" as const)
      : triggerValue === "automatic" || triggerValue === "auto"
        ? ("automatic" as const)
        : triggerValue === "threshold"
          ? ("threshold" as const)
          : triggerValue === "overflow"
            ? ("overflow" as const)
            : ("unknown" as const);
  if (metadata?.trigger !== undefined && trigger === "unknown") {
    issues.push("trigger-unrecognized");
  }
  const preTokens = nonnegativeInteger(metadata?.preTokens);
  const postTokens = nonnegativeInteger(metadata?.postTokens);
  const droppedTokens = nonnegativeInteger(metadata?.cumulativeDroppedTokens);
  if (metadata?.preTokens !== undefined && preTokens === undefined) {
    issues.push("pre-tokens-invalid");
  }
  if (metadata?.postTokens !== undefined && postTokens === undefined) {
    issues.push("post-tokens-invalid");
  }
  if (metadata?.cumulativeDroppedTokens !== undefined && droppedTokens === undefined) {
    issues.push("dropped-tokens-invalid");
  }

  let summaryRecord: Record | undefined;
  let fallbackSummary: Record | undefined;
  for (const candidate of records.slice(markerIndex + 1)) {
    if (candidate.type !== "user") continue;
    if (candidate.isCompactSummary === true) {
      summaryRecord = candidate;
      break;
    }
    if (startsTurn(candidate, true)) break;
    if (fallbackSummary === undefined && userText(candidate)?.trim()) {
      fallbackSummary = candidate;
    }
  }
  summaryRecord ??= fallbackSummary;
  const summaryText = summaryRecord === undefined ? undefined : userText(summaryRecord);
  if (summaryText === undefined) issues.push("summary-message-missing");

  const preservedMessages = objectValue(metadata?.preservedMessages);
  const preservedIDs = stringArray(preservedMessages?.uuids ?? preservedMessages?.allUuids);
  if (
    preservedMessages !== undefined &&
    preservedIDs === undefined &&
    (preservedMessages.uuids !== undefined || preservedMessages.allUuids !== undefined)
  ) {
    issues.push("preserved-message-ids-invalid");
  }
  const recordsByID = new Map(
    records.flatMap((record) =>
      record.uuid === undefined ? [] : [[record.uuid, record] as const],
    ),
  );
  const preservedItems = (preservedIDs ?? []).flatMap((id) => {
    if (id === summaryRecord?.uuid) return [];
    const record = recordsByID.get(id);
    if (record === undefined) {
      issues.push("preserved-message-missing");
      return [];
    }
    const item = claudeCheckpointItem(record);
    if (item === undefined) {
      issues.push("preserved-message-unsupported");
      return [];
    }
    return [item];
  });
  const checkpointItems = [
    ...(summaryText === undefined
      ? []
      : [
          textCheckpointItem({
            sourceEntryID: summaryRecord?.uuid,
            kind: "summary",
            role: "user",
            text: summaryText,
          }),
        ]),
    ...preservedItems,
  ];
  const preservedSegment = objectValue(metadata?.preservedSegment);
  const segmentMetadata =
    preservedSegment === undefined
      ? undefined
      : Object.fromEntries(
          ["headUuid", "anchorUuid", "tailUuid"].flatMap((key) => {
            const value = stringValue(preservedSegment[key]);
            return value === undefined ? [] : [[key, value]];
          }),
        );
  const durationMs = nonnegativeInteger(metadata?.durationMs);
  if (metadata?.durationMs !== undefined && durationMs === undefined) {
    issues.push("duration-ms-invalid");
  }
  const nativeMetadata: JsonObject = {};
  if (summaryRecord?.uuid !== undefined) {
    nativeMetadata.summaryEntryID = summaryRecord.uuid;
  }
  if (preservedIDs !== undefined) {
    nativeMetadata.preservedEntryIDs = preservedIDs;
  }
  if (segmentMetadata !== undefined) {
    nativeMetadata.preservedSegment = segmentMetadata;
  }
  if (durationMs !== undefined) nativeMetadata.durationMs = durationMs;
  if (triggerValue !== undefined) nativeMetadata.nativeTrigger = triggerValue;
  if (issues.length > 0) nativeMetadata.captureIssues = issues;
  return {
    sourceID: marker.uuid,
    trigger,
    resultKind: summaryText === undefined ? "unavailable" : "plaintext-summary",
    checkpointCompleteness:
      preservedIDs !== undefined
        ? summaryText === undefined
          ? "partial"
          : "complete"
        : summaryText === undefined
          ? "unknown"
          : "summary-only",
    preContextTokens: preTokens,
    postContextTokens: postTokens,
    droppedContextTokens: droppedTokens,
    retainedItemCount: preservedItems.length,
    nativeMetadata,
    checkpointItems,
  };
}

function sessionBounds(
  turns: Array<{
    startedAt: number;
    calls: Array<{ startedAt: number; completedAt?: number }>;
  }>,
) {
  if (turns.length === 0) return {};
  const startedAt = Math.min(...turns.map((turn) => turn.startedAt));
  const ends = turns.flatMap((turn) =>
    turn.calls.map((call) => call.completedAt ?? call.startedAt),
  );
  const endedAt =
    ends.length > 0 ? Math.max(...ends) : Math.max(...turns.map((turn) => turn.startedAt));
  return { startedAt, endedAt };
}

function publicClaudeTool(tool: ConversationToolImport) {
  const { sourceChildSessionID, ...persisted } = tool;
  if (sourceChildSessionID === undefined) return persisted;
  return { ...persisted, childSessionID: sourceChildSessionID };
}

function decodeRecords(records: Record[]) {
  const turns: Array<ConversationTurnImport & { images?: number }> = [];
  const calls = new Map<
    string,
    { call: ConversationCallImport; blocks: ReturnType<typeof blocks> }
  >();
  const tokens = emptyTokens();
  const providers = new Set<string>();
  const models = new Set<string>();
  type PendingContextEvent = ConversationContextEventImport & {
    affectedCallReference?: ConversationCallImport;
  };
  const contextEvents: PendingContextEvent[] = [];
  const pendingContextEvents: PendingContextEvent[] = [];

  for (const [recordIndex, record] of records.entries()) {
    const timestamp = Date.parse(record.timestamp ?? "") || 0;
    if (record.type === "system" && record.subtype === "compact_boundary") {
      const event: PendingContextEvent = {
        type: "compaction",
        sourceOrder: recordIndex + 1,
        compaction: numberCheckpointItems(claudeCompactionDetails(records, recordIndex)),
      };
      if (timestamp !== 0) event.occurredAt = timestamp;
      contextEvents.push(event);
      pendingContextEvents.push(event);
      continue;
    }
    if (record.type === "user") {
      const content = record.message?.content;
      if (startsTurn(record, turns.length > 0)) {
        const inputs = userInputs(record, recordIndex + 1);
        const turn: ConversationTurnImport & { images?: number } = {
          number: turns.length + 1,
          sourceOrderStart: recordIndex + 1,
          startedAt: timestamp,
          calls: [],
          inputs,
          images: inputs.filter((input) => input.kind === "image").length,
        };
        if (record.uuid !== undefined) {
          turn.sourceID = record.uuid;
          turn.identityBasis = "stable-id";
        }
        turns.push(turn);
      }
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type !== "tool_result" || !block.tool_use_id) continue;
          for (const value of calls.values()) {
            const tool = value.call.activity.tools.find(
              (item) => item.sourceID === block.tool_use_id,
            );
            if (tool) {
              tool.status = block.is_error ? "error" : "completed";
              tool.completedAt = timestamp;
              const toolResult = objectValue(record.toolUseResult);
              const sourceChildSessionID = stringValue(toolResult?.agentId);
              if (sourceChildSessionID !== undefined) {
                tool.sourceChildSessionID = sourceChildSessionID;
              }
              tool.output = serializedPreview(block.content ?? record.toolUseResult);
              tool.outputPreview = tool.output?.preview;
              tool.outputSourceEntryID = record.uuid;
              tool.sourceOrderEnd = recordIndex + 1;
            }
          }
        }
      }
      continue;
    }
    if (
      record.type !== "assistant" ||
      !record.message?.id ||
      !record.message.usage ||
      turns.length === 0
    )
      continue;

    const id = record.message.id;
    let decoded = calls.get(id);
    if (!decoded) {
      const source = record.message.usage;
      const cacheWrite = source.cache_creation_input_tokens || undefined;
      const cacheWrite5m = source.cache_creation?.ephemeral_5m_input_tokens ?? 0;
      const cacheWrite1h = source.cache_creation?.ephemeral_1h_input_tokens ?? 0;
      const callTokens: TokenUsage = {
        uncachedInput: source.input_tokens,
        cacheRead: source.cache_read_input_tokens,
        cacheWrite,
        cacheWrite5m,
        cacheWrite1h,
        freshPrompt: source.input_tokens + (cacheWrite ?? 0),
        output: source.output_tokens,
        reasoning: 0,
        processed:
          source.input_tokens +
          source.cache_read_input_tokens +
          source.cache_creation_input_tokens +
          source.output_tokens,
      };
      if (callTokens.processed === 0) continue;
      const turn = turns.at(-1)!;
      const model = record.message.model ?? "unknown";
      const call: ConversationCallImport = {
        id,
        sourceID: id,
        sourceOrderStart: recordIndex + 1,
        sourceOrderEnd: recordIndex + 1,
        identityBasis: "stable-id",
        callWithinTurn: turn.calls.length + 1,
        provider: "anthropic",
        model,
        startedAt: timestamp,
        tokens: callTokens,
        activity: { hasText: false, hasReasoning: false, tools: [] },
        content: [],
      };
      if (turn.images && turn.calls.length === 0) {
        call.activity.images = turn.images;
      }
      turn.calls.push(call);
      for (const event of pendingContextEvents) {
        event.affectedCallReference = call;
      }
      pendingContextEvents.length = 0;
      decoded = { call, blocks: [] };
      calls.set(id, decoded);
      providers.add("anthropic");
      models.delete(model);
      models.add(model);
      addTokens(tokens, callTokens);
    }

    decoded.call.completedAt = timestamp;
    decoded.call.sourceOrderEnd = recordIndex + 1;
    decoded.call.activity.finishReason = record.message.stop_reason ?? undefined;
    for (const [blockIndex, block] of blocks(record).entries()) {
      const key = JSON.stringify(block);
      if (decoded.blocks.some((existing) => JSON.stringify(existing) === key)) {
        continue;
      }
      decoded.blocks.push(block);
      if (block.type === "text") {
        decoded.call.activity.hasText = true;
        if (block.text !== undefined) {
          const content: ConversationContentImport = {
            ...preview(block.text),
            sourceOrder: recordIndex + 1,
          };
          if (record.uuid !== undefined) {
            content.sourceID = `${record.uuid}:content:${blockIndex + 1}`;
          }
          decoded.call.content?.push(content);
          decoded.call.preview ??= block.text;
        }
      }
      if (block.type === "thinking") {
        decoded.call.activity.hasReasoning = true;
        decoded.call.content?.push({ kind: "reasoning" });
      }
      if (block.type === "tool_use" && block.name && block.id) {
        const input = serializedPreview(block.input);
        const tool: ConversationToolImport = {
          sourceID: block.id,
          sourceEntryID: record.uuid,
          sourceOrderStart: recordIndex + 1,
          name: block.name,
          status: "pending",
          startedAt: timestamp,
          input,
        };
        if (input?.preview !== undefined) tool.inputPreview = input.preview;
        decoded.call.activity.tools.push(tool);
      }
    }
  }
  for (const [index, turn] of turns.entries()) {
    turn.sourceOrderEnd = (turns[index + 1]?.sourceOrderStart ?? records.length + 1) - 1;
  }
  const nonEmptyTurns = turns
    .filter((turn) => turn.calls.length > 0)
    .map((turn, index) => ({ ...turn, number: index + 1 }));
  const normalizedContextEvents: ConversationContextEventImport[] = contextEvents.map(
    ({ affectedCallReference, ...event }) => {
      if (affectedCallReference === undefined) return event;
      const turn = nonEmptyTurns.find((candidate) =>
        candidate.calls.includes(affectedCallReference),
      );
      return turn === undefined
        ? event
        : {
            ...event,
            affectedCall: {
              turn: turn.number,
              call: affectedCallReference.callWithinTurn,
            },
          };
    },
  );
  return {
    turns: nonEmptyTurns,
    contextEvents: normalizedContextEvents,
    tokens,
    providers,
    models,
  };
}

function dependency(path: string, artifactPath: string): ClaudeCodeDependency {
  const stat = statSync(path);
  return {
    path,
    artifactPath,
    size: stat.size,
    updatedAt: stat.mtime?.getTime() ?? 0,
  };
}

function existingDependency(path: string, artifactPath: string): ClaudeCodeDependency | undefined {
  try {
    return dependency(path, artifactPath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function collectSubagentDependencies(
  transcriptPath: string,
  rootDirectory: string,
  dependencies: ClaudeCodeDependency[],
) {
  const subagents = `${transcriptPath.slice(0, -6)}/subagents`;
  let entries: Dirent[];
  try {
    entries = [...readdirSync(subagents, { withFileTypes: true })];
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.startsWith("agent-") || !entry.name.endsWith(".jsonl"))
      continue;
    const path = `${subagents}/${entry.name}`;
    const artifactPath = path.slice(rootDirectory.length + 1);
    dependencies.push(dependency(path, artifactPath));
    const metaPath = path.slice(0, -6) + ".meta.json";
    const meta = existingDependency(metaPath, metaPath.slice(rootDirectory.length + 1));
    if (meta) dependencies.push(meta);
    collectSubagentDependencies(path, rootDirectory, dependencies);
  }
}

function metadataHint(dependencies: ClaudeCodeDependency[]) {
  let hash = 2166136261;
  for (const item of dependencies) {
    const value = `${item.artifactPath}\0${item.size}\0${item.updatedAt}`;
    for (let index = 0; index < value.length; index++) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
  }
  return hash >>> 0;
}

export function discoverClaudeCodeSessions(directory: string): ClaudeCodeSessionCandidate[] {
  const roots: Array<{ id: string; path: string; artifactPath: string }> = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      roots.push({
        id: entry.name.slice(0, -6),
        path: `${directory}/${entry.name}`,
        artifactPath: entry.name,
      });
      continue;
    }
    if (!entry.isDirectory()) continue;
    for (const session of readdirSync(`${directory}/${entry.name}`, {
      withFileTypes: true,
    })) {
      if (!session.isFile() || !session.name.endsWith(".jsonl")) continue;
      roots.push({
        id: `${entry.name}/${session.name.slice(0, -6)}`,
        path: `${directory}/${entry.name}/${session.name}`,
        artifactPath: `${entry.name}/${session.name}`,
      });
    }
  }

  return roots
    .map((root) => {
      const dependencies = [dependency(root.path, root.artifactPath)];
      collectSubagentDependencies(root.path, directory, dependencies);
      const rootParent = root.path.slice(0, root.path.lastIndexOf("/"));
      const indexPath = `${rootParent}/sessions-index.json`;
      const index = existingDependency(indexPath, indexPath.slice(directory.length + 1));
      if (index) dependencies.push(index);
      dependencies.sort((a, b) => a.artifactPath.localeCompare(b.artifactPath));
      return {
        ...root,
        dependencies,
        size: dependencies.reduce((sum, item) => sum + item.size, 0),
        updatedAt: dependencies.find((item) => item.path === root.path)!.updatedAt,
        changeHint: metadataHint(dependencies),
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
}

function normalizedTitle(records: Record[], id: string, index?: IndexEntry, override?: string) {
  const customTitle = [...records].reverse().find((record) => record.customTitle)?.customTitle;
  const generatedTitle = [...records].reverse().find((record) => record.aiTitle)?.aiTitle;
  const firstPrompt = records.find((record) => startsTurn(record, false));
  const promptTitle = userText(firstPrompt ?? { type: "" })
    ?.replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
  return (
    override ??
    customTitle ??
    index?.summary ??
    generatedTitle ??
    index?.firstPrompt ??
    promptTitle ??
    `Claude Code session ${id.slice(0, 8)}`
  );
}

export function normalizeClaudeCodeSessionTree(options: {
  candidate: ClaudeCodeSessionCandidate;
  snapshots: Map<string, Uint8Array>;
  sourceID: number;
  observedAt: number;
  checkpoint: ProjectionCheckpoint;
}): LinearConversationImport[] {
  const decoder = new TextDecoder();
  const text = (path: string) => {
    const bytes = options.snapshots.get(path);
    if (!bytes) {
      throw new Error(`Missing Claude Code dependency snapshot: ${path}`);
    }
    return decoder.decode(bytes);
  };
  const indexDependency = options.candidate.dependencies.find((item) =>
    item.artifactPath.endsWith("sessions-index.json"),
  );
  const index = indexDependency
    ? indexSchema
        .parse(JSON.parse(text(indexDependency.path)))
        .entries.find((entry) => entry.sessionId === options.candidate.id.split("/").at(-1))
    : undefined;
  const transcripts = options.candidate.dependencies.filter((item) =>
    item.artifactPath.endsWith(".jsonl"),
  );
  const externalIDs = new Map<string, string>();
  for (const transcript of transcripts) {
    externalIDs.set(
      transcript.artifactPath,
      transcript.path === options.candidate.path
        ? options.candidate.id
        : `${options.candidate.id}::${transcript.artifactPath}`,
    );
  }

  return transcripts.map((transcript) => {
    const isRoot = transcript.path === options.candidate.path;
    const records = readRecordsFromText(text(transcript.path), true);
    const workingDirectory = records.find((record) => record.cwd)?.cwd;
    const decoded = decodeRecords(records);
    const rawID = isRoot
      ? options.candidate.id
      : transcript.artifactPath.split("/").at(-1)!.slice(6, -6);
    const parentArtifactPath = isRoot
      ? undefined
      : transcript.artifactPath.replace(/\/subagents\/agent-[^/]+\.jsonl$/, ".jsonl");
    const metaPath = transcript.path.slice(0, -6) + ".meta.json";
    const metaDependency = options.candidate.dependencies.find((item) => item.path === metaPath);
    const meta = metaDependency ? agentMetaSchema.parse(JSON.parse(text(metaPath))) : undefined;
    for (const turn of decoded.turns) {
      for (const call of turn.calls) {
        for (const tool of call.activity.tools) {
          const rawChild = tool.sourceChildSessionID;
          delete tool.sourceChildSessionID;
          if (rawChild) {
            const child = transcripts.find(
              (item) =>
                item.artifactPath.startsWith(
                  transcript.artifactPath.slice(0, -6) + "/subagents/",
                ) && item.artifactPath.endsWith(`/agent-${rawChild}.jsonl`),
            );
            if (child) {
              tool.childExternalID = externalIDs.get(child.artifactPath);
            }
          }
        }
      }
    }
    const transcriptUpdatedAt = [...records]
      .reverse()
      .find(
        (record) => record.timestamp && Number.isFinite(Date.parse(record.timestamp)),
      )?.timestamp;
    const bounds = sessionBounds(decoded.turns);
    const externalID = externalIDs.get(transcript.artifactPath)!;
    const imported: LinearConversationImport = {
      sourceID: options.sourceID,
      externalID,
      publicID: rawID,
      parentExternalID:
        parentArtifactPath === undefined ? undefined : externalIDs.get(parentArtifactPath),
      artifactPath: transcript.artifactPath,
      observedAt: options.observedAt,
      checkpoint: options.checkpoint,
      session: {
        title: normalizedTitle(records, rawID, isRoot ? index : undefined, meta?.description),
        agent: meta?.agentType,
        updatedAt: transcriptUpdatedAt ? Date.parse(transcriptUpdatedAt) : transcript.updatedAt,
        startedAt: bounds.startedAt,
        endedAt: bounds.endedAt,
        providers: [...decoded.providers],
        models: [...decoded.models],
        userTurns: decoded.turns.length,
        modelCalls: decoded.turns.reduce((sum, turn) => sum + turn.calls.length, 0),
        tokens: decoded.tokens,
        turns: decoded.turns,
        contextEvents: decoded.contextEvents,
      },
    };
    if (workingDirectory !== undefined) {
      imported.workingDirectory = workingDirectory;
    }
    return imported;
  });
}

export class ClaudeCodeRepository {
  #index = new Map<string, IndexEntry>();

  constructor(private directory: string) {
    this.#loadIndex(directory);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      this.#loadIndex(`${directory}/${entry.name}`, `${entry.name}/`);
    }
  }

  #loadIndex(directory: string, idPrefix = "") {
    try {
      const parsed = z
        .object({
          entries: z.array(
            z.object({
              sessionId: z.string(),
              summary: z.string().optional(),
              firstPrompt: z.string().optional(),
            }),
          ),
        })
        .parse(JSON.parse(readFileSync(`${directory}/sessions-index.json`, "utf8")));
      for (const entry of parsed.entries) {
        this.#index.set(`${idPrefix}${entry.sessionId}`, entry);
      }
    } catch {
      // The transcript is authoritative; the optional index only improves titles.
    }
  }

  #files() {
    const files: Array<{ id: string; path: string; updatedAt: number }> = [];
    for (const entry of readdirSync(this.directory, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const path = `${this.directory}/${entry.name}`;
        files.push({
          id: entry.name.slice(0, -6),
          path,
          updatedAt: statSync(path).mtime?.getTime() ?? 0,
        });
        continue;
      }
      if (!entry.isDirectory()) continue;
      const projectPath = `${this.directory}/${entry.name}`;
      for (const session of readdirSync(projectPath, { withFileTypes: true })) {
        if (!session.isFile() || !session.name.endsWith(".jsonl")) continue;
        const path = `${projectPath}/${session.name}`;
        files.push({
          id: `${entry.name}/${session.name.slice(0, -6)}`,
          path,
          updatedAt: statSync(path).mtime?.getTime() ?? 0,
        });
      }
    }
    return files.sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
  }

  listSessions(page: number, pageSize: number) {
    const files = this.#files();
    const items = files
      .map((file) => this.#summary(file.id, file.path, file.updatedAt))
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
      .slice((page - 1) * pageSize, page * pageSize);
    return sessionListResponseSchema.parse({
      items,
      pagination: {
        page,
        pageSize,
        totalItems: files.length,
        totalPages: Math.ceil(files.length / pageSize),
      },
    });
  }

  getSession(id: string) {
    const file = this.#files().find((entry) => entry.id === id);
    if (!file) return undefined;
    return this.#detail(file.id, file.path, file.updatedAt);
  }

  listUsageCalls(startedAt?: number) {
    return this.#files()
      .filter((file) => startedAt === undefined || file.updatedAt >= startedAt)
      .flatMap((file) => usageCallsFromSession(this.#detail(file.id, file.path, file.updatedAt)))
      .filter((call) => startedAt === undefined || call.startedAt >= startedAt);
  }

  #summary(id: string, path: string, updatedAt: number): SessionSummary {
    const records = readRecords(path);
    const decoded = decodeRecords(records);
    const customTitle = [...records].reverse().find((record) => record.customTitle)?.customTitle;
    const generatedTitle = [...records].reverse().find((record) => record.aiTitle)?.aiTitle;
    const firstPrompt = records.find((record) => startsTurn(record, false));
    const promptTitle = userText(firstPrompt ?? { type: "" })
      ?.replace(/\s+/g, " ")
      .trim()
      .slice(0, 100);
    const transcriptUpdatedAt = [...records]
      .reverse()
      .find(
        (record) => record.timestamp && Number.isFinite(Date.parse(record.timestamp)),
      )?.timestamp;
    const title =
      customTitle ??
      this.#index.get(id)?.summary ??
      generatedTitle ??
      this.#index.get(id)?.firstPrompt ??
      promptTitle ??
      `Claude Code session ${id.slice(0, 8)}`;
    const bounds = sessionBounds(decoded.turns);
    return {
      id,
      harness: "claude-code",
      title,
      updatedAt: transcriptUpdatedAt ? Date.parse(transcriptUpdatedAt) : updatedAt,
      startedAt: bounds.startedAt,
      endedAt: bounds.endedAt,
      providers: [...decoded.providers],
      models: [...decoded.models],
      userTurns: decoded.turns.length,
      modelCalls: decoded.turns.reduce((sum, turn) => sum + turn.calls.length, 0),
      tokens: decoded.tokens,
    };
  }

  #detail(
    id: string,
    path: string,
    updatedAt: number,
    parentID?: string,
    title?: string,
  ): SessionDetail {
    const records = readRecords(path);
    const decoded = decodeRecords(records);
    const summary = this.#summary(id, path, updatedAt);
    const turns = decoded.turns.map((turn) => ({
      ...turn,
      calls: turn.calls.map((call) => {
        const contextEventsBefore = decoded.contextEvents
          .filter(
            (event) =>
              event.affectedCall?.turn === turn.number &&
              event.affectedCall.call === call.callWithinTurn,
          )
          .map(({ affectedCall: _affectedCall, ...event }) => event);
        const hydrated = {
          ...call,
          activity: {
            ...call.activity,
            tools: call.activity.tools.map(publicClaudeTool),
          },
        };
        return contextEventsBefore.length === 0 ? hydrated : { ...hydrated, contextEventsBefore };
      }),
    }));
    const contextEvents = decoded.contextEvents.filter((event) => event.affectedCall === undefined);
    const subagentDirectory = `${path.slice(0, -6)}/subagents`;
    let subagents: SessionDetail[] = [];
    try {
      subagents = [...readdirSync(subagentDirectory, { withFileTypes: true })]
        .filter(
          (entry) =>
            entry.isFile() && entry.name.startsWith("agent-") && entry.name.endsWith(".jsonl"),
        )
        .map((entry) => {
          const childPath = `${subagentDirectory}/${entry.name}`;
          const childID = entry.name.slice(6, -6);
          let childTitle = `Subagent ${childID}`;
          try {
            const meta = z
              .object({ description: z.string().optional() })
              .parse(
                JSON.parse(readFileSync(`${subagentDirectory}/agent-${childID}.meta.json`, "utf8")),
              );
            childTitle = meta.description ?? childTitle;
          } catch {
            /* optional metadata */
          }
          return this.#detail(
            childID,
            childPath,
            statSync(childPath).mtime?.getTime() ?? updatedAt,
            id,
            childTitle,
          );
        });
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    const detail = {
      ...summary,
      title: title ?? summary.title,
      parentID,
      turns,
      subagents,
    };
    return sessionDetailSchema.parse(
      contextEvents.length === 0 ? detail : { ...detail, contextEvents },
    );
  }
}
