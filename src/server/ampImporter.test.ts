import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { describe, it } from "vitest";
import { type AmpCliClient, type AmpThreadListItem, syncAmpSessions } from "./ampImporter.ts";
import { analyzeSessionCache } from "./cacheAnalysis.ts";
import { ConversationRepository } from "./conversationRepository.ts";
import { ConversationWriteRepository } from "./conversationWriteRepository.ts";
import { openArchiveDatabase } from "./database.ts";
import { migrateTestDatabase } from "./databaseTestUtils.ts";
import { SessionBrowserRepository } from "./features/session-browser/repository.ts";
import { priceSessionDetail } from "./pricing.ts";
import { SourceArtifactRepository } from "./sourceArtifactRepository.ts";

function createTestArchiveDatabase() {
  const db = openArchiveDatabase(":memory:");
  migrateTestDatabase(db);
  return db;
}

function sampleThreadJSON(options?: {
  id?: string;
  title?: string;
  updatedAt?: string;
  extraOutputTokens?: number;
}) {
  const id = options?.id ?? "T-amp-sample-1";
  const updatedAt = options?.updatedAt ?? "2026-11-19T16:05:00.000Z";
  return JSON.stringify({
    id,
    title: options?.title ?? "Amp pricing check",
    created: Date.parse("2026-11-19T16:00:00.000Z"),
    updatedAt,
    agentMode: "medium",
    env: {
      initial: {
        workingDirectory: "/opt/example/repo",
      },
    },
    meta: {
      agentMode: "medium",
      lastKnownAgentState: "idle",
      threadModel: {
        model: "anthropic/claude-opus-5-5",
        reasoningEffort: "high",
      },
    },
    messages: [
      {
        role: "user",
        messageId: 1,
        protocolMessageID: "M-u1",
        createdAt: "2026-11-19T16:00:00.000Z",
        content: [
          { type: "text", text: "System hidden preamble", hidden: true },
          { type: "text", text: "Check the pricing card" },
        ],
      },
      {
        role: "assistant",
        messageId: 2,
        protocolMessageID: "M-a1",
        createdAt: "2026-11-19T16:00:02.000Z",
        state: { type: "complete", stopReason: "tool_use" },
        usage: {
          model: "claude-opus-5-5",
          timestamp: "2026-11-19T16:00:03.000Z",
          inputTokens: 4,
          outputTokens: 214,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 64376,
          totalInputTokens: 64380,
        },
        content: [
          { type: "thinking", thinking: "Inspect pricing file" },
          {
            type: "tool_use",
            id: "TU-1",
            name: "shell_command",
            input: { command: "ls" },
          },
        ],
      },
      {
        role: "user",
        messageId: 3,
        protocolMessageID: "M-u2",
        createdAt: "2026-11-19T16:00:04.000Z",
        content: [
          {
            type: "tool_result",
            toolUseID: "TU-1",
            run: { status: "done", result: { exitCode: 0, output: "ok" } },
          },
        ],
      },
      {
        role: "assistant",
        messageId: 4,
        protocolMessageID: "M-a2",
        createdAt: "2026-11-19T16:00:06.000Z",
        state: { type: "complete", stopReason: "end_turn" },
        usage: {
          model: "claude-opus-5-5",
          timestamp: "2026-11-19T16:00:07.000Z",
          inputTokens: 2,
          outputTokens: 160 + (options?.extraOutputTokens ?? 0),
          cacheReadInputTokens: 64376,
          cacheCreationInputTokens: 1110,
          totalInputTokens: 65488,
        },
        content: [{ type: "text", text: "Pricing card looks good." }],
      },
    ],
  });
}

