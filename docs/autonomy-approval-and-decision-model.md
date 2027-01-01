# 自动审批（auto-judge）、用户放权（Grant Wiki）与「决策」模型槽位收口规范

> **状态**：跨仓库（`xpod` / `LinX` / `@undefineds.co/models`）只读审计后的**唯一权威收口文档**。
> **核查基线**：`xpod` `origin/staging`（`5abeb3ea3`）、`LinX` 本地工作区（`f5a847de`）、`@undefineds.co/models` 最新发布 `v0.2.65`（及 `xpod` vendored tarball `vendor/models-without-comunica-0.2.68.tgz`）。
> **范围**：统一自动审批（`auto-judge`）、长期放权（`Grant Wiki`）、审批与审计资源字段映射、「决策」模型槽位职责与 TTS/STT 供给策略；明确代码已落地与待补缺口；列出 `LinX` 后续清理 PR 需处理的精确文档清单。

> **2026-12-31 更新**：判断材料、判例和放权边界改以 [`decision-material-and-precedents.md`](decision-material-and-precedents.md) 为准。本文 §2.1 第 4 条、§2.2“高影响操作保护”和 §2.4 第 3 条中的高影响过滤属于预设的人工专属清单，已决定废除；该文第 6 节第 4 步合入前，运行时仍按旧规则执行。

---

## 1. 文档现状与过时清单（跨 `xpod` / `LinX`）

下表逐份记录核查到的相关文档、当前状态及具体过时点或待对齐项：

