# Host Harness Session Scanning & LinX Pod Sync

`xpod` CLI scans local AI coding harness session logs on the user's host machine and synchronizes secret-redacted summaries, durable searchable metadata, and bounded message history into the user's Solid Pod via `POST /api/host-sessions/sync`. Persisted records use the standard `@undefineds.co/models` schema so LinX renders them natively without any LinX code changes.

For Claude Code, who may write to a session, multi-device conversation and SuperAgent promotion are designed in [`claude-session-continuity.md`](claude-session-continuity.md) (draft).

## Unified Scanner Architecture

Location: `packages/xpod-cli/src/lib/host-sessions/`

All scanners implement a single interface (`HostHarnessSessionScanner`) and are registered in `HostHarnessScannerRegistry` (`createDefaultHostHarnessRegistry()`). Each scanner declaratively advertises its Phase 2 live continuation capabilities (`resumable`, `executorId`):

| Harness ID | Display Name | Resumable | Executor ID | Local Log Layout | Notes |
| --- | --- | --- | --- | --- | --- |
| `claude-code` | Claude Code | `true` | `claude-acp` | `~/.claude/projects/*/*.jsonl` | Skips `isMeta`, `isSidechain`, `queue-operation`, `attachment`, `last-prompt`, `atis-latch`. Extracts `user`/`assistant` text, `cwd`, `gitBranch`, `model`, `sessionId`, `timestamp`. |
| `codex` | Codex | `true` | `codex-acp` | `~/.codex/sessions/**/rollout-*.jsonl` | Reads `session_meta` (`id`, `cwd`, `git.branch`, `model`), `turn_context`, and prefers `response_item` user/assistant messages (falling back to `event_msg` mirrors when absent). Strips injected XML context blocks. |
| `antigravity` | Antigravity | `true` | `agy-acp` | `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` | Derives session ID from brain directory name; skips `SYSTEM_MESSAGE`, `CHECKPOINT`, `ERROR_MESSAGE`, `GENERIC`, and tool-only `PLANNER_RESPONSE`; extracts `<USER_REQUEST>` blocks and readable assistant responses. |
| `opencode` | OpenCode | `false` | — | `~/.local/share/opencode/storage/session/*/*.json` + `storage/message/<id>/*.json` | Gracefully returns `[]` if missing or layout differs. |
| `pi` | Pi | `true` | `pi` | `~/.pi/agent/sessions/**/*.jsonl` | Parses session header + user/assistant messages; gracefully returns `[]` if missing. |

### Performance & Resilience
- Candidate files are discovered and sorted descending by `mtimeMs` before full reading.
- Huge JSONL files use bounded head + tail reads (`maxFileBytes`, default `2 MiB`) so metadata headers remain intact while preventing unbounded memory growth.
- Missing directories, permission errors, and malformed JSONL lines are skipped silently without throwing.

## CLI Usage

```bash
# Offline read-only scan (metadata only by default)
xpod sessions scan [--harness <ids>] [--cwd <path>] [--limit <n>] [--with-messages] [--max-messages <n>] [--json]

# Sync redacted sessions + last 20 turns (default) into your Pod
# In --watch mode, also long-polls for remote continuation jobs by default (--no-accept-continue to disable)
xpod sessions sync [--harness <ids>] [--cwd <path>] [--limit <n>] [--with-messages|--no-messages|--metadata-only] [--max-messages <n>] [--watch] [--interval <sec>] [--accept-continue|--no-accept-continue] [--url <gateway>] [--pod-url <podUrl>] [--host-name <name>] [--device-id <id>] [--dry-run] [--json]

# List synced sessions from your Pod via GET /api/host-sessions
xpod sessions list [--harness <id>] [--host <hostId>] [--limit <n>] [--url <gateway>] [--pod-url <podUrl>] [--json]

# Continue a local host harness session directly (bypassing SuperAgent)
xpod sessions continue <sessionId> <prompt> [--mode resume|fork] [--harness <id>] [--cwd <path>] [--active-window <sec>] [--sync] [--url <gateway>] [--pod-url <podUrl>] [--device-id <id>] [--dry-run] [--json]

# Run the standalone remote continuation pull-worker on a host device
xpod sessions worker [--device-id <id>] [--url <gateway>] [--pod-url <podUrl>] [--wait <sec>] [--max-concurrent <n>] [--once] [--json]
```

## Phase 3: Cross-Device Host Session Continuation Bridge

Location:
- Server broker: `src/api/service/HostSessionContinueBroker.ts`
- Server routes: `src/api/handlers/HostSessionSyncHandler.ts`
- CLI pull-worker: `packages/xpod-cli/src/lib/host-sessions/worker.ts`

