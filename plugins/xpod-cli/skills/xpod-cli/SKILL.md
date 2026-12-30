---
name: xpod-cli
description: Use when designing, implementing, reviewing, testing, or using the Xpod CLI; especially docs/cli-spec.md, raw Pod resource commands, server commands, auth and JSON output contracts, RDF/obj/secret boundaries, marketplace plugin metadata, and release/install validation.
---

# Xpod CLI

Use this skill when work touches the `xpod` command line, its canonical spec,
or agent-facing workflows that depend on the CLI.

## First Checks

- If working inside the xpod repository, read `docs/cli-spec.md` before making
  command-surface decisions.
- If the task touches durable RDF/model semantics, also use the Solid Modeling
  guidance from the `solid-modeling` plugin.
- Prefer the repository's existing TypeScript/yargs command-module patterns and
  Bun scripts.

## Command Boundaries

- Top-level `get`, `put`, `patch`, `delete`, `head`, and `list` are raw Pod
  resource operations only. They must not infer object schemas, business
  models, or product-specific paths.
- Use `xpod server ...` for process/runtime administration:
  `start`, `stop`, `status`, `health`, `logs`, and `config`.
- Do not introduce `xpod run`; foreground startup is
  `xpod server start --foreground`.
- Do not introduce `xpod curl`; the CLI can be curl-like without accepting curl
  compatibility flags.
- Top-level `xpod config` must not mean Pod, AI, or model configuration. If it
  exists temporarily, it may only alias `xpod server config`.
- Use `xpod rdf ...` for graph/resource/subject/triple operations.
  `xpod rdf query` requires `--sparql`; use
  `xpod rdf query --sparql '<SELECT ...>'`, not a positional query string.
- Use `xpod obj ...` for model-backed object transport. Its catalog must be
  exported or derived from `@undefineds.co/models`; xpod must not maintain a
  product descriptor table or invent fallback schemas.
- `xpod obj` must delegate storage resolution, id/default behavior,
  validation, writable fields, secret markers, and filterable fields to
  `@undefineds.co/models`. If an explicit base-relative `id` is present, treat
  it as exact.
- `obj list`, `obj get`, and `obj export` must discover readable resources
  through the model catalog/resource API first. Profile registration is not the
  only discovery source: exact ids, canonical model storage, resource indexes,
  and enumerable storage roots may all be models-owned read paths. For Data
  Interop, ShapeTree, or TypeRegistration-backed models, use the registration
  path only when the model declares it; return `storage_unresolved` instead of
  falling back to a full-Pod RDF class scan.
- Use `xpod secret ...` only for secret-safe plans, writes, metadata, and
  revocation. Never print secret values by default.

## Output And Auth

- JSON output uses `{ ok, code, data, warnings }` for success and
  `{ ok: false, code, message, warnings }` for errors.
- Batch output includes per-item `index`, `ok`, and machine-readable `code`.
- In `--json`, CI, or non-interactive mode, missing auth must return
  `code: "auth_required"` and must not open a browser.
- Never print access tokens, refresh tokens, client secrets, cookies, or
  authorization headers unless a human-only debug flag explicitly asks for it.
- Commands that depend on Pod context should report effective WebID, Pod root,
  base IRI, and resource URL in JSON output.

## Implementation Checklist

- Register command modules in `src/cli/index.ts` and keep root help from
  swallowing subcommand help.
- Keep raw resource helpers separate from RDF/model/secret helpers.
- Validate model-backed object work through `@undefineds.co/models` catalog or
  resource APIs; report `schema_unknown` or `storage_unresolved` instead of
  deriving paths or schemas inside xpod.
- Preserve input order in `obj import` batch results and return per-item
  `index`, `ok`, `code`, and resource metadata when available.
- Use `drizzle-solid` or shared model APIs for business resources when code is
  in-process. Keep xpod CLI as the external human/script/agent tool surface.