| 仓库 | 文件路径 | 定位 | 状态 | 具体过时点 / 待对齐项 |
|---|---|---|---|---|
| `xpod` | `docs/superagent-architecture.md`（§5.1） | POA 硬门禁、渐进放权与安全边界 | `权威有效` | 主体规则有效；需补交叉引用说明：`target/action/riskCeiling` 同时承担硬上限与候选粗筛作用，Grant Wiki 语义覆盖与把握度等待窗口以本文为准。 |
| `xpod` | `docs/superpowers/specs/2026-10-01-xpod-desktop-shell-and-applets-design.md`（§4.1、§5.1、§7、§8） | 桌面外壳、八类模型用途与 `InboxNotification / Approval / Grant` 分层 | `权威有效` | 八类模型用途术语与 `Approval`/`Grant` 单次/长期分离规则有效；需注意 `models@0.2.65` 尚缺 `decision` 类型及音视频/决策默认槽位（见 §3）。 |
| `xpod` | `docs/external-agent-executors.md`（§3.4） | ACP 执行器隔离与机主声明 `routine` 放行 | `需对齐` | 机主在设备审批文件声明 `routine` 且外层 OS 沙箱运行时探测通过时，允许 `RoutineWorkspaceApprovals` 直接回复 `allow_once`；该直通边界已被取代（见 §2.4 第 1 条）：`routine` 现仅为设备上限，还需 Pod 授权。 |
| `xpod` | `docs/testing/task-approval-acceptance.md` | 真实 Gateway 任务审批端到端验收基线 | `权威有效` | 仍以 `request_approval` 人工单次决策为准，无 `auto-judge` / Grant 验收步骤；可保持作为 Phase 1 人工审批基线。 |
| `xpod` | `docs/symphony-decision-upgrade.md` | Jev / Laya 有界决策模型协议差距分析 | `需对齐` | 正确反对用 `chat/completions` 冒充 `decision` 协议，但未与 R6 `auto-judge` 及 TTS/STT 前置分流场景统一收口。 |
| `LinX` | `docs/superpowers/specs/2026-10-11-linx-r6-interaction-implementation.md`（T5 / W7 / K11 / §3.1–3.3） | R6 交互落地 Spec（含自动判断与 `GrantsView`） | `权威有效` | 核心产品规则（无 Grant 永等人工、高 10m / 中 2h / 低退回、高影响单独确认、复查与撤权）与 `auto-judge.ts` 一致；注：§3.1 仍提及 `services/chatkit-local`（代码历史留存说明），不影响自动审批规则。 |
| `LinX` | `docs/cli-app-shared-core.md`（L58–68、§4） | CLI / App 共享内核与 Grant Wiki 契约 | `需对齐` | Grant Wiki 定位与 `approvalResource`/`grantResource` 规则正确；两处待对齐：① L63 列出的 `body` 字段在 `models@0.2.65` 的 `grantResource` 中不存在（现状为 `summary` / `description` / `policy` / `context`）；② §4 将审批判断归于 `fast companion model`（`linx-lite`），需对齐独立「决策」模型槽位（见 §2.3、§2.4）。 |
| `LinX` | `docs/pi-pod-truth-surface-matrix.md` | Pod 真相矩阵与审批查找形态 | `权威有效` | 正确固化了 `approvalResource` / `grantResource` / `auditResource`、`expiresAt` / `approvalOptions` 及精确查询规则；未覆盖 R6 `auto-judge` 的 `leaseOwner` / `leaseExpiresAt` 约定，可补注交叉引用。 |
| `LinX` | `docs/secretary/capability-contract.md` | AI Secretary 能力边界与两阶段 Grant Coverage | `需对齐` | 两阶段匹配（元数据粗筛 + 语义覆盖）方向正确；仍使用模糊的“visible reaction window / product minimum”措辞，未指向 R6 具体三档窗口（10m / 2h / never）及高影响标签机制。 |
| `LinX` | `docs/secretary/auto-symphony-contract.md` | `auto` 开关、`goal` 与 `symphony` 正交契约 | `权威有效` | `auto` 开关与审批策略分离、不设 `manual/smart` 档位均有效；提及 `reaction windows` 处可指向本文具体窗口定义。 |
| `LinX` | `docs/backend-pod-contract.md` | Backend / Pod 不可妥协契约 | `需对齐` | 整体有效；L64–66、L224–226 仍允许“local trusted-command fallback”，L104 仍写“visible reaction window”，需收口明确 fallback 不得绕过「无 Grant 不自动批 / 高影响必确认」下界。 |
| `LinX` | `docs/prototype/module-inbox-approval.md` | Inbox / 决定与授权模块原型 Spec | `需对齐` | 分离边界与并发提交规则有效；仍写 "`docs/approval-grant-design.md` 当前缺失（R6 DEP05）" 且禁止 UI 计时器；应更新引用至本权威文档与 `auto-judge.ts`。 |
| `LinX` | `docs/scene-restoration-solid-modeling.md`（L375） | 场景恢复与 Solid 建模 | `需对齐` | L375 仍引用缺失的 `docs/approval-grant-design.md`（R6 DEP05），应改指本文。 |
| `LinX` | `docs/reviews/linx-r6-product-audit-2026-10-10.md` | R6 产品审查与阶段验收记录 | `权威有效` | 历史审查记录，已准确记载 R6 实现 `settings/linx/auto-judge.ttl` 与三档等待时间，保留归档即可。 |
| `LinX` | `docs/xpod-api-server-wave-a-mapping.md` | 2026-02-16 Wave A 服务端差距报告 | `已过时` | 大量失效契约：`AutonomyCheck`（`manual`/`semi_auto`/`full_auto`）、`autonomy.level`、`commandWhitelist`、旧 `inboxResource` / `/.data/inbox/`、`30s auto-reject`、`tool_approval_required` 固定超时自动拒绝。 |
| `LinX` | `docs/feature-plan/wave-a/01-contracts-chat-contact.md` | Wave A Chat/Contact 执行文档 | `已过时` | §7.1 `ToolApprovalBlock` 含旧风险规则：`low` 无需 Grant 自动批准、`high` 30s 超时自动拒绝。 |
| `LinX` | `docs/feature-plan/wave-a/02-contracts-sidecar-events.md` | Wave A Sidecar 事件契约 | `需对齐` | §6A.3/§6A.5 主模型（`approvalResource` / `auditResource` / `grantResource` + `inboxNotification`）已对齐，但 §6A.4 仍写 `inboxNotificationTable` 旧别名、§7.1 写 `auto_approved (risk=low)`、§7.5 混用 `inboxItemId` 与审批实体、§7.3 含临时 `approve_pattern`。 |
| `LinX` | `docs/feature-plan/wave-a/03-xpod-client-core.md` | Wave A 客户端协议 Spec | `已过时` | 含 `AutonomyCheck`（`manual`/`semi_auto`/`full_auto`）、`matchesWhitelist` 及“审批 30s 超时自动拒绝”。 |
| `LinX` | `docs/feature-plan/wave-b/09-mobile-session-control-ui.md` | Wave B 移动端会话控制 UI | `已过时` | §6A.2 仍使用废弃的 `inboxTable` 存储与更新模型（应为 `approvalResource` + `auditResource`），未体现 R6 `auto-judge` 反悔窗口与 `GrantsView`。 |
| `LinX` | `docs/feature-plan/wave-b/10-cli-collector.md` | Wave B CLI 采集规范 | `已过时` | §6A.1/§6A.3/§6A.5 仍写 `INSERT inboxTable`；`CLIBlock` 仍沿用 `tool_approval` 旧枚举且未对齐 AG-UI / `approvalResource`。 |
| `LinX` | `docs/feature-plan/wave-c/11-mcp-bridge.md` | Wave C MCP 桥接执行文档 | `已过时` | 全篇依赖 `inboxTable`、`settingsTable(autonomy.level)`、`settingsTable(autonomy.commandWhitelist)` 及内存 `ApprovalRule[]` / `approve_pattern`、引述不存在的 `automationRuleTable`。 |
| `LinX` | `docs/feature-plan/wave-d/12-automation.md` | Wave D 自动化与自治设置文档 | `已过时` | 定义了已被否决的 `AutonomySettings`（`autonomy.level`、`autonomy.commandWhitelist`、`autonomy.allowedPaths`/`blockedPaths`）及 `manual`/`semi_auto`/`full_auto` 三档自治 UI；未采用 `Grant Wiki` 与 `auto-judge`。 |
| `LinX` | `docs/feature-branch-parallel-plan.md` | 2026-02-10 早期并发分支计划 | `已过时` | 历史规划总表，第 60–63 行引用 Wave B/C/D 过时审批文档，§11.2 仍以 `policyRef` 替代 `Grant Wiki`。 |

