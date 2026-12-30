# Zero-Pod Host Sessions Architecture

> **Status**: Track F1 (implemented on `feat/zero-pod-host-sessions-orthogonal`).  
> **Core Invariant**: **Data Plane ⊥ Network Transport** — data-plane semantics (`syncCatalog`, `listSessions`, `readMessages`, `continueSession`) are 100% independent of which transport delivers RPC bytes.

## Why Zero-Pod?

Host AI harness sessions (`claude-code`, `codex`, `antigravity`, `opencode`, `pi`) are high-churn, machine-local logs. Mirroring full message bodies into Solid Pod RDF previously accounted for ~82% of `gbb-cloud` quads and drove unnecessary SPARQL/LDP load.

Under Zero-Pod Host Sessions:
- **Pod RDF stores zero host-session message bodies** (and zero catalog rows by default).
- **Cloud/Gateway holds only bounded, TTL'd metadata** (`HostSessionCatalogStore`: title, harness, device, timestamps, status, capabilities, `messageCount`, `lastMessagePreview`, optional `directUrl`).
- **Full message history lives solely on the owning host machine** and is streamed on demand with cursor pagination (`afterCursor`, `limit`) and local secret redaction (`redactSecrets()`).

## Two Orthogonal Axes

```
┌──────────────────────────────────────────────────────────┐
│ Axis 1: Data Plane (src/api/service/host-sessions/)      │
│   HostSessionDataPlane                                   │
│     • syncCatalog(ctx, batch)        → CatalogStore      │
│     • listSessions(ctx, filter)      → CatalogStore      │
│     • readMessages(ctx, key, cursor) → TransportRouter   │
│     • continueSession(ctx, key, req) → TransportRouter   │
└───────────────────────────┬──────────────────────────────┘
                            │ HostRpcOp: 'continue' | 'read_messages'
                            ▼
┌──────────────────────────────────────────────────────────┐
│ Axis 2: Network Transport (transport.ts)                 │
│   HostTransportRouter (sorted ascending by priority)     │
│     • [10] DirectHttpTransport       (direct LAN/URL)    │
│     • [50] WebRtcDataChannelTransport (Phase 2 plugin)   │
│     • [90] CloudBrokerRelayTransport (outbound long-poll)│
└──────────────────────────────────────────────────────────┘
```

### Axis 1: Data Plane (`HostSessionDataPlane`)
- **Catalog Storage (`HostSessionCatalogStore`)**:
  - `InMemoryHostSessionCatalogStore` (default): bounded per-owner and total entries, 7-day TTL.
  - `RedisHostSessionCatalogStore`: optional multi-replica store using metadata-only JSON hashes (`xpod:host-sessions:catalog:<sha256(ownerWebId)>`), 7-day TTL. **Never stores message bodies.**
- **Zero transport branching**: `HostSessionDataPlane` never checks `transport.id`. Adding `WebRtcDataChannelTransport` in Phase 2 is purely registering a plugin with `HostTransportRouter`.
- **Offline UX**: `listSessions` always returns fast catalog JSON (`< 30ms`) with `deviceOnline` enriched from broker/transport heartbeats even when the host is offline. `readMessages` returns HTTP `503 { error: 'device_offline' }` when no transport reaches the host.

### Axis 2: Network Transport (`HostRpcTransport` & `HostTransportRouter`)
Each transport implements:
```ts
interface HostRpcTransport {
  readonly id: string;
  readonly priority: number; // lower = preferred
  canReach(target: HostRpcTarget): Promise<boolean>;
  invoke<TReq, TRes>(
    target: HostRpcTarget,
    op: HostRpcOp,
    payload: TReq,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<TRes>;
}
```

**Route priority & fallback**:
1. **`DirectHttpTransport` (`priority: 10`)**: Used only when `target.directUrl` is declared and passes `http:`/`https:` validation (no embedded credentials). Falls through on network/reachability failures or HTTP `502/503/504`.
2. **`WebRtcDataChannelTransport` (`priority: 50`, Phase 2)**: Future plugin; zero changes to `HostSessionDataPlane`.
3. **`CloudBrokerRelayTransport` (`priority: 90`)**: Wraps the generalized multi-op `HostSessionContinueBroker` over outbound NAT-proof HTTPS long-poll (`/api/host-sessions/device/jobs/next` & `/complete`). Guaranteed fallback when the host is behind NAT/firewall.

**Error semantics (fail-closed)**:
- Transport/unreachable errors (`HostRpcUnreachableError`, connection refused, timeout, `502/503/504`) trigger automatic fallthrough to the next transport.
- Domain/auth errors (`HostRpcDomainError`: `409 session_busy`, `401`, `403`, `404`, `400 takeover_unsupported`, `422 session_identity_conflict`) are **never swallowed** and propagate immediately to the caller.

## Security & Auth
- **`ownerWebId` isolation**: Every catalog entry is keyed under its `ownerWebId` hash. `readMessages` and `continueSession` resolve the entry exclusively within `ctx.auth.webId`; unknown or cross-owner keys return HTTP `404 session_not_found`.
- **Dual device auth on broker relay**: Existing Solid Bearer / `XpodNode <deviceId>:<token>` checks and `ownedDeviceIds` verification remain enforced on `/device/jobs/next` and `/complete`.
- **Zero secrets in catalog or broker**:
  - `validateAndSanitizeBatch()` runs `redactHostSessionSecrets()` on titles and previews before catalog writes.
  - `syncCatalog()` unconditionally strips `messages` arrays before writing to `HostSessionCatalogStore`.
  - `worker.ts` runs `redactSecrets()` locally on every message returned by `read_messages` and on every continuation reply before leaving the host.

## HTTP API Summary
| Endpoint | Handler | Behavior |
|---|---|---|
| `POST /api/host-sessions/sync` | `dataPlane.syncCatalog` | Metadata-only catalog upsert; zero Pod writes |
| `GET /api/host-sessions` | `dataPlane.listSessions` | Fast catalog JSON (`deviceOnline` enriched) |
| `GET /api/host-sessions/:sessionKey/messages?after=&limit=` | `dataPlane.readMessages` | Streams redacted messages from host via `HostTransportRouter` (`503 device_offline` when offline) |
| `POST /api/host-sessions/:threadId/continue` | `dataPlane.continueSession` | Dispatches `resume` / `takeover` / `fork` via `HostTransportRouter` |
| `GET /api/host-sessions/jobs/:jobId` | `broker.getJobStatus` | Async job polling (backward compatible) |
| `GET /api/host-sessions/device/jobs/next` | `broker.waitForNextJob` | Outbound long-poll (`op: 'continue' \| 'read_messages'`) |
| `POST /api/host-sessions/device/jobs/:jobId/complete` | `broker.completeJob` | Completes both `continue` and `read_messages` jobs |

## Migration & Legacy Cleanup Plan (Track F3)
1. Deploy Track F1 (`routes.ts` switches live traffic to `HostSessionDataPlane`; legacy `HostSessionSyncService` / `HostSessionContinueService` remain exported for backward compatibility and existing tests until F3 completes).
2. Roll updated `xpod` CLI / worker (`withMessages: false` default + `read_messages` handler + debounced `fs.watch`).
3. Verify LinX reads `/api/host-sessions` and `/api/host-sessions/:sessionKey/messages` cleanly.
4. Track F3: Provide an opt-in owner-scoped cleanup job to prune legacy `hch_*` / `hss_*` / host-harness `Message` quads from Solid Pods once users confirm zero dependency on historical Pod copies.