describe("syncAmpSessions", () => {
  it("normalizes turns, tokens, tools, and computed cost from Amp exports", async () => {
    const db = createTestArchiveDatabase();
    const artifacts = new SourceArtifactRepository(db);
    const writes = new ConversationWriteRepository(db);
    const reads = new ConversationRepository(db);

    const listItems: AmpThreadListItem[] = [
      {
        id: "T-amp-sample-1",
        title: "Amp pricing check",
        updated: "2026-11-19T16:05:00.000Z",
        messageCount: 1,
      },
    ];
    const exports = new Map<string, string>([["T-amp-sample-1", sampleThreadJSON()]]);
    let exportCalls = 0;
    const client: AmpCliClient = {
      listThreads: async () => listItems,
      exportThread: async (id) => {
        exportCalls++;
        const value = exports.get(id);
        if (!value) throw new Error(`Missing ${id}`);
        return value;
      },
    };

    const first = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(first.discovered, 1);
    strictEqual(first.imported, 1);
    strictEqual(first.skipped, 0);
    strictEqual(first.failed, 0);
    strictEqual(exportCalls, 1);

    const detail = reads.getSession("amp", "T-amp-sample-1");
    ok(detail);
    strictEqual(detail.title, "Amp pricing check");
    strictEqual(detail.workingDirectory, "/opt/example/repo");
    deepStrictEqual(detail.providers, ["anthropic"]);
    deepStrictEqual(detail.models, ["claude-opus-5-5"]);
    strictEqual(detail.userTurns, 1);
    strictEqual(detail.modelCalls, 2);
    strictEqual(detail.tokens.uncachedInput, 6);
    strictEqual(detail.tokens.cacheRead, 64376);
    strictEqual(detail.tokens.cacheWrite, 65486);
    strictEqual(detail.tokens.cacheWrite5m, undefined);
    strictEqual(detail.tokens.cacheWrite1h, undefined);
    strictEqual(detail.tokens.output, 374);
    const priced = priceSessionDetail(detail);
    ok(priced.computedCost !== undefined && priced.computedCost > 0);
    ok(
      priced.turns[0].calls[0].computedCost !== undefined &&
        priced.turns[0].calls[0].computedCost > 0,
    );
    deepStrictEqual(reads.listHarnesses(), ["amp"]);
    strictEqual(detail.turns[0].inputs?.length, 1);
    strictEqual(detail.turns[0].inputs?.[0].preview, "Check the pricing card");
    strictEqual(detail.turns[0].calls[0].activity.hasReasoning, true);
    strictEqual(detail.turns[0].calls[0].activity.tools[0].name, "shell_command");
    strictEqual(detail.turns[0].calls[0].activity.tools[0].status, "completed");
    strictEqual(
      detail.turns[0].calls[0].activity.tools[0].startedAt,
      Date.parse("2026-11-19T16:00:03.000Z"),
    );
    strictEqual(
      detail.turns[0].calls[0].activity.tools[0].completedAt,
      Date.parse("2026-11-19T16:00:04.000Z"),
    );
    strictEqual(detail.turns[0].calls[1].startedAt, Date.parse("2026-11-19T16:00:04.000Z"));
    strictEqual(detail.turns[0].calls[1].completedAt, Date.parse("2026-11-19T16:00:07.000Z"));
    const analyzed = analyzeSessionCache(priced);
    strictEqual(analyzed.turns[0].calls[1].cacheAssessment?.status, "hit");
    strictEqual(detail.turns[0].calls[0].reasoningSetting?.settingValue, "high");

    // Unchanged idle thread skips exportThread entirely via changeHint.
    const second = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(second.imported, 0);
    strictEqual(second.skipped, 1);
    strictEqual(exportCalls, 1);

    // Changed list hint with identical JSON skips rewrite via SHA-256 checksum.
    listItems[0] = {
      ...listItems[0],
      updated: "2026-11-19T16:06:00.000Z",
    };
    const third = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(third.imported, 0);
    strictEqual(third.skipped, 1);
    strictEqual(exportCalls, 2);

    // Changed JSON updates the conversation.
    listItems[0] = {
      ...listItems[0],
      updated: "2026-11-19T16:07:00.000Z",
      messageCount: 2,
    };
    exports.set(
      "T-amp-sample-1",
      sampleThreadJSON({
        updatedAt: "2026-11-19T16:07:00.000Z",
        extraOutputTokens: 40,
      }),
    );
    const fourth = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(fourth.imported, 1);
    strictEqual(fourth.skipped, 0);
    strictEqual(exportCalls, 3);
    strictEqual(reads.getSession("amp", "T-amp-sample-1")?.tokens.output, 414);
  });

  it("retains the last valid conversation when a later export fails", async () => {
    const db = createTestArchiveDatabase();
    const artifacts = new SourceArtifactRepository(db);
    const writes = new ConversationWriteRepository(db);
    const reads = new ConversationRepository(db);

    let shouldFail = false;
    const listItems: AmpThreadListItem[] = [
      {
        id: "T-amp-flaky",
        title: "Flaky thread",
        updated: "2026-11-19T16:05:00.000Z",
        messageCount: 1,
      },
    ];
    const client: AmpCliClient = {
      listThreads: async () => listItems,
      exportThread: async () => {
        if (shouldFail) throw new Error("network timeout");
        return sampleThreadJSON({ id: "T-amp-flaky", title: "Flaky thread" });
      },
    };

    const initial = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(initial.imported, 1);
    const saved = reads.getSession("amp", "T-amp-flaky");
    ok(saved);

    shouldFail = true;
    listItems[0] = {
      ...listItems[0],
      updated: "2026-11-19T16:10:00.000Z",
      messageCount: 2,
    };
    const failed = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(failed.failed, 1);
    strictEqual(failed.imported, 0);
    deepStrictEqual(reads.getSession("amp", "T-amp-flaky"), saved);
  });

  it("maps Gemini cacheCreationInputTokens as uncached input so implicit-cache models price accurately", async () => {
    const db = createTestArchiveDatabase();
    const artifacts = new SourceArtifactRepository(db);
    const writes = new ConversationWriteRepository(db);
    const reads = new ConversationRepository(db);

    const geminiThread = JSON.stringify({
      id: "T-amp-gemini",
      title: "Greeting",
      created: Date.parse("2026-12-19T16:19:15.000Z"),
      updatedAt: "2026-12-19T16:21:11.000Z",
      agentMode: "google-vertex/gemini-4-neon",
      env: {
        initial: {
          workingDirectory: "file:///opt/example/amp-repo",
        },
      },
      meta: {
        agentMode: "google-vertex/gemini-4-neon",
        threadModel: {
          model: "google-vertex/gemini-4-neon",
          reasoningEffort: "high",
        },
      },
      messages: [
        {
          role: "user",
          messageId: 1,
          createdAt: "2026-12-19T16:19:15.000Z",
          content: [{ type: "text", text: "hey there" }],
        },
        {
          role: "assistant",
          messageId: 2,
          createdAt: "2026-12-19T16:19:39.000Z",
          state: { type: "complete", stopReason: "end_turn" },
          usage: {
            model: "gemini-4-neon",
            timestamp: "2026-12-19T16:19:39.352Z",
            inputTokens: 0,
            outputTokens: 57,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 50701,
          },
          content: [{ type: "text", text: "Hello!" }],
        },
        {
          role: "user",
          messageId: 3,
          createdAt: "2026-12-19T16:20:00.000Z",
          content: [{ type: "text", text: "how are you?" }],
        },
        {
          role: "assistant",
          messageId: 4,
          createdAt: "2026-12-19T16:20:10.000Z",
          state: { type: "complete", stopReason: "end_turn" },
          usage: {
            model: "gemini-4-neon",
            timestamp: "2026-12-19T16:20:10.165Z",
            inputTokens: 0,
            outputTokens: 159,
            cacheReadInputTokens: 48652,
            cacheCreationInputTokens: 2206,
          },
          content: [{ type: "text", text: "Doing well!" }],
        },
      ],
    });

    const client: AmpCliClient = {
      listThreads: async () => [
        {
          id: "T-amp-gemini",
          title: "Greeting",
          updated: "2026-12-19T16:21:11.000Z",
          messageCount: 2,
        },
      ],
      exportThread: async () => geminiThread,
    };

    const result = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(result.imported, 1);

    const detail = reads.getSession("amp", "T-amp-gemini");
    ok(detail);
    strictEqual(detail.workingDirectory, "/opt/example/amp-repo");
    strictEqual(detail.agent, undefined);
    deepStrictEqual(detail.providers, ["google"]);
    strictEqual(detail.tokens.uncachedInput, 52907);
    strictEqual(detail.tokens.cacheRead, 48652);
    strictEqual(detail.tokens.cacheWrite, undefined);

    const priced = priceSessionDetail(detail);
    ok(priced.computedCost !== undefined && priced.computedCost > 0);
  });

  it("keeps consecutive multiplayer user messages, tracks image inputs, and avoids bogus commit-time call durations", async () => {
    const db = createTestArchiveDatabase();
    const artifacts = new SourceArtifactRepository(db);
    const writes = new ConversationWriteRepository(db);
    const reads = new ConversationRepository(db);

    const multiplayerThread = JSON.stringify({
      id: "T-amp-multiplayer",
      title: "Multiplayer check",
      created: Date.parse("2026-12-19T16:30:31.000Z"),
      updatedAt: "2026-12-19T16:30:50.000Z",
      meta: {
        threadModel: { model: "google-vertex/gemini-4-neon" },
      },
      messages: [
        {
          role: "user",
          protocolMessageID: "M-u1",
          createdAt: "2026-12-19T16:30:31.641Z",
          content: [
            {
              type: "image",
              source: { type: "url", url: "https://example.com/a.png" },
            },
            { type: "text", text: "First prompt from owner" },
          ],
        },
        {
          role: "user",
          protocolMessageID: "M-u2",
          createdAt: "2026-12-19T16:30:32.116Z",
          content: [
            {
              type: "text",
              text: "Follow-up prompt from contributor",
            },
          ],
        },
        {
          role: "assistant",
          protocolMessageID: "M-a1",
          createdAt: "2026-12-19T16:30:40.000Z",
          state: { type: "complete", stopReason: "end_turn" },
          usage: {
            model: "gemini-4-neon",
            timestamp: "2026-12-19T16:30:40.015Z",
            inputTokens: 0,
            outputTokens: 120,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 10000,
          },
          content: [{ type: "text", text: "Answered both." }],
        },
      ],
    });

    const client: AmpCliClient = {
      listThreads: async () => [
        {
          id: "T-amp-multiplayer",
          title: "Multiplayer check",
          updated: "2026-12-19T16:30:50.000Z",
          messageCount: 2,
        },
      ],
      exportThread: async () => multiplayerThread,
    };

    const result = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(result.imported, 1);

    const detail = reads.getSession("amp", "T-amp-multiplayer");
    ok(detail);
    strictEqual(detail.userTurns, 1);
    deepStrictEqual(
      detail.turns[0].inputs?.map((input) => ({
        kind: input.kind,
        preview: input.preview,
      })),
      [
        { kind: "text", preview: "First prompt from owner" },
        { kind: "image", preview: undefined },
        { kind: "text", preview: "Follow-up prompt from contributor" },
      ],
    );
    strictEqual(detail.turns[0].calls[0].activity.images, 1);
    strictEqual(detail.turns[0].calls[0].startedAt, Date.parse("2026-12-19T16:30:32.116Z"));
    strictEqual(detail.turns[0].calls[0].completedAt, Date.parse("2026-12-19T16:30:40.015Z"));
  });

  it("handles missing or failing amp CLI without throwing or dropping archived sessions", async () => {
    const db = createTestArchiveDatabase();
    const artifacts = new SourceArtifactRepository(db);
    const writes = new ConversationWriteRepository(db);
    const reads = new ConversationRepository(db);

    const workingClient: AmpCliClient = {
      listThreads: async () => [
        {
          id: "T-amp-keep",
          title: "Keep me",
          updated: "2026-11-19T16:05:00.000Z",
          messageCount: 2,
        },
      ],
      exportThread: async () => sampleThreadJSON({ id: "T-amp-keep" }),
    };
    const first = await syncAmpSessions("amp", artifacts, writes, workingClient);
    strictEqual(first.imported, 1);

    const missingError = Object.assign(new Error("spawn amp ENOENT"), {
      code: "ENOENT",
    });
    const missingClient: AmpCliClient = {
      listThreads: async () => {
        throw missingError;
      },
      exportThread: async () => "",
    };
    const missingResult = await syncAmpSessions("/no/such/amp", artifacts, writes, missingClient);
    strictEqual(missingResult.discovered, 0);
    strictEqual(missingResult.failed, 0);
    ok(reads.getSession("amp", "T-amp-keep"));

    const authClient: AmpCliClient = {
      listThreads: async () => {
        throw new Error("not logged in");
      },
      exportThread: async () => "",
    };
    const authResult = await syncAmpSessions("amp", artifacts, writes, authClient);
    strictEqual(authResult.failed, 1);
    ok(reads.getSession("amp", "T-amp-keep"));
  });

  it("re-exports in-flight threads after the grace window until observed idle and settled", async () => {
    const db = createTestArchiveDatabase();
    const artifacts = new SourceArtifactRepository(db);
    const writes = new ConversationWriteRepository(db);
    const reads = new ConversationRepository(db);

    const staleListTime = new Date(Date.now() - 25 * 60 * 1_000).toISOString();
    const listItem: AmpThreadListItem = {
      id: "T-amp-inflight",
      title: "Long turn",
      updated: staleListTime,
      messageCount: 1,
    };

    let stage: "running" | "finished" = "running";
    let exportCalls = 0;
    const client: AmpCliClient = {
      listThreads: async () => [listItem],
      exportThread: async () => {
        exportCalls++;
        if (stage === "running") {
          return JSON.stringify({
            id: "T-amp-inflight",
            title: "Long turn",
            created: Date.parse(staleListTime),
            updatedAt: staleListTime,
            meta: {
              lastKnownAgentState: { state: "streaming" },
              threadModel: { model: "anthropic/claude-opus-5-5" },
            },
            messages: [
              {
                role: "user",
                protocolMessageID: "M-u1",
                createdAt: staleListTime,
                content: [{ type: "text", text: "Run long job" }],
              },
              {
                role: "assistant",
                protocolMessageID: "M-a1",
                createdAt: staleListTime,
                usage: {
                  model: "claude-opus-5-5",
                  timestamp: staleListTime,
                  inputTokens: 4,
                  outputTokens: 100,
                  cacheReadInputTokens: 0,
                  cacheCreationInputTokens: 5000,
                },
                content: [{ type: "text", text: "Working..." }],
              },
            ],
          });
        }
        return JSON.stringify({
          id: "T-amp-inflight",
          title: "Long turn",
          created: Date.parse(staleListTime),
          updatedAt: staleListTime,
          meta: {
            lastKnownAgentState: { state: "idle" },
            threadModel: { model: "anthropic/claude-opus-5-5" },
          },
          messages: [
            {
              role: "user",
              protocolMessageID: "M-u1",
              createdAt: staleListTime,
              content: [{ type: "text", text: "Run long job" }],
            },
            {
              role: "assistant",
              protocolMessageID: "M-a1",
              createdAt: staleListTime,
              usage: {
                model: "claude-opus-5-5",
                timestamp: staleListTime,
                inputTokens: 4,
                outputTokens: 300,
                cacheReadInputTokens: 0,
                cacheCreationInputTokens: 5000,
              },
              content: [{ type: "text", text: "Finished." }],
            },
          ],
        });
      },
    };

    const first = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(first.imported, 1);
    strictEqual(exportCalls, 1);
    strictEqual(reads.getSession("amp", "T-amp-inflight")?.tokens.output, 100);

    // Even with unchanged list metadata past the 15-minute window, the running
    // thread was not sealed, so the next sync picks up the finished tokens.
    stage = "finished";
    const second = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(second.imported, 1);
    strictEqual(exportCalls, 2);
    strictEqual(reads.getSession("amp", "T-amp-inflight")?.tokens.output, 300);

    // Now that the thread was observed idle and settled, the third sync skips.
    const third = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(third.skipped, 1);
    strictEqual(exportCalls, 2);
  });

  it("folds implicit cache writes by rate card and attaches info compaction events", async () => {
    const db = createTestArchiveDatabase();
    const artifacts = new SourceArtifactRepository(db);
    const writes = new ConversationWriteRepository(db);
    const reads = new ConversationRepository(db);

    const mixedThread = JSON.stringify({
      id: "T-amp-pricing-compaction",
      title: "Mixed models and compaction",
      created: Date.parse("2026-11-19T16:00:00.000Z"),
      updatedAt: "2026-11-19T16:02:00.000Z",
      meta: {
        lastKnownAgentState: { state: "idle" },
        threadModel: { model: "openai/gpt-5.4" },
      },
      messages: [
        {
          role: "user",
          protocolMessageID: "M-u1",
          createdAt: "2026-11-19T16:00:00.000Z",
          content: [{ type: "text", text: "First question" }],
        },
        {
          role: "assistant",
          protocolMessageID: "M-a1",
          createdAt: "2026-11-19T16:00:10.000Z",
          usage: {
            model: "gpt-5.4",
            timestamp: "2026-11-19T16:00:10.000Z",
            inputTokens: 0,
            outputTokens: 500,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 40_000,
          },
          content: [{ type: "text", text: "Answer 1" }],
        },
        {
          role: "info",
          protocolMessageID: "M-info1",
          createdAt: "2026-11-19T16:00:30.000Z",
          content: [
            {
              type: "summary",
              summary: {
                type: "message",
                summary: "Compacted earlier discussion.",
              },
            },
          ],
        },
        {
          role: "user",
          protocolMessageID: "M-u-empty",
          createdAt: "2026-11-19T16:00:35.000Z",
          content: [{ type: "text", text: "Interrupted prompt" }],
        },
        {
          role: "assistant",
          protocolMessageID: "M-a-empty",
          createdAt: "2026-11-19T16:00:36.000Z",
          content: [{ type: "text", text: "Partial reply without usage" }],
        },
        {
          role: "user",
          protocolMessageID: "M-u2",
          createdAt: "2026-11-19T16:00:40.000Z",
          content: [{ type: "text", text: "After compaction" }],
        },
        {
          role: "assistant",
          protocolMessageID: "M-a2",
          createdAt: "2026-11-19T16:00:50.000Z",
          usage: {
            model: "grok-4-6",
            timestamp: "2026-11-19T16:00:50.000Z",
            inputTokens: 0,
            outputTokens: 200,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 10_000,
          },
          content: [{ type: "text", text: "Answer 2" }],
        },
        {
          role: "user",
          protocolMessageID: "M-u3",
          createdAt: "2026-11-19T16:01:00.000Z",
          content: [{ type: "text", text: "Paid cache write check" }],
        },
        {
          role: "assistant",
          protocolMessageID: "M-a3",
          createdAt: "2026-11-19T16:01:10.000Z",
          usage: {
            model: "global.openai.gpt-6-astra",
            timestamp: "2026-11-19T16:01:10.000Z",
            inputTokens: 0,
            outputTokens: 100,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 20_000,
          },
          content: [{ type: "text", text: "Answer 3" }],
        },
        {
          role: "user",
          protocolMessageID: "M-u-trailing",
          createdAt: "2026-11-19T16:01:20.000Z",
          content: [{ type: "text", text: "Unanswered trailing prompt" }],
        },
      ],
    });

    const client: AmpCliClient = {
      listThreads: async () => [
        {
          id: "T-amp-pricing-compaction",
          title: "Mixed models and compaction",
          updated: "2026-11-19T16:02:00.000Z",
          messageCount: 3,
        },
      ],
      exportThread: async () => mixedThread,
    };

    const result = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(result.imported, 1);

    const detail = reads.getSession("amp", "T-amp-pricing-compaction");
    ok(detail);
    const priced = priceSessionDetail(detail);
    // Empty turns (assistant without usage + unanswered trailing prompt) are dropped
    strictEqual(priced.userTurns, 3);
    deepStrictEqual(
      priced.turns.map((turn) => turn.number),
      [1, 2, 3],
    );
    // gpt-5.4 and grok-4-6 have no paid cache-write rate -> folded into uncachedInput
    strictEqual(priced.turns[0].calls[0].tokens.uncachedInput, 40_000);
    strictEqual(priced.turns[0].calls[0].tokens.cacheWrite, undefined);
    ok((priced.turns[0].calls[0].computedCost ?? 0) > 0);
    strictEqual(priced.turns[1].calls[0].tokens.uncachedInput, 10_000);
    strictEqual(priced.turns[1].calls[0].tokens.cacheWrite, undefined);
    ok((priced.turns[1].calls[0].computedCost ?? 0) > 0);
    // global.openai.gpt-6-astra has a paid cacheWrite rate -> stays in cacheWrite
    strictEqual(priced.turns[2].calls[0].tokens.cacheWrite, 20_000);
    ok((priced.turns[2].calls[0].computedCost ?? 0) > 0);
    ok(priced.computedCost !== undefined && priced.computedCost > 0);
    // Compaction event carries structured detail and remaps to renumbered turn 2
    const compactionEvent = priced.turns[1].calls[0].contextEventsBefore?.[0];
    strictEqual(compactionEvent?.type, "compaction");
    strictEqual(compactionEvent?.compaction?.checkpointCompleteness, "summary-only");
    strictEqual(compactionEvent?.compaction?.resultKind, "plaintext-summary");
    strictEqual(
      compactionEvent?.compaction?.checkpointItems[0]?.contentPreview,
      "Compacted earlier discussion.",
    );
  });

  it("links create_thread child orb threads as subagents and preserves links across incremental syncs", async () => {
    const db = createTestArchiveDatabase();
    const artifacts = new SourceArtifactRepository(db);
    const writes = new ConversationWriteRepository(db);
    const reads = new ConversationRepository(db);

    const parentUpdated1 = "2026-11-19T16:10:00.000Z";
    const parentUpdated2 = "2026-11-19T16:15:00.000Z";
    const childUpdated = "2026-11-19T16:08:00.000Z";
    let parentExtraOutput = 0;
    let parentListUpdated = parentUpdated1;
    let parentMessageCount = 1;

    const buildParent = () =>
      JSON.stringify({
        id: "T-amp-parent",
        title: "Parent thread",
        created: Date.parse("2026-11-19T16:00:00.000Z"),
        updatedAt: parentListUpdated,
        meta: {
          lastKnownAgentState: { state: "idle" },
          threadModel: { model: "google-vertex/gemini-4-neon" },
        },
        messages: [
          {
            role: "user",
            protocolMessageID: "M-pu1",
            createdAt: "2026-11-19T16:00:00.000Z",
            content: [{ type: "text", text: "Run adversarial review" }],
          },
          {
            role: "assistant",
            protocolMessageID: "M-pa1",
            createdAt: "2026-11-19T16:01:00.000Z",
            usage: {
              model: "gemini-4-neon",
              timestamp: "2026-11-19T16:01:00.000Z",
              inputTokens: 0,
              outputTokens: 200 + parentExtraOutput,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 20_000,
            },
            content: [
              {
                type: "tool_use",
                id: "TU-create-1",
                name: "create_thread",
                input: { title: "Child review" },
              },
            ],
          },
          {
            role: "user",
            protocolMessageID: "M-pu2",
            createdAt: "2026-11-19T16:01:02.000Z",
            content: [
              {
                type: "tool_result",
                toolUseID: "TU-create-1",
                run: {
                  status: "done",
                  result: {
                    threadID: "T-amp-child",
                    url: "https://ampcode.com/threads/T-amp-child",
                  },
                },
              },
            ],
          },
        ],
      });

    const childJSON = JSON.stringify({
      id: "T-amp-child",
      title: "Child review",
      created: Date.parse("2026-11-19T16:01:03.000Z"),
      updatedAt: childUpdated,
      meta: {
        lastKnownAgentState: { state: "idle" },
        threadModel: { model: "anthropic/claude-opus-5-5" },
      },
      messages: [
        {
          role: "user",
          protocolMessageID: "M-cu1",
          createdAt: "2026-11-19T16:01:03.000Z",
          meta: {
            sentAt: Date.parse("2026-11-19T16:01:03.000Z"),
            fromExecutorThreadID: "T-amp-parent",
            fromToolUseID: "TU-create-1",
          },
          content: [{ type: "text", text: "Review the diff" }],
        },
        {
          role: "assistant",
          protocolMessageID: "M-ca1",
          createdAt: "2026-11-19T16:02:00.000Z",
          usage: {
            model: "claude-opus-5-5",
            timestamp: "2026-11-19T16:02:00.000Z",
            inputTokens: 4,
            outputTokens: 500,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 30_000,
          },
          content: [{ type: "text", text: "Found two issues." }],
        },
      ],
    });

    const orphanChildJSON = JSON.stringify({
      id: "T-amp-orphan",
      title: "Orphan child",
      created: Date.parse("2026-11-19T16:05:00.000Z"),
      updatedAt: "2026-11-19T16:06:00.000Z",
      meta: {
        lastKnownAgentState: { state: "idle" },
        threadModel: { model: "google-vertex/gemini-4-neon" },
      },
      messages: [
        {
          role: "user",
          protocolMessageID: "M-ou1",
          createdAt: "2026-11-19T16:05:00.000Z",
          meta: {
            fromExecutorThreadID: "T-amp-missing-parent",
            fromToolUseID: "TU-missing",
          },
          content: [{ type: "text", text: "Standalone child" }],
        },
        {
          role: "assistant",
          protocolMessageID: "M-oa1",
          createdAt: "2026-11-19T16:06:00.000Z",
          usage: {
            model: "gemini-4-neon",
            timestamp: "2026-11-19T16:06:00.000Z",
            inputTokens: 0,
            outputTokens: 50,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 1_000,
          },
          content: [{ type: "text", text: "Done." }],
        },
      ],
    });

    const exportCounts = new Map<string, number>();
    const client: AmpCliClient = {
      listThreads: async () => [
        {
          id: "T-amp-parent",
          title: "Parent thread",
          updated: parentListUpdated,
          messageCount: parentMessageCount,
        },
        {
          id: "T-amp-child",
          title: "Child review",
          updated: childUpdated,
          messageCount: 1,
        },
        {
          id: "T-amp-orphan",
          title: "Orphan child",
          updated: "2026-11-19T16:06:00.000Z",
          messageCount: 1,
        },
      ],
      exportThread: async (id) => {
        exportCounts.set(id, (exportCounts.get(id) ?? 0) + 1);
        if (id === "T-amp-parent") return buildParent();
        if (id === "T-amp-child") return childJSON;
        return orphanChildJSON;
      },
    };

    const first = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(first.imported, 3);
    strictEqual(first.failed, 0);

    // Child rolls up under parent and is excluded from root sessions; orphan stays root.
    const browser = new SessionBrowserRepository(db);
    const roots = browser.listSessions(1, 20, "amp").items;
    deepStrictEqual(roots.map((item) => item.id).sort(), ["T-amp-orphan", "T-amp-parent"]);
    const parentSummary = roots.find((item) => item.id === "T-amp-parent");
    ok(parentSummary);
    strictEqual(parentSummary.subagentCount, 1);
    strictEqual(parentSummary.inclusiveModelCalls, 2);

    const detail = reads.getSession("amp", "T-amp-parent");
    ok(detail);
    strictEqual(detail.subagents.length, 1);
    strictEqual(detail.subagents[0].id, "T-amp-child");
    strictEqual(detail.turns[0].calls[0].activity.tools[0].childSessionID, "T-amp-child");

    // Settled unchanged sync skips all 3 without exporting.
    const second = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(second.skipped, 3);
    strictEqual(exportCounts.get("T-amp-parent"), 1);
    strictEqual(exportCounts.get("T-amp-child"), 1);
    strictEqual(exportCounts.get("T-amp-orphan"), 1);

    // Updating only the parent re-exports its settled child to preserve the link
    // without touching the unrelated orphan thread.
    parentExtraOutput = 150;
    parentListUpdated = parentUpdated2;
    parentMessageCount = 2;
    const third = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(third.imported, 1);
    strictEqual(third.skipped, 2);
    strictEqual(exportCounts.get("T-amp-orphan"), 1);

    const refreshed = reads.getSession("amp", "T-amp-parent");
    ok(refreshed);
    strictEqual(refreshed.tokens.output, 350);
    strictEqual(refreshed.subagents.length, 1);
    strictEqual(refreshed.subagents[0].id, "T-amp-child");
    strictEqual(refreshed.subagents[0].tokens.output, 500);
  });

  it("defers partial tree rewrites when a parent export fails so children are not detached or double-counted", async () => {
    const db = createTestArchiveDatabase();
    const artifacts = new SourceArtifactRepository(db);
    const writes = new ConversationWriteRepository(db);
    const reads = new ConversationRepository(db);
    const browser = new SessionBrowserRepository(db);

    const parentTime = "2026-11-19T16:10:00.000Z";
    let childTime = "2026-11-19T16:08:00.000Z";
    let childOutput = 500;
    let failParentExport = false;

    const parentJSON = JSON.stringify({
      id: "T-amp-parent-fail",
      title: "Parent thread",
      created: Date.parse("2026-11-19T16:00:00.000Z"),
      updatedAt: parentTime,
      meta: {
        lastKnownAgentState: { state: "idle" },
        threadModel: { model: "google-vertex/gemini-4-neon" },
      },
      messages: [
        {
          role: "user",
          protocolMessageID: "M-pf-u1",
          createdAt: "2026-11-19T16:00:00.000Z",
          content: [{ type: "text", text: "Spawn child" }],
        },
        {
          role: "assistant",
          protocolMessageID: "M-pf-a1",
          createdAt: "2026-11-19T16:01:00.000Z",
          usage: {
            model: "gemini-4-neon",
            timestamp: "2026-11-19T16:01:00.000Z",
            inputTokens: 0,
            outputTokens: 200,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 20_000,
          },
          content: [
            {
              type: "tool_use",
              id: "TU-pf-1",
              name: "create_thread",
              input: { title: "Child" },
            },
          ],
        },
        {
          role: "user",
          protocolMessageID: "M-pf-u2",
          createdAt: "2026-11-19T16:01:02.000Z",
          content: [
            {
              type: "tool_result",
              toolUseID: "TU-pf-1",
              run: { status: "done", result: { threadID: "T-amp-child-fail" } },
            },
          ],
        },
      ],
    });

    const buildChild = () =>
      JSON.stringify({
        id: "T-amp-child-fail",
        title: "Child",
        created: Date.parse("2026-11-19T16:01:03.000Z"),
        updatedAt: childTime,
        meta: {
          lastKnownAgentState: { state: "idle" },
          threadModel: { model: "anthropic/claude-opus-5-5" },
        },
        messages: [
          {
            role: "user",
            protocolMessageID: "M-cf-u1",
            createdAt: "2026-11-19T16:01:03.000Z",
            meta: {
              fromExecutorThreadID: "T-amp-parent-fail",
              fromToolUseID: "TU-pf-1",
            },
            content: [{ type: "text", text: "Review" }],
          },
          {
            role: "assistant",
            protocolMessageID: "M-cf-a1",
            createdAt: "2026-11-19T16:02:00.000Z",
            usage: {
              model: "claude-opus-5-5",
              timestamp: "2026-11-19T16:02:00.000Z",
              inputTokens: 4,
              outputTokens: childOutput,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 30_000,
            },
            content: [{ type: "text", text: "Done." }],
          },
        ],
      });

    const client: AmpCliClient = {
      listThreads: async () => [
        {
          id: "T-amp-parent-fail",
          title: "Parent thread",
          updated: parentTime,
          messageCount: 1,
        },
        {
          id: "T-amp-child-fail",
          title: "Child",
          updated: childTime,
          messageCount: 1,
        },
      ],
      exportThread: async (id) => {
        if (id === "T-amp-parent-fail") {
          if (failParentExport) throw new Error("transient timeout");
          return parentJSON;
        }
        return buildChild();
      },
    };

    const first = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(first.imported, 2);

    // Child updates while parent hits a transient export error: child stays linked
    // under parent rather than detaching into a second root row.
    childTime = "2026-11-19T16:12:00.000Z";
    childOutput = 900;
    failParentExport = true;
    const second = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(second.failed, 1);
    strictEqual(second.imported, 0);
    deepStrictEqual(
      browser.listSessions(1, 20, "amp").items.map((item) => item.id),
      ["T-amp-parent-fail"],
    );
    strictEqual(reads.getSession("amp", "T-amp-parent-fail")?.subagents[0]?.tokens.output, 500);

    // Next sync succeeds and re-imports both parent (clearing lastError) and updated child.
    failParentExport = false;
    const third = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(third.failed, 0);
    strictEqual(third.imported, 2);
    strictEqual(reads.getSession("amp", "T-amp-parent-fail")?.subagents[0]?.tokens.output, 900);
  });

  it("exports threads concurrently and streams standalone writes progressively", async () => {
    const db = createTestArchiveDatabase();
    const artifacts = new SourceArtifactRepository(db);
    const writes = new ConversationWriteRepository(db);
    const reads = new ConversationRepository(db);
    const browser = new SessionBrowserRepository(db);

    const ids = ["T-amp-conc-1", "T-amp-conc-2", "T-amp-conc-3", "T-amp-conc-4"];
    let inFlight = 0;
    let peakInFlight = 0;
    let progressCalls = 0;
    const exportedCount = new Map<string, number>();

    const client: AmpCliClient = {
      listThreads: async () => [
        ...ids.map((id) => ({
          id,
          title: id,
          updated: "2026-11-19T16:05:00.000Z",
          messageCount: 2,
        })),
        {
          id: "T-amp-conc-child",
          title: "Child of conc-1",
          updated: "2026-11-19T16:06:00.000Z",
          messageCount: 2,
        },
      ],
      exportThread: async (threadID) => {
        exportedCount.set(threadID, (exportedCount.get(threadID) ?? 0) + 1);
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) =>
          setTimeout(resolve, threadID === "T-amp-conc-child" ? 25 : 5),
        );
        inFlight--;
        if (threadID === "T-amp-conc-child") {
          const base = JSON.parse(sampleThreadJSON({ id: threadID }));
          base.messages[0].meta = { fromExecutorThreadID: "T-amp-conc-1" };
          return JSON.stringify(base);
        }
        return sampleThreadJSON({ id: threadID, title: threadID });
      },
    };

    const result = await syncAmpSessions("amp", artifacts, writes, client, () => {
      progressCalls++;
    });

    ok(peakInFlight > 1, `expected concurrent exports, got ${peakInFlight}`);
    ok(progressCalls > 0, "expected progress callbacks during sync");
    strictEqual(result.imported, 5);
    strictEqual(result.failed, 0);
    strictEqual(reads.getSession("amp", "T-amp-conc-1")?.subagents[0]?.id, "T-amp-conc-child");
    strictEqual(browser.listSessions(1, 20, "amp").items.length, 4);
  });

  it("links parent-only subagent edges when child streams standalone before parent finishes", async () => {
    const db = createTestArchiveDatabase();
    const artifacts = new SourceArtifactRepository(db);
    const writes = new ConversationWriteRepository(db);
    const reads = new ConversationRepository(db);
    const browser = new SessionBrowserRepository(db);

    const recentUpdated = new Date(Date.now() - 60_000).toISOString();
    const parentJSON = JSON.stringify({
      id: "T-amp-parent-edge",
      title: "Parent thread",
      created: Date.parse(recentUpdated) - 10_000,
      updatedAt: recentUpdated,
      meta: {
        lastKnownAgentState: { state: "idle" },
        threadModel: { model: "gemini-4-neon" },
      },
      messages: [
        {
          role: "user",
          protocolMessageID: "M-pe-u1",
          createdAt: recentUpdated,
          content: [{ type: "text", text: "Spawn child thread" }],
        },
        {
          role: "assistant",
          protocolMessageID: "M-pe-a1",
          createdAt: recentUpdated,
          usage: {
            model: "gemini-4-neon",
            timestamp: recentUpdated,
            inputTokens: 0,
            outputTokens: 100,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 10_000,
          },
          content: [
            {
              type: "tool_use",
              id: "TU-pe-1",
              name: "create_thread",
              input: { title: "Child thread" },
            },
          ],
        },
        {
          role: "user",
          protocolMessageID: "M-pe-u2",
          createdAt: recentUpdated,
          content: [
            {
              type: "tool_result",
              toolUseID: "TU-pe-1",
              run: {
                status: "done",
                result: {
                  threadID: "T-amp-child-fast",
                  url: "https://ampcode.com/threads/T-amp-child-fast",
                },
              },
            },
          ],
        },
      ],
    });
    const childJSON = sampleThreadJSON({
      id: "T-amp-child-fast",
      title: "Child thread",
    });

    let includeChild = false;
    const client: AmpCliClient = {
      listThreads: async () =>
        includeChild
          ? [
              {
                id: "T-amp-child-fast",
                title: "Child thread",
                updated: recentUpdated,
                messageCount: 2,
              },
              {
                id: "T-amp-parent-edge",
                title: "Parent thread",
                updated: recentUpdated,
                messageCount: 3,
              },
            ]
          : [
              {
                id: "T-amp-parent-edge",
                title: "Parent thread",
                updated: recentUpdated,
                messageCount: 3,
              },
            ],
      exportThread: async (threadID) => {
        await new Promise((resolve) =>
          setTimeout(resolve, threadID === "T-amp-parent-edge" ? 30 : 5),
        );
        return threadID === "T-amp-parent-edge" ? parentJSON : childJSON;
      },
    };

    // Pass 1: parent imports standalone before child appears in listThreads,
    // staying inside the 15-minute grace window so its changeHint is unsealed.
    const first = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(first.imported, 1);
    strictEqual(first.failed, 0);

    // Pass 2: child (without fromExecutorThreadID) finishes exporting before
    // parent, while parent's content checksum is unchanged.
    includeChild = true;
    const second = await syncAmpSessions("amp", artifacts, writes, client);
    strictEqual(second.failed, 0);
    deepStrictEqual(
      browser.listSessions(1, 20, "amp").items.map((item) => item.id),
      ["T-amp-parent-edge"],
    );
    strictEqual(reads.getSession("amp", "T-amp-parent-edge")?.subagents[0]?.id, "T-amp-child-fast");
  });
});
