# SuperAgent / Worker 多 Harness 与 Durable 架构决策点

> **状态**：已定稿（2026-12-06）（Decision Record；D1–D6 已于 2026-12-06 全部拍板，结论见文末「决策确认表」与「已拍板边界补充」；未替代现有实施合同）
> **背景**：基于已合入的 PR #267（SuperAgent Phase 1a）、PR #269（冷重启 Watchdog），以及正在演进的跨执行端交接规格（`codex/superagent-handoff-positive-spec`）与 `@earendil-works/pi-durable@1.7.0` 源码核查整理。

---

## 0. 目标场景与两条正交轴

先统一两个目标场景背后的架构切分——**「环境」与「Harness」是两条正交轴**：

- **环境（Environment）**：设备（`deviceId`）+ 本地工作区 / Git worktree + 编译缓存与本地工具链。
- **Harness（执行器 / 大脑引擎）**：Pi（含可选 Pi Durable）、Claude Code、Codex、OpenCode、ACP 等具体执行框架。

| 角色 | 是否跨环境 | 是否切 Harness | 目标接续效果 |
|---|---|---|---|
| **Worker** | **不跨环境**（固定设备 + 同一 worktree，保留未提交改动与环境） | **允许切 Harness**（同环境内 Pi ↔ Claude Code / Codex / ACP） | 不丢工作区改动、不丢运行中收件箱/待答问题、沿原 `Task ID + Run ID` 接续完成 |
| **SuperAgent** | **允许跨环境飞**（设备 A → 设备 B / 云端） | **允许切 Harness**（A 与 B 可以是不同 Harness） | 切设备/切 Harness 后从同一个 Pod 找回原规格、原 Worker 与历史问答，继续指挥并完成最终复核 |

---

## D1｜路线取舍：锁死 Pi，还是参考 T3 Code 把共享 Durable 做在外面？

### 备选方案
- **选项 A（收缩路线）**：不做 Worker 跨 Harness 接续，SuperAgent 与内置执行能力固定由 Pi 保证，放弃跨 Harness 统一编排。
- **选项 B（T3 思路，推荐）**：参考 T3 Code（`ProviderSwitchService`），**把跨 Harness 共享的控制面与交接状态做在 Harness 外面**（由 Xpod 的 `Pod + device.sqlite` 持有），各 Harness（Pi / Claude Code / Codex / ACP）只作为同一套接口下的可替换 Adapter。

### 关键权衡
- **选项 A** 看似省眼前工作量，但直接违背 Xpod `The Runtime for SuperAgent on Pod` 的核心定位，且浪费 `staging` 已经投入建好的整套 ACP 体系（`LocalAcpRunDevice` / Claude / AGY ACP / `LocalRunDispatchStore`）；更重要的是，**SuperAgent 因为编排动作已收口到 Pod + `xpod` CLI，本身就已经是“Durable 在外面”**，选 A 省不了多少代码却锁死了产品上限。
- **选项 B** 最大的风险是**过度设计**（误以为要在外面重写一个细粒度 tool-call 恢复引擎）。只要守住红线——**外层只管“粗粒度任务/主脑归属/收件箱/切换交接”，内层细粒度崩溃续跑仍归各 Harness 自己管**——外层代码非常薄。

> **建议**：选 **B**。

> **评审意见**：同意 B，但它**修订了 2026-11-24 三层接入原则第 2 条**（原文：Agent 能力包进 pi，durable 由 pi-durable 承担）。选 B 后 pi-durable 从“Agent durable 底座”降为“Pi Harness 的可选内胆”。拍板时需明确记录这是对旧原则的修订，不得两条口径并存。另外“外层只管粗粒度任务/主脑归属/收件箱/切换交接”这条红线应写进实施 spec 的非目标。

---

## D2｜`pi-durable` 的定位：能否支持其他 Harness？能否换 Solid Pod 存储？要不要自己重写？

基于仓库内 `@earendil-works/pi-durable@1.7.0` 实际类型与导出的核查结论：