---

## 2. 冲突收口后的统一规则

### 2.1 硬门禁下界（不可突破的安全底线）

对齐 `xpod` [`docs/superagent-architecture.md`](superagent-architecture.md) §5.1：

1. **有效权限交集**：工具真正执行前，由可信 Host/Runtime 强制求值：
   $$\text{EffectivePermission} = \text{AutonomyGrant (ODRL)} \cap \text{TaskConstraint} \cap \text{RoleCeiling}$$
   - 命中 `deny` 或超出 `RoleCeiling`：直接拒绝，不发起审批。
   - 未命中有效 Grant 或命中 `ask`：强制中断工具调用，冻结未提交变更，写入 `Approval`（`status: 'pending'`），Run 挂起为 `waiting_input`。
2. **禁止审批前 `workspace.commit()`**：挂起审批期间保留 staging / 工作区快照，**禁止提前提交**；仅在批准并完成动作后提交，拒绝或取消必须 `rollback()`。
3. **Agent 永远无权修改 `/settings/autonomy/grants/`**：`Grant` 仅能由用户在宿主原生 UI 显式确认生成或撤销；Agent 不得自行创建、扩大或推荐 `allow_for_session` / `allow_always` 类永久授权。
4. **无 Grant 一律等人工，绝不超时自动批**：彻底废弃早期文档中的“30s 超时自动拒绝/自动通过”以及旧 `manual / semi_auto / full_auto`、`autonomy.level`、`commandWhitelist` 设计。

### 2.2 Grant Wiki + AI 语义裁决 + 反悔窗口

对齐 `LinX` `docs/cli-app-shared-core.md` 与 `packages/agent-runtime/src/auto-judge.ts`：

