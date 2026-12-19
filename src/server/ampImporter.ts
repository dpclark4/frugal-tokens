import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import {
  type AmpThreadExport,
  ampThreadParentLink,
  ampThreadSpawnedChildIDs,
  normalizeAmpThread,
  parseAmpThreadExport,
} from "./ampRepository.ts";
import type { LinearConversationImport } from "./conversationImportTypes.ts";
import { ConversationWriteRepository } from "./conversationWriteRepository.ts";
import {
  artifactImportFailure,
  type ProjectionCheckpoint,
  SourceArtifactRepository,
} from "./sourceArtifactRepository.ts";

const execFileAsync = promisify(execFile);

const parserVersion = "amp-conversation-8";
const projectionName = "conversation";
const ampSourceLocation = "amp-cli";
const listPageSize = 100;
const maxBufferBytes = 512 * 1024 * 1024;
const listTimeoutMs = 30_000;
const exportTimeoutMs = 180_000;
const exportConcurrency = 6;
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
  return sourceModifiedAt > 0 &&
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

type ExportedAmpThread = {
  item: AmpThreadListItem;
  normalized: LinearConversationImport;
  parentLink: ReturnType<typeof ampThreadParentLink>;
  checkpoint: ProjectionCheckpoint;
  contentChecksum: string;
  previous: ProjectionCheckpoint | undefined;
};

async function runConcurrent<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
) {
  if (items.length === 0) return;
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= items.length) return;
        await worker(items[index]!);
      }
    }),
  );
}

function addChildEdge(
  parentByChild: Map<string, string>,
  childrenByParent: Map<string, Set<string>>,
  parentID: string,
  childID: string,
) {
  if (parentID === childID) return;
  let ancestor: string | undefined = parentID;
  const visited = new Set<string>();
  while (ancestor !== undefined && !visited.has(ancestor)) {
    if (ancestor === childID) return;
    visited.add(ancestor);
    ancestor = parentByChild.get(ancestor);
  }
  const previousParent = parentByChild.get(childID);
  if (previousParent !== undefined && previousParent !== parentID) {
    childrenByParent.get(previousParent)?.delete(childID);
  }
  parentByChild.set(childID, parentID);
  const children = childrenByParent.get(parentID) ?? new Set<string>();
  children.add(childID);
  childrenByParent.set(parentID, children);
}

function rootOfThread(
  threadID: string,
  parentByChild: Map<string, string>,
): string {
  let current = threadID;
  const seen = new Set<string>();
  while (!seen.has(current)) {
    seen.add(current);
    const parent = parentByChild.get(current);
    if (parent === undefined || seen.has(parent)) break;
    current = parent;
  }
  return current;
}

function collectTreeIDs(
  rootID: string,
  childrenByParent: Map<string, Set<string>>,
): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const queue = [rootID];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
    for (const child of childrenByParent.get(id) ?? []) {
      if (!seen.has(child)) queue.push(child);
    }
  }
  return ordered;
}

function attachMissingToolLink(
  parent: LinearConversationImport,
  childID: string,
  toolUseID: string | undefined,
) {
  if (toolUseID === undefined) return;
  for (const turn of parent.session.turns) {
    for (const call of turn.calls) {
      for (const tool of call.activity.tools) {
        if (tool.sourceID === toolUseID && tool.childExternalID === undefined) {
          tool.childExternalID = childID;
          tool.sourceChildSessionID = childID;
          return;
        }
      }
    }
  }
}