1. **能否直接支持其他 Harness（Claude Code / Codex / ACP）？—— 不能。**
   - `pi-durable` 的上层 `Harness` + `GenerationTask` 强耦合 `@earendil-works/pi-ai`（直接调模型 API、自己驱动 `prepare → request → tools → afterTools → drain` 与 `CompactionTask`）。Claude Code / Codex / ACP 都是自带内部循环的黑盒进程/协议，无法塞进 `GenerationTask` 执行。
   - 仅为了外层收件箱/状态机而拿 `pi-durable` 下层 `createSession(storage)` 当数据库，会把所有非 Pi 路线绑上 `pi-durable` / `chord` / `pi-ai` / `pi-codemode` / `photon` 整串依赖，得不偿失。
2. **能否把 `pi-durable` 的 `Storage` 换成 Solid Pod？—— 不可行（工程灾难）。**
   - `Storage` 接口要求跨 5 张表（`conversations / entries / tasks / submissions / documents`）的单次 ACID 原子批量提交 `commit(batches)`、严格单调全局 `Seq` 与数字 `mintId()`、以及高频微事务与历史版本范围扫描（`scanEntries`、`findLatestHeadMarker`、`document(id, at)`）。
   - Solid Pod（HTTP LDP + 单文档 Strong ETag `If-Match`）没有跨文档 ACID 事务也没有全局发号器，远程 HTTP 延迟比本地 SQLite 高 2–3 个数量级；且写入的是 `pi-durable` 私有结构而非 `@undefineds.co/models` 开放 RDF，会污染 Pod 语义并违背 `AGENTS.md`。
3. **要不要自己从零重写一套 `pi-durable`？—— 不需要。**

### 备选方案
- **选项 A（推荐）**：**不重写，也不让它绑架 Xpod**。沿用 `staging` 已有的独立可选模块机制（`InstalledPiDurableModule` / `pi-durable-module-product.yml`），让 `pi-durable` **只作为 Pi Harness 的可选内胆（配本地 SQLite）按需分发**；用户用 Pi 时获得细粒度崩溃续跑，只用 Claude Code / Codex / ACP 时完全无需安装 `pi-durable`。
- **选项 B**：彻底移除 `pi-durable` 依赖，由 Xpod 自己维护 Pi 进程内的细粒度断点与 compaction 恢复。
- **选项 C**：把 `pi-durable` 作为全平台必装核心引擎，甚至强行适配 Pod 存储。

> **建议**：选 **A**（三层归属清清楚楚：Pod 管跨设备开放事实，`device.sqlite` 管同环境跨 Harness 共享状态，`pi-durable` 仅做 Pi 的可选内部引擎）。

---

## D3｜Worker 运行中收件箱与问答入口放哪里？

### 现状冲突
在当前 `codex/superagent-handoff-positive-spec` worktree 中：
- `WorkerMessageInboxDoc` 被定义成了 `pi-durable` 私有 `defineDocFamily`，key 绑定 Pi 内部数字 `submissionId`，读写工具 `LocalPiWorkerMessageTools` 也是 Pi 专属 `defineDurableTool`。
- 这会导致**同环境切 Harness 时，非 Pi Harness 根本读不到收件箱里未答复的消息**。
- 与此同时，Xpod 设备端本身**已经有一个 Pi 和 ACP 共用的中立数据库 `device.sqlite`（`LocalRunDispatchStore` + `RunProjectionOutbox`）**。

### 备选方案
- **选项 A（现状，仅服务 Pi）**：保留在 `PiDurableHarnessHost` 私有文档中，将来支持其他 Harness 时再整套迁移重写。
- **选项 B（中立下沉，推荐）**：**现在就把收件箱表（`worker_messages`）下沉到设备本地中立层 `device.sqlite`（`LocalRunDispatchStore`）**，按 `(runId, deviceId)` 持有消息与 `queued / received / replied / closed` 状态；对外暴露统一中立入口（本地 `xpod` CLI / 本地受控服务或 MCP），Pi 的 `read_worker_messages` / `reply_worker_message` 只是读写同一张表的薄封装。

### 额外演进注意
- 当前收信依赖 Worker 在工作边界主动调用 `read_worker_messages`（甚至 `waitSeconds` 阻塞等待），正例测试可控，但真实写代码任务里 Worker 可能顾不上主动查信；后续需按各 Harness 能力补齐真实轮间/工具间中断注入（Pi steer / ACP 中断 / Codex 等）。

> **建议**：选 **B**（趁当前交接 PR 还没合入，花很小代价一次放对位置，避免未来切 Harness 时推倒重来）。

