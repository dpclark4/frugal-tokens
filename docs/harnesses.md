# Harness Storage Reference

This document records how supported AI coding harnesses store data and how
Frugal Tokens maps that data into shared concepts. Keep source observations
separate from derived metrics and provider-specific inferences.

## Shared Vocabulary

- **Session:** A harness conversation or task container.
- **User turn:** Begins with a user message and ends before the next user
  message.
- **Model call:** A completed or observed assistant invocation; usage may be unavailable.
- **Tool event:** A tool invocation associated with a model call.
- **Subagent:** A child session launched by a tool event.

## OpenCode

### Source

- Format: SQLite
- Normal path on macOS: `~/.local/share/opencode/opencode.db`
- Frugal Tokens path: required `OPENCODE_DB_PATH` environment variable
- Access: read-only; never mutate the OpenCode database
- Schema observed on July 10, 2026 with OpenCode 1.17.x

OpenCode's schema is an implementation detail and may change. Keep SQL and raw
JSON decoding isolated in the OpenCode repository.

### Storage Structure

```text
project
  -> session
    -> message
      -> part

session
  -> child session (session.parent_id)
```

Core tables and relationships:

| Table | Purpose | Relationship |
|---|---|---|
| `project` | Worktree and VCS metadata | `session.project_id -> project.id` |
| `session` | Conversation, totals, model, and parent | `session.parent_id -> session.id` |
| `message` | User and assistant records as JSON | `message.session_id -> session.id` |
| `part` | Text, reasoning, tools, and step boundaries | `part.message_id -> message.id` |
| `workspace` | Optional branch/workspace metadata | `session.workspace_id -> workspace.id` |

### Canonical Mapping

| OpenCode data | Frugal Tokens concept |
|---|---|
| `session` row | Session |
| `message.data.role = "user"` | User-turn boundary |
| Assistant message with non-zero usage | Model call |
| `part.data.type = "tool"` | Tool event |
| `part.data.type = "compaction"` | Context-transition event |
| Session with `parent_id` | Subagent session |
| `task` part metadata `sessionId` | Link from tool event to subagent |

Order messages by `time_created, id`. Each user message starts a turn; following
assistant calls belong to that turn until the next user message. One turn may
contain many calls because each tool-use loop invokes the model again.

Ignore assistant records whose reported token usage is entirely zero.

### Compaction

OpenCode records a durable compaction signal as a synthetic user message with a
part whose `data.type` is `compaction`. The following assistant call generates
the compacted summary. Frugal Tokens preserves that call's usage and cost and a
bounded summary checkpoint preview. Newer records may provide `tail_start_id`,
which lets the importer also preserve the ordered retained tail; older records
without that boundary are marked summary-only.

The normalized context event is attached immediately before the first later
model call whose provider request uses the compacted context. This may be in
the same turn or a later user turn. If the session ends before another model
call, the event remains session-level with no inferred boundary. Token changes
alone never create a compaction event or establish its boundary.

Cache hit, partial-miss, and full-miss outcomes remain token-derived. A partial
or full miss on the explicitly affected call is additionally classified as
compaction-related; an unbounded event cannot explain a specific miss.

The normalized event contract is harness-independent: event type, session
ownership, source order, optional timestamp, and optional affected model call.
Current source support is:

| Harness | Compaction support |
|---|---|
| OpenCode | Explicit `compaction` part; affected call resolved when present |
| Claude Code | Explicit `system/compact_boundary`; affected call resolved when present |
| Codex | Explicit `event_msg/context_compacted`; affected call resolved when present |
| PI | Explicit JSONL `compaction` record; affected call resolved when present |
| Cursor | Not yet normalized; summary markers are retained only as source metadata |

PI compaction support follows the active `parentId` lineage when a
`firstKeptEntryId` boundary is available, or uses a materialized `retainedTail`
from newer records. The archive stores a bounded plaintext summary item,
retained checkpoint items, `tokensBefore`, summary-generation usage metadata,
and other non-content provenance when present. If the boundary is missing or
malformed, the event still imports and is marked summary-only or partial. The
first later assistant call with usage remains the affected provider request;
full branch display remains out of scope.

Claude Code records a compaction as a system entry with subtype
`compact_boundary`. A verified manual event included optional metadata such as
pre/post token counts, dropped tokens, duration, and preserved-message UUIDs.
The generated summary is a later synthetic user record that does not start a
normalized turn; the archive stores it as a bounded checkpoint item alongside
resolvable preserved entries. The first later assistant message with usage is
the affected provider request. `/compact` command text and cache-token changes
are not detection signals.

Codex writes a large top-level `compacted` record containing replacement
history and encrypted compaction material, followed by an explicit
`event_msg` whose payload type is `context_compacted`. Historical fixtures
consistently contain the small explicit event, so it remains the normalized
signal and the adjacent records are not double-counted. The ordered replacement
items are retained as bounded plaintext previews or opaque encrypted-item
metadata; the encrypted bytes themselves are not copied. The first later
nonzero `token_count` model call is the affected provider request.

