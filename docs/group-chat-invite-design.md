# 群聊邀请与 SuperAgent（LinX）接入设计

> 状态：设计定稿 & 后端/前端首期实现（Branch: `feat/group-chat-verify-and-invite`）

> **2027-01-01 更新**：携带 SuperAgent 的规则改以 [`group-ai-wake.md`](group-ai-wake.md) 为准：由成员自己声明，默认只有本人能叫醒，链接允许即可生效，不再记为 `pending_acl`。§8 里的“SuperAgent 唤醒回复”当时由测试脚本代为领取和回复。

## 1. 产品原则与成员边界

1. **群聊由「人类 + 各自所属的 SuperAgent（LinX）」组成**：
   - **人类成员（`human`）**：以 Solid WebID 为权威身份，通过 Matrix 兼容标识 `@u_<sha256(webId)>:<serverName>` 参与群聊。
   - **SuperAgent（`superagent`）**：由人类所有者明确授权加入群聊（`co.undefineds.agents` 状态事件，显式标记 `kind: 'superagent'`），代表该用户在群里响应 `@mention` 或路由任务并回复消息。
   - **原始 Worker（`worker`）严禁入群**：Worker 属于 SuperAgent 的私有执行单元，永远不直接加入群聊房间；`validateAgentGrants` 在服务端入口拒绝 `kind: 'worker'`。
2. **Pod 为数据与权限权威**：
   - 群聊消息、房间状态与成员事件仍权威存储在群主 Pod（`chatResource` / `threadResource` / `messageResource`）；
   - SQLite / PostgreSQL 仅保存**可重建的引用目录、事件序号日志与邀请链接元数据**；
   - **服务端绝不因邀请链接或 Matrix 邀请绕过 Solid ACL**。

## 2. 三种邀请模式

### 模式一：直接邀请（已知 WebID / Matrix ID / 联系人）
适用于已互加好友或已知对方 WebID 的场景：
1. 群主客户端使用自身 DPoP 会话向房间容器授予目标 WebID 的 Read/Append/Write 权限（ACP/WAC）。
2. 调用 `POST /_matrix/client/v3/rooms/:roomId/invite`，携带 `{ user_id, targetWebID }`。
3. 服务端校验 `user_id === matrixUserIdForWebId(targetWebID, serverName)`，在 `xpod_matrix_room_directory` 持久化跨 Pod 引用，并在群主 Pod 写入 `m.room.member`（`invite`）。
4. 受邀者在 `/_matrix/client/v3/sync` 看到 `rooms.invite`（含 `co.undefineds.matrix.storage_binding`），点击接受调用 `POST /_matrix/client/v3/rooms/:roomId/join`。

### 模式二：添加 / 邀请 SuperAgent（LinX）
支持两种路径：
1. **群主直接添加自己的 SuperAgent**：
   - 在群聊成员面板选择「添加 SuperAgent」，输入/选择 `agent` URI（如 `https://<pod>/agents/superagent#this`）、`executor`（执行主体 WebID）、`workspace`（工作空间）与 `allowedActors`（允许在群内唤醒它的成员 WebID 列表，默认含群主及已加入人类成员）。
   - 写入 `PUT /_matrix/client/v3/rooms/:roomId/state/co.undefineds.agents/`（`kind: 'superagent'`）。
   - 群成员列表通过 `GET /_matrix/client/v3/rooms/:roomId/members` 与 `co.undefineds.agents` 区分展示人类与 SuperAgent 徽标。
2. **受邀人类在加入时「携带自己的 SuperAgent」**：
   - 若群主生成邀请链接时开启 `allowSuperAgentJoin: true`，受邀人在 `/invite/:token` 兑换时可勾选并提交 `bringSuperAgent: { agentUri, displayName?, executorWebId?, workspace? }`。
   - 若服务端无法直接写入群主 Pod 的 `co.undefineds.agents`，则记录为 `pending_acl` 审批项，群主在邀请管理面板一键确认后生效。