> **评审意见（迁移风险）**：已核实现状 key 为 `[runId, attemptId, submissionId]`（`LocalPiWorkerMessageTools.ts`），确属 Pi 私有。但当前“读信并标记已读”与工具结果在**同一个 pi-durable 事务**里提交；迁到 `device.sqlite` 后两者不再原子。若 sqlite 已标 `received`、而 pi-durable 尚未记录工具结果时进程崩溃，重放后该消息将再也读不到。因此中立表必须保证**重放时重复读取结果一致**：按工具调用 ID（或消息 ID + 接收方游标）记录已交付内容，重放返回同一批消息，而不是只靠状态单调推进。此项应列入 D3 验收。收件箱身份按 D4 评审意见不含 `attemptId`。

---

## D4｜Worker 同环境切 Harness 时的身份模型与“可接续”边界

### 物理现实边界（必须对齐预期）
跨异构 Harness（如 Pi → Claude Code / Codex）**不可能**迁移进程内存、KV Cache 或供应商私有 `session_id`。可工程化落地的标准是 **契约级接续（Contractual Continuation）**：
- **保持不变**：`Task ID`、`Run ID`、`deviceId`、`workspace / worktree`（含全部未提交代码与构建缓存）、`device.sqlite` 中立收件箱（未读/已读/已答消息）。
- **合法变更**：`attemptId` + `harnessKind`（如 `pi` → `claude-code`）在安全操作边界原子推进。
- **上下文接续方式（T3 模式）**：停旧 Harness → 生成便携交接包（原 `Spec` 指针 + 已完成步骤/决策摘要 + `git status/diff` + 未答收件箱引用）→ 新 Harness 在同一 worktree 载入交接包继续（复用现有 `LocalThreadHistoryImport` / 摘要回放）。
- **外部寻址透明**：主脑与复核始终只按 `Task ID + Run ID` 寻址，路由器自动定位到当前活跃 `attemptId`。

### 备选方案
- **选项 A（推荐）**：明确区分两种场景的验收不变式：
  1. **仅主脑交接（Worker 未切 Harness）**：`Task ID / Run ID / attemptId / deviceId` 全部不变；
  2. **Worker 同环境切 Harness**：`Task ID / Run ID / deviceId / worktree` 不变，`attemptId` 与 `harnessKind` 合法切换接续。
- **选项 B**：强行要求任何场景下 `attemptId` 永不变化（会阻止异构 Harness 切换后的精确回执与审计隔离）。

> **建议**：选 **A**。

> **评审意见（与现有 spec 冲突）**：交接 spec 的“运行中沟通”一节要求消息动作 ID 绑定 Run + 设备 + **执行尝试** + 消息 ID，回执也只接受同一执行尝试。D4 允许切 Harness 时推进 `attemptId`，会导致切换前已收到、未答复的消息回执被拒。须二选一并同步修订 spec：
> 1. **（推荐）** 收件箱与回执身份去掉 `attemptId`，只按 `(runId, deviceId, messageId)`；`attemptId` 仅用于审计与定位当前接收方。这与 D3 的 `(runId, deviceId)` 持有方式一致。
> 2. 定义显式的“收件箱从旧尝试移交给新尝试”规则，并在移交点原子推进。
>
> D3、D4 与 spec 三处须统一口径。

---

## D5｜SuperAgent 跨环境 + 切 Harness 的 4 个控制面细节决策

核查当前交接 spec 与实现后，还有 4 个具体接口/实现决策需要拍板：

1. **D5-a｜控制面端点归属：挂在 Pod 路径下拦截，还是明示为受控 API？**
   - 当前实现把 12 个 JSON RPC 控制动作放到了 `POST <pod>/.data/task/superagent-control`（与 `superagent-reviewer`），靠 `PodInvocationProxyHandler` 拦截。
   - **选项 1**：继续沿用该路径，但文档明确标注它是 Xpod 代理拦截的控制端点（非普通 Solid LDP 资源），不误导外部 Solid 客户端。
   - **选项 2**：按“Pod 事实走标准 Solid 协议、强事务控制面按需走受控 REST”原则，迁到显式控制面端点（如 `/api/superagent/control` 或 `/v1/superagent/control`），仍用同一个 `xpod_inv_v1` 鉴权与 `xpod superagent` CLI 封装。
   - **评审意见：推荐选项 2。** 控制记录本身确实存于 Pod（以 `Delivery` 的 `runtime_intent` 表达），但这 12 个动作是 RPC 而非 LDP 资源；`<pod>/.data/task/superagent-control` 形似资源，外部 Solid 客户端对其 GET/PUT 会得到非预期结果，`PodInvocationProxyHandler` 也要多认一类特殊路径。改为显式端点后鉴权与 CLI 封装不变，代价很小。该项不影响正确性，本轮范围吃紧时可推到下一轮。
