# Xpod SuperAgent（POA）技术架构设计与演进方案

> **状态**：Phase 1a 单机闭环与 Solid-native 控制面**已在当前分支落地并通过真机端到端验收**；Phase 1b–4（多设备 `waiting_runner` 认领、`AutonomyGrant` `beforeToolCall` 强拦截、Applet 声明式工作面板、Living Benchmark 飞轮）仍为演进规划。
> **范围**：Xpod Pod-native SuperAgent 运行时架构、Solid-native 控制面与 `xpod` CLI 交互边界、多设备集群协同、授权与安全边界、记忆与防走歪机制、三层验收与声明式工作面板、个人 Living Benchmark 飞轮，以及 Phase 0–4 实施路线。
> **状态分级约定**：本文所有能力与代码事实均严格区分四类标签——**「源码已落地并验收」**、**「源码已落地（局部局限）」**、**「前置安全/功能缺陷（已关闭 / 待办）」**、**「后续演进缺口」**；任何未合入代码或未验收能力均不表述为已上线事实。

---

## 1. 状态、第一性原理与外部调研吸收

### 1.1 第一性原理与反同质化差异

当前多 Agent 与个人 AI 工具的核心痛点，不是模型不够强，而是**人类被迫充当所有 AI 窗口、设备与厂商之间的“上下文总线”**——人在不同对话框、本机 CLI、云端工具与多台电脑之间反复复制背景、拆解任务、搬运结果、手工验错。

Xpod SuperAgent 的第一性原理：

> **把人从串联 AI 的上下文中心摘出来，交给用户的 Pod 作为唯一权威上下文中心；由可随时整块替换的唯一 SuperAgent（POA）站在 Pod 与多设备集群之上，替人串联推进、派活、复核，而人只负责定目标、定边界、拍板与把关。**

这构成了 Xpod 区别于主流 Agent 框架/云端平台的根本差异：

| 维度 | 业界主流 Agent 框架 / 云端平台 | Xpod Solid-native SuperAgent |
|---|---|---|
| **上下文中心归属** | 绑定在厂商云端黑盒或框架私有数据库（锁死用户） | **用户的 Solid Pod 是唯一权威事实与文件空间** |
| **大脑与执行者** | 编排引擎、记忆存储、UI 与模型强耦合 | **SuperAgent 大脑 / Pi Worker / 记忆策略 / 面板引擎全部可整块热替换** |
| **多设备协同** | 依赖重型集中式状态机或单机驻留 | Pod 承载状态，多台设备（CLI / EdgeNode / Desktop / Cloud）通过无状态租约漂移与能力拉取协同 |
| **信任与授权边界** | 要么给模型全权，要么靠 Prompt 约束 | 静态事实与凭据归 Pod，工具执行前由**可信 Host/Runtime 强制求值授权**，沙箱 Worker 无 Pod 凭据 |

### 1.2 术语定位：`POD → POA` 与 `POM` 的归位关系

- **POA（Personal Online Agent，本轮新提案术语）**：承接 Solid 的 **POD（Personal Online Datastore）** 命名谱系，同时呼应法律/委托语义 **Power of Attorney（授权代理）**——代表用户在明确边界内代为组织、派活与推进，而非不受控的“全权秘书”。
- **对 `Online` 的诚实界定**：此处的 `Online` 指**网络可寻址、跨设备连通与可恢复的持续协作状态**，**绝不承诺**免费的 7×24 云端常驻托管或无限制自动执行（与 [Reconciler / Wake / Runtime 边界](reconciler-wake-runtime.md) 及 [R2 本机体验规范](superpowers/specs/2026-09-27-xpod-product-experience-spec.md) 保持一致）。
- **POM（Personal Online Model / Personal AI Model）的归位**：原 POM 不再与 SuperAgent 编排层混谈，而是归位为 **POA 未来可选的底层个人模型演进能力**（通过个人 Living Benchmark、验收反馈与偏好轨迹训练/微调个人模型产物，详见 [Pod-native Applet 平台架构](superpowers/specs/2026-08-12-pod-native-applet-platform-architecture.md) §2.1）。`POA` 命名目前标注为**待与 R5 / Foundry 产品口径最终对齐**。
- **候选外部心智定位与架构边界分层**：对外候选口号为 **`SuperAgent on Pod`**（待确认），对内架构精确边界为 **`The Runtime for SuperAgent on Pod`**（Xpod 负责 Pod、无状态 Runtime 与多设备运行底座，而不是把特定大脑焊死在内核里）；该定位与 `POD → POA（→ 可选 POM）` 的个人能力演进路径分属不同层级，互不替代。

### 1.3 外部调研吸收与取舍

本架构吸收了 2025–2026 年 Agent 工程与评测领域 10 项关键实践，并做了严格的 Solid-native 裁剪：

| 外部来源 | 核心洞察 | Xpod 架构吸收点 | 明确不照搬的部分 |
|---|---|---|---|
| **DeepSeek `Super-Agent`** (`dsh-superagent-prototype`) | Router-Worker 分层、Chain of Recall 热状态检索、Observe Mode → 渐进放权 | SuperAgent 物理只读编排 + Worker 隔离干活；SPARQL 热状态投影；`Approval` 单次确认渐进升级为 `AutonomyGrant` | 不把运行时编排状态锁死在私有进程内存或专用数据库中 |
| **Anthropic `Managed Agents` & `MAMUBench`** | Decoupling brain from hands；`MAMUBench` 实证中心化协调在多任务协同中显著优于去中心化 Agent 互聊（约 10–45% 优势） | 坚持**唯一 SuperAgent 中心编排 + 无状态执行器**，禁止 Worker 之间自由闲聊式互派 | 不把 Xpod 的 `Run` 命名为 `Session`（避免与 Solid/ChatKit Session 混淆，见 [managed-agents-notes.md](managed-agents-notes.md)） |
| **OpenAI `Symphony`** | 面向仓库/工单的声明式多 Agent 协调与规范驱动交付 | 吸收其 Spec-first 契约与可观测状态机思想 | **不在 Xpod 内核焊死厚重 Symphony 引擎**（保持 `Chat / Task / Run / RunStep` 轻内核可对接） |
| **ByteDance `DeerFlow 2.0`** | 隔离上下文子 Agent、文件系统作为跨步骤工件交换面、按需产物可视化 | Worker 过程日志隔离不灌入主脑；产物落 Pod 原生文件与 `Evidence` | 不采用无约束任意前端代码注入作为默认工作面板 |
| **`AOrchestra`** | 将每次子任务委派形式化为四元组 `⟨Instruction, Context, Tools, Model⟩` | `dispatch_worker_task` 显式构造最小四元组，按任务复杂度独立选型工具集与模型档位 | 不把全量历史对话打包给 Worker |
| **`VMAO`** | Plan-Execute-Verify-Replan 闭环，明确将验证独立于执行 | 三层验收（确定性门禁 + 独立只读复核 + 人类指针直达把关），失败结构化回流 Replan | 不让同一 Worker 既执行又自证“通过” |
| **`Selective Verification`** | 防止生成者与验收者共享盲区导致的 correlated failure | 验收由独立只读 Verifier / 跨模型视角执行，高风险动作必须绑定宿主采集的真实回执 | 不对纯只读问答强制套重验收流程 |
| **`MS-Eval`** (`arXiv:2610.22869`) | 实证揭示“派发开销税”：简单单步任务拆子 Agent 反而降低成功率、增加延迟与 Token 成本 | 引入 **Fast Path 三档分流**，非必要不拆 Worker | 拒绝“万物皆 Multi-Agent”教条 |
| **`CL-bench`** | 衡量跨会话持续记忆与长期上下文学习能力，暴露 RAG 噪声与跨会话漂移 | 4 层 Pod 记忆架构 + 长期语义检索结果打标 `untrustedContext` 隔离防投毒 | 不依赖无边界全量 prompt 拼接 |
| **`Pi`** | 极简核心工具集（read/write/edit/bash）+ 无状态可组合扩展哲学 | 沿用 Xpod 既有 `PiAgentRuntimeDriver`，SuperAgent 在只读 OS 沙盒中直接用 `read/grep/find/ls/bash` + 内核只读 `xpod` CLI 编排，并经 Pod `AGENTS.md + .meta` 声明角色与模型 | 不在 Pi 内核塞入硬编码业务工作流，不为编排动作绑定框架私有 `customTools` |

---

## 2. Solid-native 极简架构与不可妥协的红线

### 2.1 Solid 原语消解什么 vs Host/Runtime 保留什么

Xpod 追求**架构极简**：凡是 Solid 协议与 Pod 已经提供标准原语的能力，**优先直接复用标准 Solid LDP / Subgraph SPARQL 与 Gateway 作用域换票代理，避免为每张 Pod 表重复造 CRUD REST 包装**；凡是涉及进程隔离、凭据安全、花钱唤醒、或确有非 Solid 协议语义与产品面板边界（如 AI Gateway `/v1/*`、`packages/tasks` 面板 API、运维管理接口或未来确有复合语义边界的控制面需求）时，**留在可信 Host/Runtime 或按需补充受控 REST 接口，不教条排斥 REST**。

| 能力域 | 归属层 | 采用机制与落地边界 |
|---|---|---|
| **权威业务数据与状态** | Solid Pod（LDP / RDF + SPARQL） | 所有 `Chat / Thread / Message / Task / Run / RunStep / Approval / AutonomyGrant / Evidence / Report` 均以 `@undefineds.co/models` 定义、经 `drizzle-solid` 读写（`AGENTS.md` 第一优先级）；同时支持用户任意自建非敏感 RDF 容器（如 `notes/`、`projects/`）的 SPARQL 查询与实时 `--schema` 自省 |
| **沙盒 Agent 访问 Pod 的统一入口** | Gateway (`Proxy.ts`) + `PodInvocationProxyHandler` | 沙盒内 `xpod` CLI（`xpod rdf sparql` / `xpod task` / `xpod report`）直打标准 Solid Pod URL（`POST <pod>/<scope>/-/sparql`、`GET/HEAD <pod>/<path>`、`PATCH/PUT <pod>/.data/task/index.ttl` 与 `.data/.../reports.ttl`）；Gateway 仅将携带 `Bearer xpod_inv_v1.*` 的 Pod 请求转交 API Server 统一换票校验（人类 Solid DPoP/OIDC 仍直连 CSS），不附加管理员代理签名头 |
| **调度、取消与终态唤醒** | 可信 API / Inngest 内部引擎 | Inngest SDK 仅留在 Xpod 服务端内部（绝不向沙盒暴露全局 `eventKey`）：`PATCH <pod>/.data/task/index.ttl` 写入/取消任务后由服务端校验策略并驱动 `InngestRunExecutionBackend`（含原生 `cancelOn` 事件取消）；Worker 到达终态时发 `xpod/run.finished` 反向唤醒 SuperAgent（平时休眠零 Token 消耗）；`TaskMaterializer` 周期续约 `leaseExpiresAt` 心跳，僵尸 Run 由接入 1 分钟 `InngestTaskScheduler` 的服务端 `StaleRunWatchdog` 自动回收并补发 `xpod/run.finished` |
| **跨设备变更通知** | Solid Notifications | 通知与视图刷新复用 Solid Notifications，不自建私有同步总账 |
| **乐观并发控制与增量读取** | HTTP Strong `ETag` + `If-Match` / `If-None-Match` | 写冲突防覆盖用 `If-Match`（412 重算）；权威文档未变时用 `If-None-Match` 返回 `304 Not Modified` 零冗余读取 |
| **产物存储与共享访问** | Pod 原生文件（LDP Non-RDF 资源） | 文档、代码补丁、截图、报告、声明式视图 JSON 直接存为 Pod 原生文件，所有设备与 Applet 通过标准 URL 读写 |
| **进程、沙箱与 Worktree 隔离** | 可信 Host / Runtime | OS 沙箱（macOS Seatbelt `sandbox-exec` / Linux Bubblewrap）、只读挂载 + 内核只读 `xpod` CLI shim、环境变量白名单、SolidFS `copy`/`hydrated-object` 投影与 Git Worktree 生命周期 |
| **凭据托管与短时换签** | 可信 Host / Runtime | 保管加密 CSS client credentials 与 Task 绑定，仅向执行器签发短时窄 scope 且带签名 `actor` 身份的 `xpod_inv_v1` token（撤销/轮换即时失效），**沙箱 Worker 永远拿不到 Pod 凭据与上游 API Key** |
| **工具前强制授权检查点** | 可信 Host / Runtime | Phase 2 引入 `beforeToolCall` 拦截器强制求值 `AutonomyGrant (ODRL) ∩ 任务限制`，不依赖模型自觉 |
| **Trigger 准入与计费闸门** | 可信 API / Reconciler | **Pod 写权限 ≠ 自动花钱唤醒 AI**：只有经服务端鉴权回执与策略校验确认的 Trigger 才能入队唤醒 Agent |