### 模式三：可分享邀请链接 / 邀请码（`https://<origin>/invite/<token>`）
适用于通过微信、邮件、口头分享，事先不知道对方 WebID 的场景：
1. 群主在「邀请成员」面板选择：
   - **加入模式（`joinMode`）**：
     - `'owner_approval'`（默认，兼容历史行为）：兑换时**不修改任何 ACL**；若受邀人尚无房间权限则记为 `pending_acl`，待群主审批并授予 ACL。
     - `'auto_grant'`（Option B，群主显式授权）：群主签发链接时明确授权对**该房间容器**自动授予兑换者访问权限（**绝不开放 `Public` 读取，绝不扩权到 Pod 根路径**）。为控制风险，`auto_grant` 强制有界：默认 `expiresInSeconds: 7 * 86400`、`maxUses: 20`，**拒绝 `expiresInSeconds: null` 或 `maxUses: null`**（无限期/不限次）。
   - 有效期（1 分钟 ~ 30 天）、最大使用次数（1 ~ 1000）以及是否允许受邀人携带自己的 SuperAgent（`allowSuperAgentJoin`）。
2. 调用 `POST /api/matrix/rooms/:roomId/invites`，后端生成 256-bit 随机不透明令牌（`inv_<base64url>`），**仅将 SHA-256 哈希存入 `xpod_matrix_room_invites`**，原文仅在创建响应中返回一次。
3. 群主一键复制 `https://<origin>/invite/<token>` 或邀请码发送给他人，并可随时在活跃邀请列表中**吊销（Revoke）**。

## 3. 一键加入与引导流程（`/invite/:token`）

```text
访客打开 https://<origin>/invite/<token>
        │
        ▼
GET /api/matrix/invites/:token  (Public，无需登录)
        │  仅返回：房间名、邀请人展示名、人类成员数、SuperAgent 数、
        │          allowSuperAgentJoin、joinMode、过期时间、剩余次数、状态
        │  严禁返回：消息正文、成员 WebID、Pod URL、roomContainer、chatIri、threadIri
        ▼
   ┌────┴────┐
 未登录     已登录
   │          │
   ▼          │
登录 / 注册    │
（安全 ?returnTo= 仅允许同源相对路径或 LinX/localhost 白名单）
   └────┬─────┘
        ▼
点击「加入群聊」（可选勾选「同时带上我的 SuperAgent (linx)」）
        │
        ▼
POST /api/matrix/invites/:token/redeem  (需 Solid WebID 认证)
        │
        ├── 前置校验：拒绝 `kind: 'worker'`（400）；校验 `allowSuperAgentJoin`
        ├── 原子校验并消耗名额（存在、未吊销、未过期、未超次数；同用户重复兑换幂等）
        ├── 若 `joinMode === 'auto_grant'` 且已挂载群主授权的 `grantRoomMemberAccess`：
        │     仅对该房间容器为已认证 `redeemerWebId` 授予成员 ACL（绝不开 Public）
        │     （若未挂载回调、回调拒绝或鉴权失败，则安全回退至 `pending_acl`）
        ├── 以受邀人自身身份调用 `store.joinRoom(invite.roomId, roomContext)`
        ├── 若带 SuperAgent：写入 `xpod_matrix_room_invite_redemptions`（当前记为 `pending_acl`）
        └── 返回结果：
              ├── `joined`：返回 `storageBinding`（`roomContainer` / `chatIri` / `threadIri`），便于 LinX 立即打开房间
              └── `pending_acl`：不返回 `storageBinding`，提示等待群主确认权限
```

## 4. 后端 API 契约

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `POST` | `/api/matrix/rooms/:roomId/invites` | 群主（WebID + Pod） | 创建邀请链接（返回一次性原文 `token` 与 `inviteUrl`） |
| `GET` | `/api/matrix/rooms/:roomId/invites` | 群主（WebID + Pod） | 查看房间邀请列表与兑换/待审批记录（不返回 `token` / `token_hash`） |
| `DELETE` | `/api/matrix/rooms/:roomId/invites/:inviteId` | 群主（WebID + Pod） | 吊销指定邀请链接（幂等） |
| `GET` | `/api/matrix/invites/:token` | 公开 | 安全预览房间元数据（零消息、零 WebID、零 Pod 地址泄漏） |
| `POST` | `/api/matrix/invites/:token/redeem` | 已登录 WebID | 兑换邀请链接加入群聊（可选携带 `bringSuperAgent`） |