- Update tests with the command-surface change. Existing AI-specific
  `config` tests should not keep the old top-level meaning alive.

## Multi-Device Mesh Onboarding & External Harness Dispatch

Use this workflow when bringing a second machine onto the same Xpod account or
letting an external harness (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)
dispatch tasks across machines without copying long-lived credentials.

1. **Install & verify the standalone CLI** (zero Node/Bun prerequisite, SHA-256 verified):
   - Preview without writing: `sh scripts/install-xpod.sh --dry-run`
   - Install with optional digest pin:
     `XPOD_EXPECTED_SHA256=<64-hex> curl -fsSL https://raw.githubusercontent.com/undefinedsco/xpod/main/scripts/install-xpod.sh | sh`
   - Optional overrides: `XPOD_RELEASE_TAG`, `XPOD_INSTALL_DIR`, `XPOD_INSTALL_BASE_URL`.
2. **Sign in on Machine 1**:
   - Interactive / browser: `xpod login` (or headless: `xpod login --device`).
   - Verify active identity: `xpod auth status --json`.
3. **Enroll Machine 2** (never copy Machine 1's `$SOLID_HOME/auth/credentials.json`):
   - **Path A — SSH push-install & auto-approve**:
     - Preview plan: `xpod mesh enroll <user@host> --dry-run --json`
     - Execute: `xpod mesh enroll <user@host> --device-name "<name>"`
     - Installs/verifies `xpod`, sends a short-lived single-use invite over SSH stdin
       (never on remote argv), mints a **separate revocable** per-device credential
       via Machine 1's account session, and approves the join automatically.
   - **Path B — No-SSH single-use invite**:
     - On Machine 1: `xpod mesh invite --device-name "<name>" --expires-in 600`
     - The server stores only the SHA-256 hash of the single-use invite token.
     - Paste the printed `xpod mesh join --url ... --invite ...` command on Machine 2
       (or pipe via `--invite-stdin`), then approve the emitted short code as the
       inviting owner.
4. **Discover executors and dispatch from an external harness (human session)**:
   - List verified execution devices, runners, and workspaces:
     `xpod task executors --json`
   - Create and immediately start a device-bound task (calls `POST /api/tasks` +
     `POST /api/tasks/run` with `X-Xpod-Pod-Url`):
     `xpod task run --device <deviceId> --runner <pi:pi|acp:agy> --workspace <file:///...> --instruction '<task>' --json`
   - Offer a task to a device that runs `xpod worker` (no local Xpod service needed) with
     `xpod task dispatch --instruction '<task>' --execution-device <deviceId> --runner acp:claude`
     plus either `--workspace <approved workspace IRI>` or
     `--repository <repository IRI> [--base <branch or commit>]` (never both). It writes the
     task into the owner's own Pod (`PATCH <podUrl>/.data/task/index.ttl`) with the owner's
     `xpod auth login`; the worker on that device takes it. With `--repository` the device
     makes its own copy and saves the changes as a new branch `xpod/<task title>` in the
     registered source repository (`xpod worker repo add <dir>` on that device); no local
     path is ever written into the task.
   - Inside a Run, `xpod task dispatch` is the same command carrying an `xpod_inv_v1.*`
     invocation token through the invocation proxy; never pass human `xpod login` sessions
     to the invocation proxy or weaken its token boundary. The proxy builds its
     worker tasks from its own checked fields and does not carry `--repository` or `--base`.

## Decoupled Headless Runner & Device Management

Use `xpod runner` to run a decoupled headless AI runner against a remote Pod using
only the `api` module (no local CSS or Pod storage):

- Start the headless runner (foreground by default; `--port` never defaults to 3000):
  `xpod runner start [--cloud <gatewayUrl>] [--data <dir>] [--device-id <id>] [--port <n>] [--foreground|--no-foreground] [--json]`
- Inspect local runner state, `deviceId`, and detected ACP CLIs (`pi`, `agy`, `claude`, `codex`, `codebuddy`, `dsh`):
  `xpod runner status [--data <dir>] [--json]`

Use `xpod device` to inspect, pair, configure, and disconnect devices bound to your Pod:

- Inspect local health, execution catalogue, task credentials, and Cloud Pod bindings:
  `xpod device status [--url <localUrl>] [--cloud <cloudUrl>] [--pod-url <podUrl>] [--json]`
- List devices, confirmed pairings, pending requests, and registered candidates:
  `xpod device list [--url <gatewayUrl>] [--pod-url <podUrl>] [--json]`
- Pair this machine to your Cloud Pod (`--role workstation|controller|observer`):
  `xpod device connect [--cloud <cloudUrl>] [--local <localUrl>] [--pod-url <podUrl>] [--device-id <id>] [--role <role>] [--label <name>] [--activate-grant] [--wait] [--json]`
- Approve/confirm a pending pairing UUID, device ID, or 8-char device login code:
  `xpod device approve <target> [--url <cloudUrl>] [--pod-url <podUrl>] [--device-id <id>] [--json]`
- Revoke and remove a device pairing (aliases: `unpair`, `remove`):
  `xpod device disconnect <target> [--url <cloudUrl>] [--pod-url <podUrl>] [--json]`
- Inspect or configure the local ACP subagent concurrency limit (`auto` or integer `1`–`64`):
  `xpod device concurrency [auto|<1..64>] [--url <localUrl>] [--pod-url <podUrl>] [--json]`

## Host Harness Session Scanning & LinX Pod Sync

Use `xpod sessions` to scan local AI coding harness logs (Claude Code, Codex,
Antigravity, OpenCode, Pi) and sync secret-redacted sessions into your Pod so
LinX renders them natively:

- Offline read-only scan:
  `xpod sessions scan [--harness <ids>] [--cwd <path>] [--limit <n>] [--with-messages] [--max-messages <n>] [--json]`
- Sync redacted sessions (default `--with-messages`, last 20 turns; `--metadata-only` / `--no-messages` omits message bodies; `--watch` also accepts remote continuations unless `--no-accept-continue` is passed):
  `xpod sessions sync [--harness <ids>] [--cwd <path>] [--limit <n>] [--with-messages|--no-messages|--metadata-only] [--max-messages <n>] [--watch] [--interval <sec>] [--accept-continue|--no-accept-continue] [--url <gateway>] [--pod-url <podUrl>] [--host-name <name>] [--device-id <id>] [--dry-run] [--json]`
- List synced sessions from your Pod:
  `xpod sessions list [--harness <id>] [--host <hostId>] [--limit <n>] [--url <gateway>] [--pod-url <podUrl>] [--json]`
- Continue a local host harness session directly (bypassing SuperAgent; guarded against active writes):
  `xpod sessions continue <sessionId> <prompt> [--mode resume|fork] [--harness <id>] [--cwd <path>] [--active-window <sec>] [--sync] [--url <gateway>] [--pod-url <podUrl>] [--device-id <id>] [--dry-run] [--json]`
- Run the host-device pull-worker for remote cross-device session continuation jobs:
  `xpod sessions worker [--device-id <id>] [--url <gateway>] [--pod-url <podUrl>] [--wait <sec>] [--max-concurrent <n>] [--once] [--json]`

See `docs/host-harness-sessions.md` for the Harness→Device/Session hierarchy,
worker toggle metadata (`surfaceRole: "worker"`, `hideableAsWorker: true`),
searchable Pod metadata index, and redaction/size bounds.

## Verification

- Run `bun run build:ts` after TypeScript CLI changes.
- Run focused CLI tests for changed commands and helpers.
- Before claiming completion of substantive implementation work, run
  `bun run test:integration` or report the concrete blocker.
- For marketplace/plugin work, validate `plugins/xpod-cli` with the Codex
  plugin validator and parse both marketplace JSON files.