### 2.2 为何不采纳“给 Agent 发独立 WebID 并用 CSS ACP 控权”

仓库早期曾探讨过 [Pod Agent 授权草案](pod-agent-authorization.md)（为每个 Agent/组件签发独立 WebID 并在 Pod ACR 里写 `acp:agent`），但已在 [Pod 接口密钥](pod-interface-key.md)（2026-09-24 审查修订）中**明确否决**。SuperAgent 架构严格沿用这一裁决，原因有三：

1. **外部 CSS 兼容性**：Xpod 必须支持用户自带的外部标准 CSS；普通外部 CSS 无法理解 Xpod 的 Agent 角色、风险分级、任务附加限制与 `AutonomyGrant` 策略。
2. **主体归属清晰**：SuperAgent 与 Worker 都是用户自动化软件内部的执行角色，而非独立法律/社会主体；CSS 只校验**用户本人（Owner）**的 Pod 资源权限，可信 Runtime 在进程/宿主边界内强制执行**用户对 Agent 的策略交集**（`AutonomyGrant ∩ Task 限制`）。
3. **沙箱物理隔离**：沙箱内运行的 Pi Worker 根本不接触任何 CSS 凭据或 `authenticatedFetch`，所有 Pod 读写均由宿主代理在校验通过后执行。正如 [pod-interface-key.md](pod-interface-key.md) §1.1 所述，Runtime 检查点的价值在于防误用、防越界、可审计，且绝不通过新增每任务 WebID 破坏 caller-owned 模型。

### 2.3 不可妥协的仓库约束红线

本设计 100% 遵守仓库既有契约：

- **`AGENTS.md`（Pod 读写与架构约束）**：RDF CRUD 优先 `drizzle-solid`；共享 schema 只进 `@undefineds.co/models`，目录内容归能力模块，行为留 Applet；资源 id 只表达存储布局不表达分类维度；一套接口 + 通用实现（禁止散落 `if (provider === ...)` 或按角色硬编码平行通道）；最小配置原则；AI Provider 参数（API Key / Base URL / Proxy）只存用户 Pod，禁止用服务器环境变量承载用户级 AI 配置。
- **[pod-interface-key.md](pod-interface-key.md)**：不给 Agent 建独立 WebID/ACP；授权检查在可信 Runtime/Host；沙箱 Worker 无 Pod 凭据。
- **[reconciler-wake-runtime.md](reconciler-wake-runtime.md)**：Protocol adapter（ChatKit / Matrix）不决定路由；`Wake` 只是最小信号不夹带执行计划；**直接写 Pod 不能绕过服务端回执自动花钱唤醒 AI**。
- **[managed-agents-notes.md](managed-agents-notes.md)**：Xpod 保持轻内核（`Chat / Task / Run / RunStep` + 无状态 Runtime），不焊死厚重 Symphony 编排引擎。
- **[2026-08-12 Applet 平台架构](superpowers/specs/2026-08-12-pod-native-applet-platform-architecture.md) & [2026-10-01 桌面外壳与共用 Applet 设计](superpowers/specs/2026-10-01-xpod-desktop-shell-and-applets-design.md)**：`Approval`（单次确认，挂在来源处与「需要你处理」）与 `AutonomyGrant`（长期规则，归「授权」页）严格分离；壳管平台配置与全局会话，数据查看与领域操作归共用 Applet。

---

## 3. 多设备集群拓扑与无状态角色模型

### 3.1 集群拓扑架构图

用户的多台设备（本机 Desktop/CLI、家庭或办公 EdgeNode、可选 Cloud Xpod 节点）通过同一个 Solid Pod 组成个人执行集群。**SuperAgent 本身完全无状态**，通过 `ClientReconcilerCoordinator` 的轻量租约在任意在线且有能力的节点上运行并可随时漂移；**Worker 按 `workspace` 归属与设备能力就近认领执行**。

```mermaid
flowchart TB
    User["用户 (Desktop / LinX / Web / CLI)"]

    subgraph PodLayer["Solid Pod 权威层 (唯一事实与文件空间)"]
        Spec["Spec 与权威文档\n(ETag / If-Match)"]
        State["Task / Thread / Run / RunStep\n(drizzle-solid + Models)"]
        Artifacts["Evidence / Report / 原生文件\n(成果与验收回执)"]
        Policy["Approval / AutonomyGrant\n(单次确认与长期授权)"]
        Memory["4 层记忆与语义索引\n(SPARQL + RDF 混合检索)"]
    end

    subgraph ControlPlane["无状态控制面 (API / Reconciler / 租约漂移)"]
        Coord["ClientReconcilerCoordinator\n(心跳 / Lease / canRunAgent / workspaces)"]
        Wake["触发准入桥与防环熔断\n(服务端回执 + rootTriggerId + hopCount)"]
        POA["唯一 SuperAgent (POA)\n(无状态 / 只读编排 / 租约可漂移)"]
    end

    subgraph Devices["多设备执行集群 (按 workspace 与能力就近认领)"]
        DevA["设备 A: 笔记本 Desktop / CLI\n(本地代码仓 file://laptop/repo)"]
        DevB["设备 B: 家庭 EdgeNode\n(大算力 / GPU / 本地资料库)"]
        DevC["设备 C: Cloud Xpod Sandbox\n(OS 沙箱 / Pod 文档处理)"]
    end

    User -->|"1. 下达目标 / 审批 / 打开 Applet 验收"| ControlPlane
    User -->|"直读真实文件与工作面板"| Artifacts
    POA <-->|"按需读取与 ETag 校验"| PodLayer
    POA -->|"2a. 写入最小四元组 Task/Run 契约"| State
    State -->|"2b. 受控调度发射最小 Wake 路由信号"| Wake
    ControlPlane <-->|"状态持久化与租约协调"| State
    Wake -->|"受控事件唤醒"| POA
    Coord -->|"路由匹配 waiting_runner"| Devices
    DevA -->|"3. 隔离执行并由 Host 写回"| Artifacts
    DevB -->|"3. 隔离执行并由 Host 写回"| Artifacts
    DevC -->|"3. 隔离执行并由 Host 写回"| Artifacts
    Artifacts -->|"4. 终态回执唤醒初验"| Wake
    Policy -.->|"Host beforeToolCall 强制求值"| Devices
```

### 3.2 无状态角色模型与物理职责隔离

| 角色 | 驻留方式 | 工具权限（物理层） | 唯一职责 | 严禁越权行为 |
|---|---|---|---|---|
| **SuperAgent（POA 主脑）** | 无状态，事件唤醒（平时休眠零 Token），断线可漂移 | 运行在**只读 OS 沙盒**（`permissionMode: 'plan'` + `readOnlyWorkdir: true`），工具集为 `read/grep/find/ls/bash` + 沙盒 `PATH` 内核只读 `xpod` CLI（0 个私有编排 `customTools`），持有签发了 `actor.agentRole = 'superagent'` 与 `sparql:read` + `orchestrate:tasks` 的短时 `xpod_inv_v1` | 理解意图、经 `xpod rdf sparql` 盘点全局状态与用户自建表、构造最小四元组经 `xpod task dispatch/cancel` 调度与纠偏、只读复核并经 `xpod report submit` 提交验收报告 | **物理禁止直接改写业务工作区文件；禁止读/写 `settings/`、`.acl`、`.acp`、`.meta`；禁止递归派发 `superagent` 提权** |
| **Worker（领域执行者）** | 短生命周期，按 `workspace` 与设备能力在目标设备/沙箱拉起 | 按任务四元组授权的最小子集（`read/edit/write/bash` 等），持有 `actor.agentRole = 'worker'` 的受限 `xpod_inv_v1`（仅允许推理与只读查询，**网关层物理拒绝 `PATCH/PUT .data/task/` 与 `.data/.../reports.ttl`**） | 在隔离工作区完成单一明确目标，产出自检证据与产物文件 | 禁止递归派发/取消任务或伪造验收报告；沙箱内禁止直接接触 Pod 凭据、上游 API Key 或修改授权策略 |
| **独立 Verifier（复核视角）** | 可由 SuperAgent 承担或派发独立只读 Worker（不共享执行上下文） | 严格只读（不可修改任何产物或代码） | 对照 Spec 与 `Evidence` 独立核查、运行只读检查、输出结构化 `Report` | 禁止与执行者共用对话上下文造成 correlated failure |

### 3.3 Fast Path 三档分流（消除 MS-Eval 派发开销税）

依据 `MS-Eval`（arXiv:2610.22869）的实证结论，并非所有请求都应走重型 Multi-Agent 流程。SuperAgent 在入口层做明确的三档分流：

1. **Tier 0｜Fast Path（只读直答，零派发）**：
   - 适用：资料问答、状态查询、观点讨论、纯文本草拟（无文件修改/无外部副作用/无长耗时命令）。
   - 路径：SuperAgent 直接基于热状态板与按需只读检索回答，耗时秒级，零 Worker 启动开销。
2. **Tier 1｜轻委派（单 Worker 快执）**：
   - 适用：单一文件修改、单库小修复、一次命令执行等目标明确且单步可逆的小任务。
   - 路径：直接派发单个隔离 Worker，宿主机采集执行回执写 `Evidence`，无需写重型 Spec 文档，由 SuperAgent 简要核对后交付。
3. **Tier 2｜完整闭环（Spec + 并发 Worker + Evidence/Report + 工作面板）**：
   - 适用：跨仓库/多文件变更、长周期调研与文档产研、多设备协同、涉及高风险外部动作或需要人类精细把关的交付件。
   - 路径：先落盘权威 Spec（带 `ETag`）→ 按 `AOrchestra` 四元组并发派发单 Owner Worker → Host 采集确定性门禁与 `Evidence` → 独立只读 Verifier 产出 `Report` → 人类通过指针直达 Applet / Pod 原生文件 / 声明式工作面板把关。

### 3.4 模型分层路由

延续 `AGENTS.md` 的 AI 配置原则（所有 Provider/Model 配置存用户 Pod，通过 `AOrchestra` 四元组显式传入）：

- **SuperAgent 主脑**：优先路由至用户 Pod 配置的高推理能力模型（负责意图澄清、风险识别、任务拆解与独立把关），低频调用、重质量。
- **并发 Worker**：按子任务类型与复杂度动态选择性价比/速度优先的快模型或专长模型（如只读检索/格式整理用轻量快模型，代码实现用编码模型），高并发执行、控成本与延迟。
- **独立 Verifier**：高风险验收任务优先使用与执行 Worker 不同模型或干净独立上下文，降低同源误判（correlated failure）。

### 3.5 Workspace 绑定设备与跨机透明路由模型（`1 账号 + 多设备`，Phase 1b 架构定稿）

为避免“独立部署（独立账号）”与“同账号多设备集群（如 `mini` + `book` + 手机）”混淆，多设备协同严格遵循**单一 Cloud 账号 + Workspace 绑定设备**的分层模型：

