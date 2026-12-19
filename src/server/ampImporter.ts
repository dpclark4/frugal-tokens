import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import {
  type AmpThreadExport,
  normalizeAmpThread,
  parseAmpThreadExport,
} from "./ampRepository.ts";
import { ConversationWriteRepository } from "./conversationWriteRepository.ts";
import {
  artifactImportFailure,
  type ProjectionCheckpoint,
  SourceArtifactRepository,
} from "./sourceArtifactRepository.ts";

const execFileAsync = promisify(execFile);

const parserVersion = "amp-conversation-6";
const projectionName = "conversation";
const ampSourceLocation = "amp-cli";
const listPageSize = 100;
const maxBufferBytes = 64 * 1024 * 1024;
const listTimeoutMs = 30_000;
const exportTimeoutMs = 60_000;
// Seal list-level change hints only after an exported thread is idle and has
// had no updates for this window, because `amp threads list` only tracks user
// messages rather than streaming assistant turns.
const settledThreadGraceMs = 15 * 60 * 1_000;

const ampThreadListItemSchema = z.object({
  id: z.string().min(1),
  title: z.string().nullish(),
  updated: z.string().nullish(),
  messageCount: z.number().int().nonnegative().nullish(),
}).passthrough();

const ampThreadListSchema = z.array(ampThreadListItemSchema);

export type AmpThreadListItem = z.infer<typeof ampThreadListItemSchema>;

export type AmpCliClient = {
  listThreads: () => Promise<AmpThreadListItem[]>;
  exportThread: (threadID: string) => Promise<string>;
};

export function createAmpCliClient(cliPath: string): AmpCliClient {
  return {
    async listThreads() {
      const seen = new Set<string>();
      const items: AmpThreadListItem[] = [];
      let offset = 0;

      while (true) {
        const { stdout } = await execFileAsync(
          cliPath,
          [
            "threads",
            "list",
            "--json",
            "--include-archived",
            "--limit",
            String(listPageSize),
            "--offset",
            String(offset),
          ],
          {
            encoding: "utf8",
            maxBuffer: maxBufferBytes,
            timeout: listTimeoutMs,
          },
        );
        const page = ampThreadListSchema.parse(JSON.parse(stdout));
        let added = 0;
        for (const item of page) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          items.push(item);
          added++;
        }
        if (added === 0 || page.length < listPageSize) break;
        offset += page.length;
      }

      return items;
    },
    async exportThread(threadID: string) {
      const { stdout } = await execFileAsync(
        cliPath,
        ["threads", "export", threadID],
        {
          encoding: "utf8",
          maxBuffer: maxBufferBytes,
          timeout: exportTimeoutMs,
        },
      );
      return stdout;
    },
  };
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function listChangeHint(item: AmpThreadListItem) {
  return sha256(
    JSON.stringify([
      item.id,
      item.title ?? null,
      item.updated ?? null,
      item.messageCount ?? null,
    ]),
  );
}