When `POST /api/host-sessions/:threadId/continue` targets a session on another machine behind NAT, the gateway relays the job through an **in-memory, NAT-proof pull-queue** (`HostSessionContinueBroker`) without writing intermediate queue state to the Pod:

1. **Same-host fast path** (non-cloud): when `localDeviceId` is configured and `deviceId` matches (or is empty), the server calls `executeContinuation()` directly from `@undefineds.co/xpod-cli/host`, preserving `409 session_busy` active-write conflict handling.
2. **Remote pull-queue relay**:
   - Bounded memory: `maxTotalJobs: 512`, `maxPendingPerOwner: 32`, `jobTtlMs: 5m`, `defaultWaitMs: 25s`, `maxWaitMs: 55s`.
   - Zero Pod writes while queued or running.
   - Tracks `lastSeenAt` per `deviceId` (`deviceOnline` = seen within `60s`).
   - Caller may pass `waitMs` (`0..55000`, default `25000`):
     - Completes within `waitMs` → **`200 OK`** with persisted turn (`threadId`, `threadIri`, `replyText`, `messagesWritten`, `userMessageIri`, `assistantMessageIri`, `jobId`, `bypassedSuperAgent: true`).
     - Active-write conflict within `waitMs` → **`409 Conflict`** (`error: 'session_busy'`, `sessionStatus: 'active'`, `suggestion: 'fork_or_wait'`).
     - Execution failure within `waitMs` → **`502 Bad Gateway`** with redacted error.
     - Still `queued` or `running` after `waitMs` → **`202 Accepted`** with `{ status, jobId, pollPath: '/api/host-sessions/jobs/' + jobId, targetDeviceId, deviceOnline, bypassedSuperAgent: true }`. Even after `202` is returned, late worker completion still persists the turn into the Pod automatically via `drizzle-solid`.
3. **Routes**:
   - `GET /api/host-sessions/jobs/:jobId` — Solid owner auth only; returns `{ job }` (never exposes `claimToken`); cross-owner requests return `404`.
   - `GET /api/host-sessions/device/jobs/next?deviceId=<id>&wait=<0..30>` — Dual auth (Solid owner session OR `XpodNode <deviceId>:<nodeToken>` verifying `nodeId === deviceId` and `ownedDeviceIds(job.ownerWebId)` includes `deviceId`); `Cache-Control: no-store`; atomically transitions `queued → running` and mints a single-use 32-byte base64url `claimToken`; aborts cleanly on client disconnect.
   - `POST /api/host-sessions/device/jobs/:jobId/complete` — Same dual auth + `512 KiB` bounded JSON body; constant-time `timingSafeEqual` check on `claimToken` (`403` mismatch, `404` unknown/cross-owner, `409` already terminal).
4. **Host worker integration**:
   - `xpod sessions sync --watch` runs the pull-worker alongside the watch sync loop by default (`--accept-continue`, disable via `--no-accept-continue`).
   - `xpod sessions worker` runs the pull-worker standalone with bounded concurrency (`--max-concurrent`, default `4`), `404`/transient backoff (`2s → 30s`), `--once`, and `AbortSignal` shutdown.
   - `xpod runner start` (`HeadlessRunnerRuntime`) automatically starts `runHostSessionContinueWorkerLoop` when `cloudUrl` and `deviceId` are configured (with `nodeToken` or CLI credentials) and awaits graceful shutdown in `stop()`.

## Phase 2: Direct Session Continuation (`continueSession`)

Direct continuation sends a follow-up prompt to a host harness session **without routing through SuperAgent**, either locally via `xpod sessions continue` or remotely via `POST /api/host-sessions/:threadId/continue`.

### Unified Continuation Adapter Registry
Location: `packages/xpod-cli/src/lib/host-sessions/continue.ts`

All harnesses implement `HostHarnessSessionContinuationAdapter` and are registered in `HostHarnessContinuationRegistry` (`createDefaultContinuationRegistry()`). Commands are always pure argv arrays executed with `shell: false`, strict `nativeSessionId` validation (no leading `-` flag injection, bounded length, safe charset), verified `cwd`, bounded timeout & stdout/stderr caps, and `redactSecrets()` on captured reply text.