1. **Grant Wiki 存储与形态**：
   - `grantResource` 存于 `/settings/autonomy/grants/{id}.ttl`（主类型 `odrl:Policy`，附加 `rdf:type udfs:AutonomyGrant`），是用户可维护的 Wiki 页面（含 `title`、`summary`、`description`、`schema`、`pageKind`、`wikiStatus`、`tags`、`source`、`sourceHash`、`compiledAt`、`compiledFrom`、`related`、`context` 等字段；已拍板暂不补 `body` 列，统一收口使用 `description` / `policy`，见 §2.4 第 5 条）。
   - `target`、`action`、`riskCeiling` 同时承担**硬上限**与**候选粗筛/排序**（`exact` 目标优先于容器/文档级包含，排除已 `revokedAt` 与非 `allow` 条目）。
   - 由「决策」模型结合页面正文/摘要/标签/来源/上下文判定语义覆盖及把握度。
2. **三档把握度与反悔窗口**：
   - 默认窗口（`DEFAULT_AUTO_JUDGE_WINDOWS`）：
     - **`high`**：10 分钟（`600_000 ms`，对应评分 `>= 0.85`）
     - **`medium`**：2 小时（`7_200_000 ms`，对应评分 `>= 0.60`）
     - **`low`**：`null`（永不自动批，立即退回用户）
   - 用户可在 `GrantsView` 调整三档等待时间，跨端持久化于 Pod 文档 `settings/linx/auto-judge.ttl`。
   - **高影响操作保护**：花钱、删除、对外发送（`isHighImpactAutoJudgeAction`）必须命中用户单独确认过的高影响 Grant——即 `tags` JSON 数组中包含 `AUTO_JUDGE_HIGH_IMPACT_TAG`（`'high-impact-confirmed'`）；否则无论把握度多高，一律退回人工（`returnedReason: 'needs-confirmed-grant'`）。
3. **窗口内交互与到点落盘（复用现有 `approvalResource` / `auditResource` 字段）**：
   - **不复用 `expiresAt`**：`expiresAt` 仅用于请求过期语义，绝不驱动自动批准。

   | `approvalResource` 字段 | 等待中（`waiting`） | 用户接管（`taken-over`）/ 退回（`returned`） | 到点自动批准（`auto-approved`） |
   |---|---|---|---|
   | `status` | `pending` | `pending` | `approved` |
   | `assignedTo` | 助手 Agent IRI | 用户 WebID | 保持不变（助手 Agent IRI） |
   | `leaseOwner` | `'linx:auto-judge'` | 清空（`null`） | 保持不变 |
   | `leaseExpiresAt` | `decideAt`（自动批准时间） | 清空（`null`） | 保持不变（原计划时间） |
   | `decisionBy` | — | — | 助手 Agent IRI |
   | `decisionRole` | — | — | `'secretary'` |
   | `onBehalfOf` | — | — | 用户 WebID |
   | `reason` | — | — | JSON `{source:"linx-auto-judge",decision:"accept",note}` |
   | `policyVersion` | — | — | `'r6-auto-judge-v1'` |
   | `context` | 保留原键（非 JSON 原文存 `text`），`linxAutoJudge` 存 `{grantId, grant?, confidence, decideAt?, plannedAt, returnedReason?, takenOverAt?, takenOverBy?, decidedAt?, reviewedAt?, reviewedBy?}` |

   - 到点无人接管时同步写入 `auditResource`：`action: 'inbox.approval.auto_approved'`、`actorRole: 'secretary'`、`onBehalfOf: <userWebId>`、`approval: <approvalIRI>`、`policy: <grantIRI>`。
   - **复查与撤权**：自动批准的条目可在收件箱“复查”视图查看依据，支持标记“没问题”（写入 `reviewedAt` / `reviewedBy`）或一键“以后这类都问我”（写入对应 Grant 的 `revokedAt`）。
   - 无 AI 秘书评分时的回退启发式（当前 `auto-judge.ts` `assessAutoJudgeConfidence`）：目标不在用户自身 Pod 源下判为 `low`；低风险判为 `high`；其余 Grant 覆盖项判为 `medium`。

### 2.3 「决策」模型槽位的统一职责

对齐 `xpod` [`docs/superpowers/specs/2026-10-01-xpod-desktop-shell-and-applets-design.md`](superpowers/specs/2026-10-01-xpod-desktop-shell-and-applets-design.md) §8 八类模型用途（`对话 / 向量 / 文档理解 / 语音合成 / 语音识别 / 图像生成 / 视频生成 / 决策`）：

