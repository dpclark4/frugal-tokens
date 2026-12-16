import type {
  ModelContextEconomics,
  TokenUsage,
} from "../shared/sessionSchemas.ts";
import { canonicalModelId } from "../shared/modelNames.ts";
import { computeModelCallCostBreakdown } from "../shared/modelPricing.ts";

export type LineageTurnRow = {
  id: number;
  conversationId: number;
  rootConversationId: number;
  parentTurnId: number | null;
  ordinal: number;
  startedAt: number;
  userChars: number;
};

export type LineageCallRow = {
  id: number;
  conversationId: number;
  turnId: number;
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
  hasCompleteBreakdown: boolean;
  hasPricedCall: boolean;
};

type EligibleItem = { key: string; chars: number };

/**
 * Computes per-model cost per 100K newly introduced context characters using
 * per-model, per-conversation-lineage novelty.
 *
 * Eligible context includes user text messages, tool call arguments, and tool
 * results. Static system instructions, assistant conversational prose, and
 * replayed context are excluded from the denominator while all monetary costs
 * remain in the numerator.
 */
export function aggregateContextEconomics(
  turns: LineageTurnRow[],
  calls: LineageCallRow[],
  start: number,
  end: number,
): Map<string, ModelContextEconomics> {
  const turnsByConversation = Map.groupBy(
    turns,
    (turn) => turn.conversationId,
  );
  const callsByTurn = Map.groupBy(calls, (call) => call.turnId);
  const models = new Map<string, ModelAccumulator>();

  for (const convTurns of turnsByConversation.values()) {
    const orderedTurns = convTurns.toSorted((a, b) =>
      a.ordinal - b.ordinal || a.startedAt - b.startedAt || a.id - b.id
    );
    const turnById = new Map(orderedTurns.map((turn) => [turn.id, turn]));
    const orderedCallsByTurn = new Map<number, LineageCallRow[]>();
    const turnItems = new Map<number, EligibleItem[]>();
    const turnTotalChars = new Map<number, number>();

    for (const turn of orderedTurns) {
      const turnCalls = (callsByTurn.get(turn.id) ?? []).toSorted((a, b) =>
        (a.callWithinTurn ?? a.ordinal) - (b.callWithinTurn ?? b.ordinal) ||
        a.ordinal - b.ordinal || a.id - b.id
      );
      orderedCallsByTurn.set(turn.id, turnCalls);

      const items: EligibleItem[] = [];
      if (turn.userChars > 0) {
        items.push({ key: `u:${turn.id}`, chars: turn.userChars });
      }
      for (const call of turnCalls) {
        if (call.toolInputChars > 0) {
          items.push({ key: `ci:${call.id}`, chars: call.toolInputChars });
        }
        if (call.toolOutputChars > 0) {
          items.push({ key: `co:${call.id}`, chars: call.toolOutputChars });
        }
      }
      turnItems.set(turn.id, items);
      turnTotalChars.set(
        turn.id,
        items.reduce((sum, item) => sum + item.chars, 0),
      );
    }

    const seenByModel = new Map<string, Set<string>>();

    for (const turn of orderedTurns) {
      const ancestors: LineageTurnRow[] = [];
      let parentId = turn.parentTurnId;
      const visited = new Set<number>([turn.id]);
      while (parentId !== null && !visited.has(parentId)) {
        visited.add(parentId);
        const parent = turnById.get(parentId);
        if (!parent) break;
        ancestors.push(parent);
        parentId = parent.parentTurnId;
      }

      const turnCalls = orderedCallsByTurn.get(turn.id) ?? [];
      const inRange = turn.startedAt >= start && turn.startedAt <= end;
      let ancestorChars = 0;
      for (const ancestor of ancestors) {
        ancestorChars += turnTotalChars.get(ancestor.id) ?? 0;
      }

      let earlierTurnCallChars = 0;
      for (let index = 0; index < turnCalls.length; index++) {
        const call = turnCalls[index];
        const modelId = canonicalModelId(call.model);
        let seen = seenByModel.get(modelId);
        if (!seen) {
          seen = new Set<string>();
          seenByModel.set(modelId, seen);
        }

        let newChars = 0;
        const markSeen = (key: string, chars: number) => {
          if (chars > 0 && !seen.has(key)) {
            seen.add(key);
            newChars += chars;
          }
        };

        for (const ancestor of ancestors) {
          for (const item of turnItems.get(ancestor.id) ?? []) {
            markSeen(item.key, item.chars);
          }
        }
        markSeen(`u:${turn.id}`, turn.userChars);
        for (let earlier = 0; earlier < index; earlier++) {
          const priorCall = turnCalls[earlier];
          markSeen(`ci:${priorCall.id}`, priorCall.toolInputChars);
          markSeen(`co:${priorCall.id}`, priorCall.toolOutputChars);
        }
        markSeen(`ci:${call.id}`, call.toolInputChars);

        const processedChars = ancestorChars + turn.userChars +
          earlierTurnCallChars + call.toolInputChars;

        if (inRange) {
          const cost = call.computedCost ?? call.reportedCost;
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
              hasCompleteBreakdown: true,
              hasPricedCall: false,
            };
            models.set(modelId, bucket);
          }

          bucket.calls++;
          bucket.sessions.add(turn.rootConversationId);

          if (cost !== null) {
            bucket.hasPricedCall = true;
            bucket.spend += cost;
            bucket.newChars += newChars;
            bucket.processedChars += processedChars;

            const breakdown = computeModelCallCostBreakdown(
              call.tokens,
              call.model,
              call.startedAt,
              call.provider,
            );
            if (breakdown) {
              bucket.inputSpend += breakdown.input;
              bucket.cacheWriteSpend += breakdown.cacheWrite;
              bucket.cacheReadSpend += breakdown.cacheRead;
              bucket.outputSpend += breakdown.output;
            } else {
              bucket.hasCompleteBreakdown = false;
            }
          }
        }

        earlierTurnCallChars += call.toolInputChars + call.toolOutputChars;
      }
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
            cacheWrite: bucket.cacheWriteSpend * scale,
            cacheRead: bucket.cacheReadSpend * scale,
            output: bucket.outputSpend * scale,
          }
          : undefined,
    });
  }
  return results;
}