### 错误码约定
- `400 M_BAD_JSON`：参数缺失或非法（如 `expiresInSeconds` 越界、`maxUses` 非正整数、`bringSuperAgent` 标为 `worker`）。
- `401 M_UNAUTHORIZED`：未登录 WebID 访问受保护接口。
- `403 M_FORBIDDEN`：非群主管理邀请链接，或邀请链接禁止携带 SuperAgent。
- `404 M_NOT_FOUND`：房间或邀请令牌不存在。
- `409 M_CONFLICT`：邀请链接已达最大使用次数（exhausted）。
- `410 M_INVITE_EXPIRED` / `M_INVITE_REVOKED`：邀请链接已过期或已被群主吊销。

## 5. 数据表结构（共享 Identity SQLite / PostgreSQL）

### `xpod_matrix_room_invites`
- `invite_id TEXT PRIMARY KEY`
- `token_hash TEXT NOT NULL UNIQUE`（原始令牌的 SHA-256 十六进制摘要）
- `storage TEXT NOT NULL`（经校验的规范化 Pod 根路径）
- `room_id TEXT NOT NULL`
- `room_name TEXT`（预览快照，不含消息）
- `creator_web_id TEXT NOT NULL`
- `creator_display_name TEXT`
- `member_count INTEGER NOT NULL DEFAULT 1`
- `super_agent_count INTEGER NOT NULL DEFAULT 0`
- `allow_super_agent_join INTEGER NOT NULL DEFAULT 1`
- `join_mode TEXT NOT NULL DEFAULT 'owner_approval'`（`'auto_grant'` | `'owner_approval'`；SQLite 与 PostgreSQL 均通过幂等迁移自动补列）
- `max_uses INTEGER`（`NULL` 表示不限；仅 `owner_approval` 允许 `NULL`，`auto_grant` 强制有界且默认 `20`）
- `uses_count INTEGER NOT NULL DEFAULT 0`
- `expires_at BIGINT`（`NULL` 表示不过期）
- `revoked_at BIGINT`
- `created_at BIGINT NOT NULL`

### `xpod_matrix_room_invite_redemptions`
- `redemption_id TEXT PRIMARY KEY`
- `invite_id TEXT NOT NULL`
- `redeemer_web_id TEXT NOT NULL`
- `redeemer_matrix_user_id TEXT NOT NULL`
- `member_type TEXT NOT NULL`（`human` | `superagent`）
- `super_agent_uri TEXT`
- `status TEXT NOT NULL`（`joined` | `pending_acl`）
- `redeemed_at BIGINT NOT NULL`
- `UNIQUE (invite_id, redeemer_web_id, member_type)`

## 6. 安全边界

1. **群主权限门禁**：创建、查看、吊销邀请链接均校验 `room.author === context.webId`。
2. **令牌防泄漏与恒定时间校验**：
   - 令牌拥有 256-bit 随机熵；数据库仅存 `sha256(token)`，列表接口绝不回显 `token` 或 `token_hash`；
   - 校验阶段使用 `crypto.timingSafeEqual` 对比摘要。
3. **预览零信息泄漏**：`GET /api/matrix/invites/:token` 严禁读取或返回 `m.room.message`、成员列表 WebID、`room_container`、`chatIri`、`threadIri` 或 Pod 根路径。
4. **并发次数控制**：使用单条条件 `UPDATE ... WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND (max_uses IS NULL OR uses_count < max_uses)` 递增 `uses_count`，杜绝竞态超用；同一用户重复兑换保持幂等且不重复计数。
5. **SuperAgent / Worker 隔离**：
   - 拒绝 `kind: 'worker'` 的任何入群或授权请求；
   - SuperAgent 执行仍严格走 `AgentWakeRuntimeService` 的 `authorize` / `validateTrigger` / `lease` / `fencingToken` 机制。
6. **严格保留 Solid ACL（Option B 授权边界）**：
   - `owner_approval`（默认）：服务端不触碰群主 Pod ACL；无 ACL 时返回 `pending_acl`。
   - `auto_grant`：仅在群主显式签发、有界（强制 `maxUses` 与 `expiresInSeconds` 有限且未吊销/未过期）的邀请下，通过 `MatrixInviteHandlerOptions.grantRoomMemberAccess` 回调对**单个房间容器**和**单个已认证 `redeemerWebId`** 授予成员权限，再以受邀人身份执行 `store.joinRoom`。**绝不开放 `Public` 读取，绝不扩权到 Pod 根路径，也不使用未授权的兜底超级密钥**；未配置回调或授权失败时安全回退为 `pending_acl`。
   - `storageBinding`（`roomContainer` / `chatIri` / `threadIri`）**仅在已认证兑换且 `status === 'joined'` 时返回**；公开预览与 `pending_acl` 响应绝不泄漏任何 Pod/房间 URL。