- **「决策」模型槽位统一承接三类有界判断任务**（不直接执行工具、不扩大权限、不伪造授权）：
  1. **自动审批与 Grant Wiki 语义裁决（`auto-judge`）**：判断当前审批请求是否被候选 Grant Wiki 页面覆盖，输出把握度档位（`high` / `medium` / `low`）及可解释依据。
  2. **耳机/语音与周期采集的关键信息唤醒与分流**：对已转写文本执行四分类路由——`ignore` / `capture` / `notify` / `dispatch_command`。
     - **硬边界**：前置 **L0 VAD / 声纹校验 / STT 属于零 LLM 成本流水线，不走「决策」模型**。
     - **入口分类不等于放权**：即使分流判定为 `dispatch_command`，真正涉及写操作/外部副作用时仍必须进入 §2.1–2.2 的 Grant 与审批门禁。
  3. **群聊 / 通知打断分级**：决定群消息或后台事件是否需要唤醒主脑介入或打断用户（仅做路由判断，不替代用户授权）。
- **已拍板的 TTS / STT 供给策略**：
  - **不提供云端代付免费模型**（platform 不代付音频推理成本）。
  - **主推 Pod BYOK**（用户自备 API Key 存入 Pod）+ **免费层 / 低价 OpenAI 兼容供应商预设** + **后续端侧 / 本地免费兜底**。

### 2.4 已拍板裁决（2026-12-27）

跨仓库核查识别的 6 项冲突/张力，已于 **2026-12-27** 由产品负责人全部拍板定案，后续 `xpod` / `LinX` / `@undefineds.co/models` 实现与文档清理均以此为准：

1. **~~保留本机 `routine` + 外层 OS 沙箱探测通过的零等待直通边界~~（已由新规则取代，见 [`worker-workspace-and-permissions.md`](worker-workspace-and-permissions.md) §3）。**
   - 新规则：`routine` 只是设备上限，不再单独放行，也不保留“没有 Pod 授权就用本机声明”的回退。读、编辑、测试三类工作区操作，须同时满足程序硬边界、设备上限（`routine`）、所有者 Pod 里未撤销的 `grantResource`（`effect=allow`、`decisionBy` 为所有者、`decisionRole=human`，目标为仓库 IRI，暂无仓库引用时为工作区 IRI，精确匹配；无匹配 `deny`；`riskCeiling` 不低于操作风险）、任务限制（`ownedPaths`、只读角色）和经探测证实的沙箱，才可直接回复 `allow_once`；任一不满足照常审批。
   - 这三类操作由程序确定判断，不经决策模型，也不进入 `auto-judge` 反悔窗口；读取结果最多缓存 60 秒，撤销最迟 60 秒内恢复询问，读不到按没有授权处理。其余请求继续走 §2.1–2.2 的 Grant + `auto-judge` 流程。实现见 `src/api/runs/RoutineWorkspaceApprovals.ts`、`src/api/runs/WorkerPodGrants.ts`。
2. **废除 `LinX` `auto-mode.ts` 本地 fallback `reactionWindowMs: 0`**。
   - AI 秘书 / 「决策」模型不可用时，一律退回人工等待，**不得静默放行**（后续需同步清理 `packages/agent-runtime/src/auto-mode.ts:1107-1111` 的 `confidence: 0.7, reactionWindowMs: 0` fallback 及 `@deprecated` 的 5–60s 常量，并收紧 `docs/backend-pod-contract.md` 的 `local trusted-command fallback` 表述）。
3. **Grant 覆盖采用「硬前置过滤 + 叠加「决策」模型读 Grant Wiki 正文核验」**。
   - 硬前置过滤：排除已 `revokedAt`、非 `allow`、超出 `riskCeiling`、以及高影响未确认（缺 `AUTO_JUDGE_HIGH_IMPACT_TAG`）的条目。
   - 在通过硬前置过滤的候选集中，叠加由「决策」模型读取 Grant Wiki 页面内容/摘要/标签/来源/上下文判定语义覆盖及把握度；不得仅凭元数据粗筛自动放行。