| Harness ID | `supportsResume` | `supportsFork` | Resume Strategy | Fork Strategy | Notes |
| --- | --- | --- | --- | --- | --- |
| `claude-code` | `true` | `true` | `claude --resume <id> -p <prompt> --output-format stream-json` | `claude --resume <id> --fork-session -p <prompt> --output-format stream-json` | Parses `stream-json` for `result`, `session_id`, `model`. |
| `codex` | `true` | `false` | `codex exec resume <id> <prompt> --json` | Pod-context handoff (`codex exec <seededPrompt> --json`) | Parses `--json` for `thread_id`, `model`, `item.completed` (`agent_message`). |
| `pi` | `true` | `false` | `pi --session <sourcePath> -p <prompt>` | Pod-context handoff (`pi -p <seededPrompt>`) | Verifies `sourcePath` exists strictly inside allowed host session root (`~/.pi/agent/sessions`). |
| `antigravity` | `false` | `false` | Pod-context handoff (`agy acp`) | Pod-context handoff (`agy acp`) | Per `AgyAcpCapability.ts` honesty contract: native resume requires a reviewed, hash-pinned `agy` executable advertising `acp.session_load` or `acp.session_resume`. |
| `opencode` | `false` | `false` | Pod-context handoff (`opencode run <seededPrompt>`) | Pod-context handoff (`opencode run <seededPrompt>`) | Handoff-only fallback. |

### Active-Write Conflict Guard & 4-Mode Orca Alignment
- **Local CLI (`xpod sessions continue`)**: checks the session file `mtime` against `--active-window` (default `30s`).
  - If `--mode resume` and the file was written within `activeWithinSeconds`, returns structured conflict `{ ok: false, code: 'session_busy', status: 409, sessionStatus: 'active', suggestion: 'fork_or_wait' }` and exits non-zero without spawning a second writer process.
  - `--mode fork` safely bypasses the active-write conflict using native fork (`claude-code`) or bounded redacted Pod-context handoff.
  - `--dry-run` prints the exact argv plan (with prompt redacted/summarized) and active-write check result without executing.
  - `--sync` is opt-in so offline local continuation works cleanly; when passed, posts the redacted turn to `POST /api/host-sessions/:threadId/continue`.
- **Server API (`POST /api/host-sessions/:threadId/continue`)**:
  - Same Solid owner auth + `X-Xpod-Pod-Url` guard as `/api/host-sessions/sync`; completely bypasses SuperAgent.
  - Request body: `{ prompt, mode?: 'resume' | 'fork', replyText?, activeWithinSeconds?, hostId?, deviceId? }`.
  - Returns `404` if the `Thread` is missing; returns `409 { error: 'session_busy', sessionStatus: 'active', suggestion: 'fork_or_wait' }` when `mode === 'resume'` (no pre-computed `replyText`) and the thread is `active` or recently updated.
  - Executes via injectable `HostSessionContinuationExecutor`; when no local executor is wired for a remote/offline device, returns `202` `pending_handoff` with `mode`, `targetDeviceId`, `executorId`, `nativeSessionId`, and redacted `handoffContext`.
  - When a reply is available (from executor or CLI `replyText`), persists **both** the user prompt `Message` and assistant reply `Message` (server-side redacted, opaque hash IDs, `parent`/`chat`/`thread`, `metadata.protocols.hostHarness`) via `drizzle-solid` and updates `Thread.updatedAt`, `Session.updatedAt`, `Chat.lastActiveAt`, and `Chat.lastMessagePreview`.
- **4-Mode Orca Alignment**:
  1. `active` — live session guarded against concurrent `resume` (`409 session_busy`).
  2. `waiting_input` — idle turn awaiting user input (status set after continuation completes).
  3. `completed` — finished historical session ready for `resume` or `fork`.
  4. `fork` / `pod-handoff` — safe non-destructive branching or cross-harness/remote handoff seeded with bounded redacted Pod context.

- `--metadata-only` is an explicit alias for `--no-messages`: it persists the full durable searchable metadata index (`Thread` + `Session` + Harness `Chat.metadata.devices`) with zero `Message` rows.
- `--device-id <id>` overrides the stable device identifier; when omitted, `xpod` auto-resolves from `$XPOD_DEVICE_ID`, `~/.xpod/device.json` (`deviceId`/`nodeId`), `~/.xpod/identity.json`, or the deterministic host fingerprint (`host_<sha256-16>`).
- Authentication follows the strict stored-issuer pattern: interactive sessions exchange tokens only against the stored issuer URL, and requests carry `Authorization: Bearer <token>` + `X-Xpod-Pod-Url`.
- In `--watch` mode, unchanged sessions are skipped using the `(nativeSessionId, updatedAt, messageCount)` fingerprint.

## Hierarchy: Level-1 by Harness → Level-2 by Device & Session

Location: `src/api/service/HostSessionSyncService.ts` + `src/api/handlers/HostSessionSyncHandler.ts`

1. **Level 1 — One top-level `Chat` per Harness** (`Claude Code`, `Codex`, `Antigravity`, `OpenCode`, `Pi`), backed by one `Agent` and one `Contact(ContactType.AGENT)`.
   - Never creates duplicate top-level Chats per device or per session.
   - `Chat.metadata.devices` maintains a deduplicated array `Array<{ deviceId, hostName, lastSeenAt }>` merged across syncs so LinX can group or filter threads by device inside each Harness view.