2. **D5-b｜反向唤醒如何脱离 `pi:pi` 硬编码（支撑 B 跨设备 + 异构 Harness）？**
   - 当前 `SuperAgentHost.handleRunFinished` 仍固定以 `runner: 'pi:pi'` 反向唤醒，尚未对齐 spec L15。
   - **选项 1（推荐）**：`SuperAgentControl` 的 `current` 归属记录除了 `{ instanceId, generation }` 外，绑定当前主脑的可路由目标（或统一写 Pod 通知/事件，由当前持代次的执行端 B 自己拉取认领），彻底消除 `pi:pi` 假设。
   - **选项 2**：首轮继续由 B 轮询 `xpod superagent worker-result` 拿结果，反向唤醒推迟到下一轮改造。
3. **D5-c｜单控制文档 `entries[]` 回收与重试幂等的取舍**
   - Spec L72 要求“动作结果回读确认后移出接纳项，避免控制记录无限增长”，但代码里 `SuperAgentControl.ts` 目前仍是纯追加，且依赖 `entries.find(e => e.id === id)` 做重试幂等。
   - **选项 1（推荐）**：补齐显式 `complete / compact` 移出机制：旧主脑代次的已完成项可直接裁剪（旧 `generation` 天然拒写），当前代次对已完成动作保留极简有界已结 ID 集合或改用目标 Run/Evidence 存在性判重。
   - **选项 2**：首轮先给 `entries[]` 加硬上限保护（防止无界膨胀），裁剪逻辑留到下一轮。
   - **评审意见：选项 1 的“按代次裁剪”不成立，改为“按动作结束裁剪”。** `SuperAgentControl.ts` 的 `verify` 分支明确允许主脑换代后，设备继续投递交接前已接纳的动作；`record-message-status` 与 `authorize-receipt` 也在读写旧条目上的消息状态。若旧代次条目一律可裁，A 派出的 Worker 在 B 接管后继续回复这一正例场景会被 `refused`。正确条件是：
     - 动作结果已在 Run / Evidence / 投递记录中回读确认，且消息已到 `replied / closed`，才移出接纳项（即 spec“控制记录的范围与增长”的原意）；与代次无关。
     - 移出后幂等改用“目标 Run / Evidence 已存在”判重；旧代次的新重试本就因代次不符被拒，无需保留已结 ID 集合。
     - 选项 2 的硬上限不建议：触顶后会拒绝正常动作，等于把膨胀问题转成可用性问题。
4. **D5-d｜`xpod superagent` CLI 包边界归位**
   - Spec L82 明确要求属于独立 CLI（`packages/xpod-cli`），根目录 `src/cli` 只留转发 adapter；但目前实现直接写在 `src/cli/commands/superagent-control.ts` 并跨层导入 `src/api/runs/*`。
   - **建议**：合入前按 `docs/module-distribution.md` 真正迁进 `packages/xpod-cli`（切断对服务端 `src/api/runs/*` 的穿透依赖）。
   - **评审意见**：已核实 CLI 直接引用 `api/runs/LocalWorkerMessageAdmission`、`WorkerMessageCapability`、`SuperAgentControl` 等。仅搬动命令文件不够：这些纯函数（摘要计算、能力校验、路径常量）须先抽进 CLI 与服务端共用的契约包，否则只是换处跨层引用或复制一份。若 D5-a 选 2，路径常量可不再共享，CLI 只需知道 API 端点。
5. **评审补充（D5-b 核实）**：`SuperAgentHost.ts` 的 `handleRunFinished` 写死 `runner: 'pi:pi'`，创建 Run 的默认 runner 也是 `pi:pi`；同意选项 1。

---

## D6｜实施节奏切分（当前交接 PR vs 下一轮）