4. **跨端约定 `approvalResource.expiresAt` 仅表达过期失效（绝不自动批准），`auto-judge` 倒计时只用 `leaseExpiresAt`**。
   - `xpod` `RunApproval.ts` 写入的 `expiresAt`（默认 24h）仅用于请求到期不再等待；任何端不得将 `expiresAt` 到期解释为批准，也不得与 `auto-judge` 的 `leaseExpiresAt` 混用。
5. **`grantResource` 暂不补 `body` 列，统一收口使用现有 `description` / `policy`**。
   - 本期不修改 `@undefineds.co/models` 的 `grantResource` schema；Grant Wiki 正文语义统一承载在现有 `description` / `policy`（配合 `summary` / `tags` / `context`）字段中，`LinX` 文档中对 `body` 列的引用需相应修正。
6. **「决策」模型过渡期允许用户显式指定 `chat` / `fast` 代理判断，UI 标明降级态，不冒充专用决策模型**。
   - 在专用决策协议与 `decisionModel` 槽位落地前，允许用户在设置中**显式**选择一个 `chat` / `fast` 模型承担 `auto-judge` 与分流任务；UI 必须清晰标注其为代理/降级状态，禁止静默偷换，也不得把 `chat/completions` 包装或宣称为专用决策模型。

---

## 3. 代码落地对账表（已落地 vs 待补缺口）

基于当前各仓库与 GitHub PR 的一手核查结果：