Codex also persists compaction machinery as an opaque total-only model call.
The importer gives only that confirmed operation call a
`context-operation:` source-call prefix. SQLite retains its turn and call, but
Codex detail hydration filters the tagged call and any turn left empty, then
renumbers visible turns. Other harnesses never apply this filter. Replacement
history and encrypted content remain only in the source JSONL.

### Usage And Cost

Assistant message JSON supplies:

```text
tokens.input
tokens.cache.read
tokens.cache.write
tokens.output
tokens.reasoning
cost
```

Frugal Tokens currently derives these internal fields, displayed as New input
and Total activity:

```text
freshPrompt (New input) = input + reported cache write
processed (Total activity) = input + cache read + cache write + output + reasoning
```

Interpret these as reported billing categories, not globally unique text.
Provider semantics differ:

- xAI/Grok implicit caching reports discounted reads but no distinct writes.
- Anthropic reports explicit cache writes and reads.
- A zero write in OpenCode may mean no write was reported, not that no cache was
  populated.
- Reasoning and total-token fields do not always reconcile exactly for every
  provider. Preserve raw values where practical.

### Tools And Subagents

Tool parts expose privacy-safe metadata including tool name, status, and start
and completion times. Inputs and outputs may contain sensitive paths, commands,
file contents, or web data and should not be displayed by default.

Subagents are complete child sessions. Link them using both:

```text
child session.parent_id = parent session.id
task part.state.metadata.sessionId = child session.id
```

The resulting hierarchy is recursive:

```text
session -> turn -> model call -> task tool -> subagent session -> turn -> ...
```

Keep parent-only, child-only, and combined usage distinct to avoid double
counting child sessions that also appear in the session list.

### Other Metadata

Useful but not currently required fields include session directory, project
worktree, VCS, harness version, agent, retries, errors, and
Git tree snapshots. A snapshot is a Git tree object, not a commit or branch.

Absolute paths, branch names, filenames, URLs, prompts, reasoning, patches,
commands, and tool outputs should be treated as sensitive user data.

### Implementation Pointers

- Shared normalized schemas: `src/shared/sessionSchemas.ts`
- SQLite adapter and raw decoders: `src/server/opencodeRepository.ts`
- API routes: `src/server/main.ts`
- Session UI: `src/client/SessionsPage.tsx`

## Cursor

### Source

- Format: per-agent SQLite stores plus an optional metadata-only MITM JSONL
- Normal path: `~/.cursor/chats/<workspace>/<agent>/store.db`
- Frugal Tokens path: `CURSOR_CHATS_PATH`
- Capture path: `CURSOR_SSE_CAPTURE_PATH` or `CURSOR_SSE_CAPTURE_DIR/events.jsonl`
- Access: read-only for Cursor stores; the capture sidecar is append-only

Cursor does not persist historical token usage or dollar cost in its chat
stores. The store's `meta` table contains hex-encoded JSON metadata, while the
root blob references JSON message blobs. The importer decodes only message
structure, text previews, models, and tool metadata; it does not copy the blob
encryption key or raw protocol bodies.

A capture `requestId` joins to the stored user message's
`providerOptions.cursor.requestId`. A `turnEnded` capture record represents one
aggregate Cursor run, even when the store contains multiple assistant/tool
steps. Model identity is never inferred from the session's `lastUsedModel`; if
neither the store nor the capture sidecar identifies a call's model, it remains
`unknown`. When the underlying model has a public rate card, Frugal Tokens uses
it as an estimated `computedCost`; an explicit sidecar `reportedCost` remains
the only actual Cursor billing value.

The capture log contains no prompt or response content by default and is
created with user-only permissions. A partial final JSONL line is ignored so a
live capture cannot block session import. The capture file's content revision is
part of Cursor source change hints, so a later usage or cost record causes the
associated archive session to be refreshed.

### Canonical Mapping

| Cursor data | Frugal Tokens concept |
|---|---|
| `meta.json` plus `store.db` | Session and source artifact |
| user message with `requestId` | User-turn boundary |
| matching `turnEnded` sidecar record | Aggregate model call |
| assistant content-block `providerOptions.cursor.modelName` or allowlisted capture model metadata | Model identity |
| assistant `tool-call` / tool `tool-result` blocks | Tool event |
| `subagentInfo.parentAgentId` | Parent session |
| `subagentInfo.toolCallId` | Parent tool-event link |

Sessions without a matching capture record are archived with observed,
unmeasured calls whose token fields remain zero and whose cost remains unknown.
The `unmeasured:` source-call prefix keeps them out of token/cost rollups while
preserving the conversation and tool trace in the session detail.

## Claude Code

### Source