| 阶段 | 建议范围 | 目标 |
|---|---|---|
| **本轮（交接正例 PR 合入前）** | 1. 拍板 D1–D5 边界；<br>2. **落地 D3-B（收件箱迁入 `device.sqlite`，脱离 Pi Durable）**；<br>3. 补齐 spec 已列出的 3 个安全反例测试（旧主脑被拒、复核越权被拒、再交接后复核失效）与 `packages/xpod-cli` 归位；<br>4. 修正 spec L82 摘要口径（正文摘要 + 一次性凭证摘要）与 D5-b/D5-c 代码对齐。 | 把“主脑 A→B 交接 + 跨端运行中问答 + 复核最小授权”干净合入，且**不为未来切 Harness 埋返工债**。 |
| **评审意见** | 本轮做 D3-B 可以，但须同时解决 D4 与 spec 的执行尝试身份冲突，否则下一轮切 Harness 还要再改一次。本轮范围已较大（收件箱迁移、3 个反例测试、CLI 归位、D5-b、D5-c）；需压缩时优先把 D5-a 端点迁移推到下一轮，它不影响正确性。 | |
| **下一轮（多 Harness 接续专项）** | 1. 落地 **Worker 同环境切 Harness**（Pi ↔ Claude Code / Codex / ACP，原地 worktree + `device.sqlite` 收件箱 + 便携交接包）；<br>2. 落地 **SuperAgent 跨环境 + 异构 Harness 接管**（如 Pi → Claude Code / Codex）+ Pod `Thread` 便携摘要落盘；<br>3. 主脑崩溃抢占接管（与 PR #269 冷重启 Watchdog 结合）；<br>4. 替换 `askWorker` 250ms 固定轮询为退避/长轮询/SSE，推进 Harness 原生中断收信。 | 完整兑现两个目标场景，且全程不依赖 `pi-durable` 作为跨 Harness 底座。 |

## 已拍板边界补充

以下 3 条微边界随 D1–D6 一并拍板（2026-12-06），实施与验收直接按此执行，不再单独开决策：

1. **D3｜跨 Harness 重置 `received && unreplied` 消息**
   - 落点：`device.sqlite` 中立收件箱（`LocalRunDispatchStore`）。Worker 在同环境切 Harness（`attemptId` / `harnessKind` 推进）时，新 Harness 启动即对 `(runId, deviceId)` 下状态为 `received` 且 `reply IS NULL`（即 `received && unreplied`）的消息**统一重置回 `queued`**，使新 Harness 可重新领取。
   - 边界：只重置“已接收但未答复”；`replied` / `closed` 不重置、不重投。重置幂等，重复执行无额外副作用；消息 ID 与回执身份不变，仍按 `(runId, deviceId, messageId)`。
   - 红线：重置不得破坏“同一 `claimKey` 崩溃重放返回同一批消息”的幂等合同（D3 验收项）；两者叠加时以“已交付内容按 `claimKey` 回放一致”优先。

2. **D4｜回执的活跃尝试写入栅栏（active-attempt write fencing on reply）**
   - 落点：`reply_worker_message` 的写入路径。收件箱与回执身份已去掉 `attemptId`（=`(runId, deviceId, messageId)`），但**写入必须校验当前活跃尝试**：仅当“请求方尝试 == 当前活跃 `attemptId`”时才落写 `replied` 与回执证据。
   - 边界：来自已失效尝试的回复既不静默丢弃也不覆盖新状态，返回显式 `refused`（附当前活跃尝试标识供路由）；`attemptId` 保留用于审计、路由定位与本次写入栅栏，不再参与幂等身份。
   - 红线：栅栏只拦“非活跃尝试”，不得把活跃尝试的合法崩溃重放判为越权；同一活跃尝试的重放必须幂等成功。

3. **D5-c｜剪除过期旧代次复核授权，只保留最新交接指针**
   - 落点：`SuperAgentControl` 的控制记录。在“按动作结束裁剪”（结果已在 Run / Evidence / 投递记录回读确认，且消息已达 `replied` / `closed`，才移出接纳项；与代次无关、不加硬上限）之外，补充两条：
     - **剪除过期旧代次复核授权**：所属代次早于当前代次的 reviewer 授权一旦过期即剪除，复核授权不跨代次累积；
     - **交接指针只保留最新一条**：新交接校验通过并落盘后原子覆盖旧指针，不为历史交接保留列表（历史归属由 Run / Evidence 承担）。
   - 边界：剪除遵循“先确认后删”——授权对应的复核动作已结束或已明确失效才剪；指针只在新指针校验通过后原子替换，避免写坏后丢失唯一入口。
   - 红线：剪除不得影响“主脑换代后设备继续投递交接前已接纳动作”的正例；旧代次的新重试仍按代次不符拒绝，幂等回落为“目标 Run / Evidence 已存在”判重。