7. **安全 `?returnTo=` 回跳校验**：
   - `templates/identity/password/register.html.ejs` 与 `login.html.ejs` 仅放行同源相对路径（拒绝 `//`、`\`、控制字符、非法百分号编码与伪协议）以及显式白名单来源（`https://linx.undefineds.cn`、`https://linx.undefineds.co`、`http(s)://localhost|127.0.0.1|[::1]`），杜绝开放重定向。

## 7. 前端分工与集成

- **Xpod Web UI（`ui/src/pages/invite/InviteLandingPage.tsx`）**：
  - 挂在 `/invite/:token`（位于 `WebIdAuthBoundary` 之外，支持未登录访客预览）；
  - 展示房间名、邀请人、人类成员数与 SuperAgent 数、有效期与剩余名额；
  - 登录后一键「加入群聊」，若 `allowSuperAgentJoin` 开启可勾选携带个人 SuperAgent（LinX）；
  - 已在 `/invite` 路径通过 `SettingsHandler` 挂载静态 SPA 入口。
- **Xpod 群聊邀请与成员管理组件（`ui/src/pages/invite/GroupInvitePanel.tsx`）**：
  - 提供给群主管理：**Tab 1 直接邀请（WebID / Matrix ID）**、**Tab 2 邀请链接（生成、有效期/次数/允许 SuperAgent、复制链接、活跃列表与吊销、待处理申请）**、**Tab 3 SuperAgent（LinX）接入（展示人类 vs SuperAgent 成员徽标、添加 SuperAgent 到 `co.undefineds.agents`）**。
- **LinX Web（`apps/web`）衔接说明**：
  - 当前 `ChatRightSidebar.tsx` 的「邀请」仅更新了本地 `chat.participants`，尚未联动 `grantMatrixRoomAccess` + `POST /_matrix/client/v3/rooms/:roomId/invite` 与 `co.undefineds.agents`；
  - 当前 `matrix-invitations.ts` 从 `membership.state_key` 读取 `inviterWebId`（该字段实际为受邀人 MXID），后续应改为从服务端验证的 `storage_binding` 或邀请预览接口读取。

## 8. 实机隔离端到端验收记录（`XpodTestStack`）

- 运行环境：独立临时端口（未触碰 `3000`），`authMode: 'acp'`，真实 Solid Pods + Gateway + SQLite。
- 验证项与结果：
  - 原始 `worker`（`kind: 'worker'`）在 `createRoom.initial_state` 中被拒绝：`400 M_BAD_JSON`。
  - Alice 创建含个人 SuperAgent（`kind: 'superagent'`）的群聊并通过 `GET /_matrix/client/v3/rooms/:roomId/state/co.undefineds.agents` 读回校验：`200`。
  - Alice 通过 `POST /_matrix/client/v3/rooms/:roomId/invite` 携带 `user_id` + `targetWebID` 邀请 Bob：
    - ACL 授予前 Bob `/sync` 不可见（`bobInviteVisibleBeforeAcl: false`）；
    - Alice 通过 DPoP 会话向房间容器授予 Bob ACP `Read/Append/Write`（含 `memberAccessControl`）后，Bob `/sync` 可见邀请（`bobInviteVisibleAfterAcl: true`）并成功 `join`（`200`）。
  - 消息双向同步与 SuperAgent 唤醒回复：
    - Alice 发送消息 `@LinX` → `ServerGroupReconcilerService` / `WakeAgentQueue` 入队 → `POST /v1/agent-wakes/claim` 领取 → `POST /v1/agent-wakes/complete` 写入回复；
    - Alice 与 Bob 均通过 `/_matrix/client/v3/sync` 收到 SuperAgent 回复，`next_batch` 增量游标推进正常；
    - Bob 发送回复后，Alice 通过增量 `/sync?since=...` 正常收到。
  - 邀请链接全链路：
    - Alice 创建链接（`201`），未登录 `GET /api/matrix/invites/:token` 安全预览无 WebID/Pod/roomId/消息泄漏；
    - Bob 兑换并携带个人 SuperAgent（`joined` + SuperAgent `pending_acl`）；
    - 非群主 `GET /api/matrix/rooms/:roomId/invites` 返回 `403`；
    - Alice 吊销后预览状态变为 `revoked`。