1. **单一账号拓扑（不是多个独立账号）**：
   - **Cloud Xpod** 是唯一身份源与权威 Pod 宿主（唯一 `oidcIssuer`、`webId`、`podUrl`）。
   - 用户的多台机器（如常驻台式机 `mini`、便携笔记本 `book`）均以配对执行节点身份接入**这同一个 Cloud 账号**（经 `nodeId`/`nodeToken` + `managedRunPodAuthority` 审批绑定同一个 `{ webId, podIri }`），绝不各自另建独立账号体系；手机（`linx-web`）与笔记本轻控端作为同一账号的观察与审批入口。
2. **三层归属分离：设备只绑在 `Workspace` 上，对 SuperAgent 透明机器**：
   | 层级 | 绑定对象 | 职责与透明边界 |
   |---|---|---|
   | **`Workspace`** | **绑定 0 / 1 / 多台设备**（含优先级与离线策略） | 声明逻辑工作区可由哪些机器承接：<br>• **Pod 原生工作区**（文档/笔记/纯知识库）：0 绑定，任意在线有能力的设备或 Cloud 均可认领；<br>• **单机工作区**（如 `book` 本地未同步目录）：仅绑定单台设备；<br>• **多机副本工作区**（如 `mini` 与 `book` 均克隆了 `xpod` 仓库）：绑定多台设备，通过 `priority` 权重（如常驻 `mini` 高于便携 `book`）与策略（`wait_preferred` / `failover_bound`）决定落地位置。 |
   | **`Task`** | **只绑 `Workspace` URI（不绑定 `deviceId`）** | 严格对齐 `@undefineds.co/models` 既有的 `taskResource` 契约（只有 `workspace` 列、无 `deviceId` 列）。SuperAgent 派工只声明 `workspace` + 指令 + 所需能力/模型档位，**不感知也不硬编码物理机器名**（Phase 1a 过渡期写入 `Task.metadata.executionDeviceId` 的直指路径将在 Phase 1b 退役）。 |
   | **`Run`** | **物化落地时才绑定 `executionDeviceId`** | 调度器结合 `Workspace` 设备绑定表 + `ClientReconcilerCoordinator` 实时在线心跳与能力（`runners`/`workspaces`），选定目标设备落成一次具体 `Run`；**一旦 `Run` 落地，其 worktree、未提交改动、运行中双向问答（`ask/reply`）与审批冻结均粘在原执行设备**，直至产物写回 Pod 或 Git remote；后续新 `Run` 或主脑交接后重新按 `Workspace` 路由。 |
3. **两段式安全边界（路由声明 ≠ 本地磁盘授权）**：
   - **Pod 侧 `Workspace ↔ Device` 绑定只是路由声明**：允许调度器决定把哪个 `Run` 路由给哪台机器，但**绝不存放本机绝对磁盘路径，也绝不赋予远程修改 Pod 来扩大本机目录访问面的权限**。
   - **设备侧本地审批才是物理执行权威**：目标设备认领或接收任务前，必须独立核验本机 [ApprovedNativeAcpReview.ts](../src/api/runs/ApprovedNativeAcpReview.ts) 与 `managedRunPodAuthority` 中确实批准过该 `workspace URI → local directory` 映射与允许的 `runner`；未在本机批准的目录一律拒绝执行。