| 层级 | 能力 / 字段 | 状态 | 一手核查事实与说明 |
|---|---|---|---|
| **`@undefineds.co/models`** | `AI_MODEL_CLASS` 8 类 | **已落地** | `v0.2.65` 包含：`chat`、`embedding`、`document_understanding`、`reranking`、`image_generation`、`speech_recognition`、`speech_synthesis`、`video_generation`。**不含 `decision`**。 |
| **`@undefineds.co/models`** | `AI_MODEL_WORKLOAD_REQUIREMENT` | **局部落地** | `v0.2.65` 仅含 6 个：`chatModel`、`ocrModel`、`readerModel`、`embeddingModel`、`indexerModel`、`rerankerModel`。**缺** `speechRecognitionModel`、`speechSynthesisModel`、`imageGenerationModel`、`videoGenerationModel`、`decisionModel`。 |
| **`@undefineds.co/models`** | `approvalResource` | **已落地（缺正式扩展）** | 已有 `session`/`chat`/`thread`/`toolCallId`/`toolName`/`target`/`action`/`risk`/`status`/`leaseOwner`/`leaseExpiresAt`/`assignedTo`/`decisionBy`/`decisionRole`/`onBehalfOf`/`reason`/`context`/`approvalOptions`/`policyVersion`/`createdAt`/`expiresAt`/`resolvedAt`。**缺**专用 `targetDigest`/`targetEtag`/`actionHash` 及正式 `auto-judge` 字段（当前靠 `context.linxAutoJudge` + `leaseOwner`/`leaseExpiresAt` 承载）。 |
| **`@undefineds.co/models`** | `grantResource` | **已落地（缺 `body`）** | 位于 `/settings/autonomy/grants/{key}.ttl`，主类型 `odrl:Policy` + `rdf:type udfs:AutonomyGrant`；已含完整 Wiki 元数据（`title`/`summary`/`description`/`schema`/`pageKind`/`wikiStatus`/`tags`/`source`/`sourceHash`/`compiledAt`/`compiledFrom`/`related`/`effect`/`riskCeiling`/`policy`/`context`/`decisionBy`/`decisionRole`/`onBehalfOf`/`createdAt`/`revokedAt`）。**无 `body` 列**。 |
| **`@undefineds.co/models`** | `auditResource` | **已落地** | 位于 `/.data/audits/{yyyy}/{MM}/{dd}.ttl#{key}`，已有 `action`/`actor`/`actorRole`/`onBehalfOf`/`session`/`chat`/`thread`/`entry`/`toolCallId`/`toolName`/`approval`/`policy`/`policyVersion`/`createdAt`。 |
| **`@undefineds.co/models`** | `voiceprintResource`（PR #13） | **已合入 `main` 未发版** | `undefinedsco/models#13` 于 `2026-12-27T09:16:00Z` 合入 `main`（新增 `/.data/voiceprints/{key}.ttl` 与 `confidence -> UDFS.confidenceScore`），最新已发版本仍为 `v0.2.65`，待发版后由 `xpod` / `LinX` 升级消费。 |
| **`@undefineds.co/drizzle-solid`** | 浮点/小数列修复（PR #18） | **已合入 `main` 未发版** | `undefinedsco/drizzle-solid#18` 于 `2026-12-27T09:31:14Z` 合入 `main`（将 `real/float/double/decimal/numeric` 从 `xsd:integer` 修复为 `xsd:decimal`），最新已发版本仍为 `v0.3.27`；`xpod` 当前锁 `0.3.26`。 |
| **`xpod`** | 模型设置 UI 与分类标签 | **局部落地** | `packages/ai-connections/src/AiModelCatalog.tsx` 已呈现 8 类 `AI_MODEL_CLASS` 标签并占位 `决策 · 待接入`（L366）；`ui/src/pages/pod/PodPage.tsx` 已列 `chatModel`/`fast`/`ocrModel`/`readerModel`/`embeddingModel`，并把 `语音合成`/`语音识别`/`图像生成`/`视频生成`/`decision` 标为未接入。`AiConfigStore.ts` 仅持久化 6 个旧槽位。 |
| **`xpod`** | 音频网关 `/v1/audio/*`（PR #460） | **PR OPEN 待合并** | `undefinedsco/xpod#460`（`feat/ai-gateway-openai-audio`：OpenAI 兼容 `POST /v1/audio/transcriptions`、`POST /v1/audio/speech`、`X-Xpod-Response-Style: concise-voice`、`/v1/models` 音频协议投影）截至 `2026-12-27` 复核仍为 OPEN（base `staging`，`mergedAt: null`），排期：**待 `0.4.49-rc` 后合并入 `staging`**。 |
| **`xpod`** | `RunApproval` & `RoutineWorkspaceApprovals` | **已落地（局部局限）** | `RunApproval.ts` 已落盘 `approvalResource`（默认 24h `expiresAt`），尚未绑定 `targetDigest/targetEtag`；`RoutineWorkspaceApprovals.ts` 实现 OS 沙箱内的 `routine` 直通放行；`settings/autonomy/grants/` 运行时 ODRL 求值与 `beforeToolCall` 强拦截仍为 Phase 2 缺口。 |
| **`xpod`** | `voiceprintResource` 消费 | **未落地** | `staging` 中暂无 `voiceprint` 引用，待 `models` 发版及 `drizzle-solid` #18 发版后接入。 |
| **`LinX`** | `auto-judge` 核心模块与 Web 定时巡检 | **已落地** | `packages/agent-runtime/src/auto-judge.ts` 已完整实现 `planAutoJudge`、三档窗口（10m/2h/never）、`AUTO_JUDGE_HIGH_IMPACT_TAG`、`settings/linx/auto-judge.ttl` 读写与 `approvalResource` 字段映射；`apps/web/src/modules/inbox/` 已实现 `GrantsView`、`useInboxAutoJudgeSweep`（30s 轮询）、接管/复查/撤权 UI。 |
| **`LinX`** | AI 语义覆盖与专用决策模型接入 | **待补缺口** | `auto-judge.ts` 目前以字面 `action`/`target` 匹配为主，尚未调用「决策」模型读取 Grant Wiki 语义内容；`auto-mode.ts` 仍残留 `reactionWindowMs: 0` 的 fallback 与 `@deprecated` 5–60s 常量。 |

---

## 4. 拟在 `LinX` 标记过时 / 更新的精确文档清单

后续在 `LinX` 仓库发起独立文档清理 PR 时，建议按以下精确相对路径逐个处理：

### 4.1 顶部加注「已过时」Banner（保留历史上下文，指向本文）

建议统一 Banner 模板：
> `> [!WARNING] 本文档中的自动审批 / 权限方案已过时（如 inboxTable、AutonomySettings.commandWhitelist、autonomy.level、manual/semi_auto/full_auto、固定 30s 超时自动拒绝）。当前权威规范见 xpod 仓库 docs/autonomy-approval-and-decision-model.md 与 LinX R6 交互 Spec（docs/superpowers/specs/2026-10-11-linx-r6-interaction-implementation.md）及 packages/agent-runtime/src/auto-judge.ts。`