function updatedTimestamp(value: string | null | undefined): number {
  if (value === undefined || value === null) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

const stringSchema = z.string();
const stateObjectSchema = z.object({ state: z.string().nullish() });

function agentStateName(thread: AmpThreadExport): string | undefined {
  const raw = thread.meta?.lastKnownAgentState;
  if (raw === undefined || raw === null) return undefined;
  const direct = stringSchema.safeParse(raw);
  if (direct.success) return direct.data;
  const nested = stateObjectSchema.safeParse(raw);
  return nested.success ? nested.data.state ?? undefined : undefined;
}

function isSettledAmpThread(
  thread: AmpThreadExport,
  sourceModifiedAt: number,
  observedAt: number,
): boolean {
  const state = agentStateName(thread);
  if (state !== undefined && state !== "idle") return false;
  return sourceModifiedAt === 0 ||
    observedAt - sourceModifiedAt >= settledThreadGraceMs;
}

function isMissingBinaryError(error: Error): boolean {
  return "code" in error && error.code === "ENOENT";
}

function currentProjection(
  checkpoint: ProjectionCheckpoint | undefined,
  contentChecksum: string,
) {
  return checkpoint?.parserVersion === parserVersion &&
    checkpoint.checksum === contentChecksum &&
    checkpoint.lastError === undefined;
}

export async function syncAmpSessions(
  cliPath: string,
  repository: SourceArtifactRepository,
  conversations: ConversationWriteRepository,
  client: AmpCliClient = createAmpCliClient(cliPath),
) {
  const observedAt = Date.now();
  const sourceID = repository.ensureSource(
    "amp",
    "cli",
    "Amp",
    ampSourceLocation,
  );
  let imported = 0;
  let skipped = 0;
  let failed = 0;
  let discoveryDuration = 0;
  let checkpointDuration = 0;
  let sourceReadDuration = 0;
  let normalizeDuration = 0;
  let archiveWriteDuration = 0;

  const discoveryStartedAt = performance.now();
  let candidates: AmpThreadListItem[];
  try {
    candidates = await client.listThreads();
  } catch (error) {
    discoveryDuration = performance.now() - discoveryStartedAt;
    const missingBinary = error instanceof Error && isMissingBinaryError(error);
    if (missingBinary) {
      console.info(
        `[sync] harness=amp skipped: ${cliPath} is not installed`,
      );
    } else {
      console.warn(
        "[sync] harness=amp discovery failed; keeping archived sessions",
        error,
      );
    }
    return {
      discovered: 0,
      imported: 0,
      skipped: 0,
      failed: missingBinary ? 0 : 1,
      timings: {
        discovery: discoveryDuration,
        checkpoints: 0,
        sourceRead: 0,
        normalize: 0,
        archiveWrite: 0,
        finalize: 0,
      },
    };
  }
  discoveryDuration = performance.now() - discoveryStartedAt;

  for (const item of candidates) {
    const artifactPath = `thread:${item.id}`;
    const changeHint = listChangeHint(item);
    const listUpdatedAt = updatedTimestamp(item.updated);
    const recentlyUpdatedInList = listUpdatedAt > 0 &&
      observedAt - listUpdatedAt < settledThreadGraceMs;

    const checkpointStartedAt = performance.now();
    const previous = repository.projectionCheckpoint(
      sourceID,
      item.id,
      projectionName,
    );
    checkpointDuration += performance.now() - checkpointStartedAt;

    if (
      !recentlyUpdatedInList &&
      previous?.parserVersion === parserVersion &&
      previous.changeHint === changeHint &&
      previous.lastError === undefined
    ) {
      repository.recordUnchangedArtifact(
        sourceID,
        item.id,
        artifactPath,
        observedAt,
      );
      skipped++;
      continue;
    }

    try {
      const sourceReadStartedAt = performance.now();
      const rawJSON = await client.exportThread(item.id);
      const contentChecksum = sha256(rawJSON);
      sourceReadDuration += performance.now() - sourceReadStartedAt;

      const normalizeStartedAt = performance.now();
      const parsed = parseAmpThreadExport(rawJSON);
      const sourceModifiedAt = Math.max(
        listUpdatedAt,
        updatedTimestamp(parsed.updatedAt),
      );
      const checkpoint: ProjectionCheckpoint = {
        changeHint: isSettledAmpThread(parsed, sourceModifiedAt, observedAt)
          ? changeHint
          : undefined,
        sourceSize: Buffer.byteLength(rawJSON, "utf8"),
        sourceModifiedAt,
        checksum: contentChecksum,
        parserVersion,
      };

      if (currentProjection(previous, contentChecksum)) {
        normalizeDuration += performance.now() - normalizeStartedAt;
        repository.recordUnchangedArtifact(
          sourceID,
          item.id,
          artifactPath,
          observedAt,
          checkpoint,
          projectionName,
        );
        skipped++;
        continue;
      }

      const normalized = normalizeAmpThread({
        thread: parsed,
        sourceID,
        observedAt,
        checkpoint,
      });
      normalizeDuration += performance.now() - normalizeStartedAt;

      const archiveWriteStartedAt = performance.now();
      repository.recordUnchangedArtifact(
        sourceID,
        item.id,
        artifactPath,
        observedAt,
      );
      conversations.replaceLinearConversation(normalized);
      repository.recordProjectionCheckpoint(
        sourceID,
        item.id,
        projectionName,
        checkpoint,
      );
      archiveWriteDuration += performance.now() - archiveWriteStartedAt;
      imported++;
    } catch (error) {
      const failure = artifactImportFailure(error);
      console.warn(
        `[sync] harness=amp thread=${item.id} projection=${projectionName} failed`,
        error,
      );
      repository.recordArtifactError(
        sourceID,
        item.id,
        artifactPath,
        observedAt,
        failure,
        projectionName,
      );
      failed++;
    }
  }

  const finalizeStartedAt = performance.now();
  repository.markArtifactsSeen(
    sourceID,
    candidates.map((item) => item.id),
    observedAt,
  );
  repository.markMissingArtifacts(sourceID, observedAt);
  const finalizeDuration = performance.now() - finalizeStartedAt;

  return {
    discovered: candidates.length,
    imported,
    skipped,
    failed,
    timings: {
      discovery: discoveryDuration,
      checkpoints: checkpointDuration,
      sourceRead: sourceReadDuration,
      normalize: normalizeDuration,
      archiveWrite: archiveWriteDuration,
      finalize: finalizeDuration,
    },
  };
}