2. **Level 2 — One `Thread` (and matching `Session`) per `(deviceId, nativeSessionId)`** inside its Harness `Chat`.
   - `Thread.title` includes the `[<hostName>] ` prefix when `hostName` is present.
   - All IDs are opaque and deterministic so re-syncs are strictly idempotent (zero duplicate Agents, Contacts, Chats, Threads, Messages, or Sessions).

## Uniform "Hide Worker" Classification Metadata

LinX MUST NOT infer worker classification from IDs or filenames. Instead, every Harness `Agent.metadata`, Harness `Chat.metadata`, `Thread.metadata.protocols.hostHarness`, and `Session.metadata` carries the same explicit classification fields:

```json
{
  "source": "host-harness",
  "surfaceRole": "worker",
  "hideableAsWorker": true,
  "harnessId": "claude-code",
  "harnessName": "Claude Code"
}
```

## Pod / LinX Resource & Metadata Index Contract

### Per-harness Assistant Records
- `Agent` (`agentResource`, ID `ha_<sha256-16>` from `harnessId`): `name`, `provider: 'host-harness'`, `metadata` (worker classification).
- `Contact` (`contactResource`, ID `hc_<sha256-16>` from `harnessId`): `contactType: ContactType.AGENT`, `rdfType: [ContactClass.AGENT]`, `about: agentIri`, `name`.
- `Chat` (`chatResource`, ID `hch_<sha256-16>` from `harnessId`): `title`, `contact: contactIri`, `participants: [webId, contactIri]`, `status: 'active'`, `lastActiveAt`, `lastMessagePreview`, `metadata` (worker classification + deduplicated `devices[]`).

> **ORM Note:** Because `@undefineds.co/drizzle-solid` currently compiles URI-array columns (`contactResource.rdfType` and `chatResource.participants`) into comma-joined string literals (see `docs/drizzle-solid-link-array-update-todo.md`), `HostSessionSyncService` excludes those columns from the ORM insert plan and writes their declared predicates as NamedNode triples via a single scoped Solid SPARQL `PATCH`.

### Per-session Records & Orca-aligned Continuation Metadata
- `Thread` (`threadResource`, ID `hs_<sha256-20>` from `deviceId:harnessId:nativeSessionId`):
  - `parent: chatIri`, `title` (`[<hostName>] <session title>`), `status: 'active'`, `createdAt`, `updatedAt`.
  - `metadata.protocols.hostHarness` stores:
    - Classification: `source`, `surfaceRole`, `hideableAsWorker`, `harnessId`, `harnessName`
    - Identity & search index: `nativeSessionId`, `deviceId`, `hostId`, `hostName`, `title`, `preview`, `cwd`, `gitBranch`, `model`, `sourcePath`, `messageCount`, `createdAt`, `updatedAt`, `lastSyncedAt`
    - Orca-aligned lifecycle/continuation: `sessionStatus: 'active' | 'waiting_input' | 'completed'`, `resumable: boolean`, `executorId?: string`
- `Message` (`messageResource`, ID `hsm_<sha256-20>` from `threadId:messageKey`): `parent: chatIri`, `chat: chatIri`, `thread: threadIri`, `role`, `content`, `status: 'completed'`, `senderName`, `createdAt`, `metadata.protocols.hostHarness`.
- `Session` (`sessionResource`, ID `hss_<sha256-20>` from `deviceId:harnessId:nativeSessionId`): `owner: webId`, `chat: chatIri`, `thread: threadIri`, `tool: harnessId`, `status`, `metadata` (mirrors classification, search index, and continuation fields).

`GET /api/host-sessions` supports `?harness=<id>&host=<hostId>&device=<deviceId>&limit=<n>` and returns projected session summaries with all index, worker-classification, and continuation fields.

## Privacy, Redaction & Server Limits

Secret redaction runs **both** client-side before upload and server-side before Pod persistence:
- PEM private key blocks → `[REDACTED_PRIVATE_KEY]`
- `Bearer <token>` → `Bearer [REDACTED]`
- `XpodNode <token>` → `XpodNode [REDACTED]`
- Prefixed API keys/tokens (`sk-...`, `ghp_...`, `github_pat_...`, `AIza...`, `xoxb-...`) → `[REDACTED]`
- URL query secrets (`token=`, `password=`, `secret=`, `access_token=`, `api_key=`, `apikey=`) → `param=[REDACTED]`

Hard bounds:
- Client & server message truncation: `4000` characters max per message.
- Server batch limit: `100` sessions max per request.
- Server messages limit: `50` messages max per session.
- HTTP body size limit: `4 MiB`.