export async function syncAmpSessions(
  cliPath: string,
  repository: SourceArtifactRepository,
  conversations: ConversationWriteRepository,
  client: AmpCliClient = createAmpCliClient(cliPath),
  onProgress?: () => void,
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

  const candidateByID = new Map(candidates.map((item) => [item.id, item]));
  const parentByChild = new Map<string, string>();
  const childrenByParent = new Map<string, Set<string>>();
  for (const link of conversations.listSubagentLinks(sourceID)) {
    if (
      candidateByID.has(link.parentExternalID) &&
      candidateByID.has(link.childExternalID)
    ) {
      addChildEdge(
        parentByChild,
        childrenByParent,
        link.parentExternalID,
        link.childExternalID,
      );
    }
  }
  const existingParentByChild = new Map(parentByChild);

  const checkpointsByID = new Map<string, ProjectionCheckpoint | undefined>();
  const exportsByID = new Map<string, ExportedAmpThread>();
  const skippedIDs = new Set<string>();
  const failedIDs = new Set<string>();
  const dirtyIDs = new Set<string>();
  const writtenIDs = new Set<string>();

  const exportCandidate = async (
    item: AmpThreadListItem,
    previous: ProjectionCheckpoint | undefined,
    options?: { keepInMemory?: boolean },
  ): Promise<ExportedAmpThread | undefined> => {
    const artifactPath = `thread:${item.id}`;
    const changeHint = listChangeHint(item);
    const listUpdatedAt = updatedTimestamp(item.updated);
    try {
      const sourceReadStartedAt = performance.now();
      const rawJSON = await client.exportThread(item.id);
      const contentChecksum = sha256(rawJSON);
      sourceReadDuration += performance.now() - sourceReadStartedAt;

      const parseStartedAt = performance.now();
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
      normalizeDuration += performance.now() - parseStartedAt;

      const parentLink = ampThreadParentLink(parsed);
      const hasKnownParent = parentLink !== undefined &&
        candidateByID.has(parentLink.parentExternalID);
      if (hasKnownParent) {
        addChildEdge(
          parentByChild,
          childrenByParent,
          parentLink.parentExternalID,
          item.id,
        );
      }
      const spawnedChildIDs = ampThreadSpawnedChildIDs(parsed).filter((
        childID,
      ) => candidateByID.has(childID));
      for (const childID of spawnedChildIDs) {
        addChildEdge(parentByChild, childrenByParent, item.id, childID);
      }

      const normalized = normalizeAmpThread({
        thread: parsed,
        sourceID,
        observedAt,
        checkpoint,
      });

      const isTreeCandidate = options?.keepInMemory === true ||
        hasKnownParent ||
        spawnedChildIDs.length > 0 ||
        parentByChild.has(item.id) ||
        childrenByParent.has(item.id);

      if (!isTreeCandidate) {
        normalized.parentExternalID = undefined;
        const archiveWriteStartedAt = performance.now();
        if (!currentProjection(previous, contentChecksum)) {
          repository.recordUnchangedArtifact(
            sourceID,
            item.id,
            artifactPath,
            observedAt,
          );
          conversations.replaceLinearConversationTree([normalized]);
          repository.recordProjectionCheckpoint(
            sourceID,
            item.id,
            projectionName,
            checkpoint,
          );
          writtenIDs.add(item.id);
          imported++;
          onProgress?.();
        } else {
          repository.recordUnchangedArtifact(
            sourceID,
            item.id,
            artifactPath,
            observedAt,
            checkpoint,
            projectionName,
          );
          writtenIDs.add(item.id);
          skipped++;
        }
        archiveWriteDuration += performance.now() - archiveWriteStartedAt;
        return undefined;
      }

      const exported: ExportedAmpThread = {
        item,
        normalized,
        parentLink,
        checkpoint,
        contentChecksum,
        previous,
      };
      exportsByID.set(item.id, exported);
      return exported;
    } catch (error) {
      const failure = artifactImportFailure(error);
      console.warn(
        `[sync] harness=amp thread=${item.id} projection=${projectionName} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      repository.recordArtifactError(
        sourceID,
        item.id,
        artifactPath,
        observedAt,
        failure,
        projectionName,
      );
      failedIDs.add(item.id);
      failed++;
      return undefined;
    }
  };

  const toExport: Array<{
    item: AmpThreadListItem;
    previous: ProjectionCheckpoint | undefined;
  }> = [];

  for (const item of candidates) {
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
    checkpointsByID.set(item.id, previous);

    if (
      !recentlyUpdatedInList &&
      previous?.parserVersion === parserVersion &&
      previous.changeHint === changeHint &&
      previous.lastError === undefined
    ) {
      skippedIDs.add(item.id);
      continue;
    }

    toExport.push({ item, previous });
  }

  let completedExports = 0;
  await runConcurrent(
    toExport,
    exportConcurrency,
    async ({ item, previous }) => {
      await exportCandidate(item, previous);
      completedExports++;
      if (
        toExport.length >= 50 &&
        (completedExports % 50 === 0 || completedExports === toExport.length)
      ) {
        console.info(
          `[sync] harness=amp progress=${completedExports}/${toExport.length} failed=${failed}`,
        );
      }
    },
  );

  for (const { item, previous } of toExport) {
    const exported = exportsByID.get(item.id);
    if (exported === undefined) continue;

    const currentParent = parentByChild.get(item.id);
    if (
      !currentProjection(previous, exported.contentChecksum) ||
      currentParent !== existingParentByChild.get(item.id)
    ) {
      dirtyIDs.add(item.id);
    }
  }

  for (const [childID, currentParent] of parentByChild) {
    if (currentParent !== existingParentByChild.get(childID)) {
      dirtyIDs.add(childID);
    }
  }

  const deferredIDs = new Set<string>();
  const processedRoots = new Set<string>();
  for (const dirtyID of dirtyIDs) {
    const rootID = rootOfThread(dirtyID, parentByChild);
    if (processedRoots.has(rootID)) continue;
    processedRoots.add(rootID);

    const treeIDs = collectTreeIDs(rootID, childrenByParent);
    const missingMembers: AmpThreadListItem[] = [];
    for (const memberID of treeIDs) {
      if (exportsByID.has(memberID) || failedIDs.has(memberID)) continue;
      const item = candidateByID.get(memberID);
      if (item !== undefined) {
        skippedIDs.delete(memberID);
        missingMembers.push(item);
      }
    }
    await runConcurrent(missingMembers, exportConcurrency, async (item) => {
      await exportCandidate(item, checkpointsByID.get(item.id), {
        keepInMemory: true,
      });
    });

    const treeExports: ExportedAmpThread[] = [];
    for (const memberID of treeIDs) {
      const exported = exportsByID.get(memberID);
      if (exported !== undefined) {
        treeExports.push(exported);
      }
    }
    if (treeIDs.some((memberID) => failedIDs.has(memberID))) {
      for (const memberID of treeIDs) {
        exportsByID.delete(memberID);
        if (failedIDs.has(memberID)) continue;
        deferredIDs.add(memberID);
        repository.recordUnchangedArtifact(
          sourceID,
          memberID,
          `thread:${memberID}`,
          observedAt,
        );
        if (!writtenIDs.has(memberID)) {
          skipped++;
        }
      }
      continue;
    }
    if (treeExports.length === 0) continue;

    const presentIDs = new Set(treeExports.map((entry) => entry.item.id));
    try {
      const normalizeStartedAt = performance.now();
      const normalizedTree = treeExports.map((entry) => {
        const normalized = entry.normalized;
        const resolvedParent = parentByChild.get(entry.item.id);
        normalized.parentExternalID = resolvedParent !== undefined &&
            presentIDs.has(resolvedParent)
          ? resolvedParent
          : undefined;
        return normalized;
      });
      const normalizedByID = new Map(
        normalizedTree.map((item) => [item.externalID, item]),
      );
      for (const entry of treeExports) {
        const parentLink = entry.parentLink;
        if (parentLink === undefined) continue;
        const parent = normalizedByID.get(parentLink.parentExternalID);
        if (parent !== undefined) {
          attachMissingToolLink(parent, entry.item.id, parentLink.toolUseID);
        }
      }
      normalizeDuration += performance.now() - normalizeStartedAt;

      const archiveWriteStartedAt = performance.now();
      for (const entry of treeExports) {
        repository.recordUnchangedArtifact(
          sourceID,
          entry.item.id,
          `thread:${entry.item.id}`,
          observedAt,
        );
      }
      conversations.replaceLinearConversationTree(normalizedTree);
      for (const entry of treeExports) {
        repository.recordProjectionCheckpoint(
          sourceID,
          entry.item.id,
          projectionName,
          entry.checkpoint,
        );
        const alreadyCounted = writtenIDs.has(entry.item.id);
        writtenIDs.add(entry.item.id);
        exportsByID.delete(entry.item.id);
        if (!alreadyCounted) {
          if (dirtyIDs.has(entry.item.id)) {
            imported++;
          } else {
            skipped++;
          }
        }
      }
      onProgress?.();
      archiveWriteDuration += performance.now() - archiveWriteStartedAt;
    } catch (error) {
      const failure = artifactImportFailure(error);
      console.warn(
        `[sync] harness=amp thread=${rootID} projection=${projectionName} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      for (const entry of treeExports) {
        repository.recordArtifactError(
          sourceID,
          entry.item.id,
          `thread:${entry.item.id}`,
          observedAt,
          failure,
          projectionName,
        );
        exportsByID.delete(entry.item.id);
        failedIDs.add(entry.item.id);
        failed++;
      }
    }
  }

  for (const id of skippedIDs) {
    if (writtenIDs.has(id) || failedIDs.has(id) || deferredIDs.has(id)) {
      continue;
    }
    repository.recordUnchangedArtifact(
      sourceID,
      id,
      `thread:${id}`,
      observedAt,
    );
    skipped++;
  }

  for (const [id, entry] of exportsByID) {
    if (writtenIDs.has(id) || failedIDs.has(id) || deferredIDs.has(id)) {
      continue;
    }
    repository.recordUnchangedArtifact(
      sourceID,
      id,
      `thread:${id}`,
      observedAt,
      entry.checkpoint,
      projectionName,
    );
    skipped++;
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
