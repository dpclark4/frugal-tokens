import type {
  ModelContextEconomics,
  TokenUsage,
} from "../shared/sessionSchemas.ts";
import { canonicalModelId } from "../shared/modelNames.ts";
import { contextSize } from "../shared/contextMetrics.ts";
import {
  computeModelCallCostBreakdown,
  modelRateCard,
} from "../shared/modelPricing.ts";

export type LineageTurnRow = {
  id: number;
  conversationId: number;
  rootConversationId: number;
  parentTurnId: number | null;
  sourceTurnId?: string | null;
  ordinal: number;
  startedAt: number;
  userChars: number;
};

export type LineageCallRow = {
  id: number;
  conversationId: number;
  turnId: number;
  sourceCallId?: string | null;
  ordinal: number;
  callWithinTurn: number | null;
  provider: string;
  model: string;
  startedAt: number;
  reportedCost: number | null;
  computedCost: number | null;
  tokens: TokenUsage;
  toolInputChars: number;
  toolOutputChars: number;
};

export type LineageCompactionRow = {
  conversationId: number;
  affectedTurn: number;
  affectedCall: number;
  completeness: "complete" | "partial" | "summary-only" | "unknown";
  retainedItemCount?: number;
  boundarySourceId?: string;
  retainedSourceIds: string[];
};

type ModelAccumulator = {
  spend: number;
  newChars: number;
  processedChars: number;
  sessions: Set<number>;
  calls: number;
  inputSpend: number;
  cacheWriteSpend: number;
  cacheReadSpend: number;
  outputSpend: number;
  supportsCacheWrite: boolean;
  hasCompleteBreakdown: boolean;
  hasPricedCall: boolean;
};

type ActiveItem = {
  key: string;
  chars: number;
  sourceId?: string;
};

function applyCompaction(
  activeItems: ActiveItem[],
  compaction: LineageCompactionRow,
): ActiveItem[] {
  if (compaction.completeness === "summary-only") {
    return [];
  }
  if (compaction.completeness !== "complete") {
    // Archive lacks enough metadata to reconstruct which items were dropped;
    // avoid speculative heuristics.
    return activeItems;
  }
  if (compaction.retainedItemCount === 0) {
    return [];
  }
  if (compaction.boundarySourceId !== undefined) {
    const boundaryIndex = activeItems.findIndex(
      (item) => item.sourceId === compaction.boundarySourceId,
    );
    if (boundaryIndex !== -1) {
      return activeItems.slice(boundaryIndex);
    }
  }
  if (compaction.retainedSourceIds.length > 0) {
    const retained = new Set(compaction.retainedSourceIds);
    const earliestRetained = activeItems.findIndex(
      (item) => item.sourceId !== undefined && retained.has(item.sourceId),
    );
    if (earliestRetained !== -1) {
      return activeItems.slice(earliestRetained);
    }
  }
  // Retained items were reported, but none matched eligible active items;
  // leave active context untouched rather than discarding retained history.
  return activeItems;
}

/**
 * Computes per-model cost per 100K newly introduced context characters using
 * per-model, per-conversation-lineage novelty.
 *
 * Eligible context includes user text messages, tool call arguments, and tool
 * results. Static system instructions, assistant conversational prose,
 * assistant-generated compaction summaries, and replayed context are excluded
 * from the denominator while all monetary costs remain in the numerator.
 */