- Format: JSONL transcripts and optional JSON metadata
- Frugal Tokens path: required `CLAUDE_CODE_PROJECT_PATH` environment variable
- Normal default: `~/.claude/projects/<encoded-cwd>`
- Version observed: Claude Code 2.1.202
- Access: read-only

Each top-level `<session-id>.jsonl` is a session. Use the latest timestamp in
the transcript for session activity and ordering; copied-file modification
times are not authoritative. Assistant records sharing a `message.id` are
streaming fragments of one model call: merge their distinct content blocks and
count their usage once. Keeping only the last fragment can lose text or tool
activity.

A turn starts at a human or typed prompt, an SDK prompt, a rendered `❯ ...`
command prompt, or the initial prompt in a sidechain transcript. Metadata and
intermediate local-command records, including `isMeta`, `<command-name>`,
`<local-command-stdout>`, and command caveats, do not start turns. Tool-result
user records remain in the current turn. SDK sessions are regular sessions,
not subagents.

Assistant content blocks map `text`, `thinking`, and `tool_use` to call
activity. A later user `tool_result` block supplies completion/error status.
Agent results expose an `agentId`, which links to
`<session-id>/subagents/agent-<agentId>.jsonl`; the matching `.meta.json`
provides the description and parent tool-use ID.

Model identity is recorded per call. Commands such as `/model` can therefore
produce sessions containing calls from multiple models. If Claude provides no
generated title, use the first genuine prompt as the display-title fallback.

Claude usage maps as follows:

| Claude Code field | Frugal Tokens field |
|---|---|
| `input_tokens` | `uncachedInput` |
| `cache_read_input_tokens` | `cacheRead` |
| `cache_creation_input_tokens` | `cacheWrite` |
| input plus cache creation | `freshPrompt` |
| `output_tokens` | `output` |

Current normalized-model gaps:

- Thinking is included in Claude's output tokens, so `reasoning` remains zero;
  `hasReasoning` still reflects the presence of a thinking content block.
- Transcripts do not report dollar cost, so `reportedCost` remains absent.
- Server-side web search/fetch billing units, turn duration, branch changes,
  and structured tool payloads are not represented in the current shared
  schema.

The normalized model preserves aggregate, 5-minute, and 1-hour cache writes.
Repositories do not compute prices. A separate pricing enrichment layer applies
versioned model rate cards and emits `computedCost`; it leaves that field absent
for unknown models or aggregate-only cache writes that cannot be classified by
TTL. Reported and computed costs remain separate values.

## Amp

Observed CLI format: `amp threads list --json --include-archived` and
`amp threads export <id>` (opt-in via `AMP_CLI_PATH`).

- **Storage & discovery:** Threads live server-side and are fetched via the
  `amp` CLI. List items provide `(id, title, updated, messageCount)` as a
  change hint; checkpoints seal that hint only after an export observes
  `meta.lastKnownAgentState === "idle"` and 15 minutes without updates, while
  raw export SHA-256 checksums prevent redundant archive writes.
- **Mapping:** Each root thread maps to a linear session (`subagentCoverage:
  "partial"`). Child threads created via `create_thread` link into
  `conversation_subagent_launches` using `messages[0].meta.fromExecutorThreadID`
  and `fromToolUseID` (plus `create_thread` tool results' `threadID`), rolling
  their cost and calls into the parent session while in-thread `Task` subagents
  remain absent from `amp threads export`. Consecutive user messages before an
  assistant reply merge into one turn; empty turns without non-zero usage calls
  are dropped and remaining turns renumbered. Assistant `tool_use` blocks match
  user `tool_result` blocks by `toolUseID`, `role: "info"` summary messages emit
  `compaction` context events with `summary-only` (or `unknown`) detail, and
  `file://` working directories decode to local paths.
- **Tokens & cost:** `amp threads export` contains only `Agent` requests
  (in-thread `Task` subagents and auxiliary calls are omitted by the export).
  `cacheCreationInputTokens` stays in `cacheWrite` when `modelRateCard` defines
  a paid cache-write rate (such as Anthropic or GPT-6) and folds into
  `uncachedInput` for implicit-cache models (Gemini, GPT-5.x, Grok). Amp
  exports do not report per-call dollar cost or 5m/1h cache-write splits, so
  `reportedCost`, `cacheWrite5m`, and `cacheWrite1h` remain absent.
- **Privacy & adapters:** Hidden system preamble text blocks (`hidden: true`)
  and raw user identifiers stay out of normalized turn inputs. Adapter paths:
  `src/server/ampImporter.ts`, `src/server/ampRepository.ts`, and
  `src/server/ampImporter.test.ts`.

## Adding A Harness

For each new harness, record only:

1. Storage format, location, and version observed.
2. Native primitives and relationships.
3. Mapping to sessions, turns, model calls, tools, and subagents.
4. Token and cost semantics, including unavailable categories.
5. Privacy-sensitive fields that should remain excluded.
6. Adapter paths and small real or sanitized fixtures.