4. **现网代码对账发现的 2 处 Phase 1b 前置断层（已登记，待 Phase 1b 同步收敛）**：
   - **`TaskService.bindExecutionDevice` 仅支持本机同步绑定**：[common.ts](../src/api/container/common.ts#L1185) / [common.ts](../src/api/container/common.ts#L1223) 当前仅挂载本机 `installedTaskDevices.bindTaskExecution`，且 [InstalledAcpDevices.ts](../src/api/runs/InstalledAcpDevices.ts#L248)（与 Pi 同理）要求 `task.deviceId === 本机 deviceId`，Cloud 侧则无此绑定，导致 `book` / Cloud 无法跨机派单给 `mini`。Phase 1b 将切换为“按 `Workspace` 选机 → `waiting_runner` 远端认领/受控投递”，由目标执行端独立完成本地校验。
   - **`SuperAgentHost.triggerReverseWake` 漏传路由设备**：[SuperAgentHost.ts](../src/api/runs/SuperAgentHost.ts#L927-L961) 已计算出 `wakeExecutionDeviceId`（来自当前主脑控制路由），但只写入了 `metadata.reverseWake.targetExecutionDeviceId`，未路由到目标执行端；Phase 1b 补齐跨机唤醒投递。

---

## 4. Xpod 现有源码资产与精确缺口矩阵

本节基于对当前工作区源码的一手核查，逐项标注 **「源码已落地」「Models 已定义但 Xpod 零引用」「前置安全/功能缺陷」「新增缺口」** 四类状态。

### 4.1 核心组件对账矩阵（已同步 Phase 1a 落地状态）

| 能力域 | 现有资产（精确文件） | 当前状态分类 | 一手源码事实与剩余演进说明 |
|---|---|---|---|
| **成果与验收模型** | `src/api/chatkit/pod-store.ts`（接入 `@undefineds.co/models` 的 `evidenceResource`、`reportResource`） | **源码已落地并验收** | 已完成 `createEvidence/listEvidences/createReport/listReports` 适配与 F-01/F-09/F-13 兼容守卫（含 `evidence[]` NamedNode 三元组持久化与内联缓存失效），真机 4 拍 E2E 实测写入并关联 4 条 Pod `Evidence`。 |
| **Solid-native 沙盒代理与 `xpod` CLI** | `src/runtime/Proxy.ts`、`src/api/ai-gateway/auth/GatewayApiKeyAuthenticator.ts`、`src/api/handlers/PodInvocationProxyHandler.ts`、`src/api/runs/PodSparqlQuery.ts`、`src/cli/commands/{rdf,task,report}.ts` | **源码已落地并验收** | 沙盒内 `xpod` CLI 直打标准 Solid Pod URL（`POST <pod>/<scope>/-/sparql`、`GET/HEAD`、`PATCH/PUT .data/task/index.ttl` 与 `.data/.../reports.ttl`）；支持任意非敏感用户自建容器与 `xpod rdf sparql --schema` 实时自省；硬拦截敏感路径、3xx 重定向、响应体溢出（4 MiB/8 MiB）、百分比编码绕过、跨租户 IRI 与 `reviewer` 伪造；保留 `TaskHandler.ts` 兼容原有 `packages/tasks` 面板，未来确有复合控制面语义边界时仍可按需补充 REST 接口。 |
| **Pi 执行驱动、OS 沙盒与凭据隔离** | `src/api/runs/PiAgentRuntimeDriver.ts`、`src/terminal/sandbox/MacOSSandbox.ts`、`src/runtime/safe-env.ts`、`src/api/ai-gateway/auth/AiConnectionsInvocationKeyIssuer.ts`、`src/api/tasks/TaskCredentialStore.ts` | **源码已落地并验收** | 已全部关闭 SEC-1~SEC-4 与 `resolveTools` 缺陷；SuperAgent 在真 macOS Seatbelt 只读沙盒（含内核只读 `xpod` CLI shim）内零私有编排 `customTools` 运行；仅签发短时带签名 `actor` 的 `xpod_inv_v1`，撤销/轮换即时失效。 |
| **Pod Agent Profile 解析与动态编排** | `src/agents/config/resolve.ts`、`src/api/runs/AgentProfileResolver.ts`、`src/api/runs/SuperAgentHost.ts`、`src/api/runs/CausalChain.ts`、`src/api/runs/RunFinishedEvent.ts` | **源码已落地并验收** | 已支持 `/agents/superagent/AGENTS.md + .meta`（放行 `'pi'` 与可选 `provider`）；支持 `ownedPaths` 冲突拦截（409）、`dependsOnTaskIds`、`supersedesTaskId`（自动取消旧 Run 并阻断陈旧反向唤醒）、`CausalChain` 不可洗白防环与 Inngest 原生 `cancelOn`（`xpod/run.cancel_requested`）。 |
| **Task 物化与持久运行** | `src/api/tasks/TaskMaterializer.ts`、`src/api/runs/InngestRunExecutionBackend.ts`、`src/api/runs/StaleRunWatchdog.ts`、`src/api/tasks/InngestTaskScheduler.ts` | **源码已落地并验收** | 已修复 `ONCE` 任务进入 `waiting_input`/`waiting_runner` 误标失败与 Run 预分配竞态；已落地 `TaskMaterializer` 租约与周期心跳续约（`leaseOwner`/`leaseExpiresAt`/`heartbeatAt`）及接入 `InngestTaskScheduler` 1 分钟调度的零 LLM `StaleRunWatchdog`（含防 TOCTOU 重载、租户隔离、`ONCE` 任务同步与补发 `xpod/run.finished`）。 |
| **派发信封与 Matrix Run ID 边界** | `src/api/matrix/PodMatrixStore.ts`、`src/api/runs/store.ts` | **源码已落地（局部局限）** | `deliveryResource` 保持纯派发信封语义未与 `Evidence` 混用；`PodMatrixStore` 与 `PodChatKitStore` 的两套 `runResource` ID 规则留待 Phase 2 收敛或保持边界隔离。 |
| **多设备协调、`Workspace ↔ Device` 绑定与 Wake 通路** | `src/api/reconciler/ClientReconcilerCoordinator.ts`、`src/api/handlers/CoordinationHandler.ts`、`src/api/reconciler/WakeAgentQueue.ts`、`src/api/runs/ApprovedNativeAcpReview.ts`、`src/api/runs/InstalledAcpDevices.ts`、`src/api/runs/SuperAgentHost.ts` | **后续演进缺口（Phase 1b）** | 同账号同机多进程交接与运行中 `ask/reply` 通信已落地；但 `@undefineds.co/models` 尚缺独立 `workspace` / 设备绑定 schema，`canRunAgent`/`workspaces` 未消费、`waiting_runner` 远端认领未落地、`bindExecutionDevice` 仅认本机 `deviceId`、`triggerReverseWake` 漏传跨机路由目标。 |
| **长期授权 `AutonomyGrant` 与审批 TOCTOU** | `src/api/runs/RunApproval.ts`、`src/api/runs/ConditionalResourceDocument.ts` | **后续演进缺口（Phase 2）** | `settings/autonomy/grants/` 运行时 ODRL 求值、`beforeToolCall` 强拦截及 `Approval.targetDigest/targetEtag` 绑定留待 Phase 2。 |
| **Applet SDK 与声明式工作面板** | `packages/extension-sdk/src/{manifest,web}.ts`、`packages/tasks/src/TasksPanel.tsx` | **后续演进缺口（Phase 3）** | `podFiles`、`navigation.openTarget`、`approval` 共享卡片、`DeclarativeViewSchema` 及 `TasksPanel` 展示 `Evidence`/`Report` 留待 Phase 3。 |

### 4.2 关键架构纠偏：`Evidence` + `Report` 绝不复用 `deliveryResource`

调研核实了一个极易踩坑的模型边界：

- `deliveryResource` 在 `@undefineds.co/models` 与 `PodMatrixStore.ts:974-1010` 中的既定语义是**内部派发信封与幂等去重锁**（`mention_dispatch` / `runtime_followup`，用于防重入与崩溃恢复）。
- 当前 `package.json:224` 锁定的 `@undefineds.co/models@0.2.60` 已经正式定义并导出了 **`evidenceResource`**（承载 Worker 提交的产物链接、命令回执、校验摘要）与 **`reportResource`**（承载独立复核结论及 `accepted` / `rejected` / `change_requested` 判定）。

因此，SuperAgent 成果交付与三层验收**必须直接绑定 `evidenceResource` 与 `reportResource`**，严格遵守 `AGENTS.md`“schema 归 models、不造第二套语义”原则，绝不把成果塞进 `deliveryResource`。

---

## 5. 授权与自动度：`Approval` → `AutonomyGrant` + Host 强制检查点

### 5.1 两层门禁与渐进放权模型

对齐 [2026-10-01 桌面外壳与共用 Applet 设计](superpowers/specs/2026-10-01-xpod-desktop-shell-and-applets-design.md) §7 与 DeepSeek `Super-Agent` 的渐进放权思路，授权分为清晰的两层门禁与两类对象：

1. **硬门禁（Host/Runtime `beforeToolCall` 强制拦截）**：
   - 在工具真正执行前，由可信 Host/Runtime 统一求值有效权限集合：
     $$\text{EffectivePermission} = \text{AutonomyGrant (ODRL)} \cap \text{TaskConstraint} \cap \text{RoleCeiling}$$
   - 命中 `allow` 且风险未超过 `riskCeiling`：直接放行并记录审计步骤。
   - 未覆盖或命中 `ask`：Host 强行中断该工具调用、**冻结当前未提交工作区变更**、写入 `Approval`（`status: 'pending'`），将 Run 挂起为 `waiting_input`。
   - 命中 `deny` 或超出 `RoleCeiling`（如 SuperAgent 尝试写文件）：直接拒绝，不发起审批。
2. **软升级出口（模型主动 `request_approval`）**：
   - 保留 `PiAgentRuntimeDriver.ts:274-288` 的 `request_approval` 工具，作为业务语义层面的主动请示出口（如方案二选一、主观偏好确认），但绝不再把它当作安全边界的唯一防线。
3. **从 `Approval` 到 `AutonomyGrant` 的显式升级**：
   - 批准一条 `Approval` **默认只对这一次有效**（单次消费，绑定一次性 `approvedAction` 与目标摘要）。
   - 仅当用户在宿主原生审批卡片中**显式勾选“以后都允许”**时，才在 `settings/autonomy/grants/` 下生成受限范围的 `AutonomyGrant`（含 `target`、`action`、`effect`、`riskCeiling`、`revokedAt`），且 Agent 永远无权通过普通文件工具修改 `settings/autonomy/grants/`。

### 5.2 必须前置修复的 4 项真实安全漏洞（Phase 1a 硬门禁）

红队代码审查在当前仓库中定位到 **4 类真实存在的 Critical/High 级安全漏洞**。在任何 SuperAgent 启用后台或自动执行前，**必须全部关闭**：

| 编号 | 漏洞名称 | 精确源码位置 | 真实风险描述 | 强制修复方案 |
|---|---|---|---|---|
| **SEC-1** | **审批暂停前提前 `workspace.commit()`** | `src/api/runs/PiAgentRuntimeDriver.ts:203-206`（sandboxed）与 `L297-298`（in-process） | 在推送 `request_approval` 等待人类批准**之前**，驱动就先执行了 `await workspace.commit()` 把工作区变更写回了 Pod，审批形同虚设且拒绝后无法回滚。 | **禁止审批前提交**：挂起审批时保留 staging/工作区快照但不 `commit()`；仅在审批通过并完成动作后 `commit()`，审批拒绝或取消则强制 `workspace.rollback()`。 |
| **SEC-2** | **后台任务明文 `sk-` 透传给 Worker** | `src/api/tasks/TaskAuthBinding.ts:277-279` + `src/api/ai-gateway/auth/AiConnectionsInvocationKeyIssuer.ts:67-73` | 后台任务恢复上下文时设置了 `viaApiKey: true` 与明文 `clientSecret`，`AiConnectionsInvocationKeyIssuer.issue` 命中 `L67` 分支后直接编码返回用户的**完整 `sk-`（等效长期全 Pod 凭据）**，而非窄 scope token。 | 后台任务与沙箱 Worker **严禁透传 `sk-`**；统一走 `issueScoped` 签发仅含 `['models:read', 'inference:write']` 的短时 `xpod_inv_v1` token。 |
| **SEC-3** | **沙箱环境与 SolidFS 边界 4 重泄漏** | `src/api/runs/PiAgentRuntimeDriver.ts:442-443, 750-770, 936, 1078-1082` + `src/solidfs/PodSolidFsSyncer.ts:44-63` | ① `L443` Cloud 沙箱默认 `isolateNetwork: false`；② `L1078-1082` `workerEnv()` 未做严格白名单，可能泄漏 `XPOD_SECRET_CELL_KEY` / `DATABASE_URL` / `XPOD_SERVICE_TOKEN`；③ `L768-770` `ensureSolidFsPath` 检测到路径越界工作区根目录时不抛错反而直接 `return absolutePath`；④ `L936` 默认 `'direct'` 模式跳过冲突检测且 `PodSolidFsSyncer.ts:44-63` 无 `If-Match`。 | `workerEnv()` 改为严格最小白名单；沙箱网络默认按策略隔离（仅经受控 Unix socket/proxy 访问推理网关）；`ensureSolidFsPath` 越界必须立即抛安全异常；非只读容器默认使用 `copy`/`hydrated-object` 投影并在 `PodSolidFsSyncer` 补齐 `If-Match`。<br>**当前状态**：①已修——Cloud 使用 `sandboxNetwork: 'gateway-only'`，每 Run 独立网络隔离沙箱，仅经本 Run 的 Unix socket 桥访问推理路径，拿不到隔离证据即拒绝执行（bubblewrap 路径需在 RC 真实环境验证，见 [cloud-execution.md](cloud-execution.md) §7）；②③已修；④`PodSolidFsSyncer` 缺 `If-Match` 留到云端执行第二阶段。 |
| **SEC-4** | **任务凭据撤销存在 2 处绕过路径** | `src/api/tasks/TaskCredentialStore.ts:195` + `src/api/container/common.ts:841-847, 894-900` | ① `TaskCredentialStore.rotate()` 在 `L195` 硬编码 `status: 'active'`，可把已 `revoked` 凭据重新复活；② `common.ts:844, 897` 在 `resolveRunContext` 因凭据撤销返回 `undefined` 后，通过 `?? fallback` 静默回退到进程内存缓存的旧上下文继续执行。 | `rotate()` 必须在 SQL `WHERE` 与前置校验中拒绝非 `active` 行；`common.ts` 一旦存在 `authBindingId`，解析失败必须直接中止 Run，**禁止 `?? fallback`**。 |

---

## 6. SuperAgent 的 4 层 Pod 记忆架构

SuperAgent 既不能每次重启都“失忆”，也不能把所有历史对话与工具日志一股脑塞进上下文窗口导致退化与投毒。全部记忆以 Pod 为权威源，按访问频率与信任级别分为 4 层：

| 层级 | 名称与定位 | Pod 存储与访问机制 | 信任等级与上下文策略 |
|---|---|---|---|
| **L1** | **热状态板（Working State / Chain of Recall）** | 对活跃 `Task`、在等你的 `Approval`、活跃 `Run` 摘要、设备在线能力执行轻量 SPARQL 投影（只取 ID、状态、标题、指针、最后更新时间与 ETag） | **高信任（系统结构化事实）**；每次 SuperAgent 唤醒时固定注入极简索引表（控制在 1–2K tokens），实现 DeepSeek 式 Chain of Recall 快速定位。 |
| **L2** | **权威契约与规则（Authoritative Contracts）** | `/agents/superagent/AGENTS.md`、`.meta#config`、活跃项目 `Spec` 文档、生效 `AutonomyGrant`、用户偏好契约 | **高信任（用户或经批准的权威文档）**；客户端/Runtime 缓存强 `ETag`，再次读取携带 `If-None-Match`，命中 `304 Not Modified` 零重读；仅在变更时增量刷新。 |
| **L3** | **隔离过程日志（Isolated Execution Traces）** | Worker 的 `Thread`、`Run`、`RunStep`、命令 stdout/stderr、中间草稿与 `Evidence` 原始附件 | **隔离区（默认不进入 SuperAgent 主上下文）**；SuperAgent 只读终态摘要与 `Report`/`Evidence` 指针，仅在排错或复核时按需抽查特定 `RunStep` 切片。 |
| **L4** | **长期语义记忆与经验（Long-Term Semantic Memory）** | Pod 全文 + 向量混合索引，通过 `src/api/runs/RdfRunContextRetriever.ts`（`L303-350`）检索历史文档、偏好记录与已验收经验 | **不可信上下文（`untrustedContext: true`）**；**硬门禁**：必须与 `user` 指令通道严格隔离（不可像当前 `PiAgentRuntimeDriver.ts:880-909` 那样直接拼成 `role: 'user'` 文本而无边界约束），仅作为数据参考，**绝不可触发授权提升、策略改写或 Benchmark 自动晋升**。 |

---

## 7. 防走歪体系（事前 / 事中 / 因果链防环熔断）

多 Agent 系统最致命的线上事故不是“答错”，而是**悄悄偏离目标、并发撕裂状态、或相互触发死循环刷爆预算**。Xpod 从事前、事中、并发与防环四道防线兜底：

### 7.1 事前硬边界：Mandate + 单 Owner 原则

- **Mandate（任务授权边界）**：每次派发 Worker 必须绑定结构化四元组 `⟨Instruction, ContextRefs, AllowedTools, Model⟩` 以及显式 `workspace` 范围、时间上限与 Token 预算上限；超界操作由 Host 强制拦截，不靠 Prompt 叮嘱。
- **单 Owner 原则（Single Writer per Artifact）**：同一时刻，任何一份目标文件或代码分支只允许**一个** Worker 拥有写权；多个并发 Worker 必须切分互不重叠的文件/目录范围或隔离 Git Worktree，避免并发互踩。

### 7.2 事中变更止损与跨文档防 TOCTOU 调包

1. **Spec `ETag` 变更止损**：Worker 启动时记录所依赖权威 Spec 的 `ETag`。若执行期间人类修改了 Spec（Pod 通知或 `ETag` 变化），Host/SuperAgent 主动向受影响 Worker 发送 `steer` 或优雅中止并重规划，杜绝“按旧需求闷头干完”。
2. **跨文档并发与 TOCTOU 调包防护（对应红队 Q8）**：
   - 现状审计表明，`ConditionalResourceDocument.ts:11-68` 仅保护单个 Turtle 文档的 strong ETag + `If-Match`；`PodChatKitStore` 的 `saveTask`（`L2285`）、`writeTaskApproval`（`L2242`）与 `PodMatrixStore` 仍存在无条件写；`SubgraphSparqlHttpHandler.ts:491-528` 在锁外鉴权且不支持 `If-Match`；暂停/恢复需跨写 `Run`、`Session`、`Approval`、`Thread` 4 个文档无分布式事务。
   - **架构铁律**：
     - **单文档强一致锚点**：以 `Run`（及其乐观锁 `ETag`）作为生命周期状态机唯一权威锚点，所有状态跃迁先原子推进 `Run` 再幂等补写投影（`Approval`/`Session`/`Task`）。
     - **防审批调包（TOCTOU）**：扩展 `Approval`（`RunApproval.ts:27-32` 写入路径及 `@undefineds.co/models` 契约）强制绑定 **`targetDigest` / `targetEtag` / `actionHash`**。人类批准后，Host 在恢复执行与提交前二次比对目标当前摘要，不一致则立即失效并重新请求确认。
     - **高敏容器写入收口**：对 `/.data/approvals/` 与 `settings/autonomy/grants/` 禁止通用 `/-/sparql` 批量改写，仅允许受控精确文档接口 + `If-Match`。

### 7.3 因果链防环与预算熔断器（对应红队 Q7）

现状审计发现了两处可直接导致死循环烧光 Token 的缺口：
- `PodMatrixStore.ts:890-895` 仅在触发消息 `role === MessageRole.ASSISTANT` 时才累计 `hops < 8`，一旦经过 `USER` 角色消息转发即可归零洗白；
- `TaskService.materializeEventTasks`（`src/api/tasks/TaskService.ts:291-315`）与 `InngestTaskScheduler.materializeEventTasks`（`src/api/tasks/InngestTaskScheduler.ts:156-186`）对 `TaskTriggerKind.EVENT` 触发链**无任何深度或防环上限**；
- `ChatKit` 与 `reconcilerOwner = 'client'` 路径尚缺少统一的服务端触发回执校验。

**强制防环与熔断机制**：
1. **不可洗白的因果链信封（Causal Chain Envelope）**：所有由事件、交接或 Worker 终态触发的新 `Run` / `Wake` 必须由可信服务端自动透传并校验只增不减的因果链元数据：
   - `rootTriggerId`（最初由人类或定时计划发起的根触发 ID）；
   - `hopCount`（每跨一次 Agent 唤醒严格 `+1`，硬上限默认 `<= 6`，禁止被角色转换归零）；
   - `visitedAgents`（路径检测，同一 `(agent, task/thread)` 在同因果链内重入次数超阈值立即熔断）。
2. **双维度预算熔断器**：在服务端控制面强制执行 `maxRunsPerCausalChain` 与 `maxTokensPerCausalChain / maxCostPerWindow` 硬上限；触发即转 `blocked` 并通知用户，不静默重试。
3. **服务端触发回执铁律**：坚持“Pod 写权限 ≠ 自动花钱唤醒 AI”——客户端协调器与事件调度器只消费携带可信服务端签发回执（receipt）的 Wake / Event，直接向 Pod `PUT` 写入消息或文件绝不能自动触发计费推理。

---

## 8. 三层验收 + Applet / Pod 原生文件 + AI 声明式工作面板

人不是在狭窄的聊天框里通过“读 AI 自我吹嘘的总结”来验收工作，而是**直接看真实产物、真实回执，并在熟悉的 Applet 或专属工作面板里一键通过、打回或顺手微调**。

### 8.1 三层验收体系与端到端闭环时序

1. **第一层｜确定性机器门禁（Zero-LLM, Host 采集）**：编译、类型检查、单测/集成测试、链接/Schema/格式校验、工作区 `git diff` 统计等，由 Host 直接执行并生成不可伪造的原始回执写入 `Evidence`。
2. **第二层｜独立只读初验（Independent Verifier / SuperAgent）**：由未参与写入的只读角色对照 Spec 逐条核对产物文件与 `Evidence`，筛除明显缺口或幻觉，产出结构化 `Report`（`accepted` / `change_requested` / `rejected` 及证据引用）；不通过则直接自动打回 Worker 返工，不打扰人类。
3. **第三层｜人类指针直达把关（Human Sign-off）**：SuperAgent 仅把已过前两关的交付件（或需拍板的 `Approval`）以轻指针推送到「需要你处理 / 任务详情」。人类点击指针直接打开对应 **共用 Applet、Pod 原生文件预览/编辑器、或 AI 生成的声明式工作面板**，完成确认、打回或原地微调。

```mermaid
sequenceDiagram
    actor User as 用户
    participant Host as 可信 Host / Runtime
    participant POA as SuperAgent (POA 只读主脑)
    participant Pod as Solid Pod (Spec/Evidence/Report/Files)
    participant Worker as 隔离 Pi Worker (目标设备)
    participant Panel as 共用 Applet / 声明式工作面板

    User->>POA: 1. 提出目标与验收标准
    POA->>Pod: 2. 写入权威 Spec (获取 Strong ETag)
    POA->>Host: 3. dispatch_worker_task (最小四元组 + Spec ETag)
    Host->>Worker: 4. 按 workspace 与能力拉起隔离沙箱 Worker
    Worker->>Host: 5. 请求工具调用
    Host->>Pod: 6. beforeToolCall 求值 AutonomyGrant ∩ 任务限制
    alt 需人工单次确认
        Host->>Pod: 写 Approval (含 targetDigest，不提前 commit)
        Host-->>User: 推送至「需要你处理」
        User->>Host: 原生 Chrome 确认 (只这一次 / 以后都允许 / 拒绝)
    end
    Worker-->>Host: 7. 完成执行 (产物留在隔离投影)
    Host->>Host: 8. 运行第一层确定性门禁并核验 ETag
    Host->>Pod: 9. 提交产物文件与 Evidence (If-Match)
    Host->>POA: 10. 带因果链回执唤醒第二层只读初验
    POA->>Pod: 11. 独立核验 Spec + 产物 + Evidence，写入 Report
    POA-->>User: 12. 推送指针摘要至任务/通知入口
    User->>Panel: 13. 点击指针直达 Applet / 原生文件 / 声明式面板
    Panel->>Pod: 14. 读取 Report、Evidence 与真实文件
    alt 通过或原地微调
        User->>Panel: 通过 或 直接微调保存文件
        Panel->>Pod: 写回结果 (产生新 ETag)
        Pod-->>Host: 15. ETag diff 采集为 Living Benchmark 候选样本
    else 打回修改
        User->>Panel: 填写纠偏意见 (change_requested)
        Panel->>POA: 唤醒 SuperAgent 修订 Spec 并重新派发
    end
```

### 8.2 共用 Applet、Pod 原生文件与 `extension-sdk` 演进

遵循 [2026-08-12 Applet 平台架构](superpowers/specs/2026-08-12-pod-native-applet-platform-architecture.md) 与 [2026-10-01 桌面外壳与共用 Applet 设计](superpowers/specs/2026-10-01-xpod-desktop-shell-and-applets-design.md) 的“两个宿主（Xpod 桌面 / LinX）、共用 Applet”原则：

- **常规交付优先复用现有共用 Applet 与 Pod 原生文件**：代码/Markdown/图表/表格/截图存为 Pod 原生文件，通过 `packages/tasks`（任务详情 `TasksPanel.tsx`）挂载 `Report` 与 `Evidence` 卡片，点击指针跳转到目标文件或领域 Applet。
- **`extension-sdk` 最小能力增补（Phase 3）**：在 `packages/extension-sdk/src/manifest.ts:1-6` 的 `HOST_CAPABILITY_NAMES` 与 `web.ts` 中新增通用宿主能力（仍走能力声明与降级机制，不按宿主硬分支）：
  - `podFiles`：统一预览与原地微调 Pod 原生文件（携带 `ETag` 以便采集人类微调 diff）；
  - `navigation.openTarget`：从通知、任务、对话指针跳转到具体 Pod 资源或目标 Applet 路由；
  - `approval`（共享宿主审批卡片能力）：统一呈现单次确认、风险与“以后都允许”升级开关；
  - `declarativeView`：渲染 AI 产出的声明式工作面板。

### 8.3 AI 工作面板的安全红线与技术定调（对应红队 Q9）

红队源码核查发现一项**绝对不可妥协的安全前提**：
- `src/runtime/Proxy.ts:419-450` 将 Xpod 前端 SPA、API 与 CSS Pod 资源挂在**同一个 Origin** 下；
- `src/runtime/Proxy.ts:662-681`（`normalizeProxiedCorsHeaders`）在代理响应中**反射任意请求 `Origin` 并返回 `access-control-allow-credentials: true`**。

在此同源 + 反射 CORS 架构下，**如果允许 AI 生成的任意 HTML/JS 在同源上下文中渲染，就等于赋予不可信生成代码等效于用户本人的全部权限**——恶意或被注入的面板脚本可直接窃取 OIDC/DPoP 会话、调用 `/.account/` 签发永久 `sk-`，甚至静默 `PUT /.data/approvals/` 自己批准自己的高危操作！

因此，AI 工作面板确立以下**强制安全定调**：

1. **Phase 3 首选且唯一默认方案：声明式受控 View Schema（零任意 JS）**：
   - AI 只输出符合严格 JSON Schema 的声明式视图描述（例如对比卡片、表格、Checklist、Diff 视图、Markdown 块、只读指标卡、Pod 文件引用），由宿主内置的安全 React 组件（复用 `@undefineds.co/shared-ui` 视觉规范）渲染。
   - **零任意脚本执行、天然防 XSS、天然适配桌面/Web/窄窗与纸色墨紫主题、且所有面板描述本身就是可持久化的 Pod 原生 JSON 文件**。
2. **未来可选演进（仅在完成架构前置隔离后才可评估 HTML/JS 沙箱面板）**：
   - 若未来确有交互式可视化需求，**必须**部署在独立零特权沙箱域名或强制响应头 `Content-Security-Policy: sandbox allow-scripts`（**严禁 `allow-same-origin`**），且先收紧 `Proxy.ts:662-681` 对敏感接口的 CORS 反射；
   - 沙箱 iframe 仅允许通过受控 `postMessage` 桥做**只读数据查询**；
   - **所有审批确认（`Approval`）、授权授予（`AutonomyGrant`）、凭据操作与高危提交按钮，绝对锁死在宿主原生 Chrome，永不下放给 AI 生成界面**。

---

## 9. AI 持续自收集个人 Living Benchmark 与可替换性保证

SuperAgent 不只是“替你干活”，更要随着每一次把关沉淀出**属于用户自己的评测基准（Living Benchmark）**——既用来客观验证策略/模型/提示词是否真的变好，也是未来整块替换大脑、驱动 POM 个人模型演进的黄金资产。

### 9.1 公开基准 + 个人 Living Benchmark 双轨体系

- **公开回归基准（底座健康度）**：持续跟踪 `CL-bench`（跨会话持续记忆）、`MS-Eval`（派发开销税与分流准确率）、`MAMUBench`（中心编排协同收益）与 `Terminal-Bench`（真实代码/工具执行能力），用于评估 Xpod 通用运行时版本。
- **个人 Living Benchmark（30–50 题高信号私人标准）**：保存在用户 Pod 内，持续从真实协作中低噪声自动采集 4 类高价值信号：
  1. **打回与重做信号**：`Report` 中由人类触发的 `rejected` / `change_requested` 及其纠偏意见；
  2. **原地微调信号**：用户在 Applet / 原生文件预览中直接手工修改 AI 产物后保存所产生的 **`ETag` Diff**（最真实的风格、取舍与质量偏好）；
  3. **边界判例信号**：人类对 `Approval` 做出的拒绝、缩权或升级为 `AutonomyGrant` 的决策边界；
  4. **路由与效率信号**：本该走 Fast Path 却被过度拆解、或因拆解不当返工的真实轨迹。

### 9.2 防投毒与防副作用回放铁律（对应红队 Q11）

针对源码核查暴露的 `untrustedContext` 拼接风险（`RdfRunContextRetriever.ts:324` + `PiAgentRuntimeDriver.ts:880-909`）及 `direct` 模式/`isolateNetwork: false` 下的副作用风险，Living Benchmark 设立两条不可逾越的铁律：

1. **隔离候选状态与反投毒晋升门禁**：
   - 自动采集的样本一律先标记为 **`candidate`** 状态（遵守 `AGENTS.md` 第 6 条建模规则：**用资源状态字段区分 `candidate` / `active` / `retired`，禁止用资源 ID 或路径段编码分类维度**），并附带完整来源 provenance（是否曾接触 `untrustedContext`、是否有用户显式确认）。
   - **严禁来自 `untrustedContext` 的内容或未经人类确认的隐式推理自动晋升为 `active` Benchmark 规则或系统提示词**；只有带明确人类动作（审批、打回、`ETag` 人工改稿）或经用户抽检确认的条目才可将状态晋升为 `active` 评测集。
2. **Hermetic Dry-Run 无副作用回放铁律**：
   - 当用户测试新模型、新 SuperAgent 实现或新记忆策略时，回放引擎必须在**完全密封的 Hermetic Dry-Run 环境**中运行：
     - 挂载任务发生时的**只读快照**（严禁 `direct` 模式）；
     - 强制 `isolateNetwork: true`（仅允许访问被测推理端点，禁止任意外联）；
     - **零 Pod 写凭据**、**不写入生产语义索引**、**不触发 `Reconciler` / `Wake` / 外部通知**；
     - 所有工具副作用由 Mock/Snapshot 拦截并记录断言结果，确保回放 100 次也不会真实发出一封邮件、改坏一份文档或花掉一次外部副作用成本。

### 9.3 整块热替换接口契约

为了保证用户永不被某一个框架、模型或版本锁死，架构在 Pod 事实层与可替换能力层之间切出 4 个稳定契约面：

| 可替换模块 | 稳定契约锚点（归 Pod / `@undefineds.co/models`） | 替换方式与验收机制 |
|---|---|---|
| **SuperAgent 大脑**（如 Antigravity → Xpod Pi POA → 未来新主脑/POM） | Pod `/agents/*/AGENTS.md + .meta`、`Task / Run / Evidence / Report / Spec` | 切换 `runtimeKind` / 接入新编排器，零数据迁移，用个人 Living Benchmark Hermetic 对照打分后切换 |
| **Worker 执行器**（Pi / Codex / Claude Code / ACP Runner） | 统一 `RunExecutionBackend` 与 `AgentRuntimeEvent` 事件流 | 按 `AOrchestra` 四元组与 `runner` 声明按任务路由，结果统一回写 `Evidence` 与 Pod 原生文件 |
| **记忆检索策略**（当前 RDF FTS+Vector → 未来图谱/压缩/新索引） | `RunContextRetriever` 接口 + 必须保留 `untrustedContext` 标记 | 替换检索引擎实现，不改 Pod 原始 RDF/Markdown 事实 |
| **工作面板引擎**（声明式 View Schema → 未来可选隔离沙箱渲染器） | `DeclarativeViewSchema` JSON 产物 + `extension-sdk` 宿主能力 | 宿主按 Schema 版本升级渲染器，历史面板文件长期可读 |

---

## 10. 11 项代码级红队自我拷问与风险台账（Q1–Q11）

本台账完整收录面向 Xpod 技术架构的 11 项代码级红队拷问（其余面向 Homepage 文案与品牌的 Q12–Q15 收录于配套叙事文档），所有源码定位均已核实。

| # | 拷问主题 | 严重级别 | 一手源码 / 契约证据 | 架构解法与硬门禁 |
|---|---|---|---|---|
| **Q1** | **`deliveryResource` 语义冲突；`evidenceResource` / `reportResource` 被闲置** | High | `PodMatrixStore.ts:974-1010` 将 `deliveryResource` 用作派发信封与幂等去重锁；当前 `package.json:224` 锁定的 `@undefineds.co/models@0.2.60`（`dist/index.d.ts:25-26`、`evidence.schema.d.ts`、`report.schema.d.ts`）已完整定义并导出 `evidenceResource` 与 `reportResource`（与 `0.2.64` schema 一致），但 Xpod 全仓零引用。 | 绝不混用 `deliveryResource` 存成果；Phase 1a 直接基于当前依赖版本在 `PodChatKitStore` 接入 `evidenceResource` + `reportResource`。 |
| **Q2** | **`AutonomyGrant` 运行时为空壳，`request_approval` 仅靠模型自觉且提前 `commit()`** | **Critical** | `settings/autonomy/grants/` 全仓仅见于 `src/storage/rdf/models-benchmark.ts:1068-1080, 4435-4463`；`PiAgentRuntimeDriver.ts:274-288, 551-552` 无 `beforeToolCall` 拦截；`L203-206` 与 `L297-298` 在暂停等审批**之前**就先执行了 `await workspace.commit()`。 | **Phase 1a 前置修补**：禁止审批前自动 `commit()`（批准后再提交、拒绝即 `rollback()`）；Phase 2 引入 Host `beforeToolCall` 强制求值 `AutonomyGrant ∩ 任务限制` 并绑定一次性 `approvedAction`。 |
| **Q3** | **Pi 沙箱与凭据边界存在 4 处真实泄漏/越界漏洞** | **Critical** | `PiAgentRuntimeDriver.ts:443` 默认 `isolateNetwork: false`；`L442, 1078-1082` `workerEnv()` 未严格白名单化；`TaskAuthBinding.ts:277-279` + `AiConnectionsInvocationKeyIssuer.ts:67-73` 后台任务把用户明文 `sk-` 传给 Worker；`PiAgentRuntimeDriver.ts:750-770` `ensureSolidFsPath` 越界不报错直接返原路径；`L936` 默认 `'direct'` 模式且 `PodSolidFsSyncer.ts:44-63` 无 `If-Match`。 | **Phase 1a 前置安全门禁**：`workerEnv` 严格白名单；后台任务禁传 `sk-` 改签短时窄 scope `xpod_inv_v1`；SolidFS 路径越界硬抛错；容器默认 `copy`/`hydrated-object` 并在 `PodSolidFsSyncer` 补 `If-Match`。 |
| **Q4** | **任务凭据撤销存在 2 处绕过路径** | High | `TaskCredentialStore.ts:195` `rotate()` 硬编码 `status: 'active'` 可复活已撤销凭据；`src/api/container/common.ts:841-847, 894-900` 的 `?? fallback` 在凭据撤销返回 `undefined` 后回退到内存缓存上下文。 | **Phase 1a 前置修补**：`rotate()` 拒绝非 `active` 行；`common.ts` 只要存在 `authBindingId` 就禁用 `?? fallback`，解析失败直接中止 Run。 |
| **Q5** | **Pi 工具过滤、`ONCE` 任务与 Agent 配置存在 3 处功能缺陷** | High | `PiAgentRuntimeDriver.ts:623` `permissionMode === 'plan' \|\| allowed.size > 0` 使任何配了 `allowedTools` 的 Worker 静默降级为只读；`TaskMaterializer.ts:126-127` 把进入 `waiting_input`/`waiting_runner` 的 `ONCE` 任务误标为 `TaskStatus.FAILED`；`src/agents/config/resolve.ts:46-48, 118-128` 不认 `'pi'`、强绑 Pod `Provider` 且全仓零调用点。 | Phase 1a 最小补丁逐一修复这 3 处，激活 `/agents/superagent/AGENTS.md + .meta`。 |
| **Q6** | **Matrix Wake 与 Task/Inngest 双通路割裂，多设备字段零消费** | High | Matrix 走 `PodMatrixStore` → `WakeAgentQueue` → `AgentWakeRuntimeService`（写 `runner: 'external'`，与 `PodChatKitStore` 两套 `runResource` ID 规则冲突）；Task 走 `TaskMaterializer` → `InngestRunExecutionBackend` → `ManagedRunWorker`（不读 `WakeAgentQueue`）；`ClientReconcilerCoordinator.ts:32-33, 87-88` 的 `canRunAgent`/`workspaces` 零消费；`waiting_runner` 无远端认领通路。 | Phase 1a 复用 `Task/Inngest/RunStore` 单机闭环不强合两套 ID；Phase 1b 消费 `canRunAgent` + `workspaces`，统一 `file://<authority>/...`，补 `/v1/runner/runs/claim` 与 `/complete`。 |
| **Q7** | **SuperAgent ↔ Worker 互发事件防死循环漏洞** | **Critical** | `PodMatrixStore.ts:890-895` 仅 `ASSISTANT` 触发才计 `hops < 8`，经 `USER` 消息可洗白归零；`TaskService.ts:291-315` / `InngestTaskScheduler.ts:156-186` 的事件任务无深度/防环上限；`ChatKit` 与 client reconciler 缺统一服务端触发回执校验。 | 强制传播不可洗白的 `rootTriggerId + hopCount + visitedAgents` 因果链 + 线程/因果链预算熔断器；严格落实“Pod 写权限 ≠ 自动花钱唤醒 AI”，只消费带服务端回执的触发。 |
| **Q8** | **跨文档并发撕裂与审批 TOCTOU 调包** | **Critical** | `ConditionalResourceDocument.ts:11-68` 仅保单文档；`pod-store.ts:2242, 2285` 等多处无条件写；`SubgraphSparqlHttpHandler.ts:491-528` 锁外鉴权且无 `If-Match`；暂停/恢复跨写 4 文档无事务；`RunApproval.ts:27-32` 不绑目标摘要/ETag。 | 以 `Run` 单文档 `If-Match` 为状态跃迁强一致锚点；`Approval` 强制记录 `targetDigest / targetEtag` 并在恢复/提交前二次核对；高敏容器禁通用 `/-/sparql` 改写。 |
| **Q9** | **Gateway 同源 + 反射 CORS 下 AI 动态面板的严重 XSS 与伪造审批风险** | **Critical** | `src/runtime/Proxy.ts:419-450` 使 SPA / API / Pod 文件同源；`L662-681` 反射任意 Origin + `access-control-allow-credentials: true`。同源渲染 AI HTML/JS 可直接窃取会话、签发永久 `sk-`、静默 `PUT /.data/approvals/` 自批自审。 | **硬性定调**：Phase 3 首选**声明式受控 View Schema（零任意 JS）**；未来若支持 HTML/JS 须独立零特权沙箱域或无 `allow-same-origin` 的严格 CSP sandbox iframe + 只读 `postMessage` 桥，**审批与凭据动作绝对锁死宿主原生 Chrome**。 |
| **Q10** | **派发开销税（MS-Eval）与过度编排体验劣化** | Medium | `MS-Eval`（arXiv:2610.22869）证明简单任务强拆 Worker 反而降成功率、增延迟与成本。 | 建立 **Tier 0 Fast Path（只读直答）/ Tier 1 轻委派 / Tier 2 完整闭环** 三档准入分流，非必要不拆 Worker。 |
| **Q11** | **Living Benchmark 投毒、副作用回放与 Dogfooding 迁移断层** | High | `RdfRunContextRetriever.ts:324` + `PiAgentRuntimeDriver.ts:880-909` 的 `untrustedContext` 仍拼入 `user` 消息有注入风险；非密封环境下回放会产生真实写文件/网络副作用；Phase 0 若写私有格式脚本会无法迁入 Xpod。 | ① 采集先标为 `candidate` 状态（按 `AGENTS.md` 第 6 条用状态字段而非路径段区分 `candidate`/`active`/`retired`），禁 `untrustedContext` 自动晋升；② 回放强制 **Hermetic Dry-Run**（只读快照、`isolateNetwork: true`、零写凭据、不写生产索引、不触发 Reconciler）；③ Phase 0 所有 Spec/Skill/Rubric 从第一天起按 Pod Markdown + `@undefineds.co/models` 契约编写，零转换迁移。 |

---

## 11. 从 Dogfooding 最快跑上 Xpod 的演进路线（Phase 0 → Phase 4）

核心策略是**两条线并行推进、零转换迁移**：今天立即启动 Phase 0（用现有 Antigravity 扮演 SuperAgent 跑真任务、沉淀 Spec/Skill/Benchmark 种子），同步通过 **Phase 1a（前置安全与缺陷修复 + 4 个最小代码切口）** 让首个真正的 SuperAgent 跑上 Xpod 本地 Pi + Solid Runtime。

```mermaid
flowchart LR
    P0["Phase 0: 立即 Dogfooding\nAntigravity 扮演 POA\n按 Pod/Models 契约沉淀\nSpec / Skill / 样例种子"]
    P1a["Phase 1a: Xpod 单机闭环\n前置安全与缺陷修复 +\n4 个最小代码切口\n接入 Evidence/Report"]
    P1b["Phase 1b: Workspace 绑定设备\nmodels workspace schema\n消费 canRunAgent/workspaces\nwaiting_runner 透明路由认领"]
    P2["Phase 2: 强制授权与防环\nHost beforeToolCall\nAutonomyGrant 拦截\ntargetDigest 防调包 + 因果链"]
    P3["Phase 3: Applet 与工作面板\nextension-sdk 能力增补\nTasks 接 Evidence/Report\n声明式 View Schema 面板"]
    P4["Phase 4: Benchmark 飞轮\nETag diff 自动采 candidate\nHermetic 回放对照\n热替换主脑与 POM 演进"]

    P0 -->|"零转换迁入"| P1a
    P1a --> P1b
    P1b --> P2
    P2 --> P3
    P3 --> P4
```

### 11.1 分阶段实施清单与硬验收门禁

#### Phase 0：立即开跑（Antigravity Dogfooding，零等待）
- **目标**：今天即刻用“唯一主控只读编排 + 并发隔离 Worker + 确定性门禁 + 独立只读 Verifier”模式跑日常真实开发与研究任务。
- **零转换迁入铁律**：Phase 0 产出的所有 `AGENTS.md`、Skill 定义、Spec 模板、验收 Rubric 与失败用例，从第一天起就按 Pod Markdown + `@undefineds.co/models` 字段命名（`Evidence` / `Report` / `Approval`）编写，不写私有平台锁定脚本。
- **出口验收**：跑通至少 10 个真实多步任务，沉淀首批 ≥ 15 条结构化个人 Benchmark 种子样例与可复用 Skill。

#### Phase 1a：Xpod 单机闭环与 Solid-native 控制面（**已落地并完成真机验收**）
在不强行合并 Matrix Wake 与 Task/Inngest 两套通路的前提下，复用 `TaskMaterializer` → `InngestRunExecutionBackend` → `ManagedRunWorker` + `PiAgentRuntimeDriver` 闭环，并将编排面从早期私有 `customTools` / REST 包装演进收敛为**沙盒只读 `bash` + `xpod` CLI + 标准 Solid Pod 协议（Gateway `PodInvocationProxyHandler` 统一换票）**：

- **前置安全与缺陷修复（SEC-1~4 + 2 项功能 Bug，全部已关闭并通过独立审计）**：
  - SEC-1：审批暂停前禁止 `workspace.commit()`，`plan` 模式永不提交，拒绝后 `rollback()`；
  - SEC-2：后台任务严禁透传明文 `sk-`，统一签发短时窄 scope 且带签名 `actor` 身份的 `xpod_inv_v1` token；
  - SEC-3：`buildSandboxedWorkerEnv` 严格白名单、`assertWithinWorkspaceRoot` 越界抛错、安全 `copy` 投影；网络隔离（①）随云端执行位置第一阶段落地（[cloud-execution.md](cloud-execution.md)）；`PodSolidFsSyncer` `If-Match`（④）尚未完成，留到第二阶段；
  - SEC-4：`TaskCredentialStore.rotate()` 禁复活已撤销凭据；`resolveTaskBoundRunContext` 存在 `authBindingId` 时 fail-closed 禁用回退；
  - 2 项功能 Bug：`resolveTools` 拆开只读降级、`TaskMaterializer` `ONCE` 任务进入 `waiting_input`/`waiting_runner` 保持非失败状态。

1. **切口 1（激活 `/agents/superagent/AGENTS.md + .meta`，已落地）**：
   - `src/agents/config/types.ts`、`src/agents/config/resolve.ts` 放行 `runtimeKind: 'pi'` 与可选 `provider`，并经 `AgentProfileResolver` 接入 `ChatKitService` / `TaskMaterializer`。
2. **切口 2（只读 OS 沙盒 + Solid-native `PodInvocationProxyHandler` + `xpod` CLI，已演进落地）**：
   - 相比初版草案的 Pi 私有 `customTools`，实际实现进一步收敛：SuperAgent 在真实只读 OS 沙盒（`MacOSSandbox` / `BubblewrapSandbox`）内直接通过 `bash` 调用内核只读 `xpod` CLI（`xpod rdf sparql` / `xpod task` / `xpod report`），直打标准 Solid Pod URL（`POST <pod>/<scope>/-/sparql`、`GET/HEAD`、`PATCH/PUT .data/task/index.ttl` 与 `.data/.../reports.ttl`），并支持任意非敏感用户自建容器与 `--schema` 动态自省；
   - **REST 边界原则**：优先复用标准 Solid Pod 协议与既有接口，避免为每张 Pod 表重复造 CRUD 包装；原有 `TaskHandler.ts` 继续服务 `packages/tasks` 面板，未来确有非 Solid 协议语义或复合控制面需求时仍可按需补充受控 REST 接口。
3. **切口 3（Worker 终态反向唤醒 + 因果链防环 + Inngest 原生 `cancelOn`，已落地）**：
   - `SuperAgentHost` + `CausalChain`（防洗白、最大跳数与单 Agent 重入熔断）+ `RunFinishedEvent` + `ownedPaths`/`dependsOnTaskIds`/`supersedesTaskId` + `InngestRunExecutionBackend` 原生 `cancelOn`（`xpod/run.cancel_requested`）；
   - 已在现有 `InngestTaskScheduler` 1 分钟调度中补齐僵尸 Run `StaleRunWatchdog` 与 `TaskMaterializer` 租约心跳续约（健康时零 LLM 调用，卡死/租约超时后防竞态回收为 `failed`/`cancelled` 并补发 `xpod/run.finished` 唤醒 SuperAgent 复核）。
4. **切口 4（`evidenceResource` & `reportResource` 持久化，已落地）**：
   - `PodChatKitStore` 完成 `evidenceResource` 与 `reportResource` 的 `drizzle-solid` 适配及 F-01/F-09/F-13 兼容守卫（问题已登记于 [2026-12-02-drizzle-solid-findbyid-array-and-idp-sp.md](issues/2026-12-02-drizzle-solid-findbyid-array-and-idp-sp.md)）。
- **真机验收结果（已完成，零 Mock）**：
  - 在真实编译本地 Xpod + 真实 macOS `sandbox-exec`（8 次沙盒启动）+ 真实 OpenCode Go `deepseek-v4.1-flash` 上通过 4 拍动态研发验收（[accept-live-superagent-dynamic-rd.ts](../scripts/accept-live-superagent-dynamic-rd.ts)）：四层 AI 链路全通、动态自省用户自建表 `notes/release-items.ttl`（`ReleaseItem`）、并行拆单 + 独立加需求 + `supersedes` 作废旧任务且零误伤其他模块、自动写入 `Evidence` 并反向唤醒提交关联 4 条证据的最终 `Report`，0 密钥泄漏；
  - 独立只读安全审计 Verifier 全程复核 **PASS**；`check-dependency-state`、`build:ts`、`build:components`、`typecheck:test` 与 `test:integration:lite`（33 passed / 163 passed, 0 failed）全绿。

#### 云端执行位置（第一阶段，内测）
- Cloud 注册一台 `hosting: 'cloud'` 的已安装任务设备（`xpod-cloud`），复用 `InstalledTaskScheduleProvider` 全部入口；唯一准入点在该设备 provider（作用域 → `cloudExecution` 能力位 → 隔离证据 → 算力/token 额度 → 并发上限），只对白名单开放，只计量不计费。
- **迁移期口径**：云端会话正文写在用户 Pod（沿用 Pod 正文 + 整轮执行，不启用 pi-durable）；本机设备的 Pi 会话正文仍在设备本地。不选设备时维持原拒绝，不静默落到云端。
- 边界、白名单操作、隔离设计与 RC 验证步骤见 [cloud-execution.md](cloud-execution.md)。

#### Phase 1b：Workspace 绑定设备 + 多设备 `waiting_runner` 透明路由集群
- **前置建模（先报再动，见 §11.3）**：
  - 在 `@undefineds.co/models` 新增权威 `workspaceResource` 与 `workspaceBindingResource` schema，Xpod 侧只实现 `drizzle-solid` adapter，不在 `Task.metadata` 继续叠加设备路由补丁。
- **核心改动**：
  - **Workspace → Device 路由解析**：在 `ClientReconcilerCoordinator` 消费已有 `canRunAgent` 与 `workspaces` 心跳（`src/api/reconciler/ClientReconcilerCoordinator.ts:32-33, 87-88`），结合 Pod 内 `Workspace` 绑定与 `priority` 权重（如常驻 `mini` 高于便携 `book`）及 `DeviceRolePolicy`（拒绝 `observer`）自动为 `Task` 匹配在线执行端，不再要求 SuperAgent 或 CLI 手工传入 `deviceId`；逐步退役 `Task.metadata.executionDeviceId` 过渡字段；
  - **跨设备 `waiting_runner` 认领与本地二次验权**：新增认证受控端点 `/v1/runner/runs/claim`、`/v1/runner/runs/:runId/heartbeat` 与 `/v1/runner/runs/:runId/complete`，目标设备拉取认领 `Run` 时独立校验本机 `ApprovedNativeAcpReview`（`workspace URI → local directory` 本地审批），落地后将 `executionDeviceId` 刻在 `Run` 上；
  - **跨机反向唤醒路由**：补齐 `SuperAgentHost.triggerReverseWake`（`src/api/runs/SuperAgentHost.ts:927-961`），Worker 完工后按当前主脑代次路由将复核唤醒精准投递到当前主脑所在设备（如 `book` 或 `mini`）。
- **出口验收（1 账号 + `mini` + `book` 三进程真实集成测试）**：
  - 启动 **1 个 Cloud Xpod（唯一账号/WebID/Pod）+ `mini` Edge + `book` Edge** 两个配对到同一账号的设备进程；
  - 同一代码仓 `Workspace` 绑定 `mini`（高优先级）与 `book`，SuperAgent 仅凭 `workspace` URI 派发 Worker（不传 `deviceId`），自动落到 `mini` 执行并通过 `DeterministicCodeGate` 写回 `Evidence`；
  - 主脑在 `book ↔ mini` 间完成代次交接后，Worker 完工自动跨机反向唤醒新主脑完成复核，并验证未在本机批准目录的设备无法被远程诱导执行。

#### Phase 2：Runtime 强制 `AutonomyGrant` 拦截、触发回执收敛与防调包
- **核心改动**：
  - 实现 `settings/autonomy/grants/` ODRL 求值器与 `PiAgentRuntimeDriver` `beforeToolCall` 硬拦截器（替代仅靠模型主动 `request_approval`）；
  - 升级 `Approval` 绑定 `targetDigest / targetEtag / actionHash`（同步更新 `@undefineds.co/models` 与 `RunApproval.ts`），恢复与提交前二次核对防 TOCTOU；
  - 统一 `ChatKit` / `Task` / `Matrix` 触发回执验签，彻底封闭“直接写 Pod 自动唤醒 AI”与 `/-/sparql` 越权改写高敏容器通道；
  - 对齐 `PodMatrixStore` 与 `PodChatKitStore` 的 `runResource` ID 规则收敛方案（或明确隔离边界）。
- **出口验收**：恶意构造越权工具调用、审批中篡改目标文件、无服务端回执直写 Pod 消息、以及 10 跳互触发循环，4 类红队用例 100% 在 Host 层拦截。

#### Phase 3：Applet、Pod 原生文件与 AI 声明式工作面板
- **核心改动**：
  - `packages/extension-sdk` 增补 `podFiles`、`navigation.openTarget`、`approval` 共享卡片能力与 `DeclarativeViewSchema` 声明及校验器；
  - `packages/tasks/src/TasksPanel.tsx` 标准化接入 `Report` / `Evidence` 展示、Pod 原生文件预览入口与“只这一次 / 以后都允许 / 拒绝”原生审批条；
  - 通知中心、托盘与任务详情全部实现统一指针跳转，一处处理全端同步消隐；
  - 严守零任意 JS 红线（若评估沙箱 HTML/JS，须先完成独立零特权域名与 `Proxy.ts:662-681` CORS 反射收紧）。
- **出口验收**：Xpod 桌面壳与 LinX 两个宿主共用同一套 `Tasks` 与声明式面板渲染能力，端到端完成“看真实文件/面板 → 原地微调或打回 → 状态同步”。

#### Phase 4：个人 Living Benchmark 飞轮与 POA / POM 持续演进
- **核心改动**：
  - 实现 `Approval` 边界决策、打回意见与 Applet 原地微调 `ETag` diff 自动归集并初始标为 `candidate` 状态（按 `AGENTS.md` 第 6 条用资源状态字段而非路径段区分 `candidate` / `active` / `retired`）；
  - 实现 **Hermetic Dry-Run 回放引擎**（只读快照、`isolateNetwork: true`、无写凭据、不写生产索引、不触发 Reconciler）；
  - 支持在个人 30–50 题 `active` Benchmark 上一键对比不同模型、提示词、记忆策略或新一代 SuperAgent 实现，为后续接入 Foundry / POM 个人模型训练提供高质量、可审计的授权数据集。
- **出口验收**：在断网/只读快照下连续回放 30 题个人 Benchmark，验证零 Pod 写副作用、零外部网络泄漏，并产出可复现的新旧主脑对照报告。

### 11.2 跨仓库归属矩阵（严格遵守 `AGENTS.md` 共享定义归属）

| 仓库 / 包 | 职责定位 | 本方案涉及的归属内容 | 严禁越界放入 |
|---|---|---|---|
| **`@undefineds.co/models`** | **只放 Schema**（实体、列、URI 词表、枚举、分桶） | 已有 `evidenceResource`、`reportResource`、`approvalResource`、`grantResource`（`rdfType: UDFS.AutonomyGrant`）；后续增补 **`workspaceResource` / `workspaceBindingResource`**（Phase 1b，见 §11.3）、`Approval.targetDigest/targetEtag`、`Run` 因果链字段、`DeclarativeViewSchema` 基础资源引述、`LivingBenchmarkCase` schema | 内置 Agent 提示词、Provider 目录、UI 渲染逻辑、调度策略、设备本地绝对路径 |
| **`@undefineds.co/extension-sdk`** | **宿主-Applet 稳定能力契约** | `HOST_CAPABILITY_NAMES` 扩展（`podFiles`、`navigation.openTarget`、`approval`、`declarativeView`）、声明式 View Schema 类型与校验 | 具体业务数据访问实现、宿主私有认证逻辑 |
| **Xpod（本仓库）** | **Pod + 无状态 Agent Runtime + 多设备控制面 + 共用 Applet** | 4 项安全前置修复、`PiAgentRuntimeDriver` 角色化工具与 `beforeToolCall` 拦截、`resolveAgentConfig` 接入、`Workspace` 路由适配与 `ClientReconcilerCoordinator` + `/v1/runner/runs/*`、`PodChatKitStore` 适配 `Evidence`/`Report`、`packages/tasks` 面板升级、Hermetic 回放器 | 厚重私有 Symphony 状态机、特定厂商私密锁死逻辑、替代 LinX 的重型聊天工作区 |
| **可替换能力包 / 上游生态**（如外部主脑、Pi/Codex/ACP Runner、Foundry POM 训练） | **可热替换的大脑、执行者与模型训练** | Phase 0 Antigravity 编排实践、各类外部 Runner 适配器、未来 Foundry 个人模型训练与发布 | 私有不可迁移的持久状态库 |

### 11.3 `@undefineds.co/models` `workspace` Schema 缺口与提案（Phase 1b 前置建模）

> 按 `AGENTS.md` Pod 数据建模第 5–6 条：**schema 归 `@undefineds.co/models` 权威定义，资源 ID 只表达存储布局、不编码分类维度或设备名**；本节作为提交给 `@undefineds.co/models` 的正式建模缺口提案，在 models 落地前不在 Xpod 内核写第二套私有表。

**现状缺口**：
- 目前 `@undefineds.co/models` 中 `taskResource.workspace`、`threadResource.workspace`、`chatProjectContextResource.workspace` 均已引用逻辑 `workspace` URI，但缺少承载「逻辑工作区元数据」与「Workspace ↔ 设备路由绑定」的一等资源 schema。

**提案最小 Schema（两张共享资源表）**：

1. **`workspaceResource`（逻辑工作区本体）**
   - 语义：唯一标识一个用户逻辑工作区，被 `Task.workspace` / `Thread.workspace` / `ChatProjectContext.workspace` 引用；不重复存储 `chatProjectContextResource` 已有的项目上下文与记忆字段。
   - 核心列提案：
     - `id`：纯存储布局 ID（不包含 `kind` 或 `deviceId`）；
     - `uri`（`uri`, required）：规范工作区 URI（如 `<pod>/workspaces/{id}/` 或受控 Pod 容器 URI）；
     - `title`（`string`, required）：人类可读名称（如 `xpod`、`linx`、`personal-notes`）；
     - `kind`（`string`, required）：枚举 `'pod' | 'git' | 'local'`（用属性字段表达分类，不编码进路径/ID）；
     - `routingPolicy`（`string`, required）：枚举 `'any_online' | 'preferred_device' | 'wait_preferred' | 'pinned'`；
     - `gitRemote`（`string`, optional）：当 `kind === 'git'` 时用于多机副本一致性校验的远端锚点；
     - `status`（`string`, required）：枚举 `'active' | 'archived'`；
     - `createdAt` / `updatedAt`（`datetime`）。
2. **`workspaceBindingResource`（Workspace ↔ Device 路由声明）**
   - 语义：声明某台已配对设备可以承接指定 `Workspace` 及其路由优先级；一个 `Workspace` 可对应 0 / 1 / 多条绑定记录。
   - 核心列提案：
     - `id`：纯存储布局 ID；
     - `workspace`（`uri`, required）：NamedNode 指向 `workspaceResource`；
     - `deviceId`（`string`, required）：配对设备逻辑标识（如 `mini`、`book`）；
     - `deviceRole`（`string`, optional）：枚举 `'workstation' | 'controller' | 'observer'`（与 [DeviceRolePolicy.ts](../src/api/runs/DeviceRolePolicy.ts) 完全对齐；`mini` 与 `book` 均为 `workstation`，通过 `priority` 区分常驻优先级，`observer` 永远不可被路由为执行端）；
     - `priority`（`number`, optional）：整数路由权重（如常驻 `mini` 高于便携 `book`）；
     - `capabilities`（`string[]`, optional）：用于路由预筛的执行器/工具能力声明（如 `acp:agy`、`pi:pi`）；
     - `status`（`string`, required）：枚举 `'active' | 'paused' | 'revoked'`；
     - `createdAt` / `updatedAt`（`datetime`）。

**明确禁止写入 Pod `workspace` / `workspaceBinding` 的字段**：
- **禁止存本机绝对磁盘路径（`localDirectory`）**：本机路径映射与目录读写审批属于各台设备的物理信任锚，必须留在各设备本地 [ApprovedNativeAcpReview.ts](../src/api/runs/ApprovedNativeAcpReview.ts) 中；
- **禁止存实时在线心跳与租约**：在线状态、心跳时间与活跃租约属于易失运行时状态，归 `ClientReconcilerCoordinator`，不刷写 Pod；
- **禁止存设备 Token / 凭据**：`nodeToken` 与任务凭据仍严格留在宿主 Vault / `TaskCredentialStore`。

---

## 12. 参考源码与关联文档索引

### 12.1 关键源码引用（全部核实）

- Pi 执行驱动、沙箱与工具过滤：[src/api/runs/PiAgentRuntimeDriver.ts](../src/api/runs/PiAgentRuntimeDriver.ts)（`L194-225`, `L274-325`, `L438-481`, `L551-552`, `L618-634`, `L750-770`, `L880-909`, `L936`, `L1078-1082`）
- Pod Agent Profile 解析与类型：[src/agents/config/resolve.ts](../src/agents/config/resolve.ts)（`L46-48`, `L86-150`）、[src/agents/config/types.ts](../src/agents/config/types.ts)（`L14`, `L38-100`）
- 任务物化、调度与凭据绑定：[src/api/tasks/TaskMaterializer.ts](../src/api/tasks/TaskMaterializer.ts)（`L83-158`）、[src/api/tasks/TaskService.ts](../src/api/tasks/TaskService.ts)（`L291-315`）、[src/api/tasks/InngestTaskScheduler.ts](../src/api/tasks/InngestTaskScheduler.ts)（`L156-186`）、[src/api/tasks/TaskAuthBinding.ts](../src/api/tasks/TaskAuthBinding.ts)（`L260-282`）、[src/api/tasks/TaskCredentialStore.ts](../src/api/tasks/TaskCredentialStore.ts)（`L171-215`）
- AI 调用密钥签发与容器组装：[src/api/ai-gateway/auth/AiConnectionsInvocationKeyIssuer.ts](../src/api/ai-gateway/auth/AiConnectionsInvocationKeyIssuer.ts)（`L64-75`）、[src/api/container/common.ts](../src/api/container/common.ts)（`L841-847`, `L894-900`）
- Run 状态中心、审批、检索与条件写：[src/api/runs/ManagedRunWorker.ts](../src/api/runs/ManagedRunWorker.ts)、[src/api/runs/RunStateCenter.ts](../src/api/runs/RunStateCenter.ts)、[src/api/runs/store.ts](../src/api/runs/store.ts)（`L164-176`）、[src/api/runs/RunApproval.ts](../src/api/runs/RunApproval.ts)（`L12-33`）、[src/api/runs/RdfRunContextRetriever.ts](../src/api/runs/RdfRunContextRetriever.ts)（`L303-350`）、[src/api/runs/ConditionalResourceDocument.ts](../src/api/runs/ConditionalResourceDocument.ts)（`L11-68`）
- 多设备协调、设备工作区审批、Wake 与 Matrix 存储：[src/api/reconciler/ClientReconcilerCoordinator.ts](../src/api/reconciler/ClientReconcilerCoordinator.ts)（`L27-99`）、[src/api/handlers/CoordinationHandler.ts](../src/api/handlers/CoordinationHandler.ts)（`L14-66`）、[src/api/reconciler/WakeAgentQueue.ts](../src/api/reconciler/WakeAgentQueue.ts)、[src/api/reconciler/AgentWakeRuntimeService.ts](../src/api/reconciler/AgentWakeRuntimeService.ts)、[src/api/runs/ApprovedNativeAcpReview.ts](../src/api/runs/ApprovedNativeAcpReview.ts)（`L155-230`）、[src/api/runs/InstalledAcpDevices.ts](../src/api/runs/InstalledAcpDevices.ts)（`L245-260`）、[src/api/runs/DeviceRolePolicy.ts](../src/api/runs/DeviceRolePolicy.ts)、[src/api/runs/SuperAgentHost.ts](../src/api/runs/SuperAgentHost.ts)（`L927-961`）、[src/api/matrix/PodMatrixStore.ts](../src/api/matrix/PodMatrixStore.ts)（`L878-917`, `L974-1025`）、[src/api/chatkit/pod-store.ts](../src/api/chatkit/pod-store.ts)（`L2242`, `L2285`）
- SolidFS 同步、SPARQL 处理器、Gateway 代理与 Benchmark 夹具：[src/solidfs/PodSolidFsSyncer.ts](../src/solidfs/PodSolidFsSyncer.ts)（`L36-67`）、[src/http/SubgraphSparqlHttpHandler.ts](../src/http/SubgraphSparqlHttpHandler.ts)（`L491-528`）、[src/runtime/Proxy.ts](../src/runtime/Proxy.ts)（`L419-450`, `L662-681`）、[src/storage/rdf/models-benchmark.ts](../src/storage/rdf/models-benchmark.ts)（`L1068-1080`, `L4435-4463`）
- Applet SDK、共用任务面板与依赖声明：[packages/extension-sdk/src/manifest.ts](../packages/extension-sdk/src/manifest.ts)（`L1-8`）、[packages/extension-sdk/src/web.ts](../packages/extension-sdk/src/web.ts)、[packages/tasks/src/TasksPanel.tsx](../packages/tasks/src/TasksPanel.tsx)、[package.json](../package.json)（`L224`）

### 12.2 仓库既有规范与关联设计文档

- 仓库总纲与建模/扩展/验收红线：[AGENTS.md](../AGENTS.md)
- 授权与凭据边界：[pod-interface-key.md](pod-interface-key.md)、[pod-agent-authorization.md](pod-agent-authorization.md)（已否决方案归档）
- Reconciler / Wake / Runtime 与 Managed Agents 边界：[reconciler-wake-runtime.md](reconciler-wake-runtime.md)、[managed-agents-notes.md](managed-agents-notes.md)、[symphony-decision-upgrade.md](symphony-decision-upgrade.md)
- 产品与 Applet 平台架构：[Pod-native Applet 平台架构](superpowers/specs/2026-08-12-pod-native-applet-platform-architecture.md)、[R2 本机体验规范](superpowers/specs/2026-09-27-xpod-product-experience-spec.md)、[Xpod 桌面外壳与共用 Applet 设计](superpowers/specs/2026-10-01-xpod-desktop-shell-and-applets-design.md)
- 共享目录归属、扩展抽象与条件更新议题：[catalog-ownership.md](catalog-ownership.md)、[extension-abstraction.md](extension-abstraction.md)、[2026-10-02-approval-conditional-update.md](issues/2026-10-02-approval-conditional-update.md)