export function aggregateContextEconomics(
  turns: LineageTurnRow[],
  calls: LineageCallRow[],
  start: number,
  end: number,
  compactions: LineageCompactionRow[] = [],
): Map<string, ModelContextEconomics> {
  const turnsByConversation = Map.groupBy(
    turns,
    (turn) => turn.conversationId,
  );
  const callsByTurn = Map.groupBy(calls, (call) => call.turnId);
  const compactionsByConversation = Map.groupBy(
    compactions,
    (compaction) => compaction.conversationId,
  );
  const models = new Map<string, ModelAccumulator>();

  for (const [conversationId, convTurns] of turnsByConversation) {
    const orderedTurns = convTurns.toSorted((a, b) =>
      a.ordinal - b.ordinal || a.startedAt - b.startedAt || a.id - b.id
    );
    const compactionsByTarget = new Map<string, LineageCompactionRow[]>();
    for (
      const compaction of compactionsByConversation.get(conversationId) ?? []
    ) {
      const targetKey = `${compaction.affectedTurn}:${compaction.affectedCall}`;
      const list = compactionsByTarget.get(targetKey) ?? [];
      list.push(compaction);
      compactionsByTarget.set(targetKey, list);
    }

    const postTurnActiveItems = new Map<number, ActiveItem[]>();
    const seenByModel = new Map<string, Set<string>>();

    for (const turn of orderedTurns) {
      const turnCalls = (callsByTurn.get(turn.id) ?? []).toSorted((a, b) =>
        (a.callWithinTurn ?? a.ordinal) - (b.callWithinTurn ?? b.ordinal) ||
        a.ordinal - b.ordinal || a.id - b.id
      );
      const inRange = turn.startedAt >= start && turn.startedAt <= end;

      let activeItems: ActiveItem[] = turn.parentTurnId !== null
        ? [...(postTurnActiveItems.get(turn.parentTurnId) ?? [])]
        : [];
      let userAppended = false;

      const appendUserChars = () => {
        if (userAppended) return;
        userAppended = true;
        if (turn.userChars > 0) {
          activeItems.push({
            key: `u:${turn.id}`,
            chars: turn.userChars,
            sourceId: turn.sourceTurnId ?? undefined,
          });
        }
      };

      for (let index = 0; index < turnCalls.length; index++) {
        const call = turnCalls[index];
        const callNumber = call.callWithinTurn ?? index + 1;
        const callCompactions = compactionsByTarget.get(
          `${turn.ordinal}:${callNumber}`,
        );
        if (callCompactions) {
          for (const compaction of callCompactions) {
            activeItems = applyCompaction(activeItems, compaction);
          }
        }

        appendUserChars();
        if (call.toolInputChars > 0) {
          activeItems.push({
            key: `ci:${call.id}`,
            chars: call.toolInputChars,
            sourceId: call.sourceCallId ?? undefined,
          });
        }

        const modelId = canonicalModelId(call.model);
        let seen = seenByModel.get(modelId);
        if (!seen) {
          seen = new Set<string>();
          seenByModel.set(modelId, seen);
        }

        let newChars = 0;
        let processedChars = 0;
        for (const item of activeItems) {
          processedChars += item.chars;
          if (!seen.has(item.key)) {
            seen.add(item.key);
            newChars += item.chars;
          }
        }

        if (inRange) {
          const cost = call.computedCost ?? call.reportedCost;
          if (cost !== null) {
            let bucket = models.get(modelId);
            if (!bucket) {
              bucket = {
                spend: 0,
                newChars: 0,
                processedChars: 0,
                sessions: new Set<number>(),
                calls: 0,
                inputSpend: 0,
                cacheWriteSpend: 0,
                cacheReadSpend: 0,
                outputSpend: 0,
                supportsCacheWrite: false,
                hasCompleteBreakdown: true,
                hasPricedCall: false,
              };
              models.set(modelId, bucket);
            }

            bucket.hasPricedCall = true;
            bucket.calls++;
            bucket.sessions.add(turn.rootConversationId);
            bucket.spend += cost;
            bucket.newChars += newChars;
            bucket.processedChars += processedChars;

            const rates = modelRateCard(
              call.model,
              call.startedAt,
              contextSize(call.tokens),
              call.provider,
            );
            const breakdown = computeModelCallCostBreakdown(
              call.tokens,
              call.model,
              call.startedAt,
              call.provider,
            );
            if (rates && breakdown) {
              bucket.inputSpend += breakdown.input;
              bucket.cacheWriteSpend += breakdown.cacheWrite;
              bucket.cacheReadSpend += breakdown.cacheRead;
              bucket.outputSpend += breakdown.output;
              if (
                rates.cacheWrite !== undefined ||
                rates.cacheWrite5m !== undefined ||
                rates.cacheWrite1h !== undefined
              ) {
                bucket.supportsCacheWrite = true;
              }
            } else {
              bucket.hasCompleteBreakdown = false;
            }
          }
        }

        if (call.toolOutputChars > 0) {
          activeItems.push({
            key: `co:${call.id}`,
            chars: call.toolOutputChars,
            sourceId: call.sourceCallId ?? undefined,
          });
        }
      }

      appendUserChars();
      postTurnActiveItems.set(turn.id, activeItems);
    }
  }

  const results = new Map<string, ModelContextEconomics>();
  for (const [modelId, bucket] of models) {
    const hasDenominator = bucket.newChars > 0;
    const scale = hasDenominator ? 100_000 / bucket.newChars : 0;
    results.set(modelId, {
      costPer100kNewChars: hasDenominator && bucket.hasPricedCall
        ? bucket.spend * scale
        : undefined,
      newChars: bucket.newChars,
      processedChars: bucket.processedChars,
      replayMultiplier: hasDenominator
        ? bucket.processedChars / bucket.newChars
        : undefined,
      sessions: bucket.sessions.size,
      calls: bucket.calls,
      costBreakdownPer100k:
        hasDenominator && bucket.hasPricedCall && bucket.hasCompleteBreakdown
          ? {
            input: bucket.inputSpend * scale,
            cacheWrite: bucket.supportsCacheWrite
              ? bucket.cacheWriteSpend * scale
              : undefined,
            cacheRead: bucket.cacheReadSpend * scale,
            output: bucket.outputSpend * scale,
          }
          : undefined,
    });
  }
  return results;
}