---

## 决策确认表（已拍板，2026-12-06）

| 编号 | 决策点 | 推荐项 | 评审建议 | 你的拍板 |
|---|---|---|---|---|
| **D1** | 锁死 Pi vs T3 思路外层中立 Durable | **B（T3 外层中立 Durable，只做粗粒度）** | B，并注明修订 2026-11-24 原则第 2 条 | **B（T3 式外层中立 Durable：Pod + `device.sqlite`，只做粗粒度状态）**。正式修订 2026-11-24 三层接入原则第 2 条，两条口径不得并存；非目标：永不重写细粒度 tool-loop / compaction 崩溃恢复 |
| **D2** | `pi-durable` 定位与存储 | **A（仅做 Pi 可选内胆 + 本地 SQLite，不换 Pod、不重写、不绑死核心）** | A | **A（仅作 Pi Harness 可选内部引擎 + 本地 SQLite；不迁 Solid Pod、不重写、不强迫非 Pi Harness 依赖它）** |
| **D3** | Worker 运行中收件箱位置 | **B（本轮就迁进 `device.sqlite`，对外中立接口）** | B，加“崩溃重放后重复读取结果一致”验收 | **B（迁入 Harness 中立的 `device.sqlite` `LocalRunDispatchStore`）**；崩溃重放以 `(runId, claimKey)` 返回同一批结果的幂等验收；跨 Harness 交接重置 `received && reply IS NULL` 消息（见「已拍板边界补充」1） |
| **D4** | Worker 切 Harness 的身份模型 | **A（`Task/Run/worktree/收件箱` 不变，`attemptId/harnessKind` 推进 + 便携交接包）** | A，收件箱/回执身份去掉 `attemptId`，同步修订 spec | **A（区分“仅主脑交接”与“Worker 同环境切 Harness”两种不变式）**；收件箱/回执身份去掉 `attemptId` → `(runId, deviceId, messageId)`；`attemptId` 仅留审计、路由与回执写入栅栏（见「已拍板边界补充」2） |
| **D5-a** | `superagent-control` 端点形式 | 选项 1（留 Pod 路径但明示代理控制面） / 选项 2（显式 `/api` 或 `/v1` 控制面） | 选项 2（可推到下一轮） | **选项 2（显式受控控制面端点，鉴权与 `xpod superagent` CLI 封装不变）**；不影响正确性，本轮范围吃紧可顺延下一轮 |
| **D5-b** | 反向唤醒脱离 `pi:pi` | **选项 1（按当前主脑归属路由/拉取）** | 选项 1 | **选项 1（移除 `SuperAgentHost` 反向唤醒的 `runner: 'pi:pi'` 硬编码，按逻辑 Agent ID + 当前主脑代次/目标路由或拉取认领）** |
| **D5-c** | 控制记录防膨胀 | ~~选项 1（按代次裁剪 + 幂等保底）~~ | **改为按动作结束裁剪**（结果回读确认、消息 `replied/closed`），与代次无关；不加硬上限 | **按动作结束裁剪（非按代次）**：结果在 Run / Evidence / 投递记录回读确认且消息 `replied`/`closed` 后才移出接纳项；`entries[]` 不设硬上限；幂等回落为“目标 Run / Evidence 已存在”判重；另剪除过期旧代次复核授权、只保留最新交接指针（见「已拍板边界补充」3） |
| **D5-d** | CLI 包归位 `packages/xpod-cli` | **合入前归位** | 合入前归位，先抽 CLI/服务端共用契约包 | **合入前归位**：先把纯共享契约（摘要计算、能力校验、路径常量）抽进 `@undefineds.co/xpod-client`，再把 `xpod superagent` 命令落进 `packages/xpod-cli`，`src/cli/` 仅作转发 adapter |