精确路径清单：
1. `docs/xpod-api-server-wave-a-mapping.md` — 废弃 `AutonomyCheck`、`autonomy.level`、`commandWhitelist`、旧 `/.data/inbox/` 与 `30s auto-reject`。
2. `docs/feature-plan/wave-a/01-contracts-chat-contact.md` — 标注 §7.1 `ToolApprovalBlock` 中“low 自动批准、high 30s 超时自动拒绝”已失效。
3. `docs/feature-plan/wave-a/03-xpod-client-core.md` — 废弃 `AutonomyCheck`（`manual/semi_auto/full_auto`）、`matchesWhitelist` 及“30s 超时自动拒绝”。
4. `docs/feature-plan/wave-b/09-mobile-session-control-ui.md` — 标注 §6A.2 `inboxTable` 存储模型已废弃，改为 `approvalResource` + `auditResource`。
5. `docs/feature-plan/wave-b/10-cli-collector.md` — 标注 §6A.1/§6A.3/§6A.5 中 `inboxTable` 及旧审批流描述已废弃。
6. `docs/feature-plan/wave-c/11-mcp-bridge.md` — 标注 `inboxTable`、`settingsTable(autonomy.level/commandWhitelist)`、内存 `ApprovalRule[]` / `approve_pattern`、`automationRuleTable` 均已废弃。
7. `docs/feature-plan/wave-d/12-automation.md` — 标注 `AutonomySettings`（`autonomy.level`、`commandWhitelist`、`allowedPaths/blockedPaths`）及三档自治 UI 已废弃。
8. `docs/feature-branch-parallel-plan.md` — 标注第 60–63 行引用文档已过时，§11.2 早期 `policyRef` 方案已由 `Grant Wiki` 取代。

### 4.2 局部修订对齐（保留正文主体，仅修正过期表述或缺失引用）

精确路径清单与修订要点：
1. `docs/cli-app-shared-core.md` — ① 将 L63 中 `grantResource` 的 `body` 字段表述收口为现有 `description` / `policy`（暂不补 `body` 列，见 §2.4 第 5 条）；② 在 §4 将 `fast companion model (linx-lite)` 与独立「决策」模型槽位边界对齐，注明过渡期显式代理判断须标明降级态（见 §2.4 第 6 条）。
2. `docs/feature-plan/wave-a/02-contracts-sidecar-events.md` — 将 §6A.4 `inboxNotificationTable` 统一为 `inboxNotificationResource`，移除 §7.1 `auto_approved (risk=low)` 与 §7.3 `approve_pattern` 过时说明，区分 `inboxNotification` 与 `approvalResource` 标识。
3. `docs/secretary/capability-contract.md` — 将“visible reaction window / product minimum”更新为引用 R6 三档等待窗口（高 10m / 中 2h / 低退回）与 `AUTO_JUDGE_HIGH_IMPACT_TAG` 高影响确认机制。
4. `docs/secretary/auto-symphony-contract.md` — 在提及 `reaction windows` 处补充指向本文 §2.2。
5. `docs/backend-pod-contract.md` — 明确 `local trusted-command fallback`（L64–66、L224–226）不得突破「无 Grant 不自动批 / 高影响必确认」硬下界，并对齐 `reaction window` 引用。
6. `docs/prototype/module-inbox-approval.md` — 将 "`docs/approval-grant-design.md` 当前缺失（R6 DEP05）" 替换为本文与 `packages/agent-runtime/src/auto-judge.ts`。
7. `docs/scene-restoration-solid-modeling.md` — 将 L375 对缺失 `docs/approval-grant-design.md` 的引用替换为本文。
8. `docs/pi-pod-truth-surface-matrix.md` — 在 `approval` 行补注 `auto-judge` 复用 `leaseOwner`/`leaseExpiresAt`/`decisionRole`/`onBehalfOf`/`context.linxAutoJudge` 的映射约定并指向本文。
