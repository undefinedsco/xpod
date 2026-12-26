# Host Harness Session Scanning & LinX Pod Sync

`xpod` CLI scans local AI coding harness session logs on the user's host machine and synchronizes secret-redacted summaries, durable searchable metadata, and bounded message history into the user's Solid Pod via `POST /api/host-sessions/sync`. Persisted records use the standard `@undefineds.co/models` schema so LinX renders them natively without any LinX code changes.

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
xpod sessions sync [--harness <ids>] [--cwd <path>] [--limit <n>] [--with-messages|--no-messages|--metadata-only] [--max-messages <n>] [--watch] [--interval <sec>] [--url <gateway>] [--pod-url <podUrl>] [--host-name <name>] [--device-id <id>] [--dry-run] [--json]

# List synced sessions from your Pod via GET /api/host-sessions
xpod sessions list [--harness <id>] [--host <hostId>] [--limit <n>] [--url <gateway>] [--pod-url <podUrl>] [--json]
```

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
