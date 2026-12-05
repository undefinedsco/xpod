# Pi 迁移的实现与验收

本表记录模型、任务和外部执行器迁移中已替换的入口、仍在调用的路径以及删除条件。本文记录集成分支上已复验的行为，按模型执行、界面和本机会话分别列出验证入口。生产版本、厂商实际授权和真实账号推理各有验收记录。

## 旧实现处置

| 旧入口 | 处置和依据 |
| --- | --- |
| Gateway 通用 OpenAI 兼容 Chat 的旧 HTTP 适配器 | `a7a372925` 已删除旧适配器和该路径的应答解析分支。兼容 Chat 的请求、流式工具及兼容端点返回的 JSON 都由当前适配器转换。错误归类、租约、用途和连接路由继续由 Gateway 处理。[当前适配器](../src/api/ai-gateway/providers/PiCompatibleChatRuntimeAdapter.ts) · [适配器合同](../tests/api/ai-gateway/ProviderRuntimeAdapters.test.ts) |
| 普通 OpenAI API Key 的旧 Responses 请求实现 | `9b0d2a6de` 已把 API Key 路径交给 Pi 的 Responses 适配器。OpenAI 的订阅套餐使用同一准入口。装配、路由和刷新都在触达上游前检查套餐授权。[当前分派](../src/api/ai-gateway/providers/OpenAiRuntimeAdapter.ts) · [Responses 合同](../tests/api/ai-gateway/PiOpenAiResponsesRuntimeAdapter.test.ts) |
| ChatKit 旧会话读取和显式续作 | 既有 Pod 会话仍可读、可继续。设备持久会话通过原设备续作。Pod 先发布 Run 的归属标记，再发布会话。已验证本机 Pod 的部分写入和重试不会让另一台设备把正文交给旧 ChatKit。迁移时由用户选择正文，历史不触发工具。[当前 ChatKit 装配](../src/api/chatkit/service.ts) · [已安装设备回归](../tests/integration/InstalledPiDevice.integration.test.ts) |
| Managed Run 的工作租约、重新装配和整轮执行 | 生产容器在 Chat 请求内直接启动运行时，显式续作也在请求内执行。Inngest HTTP 入口只注册任务投递与索引。已删除可显式构造的旧后端、worker 和整轮投递事件。保留旧 Pod 会话读取和显式续作，以及定时任务保护共享占用与设备绑定的条件写入。旧部署切换前，核对其旧事件已完成或明确停用，并在新部署复验迟到触发拒绝、Inngest 函数清单和定时任务实际执行。[生产装配](../src/api/container/common.ts) · [回调注册回归](../tests/api/handlers/InngestCallbackBoundary.test.ts) · [设备归属回归](../tests/integration/PodRunProjection.integration.test.ts) |
| Claude Code 旧 SDK 和旧 ACP 包 | Claude Code 由已审查的安装能力通过 ACP 启动。直接 SDK 工厂、旧适配器入口和分发依赖已退役。Anthropic API Key 模型继续由 Gateway 的 Pi Messages 适配器执行。[执行器准入](../src/api/runs/AgentRuntimeTypes.ts) · [ACP 启动](../src/api/chatkit/runtime/AcpAgentRuntime.ts) |
| Claude Code SDK Default Agent 降级 | 已删除原降级实现。普通 Chat 继续通过 Gateway 使用用户连接或已配置的部署内置模型。声明外部 Agent 的请求按执行器及设备绑定准入。[普通 Chat 与执行器准入](../tests/service/LocalPiChatKit.service.test.ts) · [部署内置模型](../tests/api/ai-gateway/DeploymentBuiltinConnection.test.ts) |
| 非对话操作与厂商专属能力 | 向量操作、额度、模型发现和许可的授权能力继续由已登记的插件或专用策略实现。它们的验收继续检查真实用途、上游返回与用户作用域。[向量用途路由](../src/api/ai-gateway/routing/ModelRouter.ts) · [额度能力注册](../src/api/ai-gateway/quota/ProviderQuotaAdapter.ts) · [模型发现](../src/api/ai-gateway/models/ProviderModelDiscoveryAdapters.ts) |

## 模型执行

| 调用或能力 | 当前实现与切换条件 | 验证入口 |
| --- | --- | --- |
| OpenAI 兼容 Chat | 通用适配器调用 pi-ai。智谱、Ollama 和声明为兼容协议的供应商从运行时注册表接入。DeepSeek、Kimi 和百炼的兼容套餐沿用各自的模型参数、端点与能力约束。公开流保留工具调用 ID、增量、终止原因及用量。流中出现结构化临时限流时，首次输出前可选符合准入的其他连接。已经输出内容的回合保留正文并以终止错误结束，不重新发送。 | [运行时注册表](../src/api/ai-gateway/providers/ProviderRuntimeRegistry.ts) · [Pi Chat 合同](../tests/api/ai-gateway/PiCompatibleChatRuntimeAdapter.test.ts) · [工具流](../tests/api/ai-gateway/CompatibleChatToolStreaming.test.ts) |
| OpenAI API Key 的 Responses | 普通 API Key 使用 Pi 的 Responses 适配器。OpenAI SDK 7.59.0 用受控上游验证了流式和非流式输出项、工具和用量。达到输出上限时，响应与尚未完成的消息均标为 `incomplete`。首次输出后的中断保留已发出的内容，由 SDK 收到错误，上游收到一次请求。 | [OpenAI 分派](../src/api/ai-gateway/providers/OpenAiRuntimeAdapter.ts) · [Responses 合同](../tests/api/ai-gateway/PiOpenAiResponsesRuntimeAdapter.test.ts) |
| Anthropic Messages | 官方 API Key、自定义 Anthropic 兼容端点及百炼 Coding Plan 的 Messages 调用由 Pi 1.7.0 发起。Gateway 保留公开请求格式、端点校验和重试预算。Cloud 收到的 Messages 事件仍由接收端解码，不会再向供应商发请求。本地 HTTP 夹具验证了上游分块过载状态、超长帧和脱敏。官方 Anthropic SDK 0.129.0 在使用受控上游的隔离 Gateway 上通过了流式与非流式验收。具名 SSE 保留内容块边界和顺序，两个连续思考块各自保留签名，工具保留 ID 和参数，终态保存缓存用量与停止原因。发出正文后的中断保留已收到内容，由 SDK 收到错误且上游只收到一次请求。Claude Code 的个人订阅单独在执行器上验收。 | [Anthropic](../src/api/ai-gateway/providers/AnthropicRuntimeAdapter.ts) · [自定义端点](../src/api/ai-gateway/providers/CustomRuntimeAdapter.ts) · [百炼套餐](../src/api/ai-gateway/providers/BailianRuntimeAdapter.ts) · [公开协议回归](../tests/api/ai-gateway/ProtocolFrontends.test.ts) |
| Claude 订阅 | 直接订阅接入显示为不可用。既有连接可在原 Account 下管理或撤销，模型列表、推理、刷新和额度读取遵循同一套准入声明。旧记录缺少套餐字段时也会识别出订阅。普通 Anthropic API Key 继续走 Messages。官方 Claude Code 会话与实际账号权限由 ACP 执行器单独验收。 | [套餐准入](../src/api/ai-gateway/providers/OfferingAuthorization.ts) · [旧凭据与运行时验证](../tests/api/ai-gateway/AnthropicSubscriptionRetirement.test.ts) |
| ChatGPT 订阅 | OpenAI 服务商下的订阅套餐目前不可用。已移除旧 Codex 通道的推理、模型发现、额度查询和本机登录态导入。当前本机装配复用同一套餐准入、连接管理、模型列表和 Gateway 路由。浏览器授权仅在已验证的执行宿主与所选 Pod 范围内使用，连接条目登记在本机，令牌由本机加密仓储保管。隔离测试验证了授权、指定账户的刷新、模型发现、推理和撤销后的拒绝。实际启用仍需确认 Xpod 应用身份、套餐推理权限、部署与用途范围，并完成获授权账号的真实推理。 | [套餐准入](../src/api/ai-gateway/providers/OfferingAuthorization.ts) · [本机装配](../src/api/ai-gateway/connect/InstalledChatGptPlan.ts) · [装配测试](../tests/api/ai-gateway/InstalledChatGptPlan.test.ts) · [旧凭据回归](../tests/api/ai-gateway/OfferingDormancyCutover.test.ts) |
| 凭据及刷新 | 每条 Pod 连接映射为独立的 Pi 凭据视图。凭据仓储负责刷新认领和轮换提交。Gateway 客户端身份、Pod 访问和供应商凭据分别验证。撤销、取消及跨进程刷新需使用同一个连接版本核对。 | [Pi 连接凭据](../src/api/ai-gateway/credentials/PiConnectionCredentialStore.ts) · [凭据测试](../tests/api/ai-gateway/PiConnectionCredentialStore.test.ts) · [Gateway 客户端测试](../tests/api/ai-gateway/GatewayApiKeyAuthenticator.test.ts) |
| 执行器与模型独立性 | macOS arm64 的 .31 私有 API 由签名 CLI 启动，在真实隔离 Local Pod 中分别用 Bun 和 Node 验证五个状态。受控 ACP 执行器在注册前、注册后、执行中、失败后和撤销后，模型列表、已存连接和模型选择保持一致。每个状态都完成一次普通 Chat，模型上游未收到 ACP 正文。获授权的真实执行器和全供应商回归仍待验收。 | [Local 启动与 Gateway 回归](../tests/integration/ApprovedNativeAcpStartup.integration.test.ts) |
| 路由、额度、公开协议与网络 | Gateway 继续处理用户/Pod 边界、调用用途、连接选择、亲和、冷却和公开协议。供应商调用使用本次请求绑定的凭据和受控 HTTP 传输。额度读取有独立的能力注册表。429 验收区分可重试的限流与套餐耗尽。轮询和故障转移使用本次协议的实际端点与套餐。同优先级连接在受控的两个 Gateway 实例间共享 Redis 轮询状态。Messages 实测同端点可接替，异端点仍保有原始 429 和 Retry-After。HTTP 日期形式的冷却由两实例共享，其他 Pod 上的同名连接仍可用，原连接在 Redis 到期后重新参与。安装态 Pi 由 Gateway 管理模型请求的重试预算，实际 SDK 在 503 或请求中途崩溃后均未重新发出该请求。Cloud 转发和部署模型共用流式解码。响应头、首个有效事件和后续事件各有等待窗口，只有有效内容、推理或工具事件才延长窗口。两条路径的本地 HTTP 夹具均通过了持续输出、截断、空闲、取消及 HTTP 状态与 Retry-After 透传测试。 | [路由](../tests/api/ai-gateway/ModelRouter.test.ts) · [额度](../tests/api/ai-gateway/ProviderQuotaAdapters.test.ts) · [公开协议](../tests/api/ai-gateway/ProtocolFrontends.test.ts) · [HTTP 传输](../src/api/service/provider-http-transport.ts) |
| 直接 Pi 推理的流式超时 | 响应头、首个有效事件及后续空闲的默认窗口分别为 30、60、60 秒。有效正文、推理或工具增量会延长空闲窗口，注释和空增量不会。macOS arm64 桌面预览 `0.0.0-pi17-validation.24` 在 Bun 和 Node 上均完整输出约 36 秒，约 34 秒时收到首段也可正常结束。仅有心跳或已输出后再无有效内容时，在约 60 秒的空闲窗口结束。测试中的三种断连时机均在 1–3 毫秒内关闭受控上游。`2ba18679e` 的本机复验覆盖响应完成后解除信号监听，以及正文、推理或工具增量输出后的单次上游调用。 | [流式测试](../tests/api/ai-gateway/PiInferenceLiveness.test.ts) · [Gateway 断连测试](../tests/gateway/downstream-disconnect.test.ts) |
| 模型目录、平台模型、向量操作 | 目录发现、用户选择和部署供应的模型分别提供事实。单个目录读取失败时保留其他来源的已确认模型。自定义服务组按成员保存既有模型引用，部分写入成功和原有失效选择都能在重新读取后保留。逐连接选择使用共享 Models 关系保存，普通凭据与宿主连接各有稳定的引用。已用 Models 0.2.64 本地候选验证旧数据和新选择读回，公开依赖仍待发布验收。平台模型需在 Cloud 和 CN 身份加本机 Pod 两种部署验证可见性和真实调用。向量操作保留自己的模型能力与用途准入。 | [模型列表投影](../tests/api/ai-gateway/GatewayModelProjection.test.ts) · [平台模型桥接](../tests/api/ai-gateway/CloudGatewayModelsClient.test.ts) · [逐连接存储契约](issues/2026-11-28-ai-connection-model-selection-relation.md) · [向量模型](../tests/ai/EmbeddingModelPolicy.test.ts) |

## 桌面与账号

| 界面 | 归属及验证边界 | 验证入口 |
| --- | --- | --- |
| 服务商与连接 | 服务商归组保留每条连接的身份、端点及模型选择。已知 OpenCode Go 连接从同一个入口管理。签名桌面预览 `0.0.0-pi17-validation.24` 的真实 Electron 窗口在隔离 Pod 上显示一个 OpenCode Go 服务商、两条连接和一条合并后的共享模型。页面重载后重新发起授权，沿用现有账号会话，无须再次输入密码，原有连接与模型均可读回。实际窗口停用共享模型后，两条连接各自的共享选择都从 Pod 移除，独有选择仍在。页面重载后重新启用，两个原资源引用均恢复。受控模型发现下，第一条连接保存失败时，第二条仍可以把新模型写入真实测试 Pod，界面保留错误提示。已修复整组重试成功后仍保留旧提示的问题，已在从 DMG 安装的本地签名桌面预览 `0.0.0-pi17-validation.25` 中复验。重试成功后两条连接的模型均从测试 Pod 读回，旧提示清除，已有模型选择均保留。不同协议或不同策略的自定义连接分别呈现。隔离的真实 Native Local Pod 验收使用两条同一端点的连接。Chrome 在侧栏看到一个 OpenCode Go 入口及一条共享模型，开关分别写入两个成员的模型资源。收到真实 Solid WebSocket 通知后当前页面更新，重新加载仍能读回各自的选择。刷新验收使用受控的供应商发现响应并模拟一条成员的 Pod 写入失败，该成员文档保持原样，另一条成员的新模型可见，失败提示保持显示。 | [连接分组](../packages/ai-connections/test/custom-provider-groups.test.ts) · [服务商交互](../packages/ai-connections/test/interactions.test.tsx) |
| 平台和个人模型 | `linx`、`linx-lite` 的部署来源及调用资格由 Gateway 提供。桌面在模型列表中显示这些事实，同名模型按供应商和连接关系处理。分别记录目录可见性、用户选择和实际调用结果。 | [部署供应的模型](../tests/api/ai-gateway/DeploymentBuiltinConnection.test.ts) · [桌面 Gateway 读取](../ui/src/pages/settings/ai-config/AiConfigContext.gateway.test.tsx) · [Pod 模型页面](../ui/src/pages/pod/PodPage.models.test.tsx) |
| Solid 客户端凭据 | 账号总览按当前 Account 授权读取已有凭据元数据。macOS 桌面预览 `0.0.0-pi17-validation.24` 以原包静态资源完成 Chrome 复验。账号本人能看到凭据标签和实际 WebID，响应省略 secret。匿名读取返回 401，其他账号读取返回 403。空列表、详情读取失败和返回数据缺项各有对应状态。 | [账号总览的凭据列表与错误状态](../ui/src/pages/AccountPage.test.tsx) · [账号权威绑定](../ui/src/auth/account-client-credentials.test.ts) · [Cloud 凭据签发与交换](../tests/integration/CloudClientCredentialVisibility.integration.test.ts) |
| 定时任务的执行位置 | 任务界面从当前设备给出的已审核列表选择执行器和工作区。多个工作区由用户决定，提交绑定准确的设备、执行器和工作区。设备或授权变化后，旧选择需重新确认。Chrome 验收核对了原本被拒绝的 Pod 根目录、实际选中的已审核工作区，以及没有授权工作区的执行器。 | [任务表单](../packages/tasks/src/TasksPanel.tsx) · [任务表单回归](../packages/tasks/test/TasksPanel.test.tsx) · [安装态设备授权](../tests/integration/InstalledAcpDevice.integration.test.ts) |

### 供应商注册

OpenAI 兼容的推理供应商通过运行时描述中的 `runtimeProtocol: 'openai-compatible'` 使用通用适配器。特殊上游协议通过服务端组装 `ProviderRuntimeRegistry` 时传入 `additionalAdapters`。每个适配器实现同一推理接口，供应商须先有目录描述。注册时拒绝未知供应商和重复适配器。受控网关测试验证了两条路径的模型列表和 Chat 调用。正式制品仍待复验。[网关注册回归](../tests/api/ai-gateway/AiGatewayService.test.ts)

连接界面从共享目录读取供应商标识、名称和地址，已有说明文字由 applet 提供。隔离测试只在目录增加一条合成供应商声明，通过客户端标识校验、侧栏选中及通用详情页模型显示。未声明的标识仍在客户端被拒绝。 [供应商目录](../packages/ai-connections-runtime/src/contract/provider-directory.ts)

## 本地执行与恢复

| 路径 | 保存与恢复合同 | 验证入口 |
| --- | --- | --- |
| 已选择设备执行的 Pi 会话 | pi-durable 持有本机正文、提交和恢复点。设备确认前用稳定的请求 ID 重送。重新打开浏览器可从本机待发队列继续，派发前重新核对原配对设备的权限，两个传输回执均丢失时保留正文，直到该设备返回匹配回执。隔离的真实 Native Local Pod 验收确认后续回合继续原 Pi 会话，同一请求重送返回原回执，Pod 记录状态与归属。Pod 投影独立推进游标，审批重连时按执行尝试对账。 | [持久宿主及接管](../tests/service/PiDurableHarnessHost.service.test.ts) · [审批重连](../tests/service/LocalPiApprovalReconcile.service.test.ts) · [真实 Pod 投影](../tests/integration/PodRunProjection.integration.test.ts) · [配对续作](../tests/e2e/paired-pi-continuation.spec.ts) |
| 工具副作用与恢复决策 | 持久宿主在注册时保留显式恢复策略，未声明的设备工具和扩展工具按不可确认处理。工具写入后进程退出时，同一回合重启后会等待用户确认、重试或放弃。独立进程退出与重开测试还验证了重启上限、幂等重试和已生效操作的对账。安装态 Pi 已接入审批。`list_workspace_directory` 读取当前目录的直接子项元数据，`read_workspace_file` 读取指定的文本文件。工作区工具按当前 Run、执行尝试和工作区核对本机保存的 Pod 授权。`write_workspace_file` 获得所有者批准后才创建或覆盖文件。`edit_workspace_file` 获批后只替换一次匹配的文本，保留文件的其余内容和媒体类型。两种操作都使用条件写入，发生冲突时保留当前文件。进程退出或响应丢失后，读回确认文件已包含预期内容就完成原操作。无法确认时等待所有者决定，重试沿用原写入条件。Task 页的确认、重试、放弃信号核对原执行设备与 Run 尝试。隔离的真实 Native Local Pod 验收覆盖第二个设备拒绝写入、旧尝试拒绝和原尝试恢复。旧工具的分类及当前接入见下表。 | [安装态工具注册](../src/api/runs/PiDurableDeviceModule.ts) · [工作区写入](../src/api/runs/PiDurableWorkspaceWriteTool.ts) · [跨进程工具回归](../tests/service/PiDurableCrashPolicies.service.test.ts) · [工具策略和 signal](../src/api/runs/PiDurableToolRecovery.ts) · [旧工作区工具](../src/api/runs/PiAgentRuntimeDriver.ts) |
| 用户选定的文件交付物 | 桌面读取并上传文件前需要用户确认。目标是当前 Pod 内指定的文件地址。写入回执丢失后，重试核对同一地址和字节；已有不同内容时保留原文件。用户可以再选择把已保存的链接加入交接。真实临时 Pod 测试核对所有者读回和其他账号的读取权限，浏览器用例检查这两次选择。 | [文件选择与保存](../ui/src/pages/tasks/RunDeliverableFile.tsx) · [受身份验证的 Pod 读写](../tests/integration/SelectedDeliverablePod.integration.test.ts) · [浏览器交接](../tests/e2e/device-run-outbox.spec.ts) |
| 旧 Pod 会话 | 原会话可沿既有 ChatKit 路径继续。显式本地续作只导入选中的用户或助手正文，核对原 Pod 和 Thread，并以稳定请求 ID 去重。切换不会迁移历史工具操作。在 `709e6b940` 的隔离 Local Gateway 复验中，服务重启后以相对 ID 和绝对 IRI 分别经 GET 和 POST 读到同一条已保存的续作消息。所有者签名读取的 Pod Turtle 返回相同正文，读回用例的模型请求数为 0。 | [迁移读取](../src/api/chatkit/LocalPiThreadHistory.ts) · [ChatKit 续作](../tests/service/LocalPiChatKit.service.test.ts) |
| 托管 Pod 的设备恢复 | 只有 Pi 执行器的 mini 也会确认配对并持有本机存储锁。新任务需要本进程收到的有效配对确认。已接收的任务按原设备、WebID、Pod 和记录的任务授权恢复。隔离验收模拟 Pod 离线十六分钟后重启 mini，原任务执行一次，恢复连接后补写状态并返回原回执。恢复前撤销授权会阻止模型请求和状态写入，本机回执仍可保留。关闭时等当前配对请求结束再释放状态。 | [托管配对与存储](../src/api/runs/ManagedRunPodBindings.ts) · [启动、授权与关停](../tests/service/ManagedPiRuntime.service.test.ts) · [授权与恢复](../tests/service/ManagedPiAdmission.service.test.ts) · [关停回归](../tests/service/ManagedPiLifecycle.service.test.ts) |
| 托管执行及整轮重试 | 已配置的旧 Pod 会话接受显式新消息，已有历史可读。新建 Pi Agent 会话须通过本机设备准入，失败会在写入 Thread 和首条正文之前返回。未迁移的定时任务仍可通过共享占用处理本次到期回合。迁移时先保住当前占用和设备绑定，再按最新状态推进调度。两条路径使用同一到期回合身份，重送读回原 Run。已验证旧调度器和设备分别先到时均只执行一次，以及旧路径认领后中断可恢复原 Run。正式部署仍待验收。 | [ChatKit 新建入口](../src/api/chatkit/service.ts) · [本机任务调度](../tests/integration/InstalledPiScheduling.integration.test.ts) · [托管 Pod 调度](../tests/integration/InstalledPiManagedScheduling.integration.test.ts) · [旧调度中断恢复](../tests/integration/LegacyScheduledOccurrenceRecovery.integration.test.ts) |
| 向量索引作业 | 按批次保存进度和核对用途准入。Pod 返回暂时失败状态或读取中断时保留已完成的进度，有 Retry-After 时按服务器时间重试。隔离的真实 Inngest 在批次中杀掉 worker 后重新投递同一作业，只读取未完成的资源。同一 Pod 的第二个作业等到占用的批次释放后执行。交互优先级由 Gateway 调度测试验证。 | [索引作业](../tests/api/ai-config/InngestAiIndexRebuildService.test.ts) · [Pod 索引重建](../tests/api/ai-config/PodSearchIndexRebuilder.test.ts) |
| Claude、AGY 原生执行器 | 原生客户端保存自己的会话。用户在执行设备上主动查看历史后，Xpod 检查本机来源、Pod、工作区及已有执行尝试，通过 ACP `session/load` 读取。这个操作不会创建会话或提交回合。已清除的本机历史返回不可用。设备启动沿用宿主网络和沙箱。真实回合、审批、取消、恢复及实际认证模式按执行器分别验收。 | [已审查执行器的装配](../src/api/runs/createReviewedAcpInstallation.ts) · [本机启动](../tests/integration/ApprovedNativeAcpStartup.integration.test.ts) · [设备投递和历史查看](../tests/integration/InstalledAcpDevice.integration.test.ts) · [历史回放](../tests/service/AcpSessionHistoryReplay.service.test.ts) |

### 旧工作区工具与持久执行注册

| 旧工具 | 恢复类别 | 持久设备上的接入 |
| --- | --- | --- |
| `read` | 只读 | `read_workspace_file` 读取已授权工作区中的文本，使用现有大小及行数限制。 |
| `ls` | 只读 | `list_workspace_directory` 返回已授权目录的直接子项。 |
| `grep`、`find` | 只读 | 目前由旧会话的只读工具集提供。接入本机持久执行时需按当前 Run 和工作区授权限制遍历范围及输出。 |
| `write`、`edit` | 可对账 | 批准后按原条件写入。恢复时先读回目标内容，结果无法确认时等待所有者。 |
| `request_approval` | 幂等 | 以同一工具任务键取回审批记录和 signal。重启重入时沿用原记录和截止时间。 |
| `bash` | 不可确认 | 目前由旧会话的编码工具集提供。本机持久执行若接入，按不可确认操作恢复，等待所有者决定。 |

### 外部执行器验收

macOS arm64 隔离测试已用 [Claude ACP 0.112.0 官方独立包](https://github.com/agentclientprotocol/claude-agent-acp/releases/tag/v0.112.0) 验证同目录的适配器和 Claude Code 2.1.331。Xpod 校验了两个可执行文件，Seatbelt 探针确认授权工作区可写、工作区外的探针文件不可读写，ACP 握手协商出 prompt、cancel、session/load 和 session/resume。

[AGY 官方 CLI](https://antigravity.google/docs/cli/acp/) 1.5.18 的 macOS arm64 包的 SHA-512 与 Google 发布清单一致，macOS 签名校验通过。隔离环境中，`agy acp --help` 以 0 退出并在标准错误显示用法，ACP v1 初始化正常完成。两项测试均确认进程组已回收。Claude 和 AGY 的执行器选择使用经过审核的 ACP 入口。真实登录、授权工具回合及适用计费仍待分别验证。

在 macOS arm64 隔离 Local Gateway 上复验本机已签名的 AGY 1.5.20 时，已审核文件 `agy.real` 的帮助标题使用该文件名。探针现在接受官方命令名或已固定摘要的可执行文件名，再实际进行 ACP 协商。AGY 1.5.20 声明加载和恢复会话能力。经真实 Pod 凭据读取执行器目录时，AGY 与 Claude ACP 0.112.0 均为已安装、已探测、认证未知、真实运行未验证。写入和移除作用域内的执行器审核配置期间，`/v1/models` 内容一致，三次受控普通 Chat 均收到有效回复。这一验收使用隔离原生目录，没有进行供应商登录或真实授权回合。

执行器目录与实际启动使用同一套能力准入。已完成 ACP 协商但缺少必需能力时，目录报告原因并阻止选择，同时省略恢复会话的提示。任务页和 AI 连接页分别验证了缺少必需能力时的提示，登录和真实运行状态保持独立。现有任务仍显示保存的执行器和设备绑定。

Linux arm64 隔离测试使用 Google 发布清单验证 AGY 1.5.18，并用 GitHub 发布记录验证 Claude ACP 0.112.0。支持用户命名空间与独立 `/proc` 挂载的环境中，两个官方执行器通过 Bubblewrap 完成相同的离线 ACP 协商，进程组均已回收。缺少适用的 `/proc` 挂载时，受限测试环境中的 Claude 版本探测结束并拒绝启动。Bubblewrap 先挂载会话临时目录，再以只读方式挂载获准的执行器和伴随程序。测试确认其中位于宿主机 `/tmp` 下的单个文件可以使用，挂入整个宿主机 `/tmp` 的请求会被拒绝。[沙箱实现](../src/api/runs/AgentProcessSupervisor.ts) · [启动回归](../tests/api/runs/AgentProcessSupervisor.test.ts)

真实 Gateway 的验收分别记录所测版本、所选 Pod 的读写、客户端认证、模型列举和一次收到有效内容的 Chat 请求。服务打包或受控上游测试的记录留在各自的验收项中。

## 部署核对

新建 AI 定时任务须在当前 Pod 中选择已验证的执行设备和运行器。`POST /api/tasks` 缺少 `deviceId` 或 `runner` 时，在保存任务之前拒绝请求。已有任务沿自身的绑定和兼容路径运行。 [任务入口](../src/api/handlers/TaskHandler.ts) · [本机 Pod 调度验收](../tests/integration/InstalledPiScheduling.integration.test.ts)

定时任务审批验收会实际启动 Pi。候选容器和桌面使用各自平台的可选 `pi-durable` 包。发布前须确认验收环境使用的模块仓库提供已审核的包，并核对安装和运行的版本与摘要。常规启动继续按需加载，直至首次授权运行才安装模块。 [可选模块分发](module-distribution.md#本机-pi-持久会话模块)

1. 按发布流程保存候选源码提交、服务镜像 digest、桌面版和各平台可选模块的校验值。服务配置按 Cloud、Local、Standalone 的实际运行模式验证。桌面和服务启动后先核对已加载的 Pi SDK 版本。首次获授权的 Pi 回合按目标平台加载可选模块。用空安装目录验证缺失和校验失败时的提示，再安装候选并确认已校验的模块能离线重用。复用已验收的原生组件。[发布流程](RELEASE.md) · [模块分发](module-distribution.md)
2. 在待切换的 Gateway 上，分别取得目标 Pod 读写、客户端认证、模型列举和有效 Chat 回应的证据。Cloud 和 CN 身份加本机 Pod 场景分别核对 linx、linx-lite 的可见性、授权和实际路由。用持续输出超过等待窗口的受控流核对正常完成，再验证空闲、断连和取消，记录每次的出站请求数。套餐与外部执行器只在本次实际核实的账号、部署和用途范围内启用。[Gateway 验收](cli-dev-testing.md)
3. 分别选取本机 Pod 和 Cloud Pod 的设备会话做一次重启恢复。核对已接收的请求 ID、原设备绑定、Pod 状态与审批对账，确认恢复后的出站请求数符合原回合的记录。旧 Pod 会话沿原路径验证继续操作。从旧会话发起本地续作时，核对所选历史只导入一次。[设备接收及投影](../tests/integration/PodRunProjection.integration.test.ts) · [本地续作](../tests/service/LocalPiChatKit.service.test.ts)

### Pi 1.7 候选的验收状态

| 验收范围 | 已复验的行为 | 正式切换前需要的证据 |
| --- | --- | --- |
| 服务与桌面制品 | Pi 1.7.0 的 API 预览 `0.0.0-pi17-validation.23` 在 Bun 和 Node 上均通过隔离 Cloud 与 Standalone 的 Pod 读写、鉴权、模型列表和实际 Chat。Standalone 由自身签发身份，部署状态未注册为托管节点。使用同一归档在两个隔离 Cloud 环境分别注册 Bun 和 Node Local 节点，验证了私有 Pod 读写、`linx` 与 `linx-lite` 路由，以及签发方与配对地址不一致时客户端在发出请求前拒绝。部署方公共目录遵循已验证 Solid 身份合同。[平台连接规范](ai-connections-product-spec.md) macOS arm64 安装包 `0.0.0-pi17-validation.24` 实测了按需加载及重启后的审批批准、拒绝和到期。批准只写入一次，拒绝和到期保留原文件与 ETag。 | 在实际分发的服务和桌面上分别核对版本、源码与制品摘要，按目标部署执行上面的 Gateway 四项验证。 |
| 分发原件 | API 预览 `0.0.0-pi17-validation.23` 的独立复验核对了 68,956 个源码包成员。17 份保留原件通过离线校验，补齐 `@bufbuild/protobuf@2.13.0` 后剩 54 个源码包原件缺口。运行时仍缺 12 个包的原件，严格复验拒绝通过。对同一份完整源码库存的独立复验中，`drizzle-orm@0.45.2` 的签名 Git 对象证明与既有补件一起通过校验，已归档原件的缺口从 54 项降到 53 项。esbuild 的完整源码归档因含符号链接在解析阶段被拒绝。精简证据已通过签名和 Git 路径校验，随后仍因缺少原生制品的许可清单而被拒绝。 | 对正式候选补齐原件，分别通过源码包和运行时门禁，并记录原件和制品摘要。[API 制品验证](testing/api-bundle-materials.md) |
| 共享 Models | 已用公开 Models 0.2.64 完成 macOS arm64 预览包构建，源码库存与 npm 发行物的 201 个文件逐一匹配。此前本机候选通过逐连接模型选择及浏览器审批。 | 在正式候选实包复验逐连接模型选择、旧数据读取与审批送达。 |
| 外部执行器 | Claude 与 AGY 的已审查运行原件在隔离 Local Pod 上通过 ACP 握手和沙箱探针，目录均显示待验证。Node 22 和 Node 24 的 macOS Seatbelt 子进程另通过五个受控场景，覆盖 AGY 缺少 ACP 子命令、AGY 与 Claude 的协议版本不兼容和会话恢复能力缺失。缺少恢复能力的执行器仍可显示单回合。 | 分别核对已授权账号的文本、工具、审批、取消、恢复与适用计费。[执行器验收矩阵](external-agent-executors.md#7-验收矩阵) |
| ChatGPT 订阅 | 本机受控上游覆盖授权、刷新、推理与撤销。 | 确认真实应用身份、套餐权限、部署和用途范围，并完成获授权账号的真实推理后启用。[模型与订阅验收矩阵](pi-native-provider-integration.md#13-验收矩阵) |

提交 `2ef29fb3a7a344223eb73be9ba4ac18d0ec318fa` 的四平台私有 API 预览各通过包检查、Bun 和 Node 安装启动，以及外置源码包和 838 个提交文件的逐文件校验。解包大小介于 317,491,530 与 317,701,722 字节之间。macOS x64 与 Linux x64 使用 Rosetta，Linux arm64 使用原生 ARM64 Alpine 虚拟机。四套输入收集均因正式准入材料未齐而阻塞。

同一提交的 macOS arm64 本地桌面预览 ZIP 摘要为 `18b71f40e7c112ae6761493644c6816f9dfa21a1feef893be3a5cd75aa33eace`。应用使用本地签名和 staging 保留的 QLever 原件。隔离环境从 ZIP 和同一应用树生成的本地 DMG 分别启动 Local Gateway，验证了应用持有的 CLI 子进程与退出清理。真实 Electron 通过 OIDC 登录独立 Pod，显示一个 OpenCode Go 入口、两条连接及一条共享模型。停用共享模型后保留两个独有选择，刷新后重新启用可恢复两条原始模型引用。本地回环更新源验证了临时签名基线 `.0` 更新到原始 `.1` ZIP，下载校验、应用替换和重新启动均通过。正式制品、正式发布版升级基线及目标部署仍待验收。

同一签名 ZIP 的 Electron 账号总览使用包内原始 CSS 静态资源。隔离 Account 的所有者能读回既有凭据的标签与 WebID，响应省略 secret；另一账号请求同一详情返回 403，匿名返回 401。真实空集合显示空态，详情 503、详情缺少 WebID 和集合缺项均显示凭据读取错误，同时保留 Pod 列表。本次使用隔离账号，正式部署仍按各自签发方复验。

在 `.26` 私有制品的 arm64 和 x64 Gateway 中，同一 Pod 的 Messages 与 Embeddings 使用独立自定义连接时，连接仓储按服务商合并模型，导致 Messages 请求选错连接。已按各连接对应的 Provider 资源读取模型选择，保留服务商级目录合并。修复后的 `.27` 私有 API 归档来自同一源码树 `2a95fbe79596a735e90bca3b99e559d71d63df77`。四个目标各以 Bun 和 Node 安装并启动一次 Gateway。八次均通过认证 Pod 读写、无效客户端凭据返回 401、有效模型列表返回 200，以及流式和非流式 Chat、Responses、Messages 与单条和批量 Embeddings。Responses 另验证了工具 ID、参数、用量与工具结果续作。上游均为受控回环服务。

同一源码树 `ab2a3d7abe6f2531430e8ee8399fdd36b4ccfa15` 的四个 `.31` 私有归档均通过包检查、Bun 和 Node 安装启动，以及归档文件清单和两份 UI 构建原始日志的摘要核对。

| API 架构 | `.31` 已验收的运行边界 | 正式切换前需补的验证 |
| --- | --- | --- |
| macOS arm64 | 原生运行，签名桌面 CLI 启动真实 Local Pod，旧会话续作、重送和跨版本恢复通过 | 正式分发中的同版服务和桌面 |
| macOS x64 | Apple Silicon 上经 Rosetta 运行 API，连接独立的 arm64 CSS 和 Pod。Bun 和 Node 均通过凭据校验、模型列表、Chat、Responses 工具续作、Messages 和 Embeddings | x64 实机及同架构 CSS |
| Linux arm64 | API 原生运行，同机连接虚拟机内转译运行的 x64 CSS。Bun 和 Node 的 Gateway 均在启动后接受 CSS 新签发的凭据并完成受控 Chat | 独立 ARM64 CSS 模块及全原生联合部署 |
| Linux x64 | API 与既有 x64 CSS 都在 ARM64 虚拟机内经 Rosetta 运行。Bun 和 Node 均验证实时身份绑定、Pod 读写、无效凭据拒绝、模型列表及受控 Chat | x64 实机及独立 Linux CSS 模块的联合部署 |

Linux arm64 独立 CSS 使用 [受控原生构建工作流](../.github/workflows/css-native-products.yml) 的 `linux-arm64` 目标。它从同一源码运行 `module-bookworm-gcc12` SDK 生产器，再将该次运行的原始归档交给 CSS 打包。已有 arm64 作业在只读 SDK 执行阶段以非零状态退出，原生归档和 CSS 打包均未执行；现存记录只确认失败阶段。[GitHub Actions 作业](https://github.com/undefinedsco/xpod/actions/runs/43255595337/job/131350122523)

Linux 原生归档由注册的 SDK 工作流调用。构建运行时镜像之前，先校验本次运行的 SDK 镜像摘要、原始归档 ID 与摘要，以及材料清单的大小和摘要。

Linux CSS 打包逐一比对归档解包后的文件和实际原生运行时收据，覆盖主程序、manifest 及全部共享库。缺失、多出的文件和摘要不一致都会在生成 CSS 包前拒绝。ARM64 和 x64 使用相同检查。

联合验收须先读回候选源码对应的原生归档和 CSS 包，校验 run、attempt、目标和摘要，再在原生 Linux arm64 上分别以 Bun 和 Node 启动 API。API 就绪后，用同机 CSS 新签发的凭据读写私有 Pod，逐项检查无效凭据、模型列表和受控 Chat。验收记录同时保留 API 和 CSS 的包摘要、宿主架构及身份存储模式。

Linux 两组实测共用同一个正在运行的 SQLite 身份库，签发和调用期间 Gateway PID 及文件 inode 保持一致。正式 Linux 部署仍需用本次发布的 CSS、API 和身份存储复验。四个归档各缺 11 项运行依赖原件，并使用已验证的私有 Models 0.2.64。正式分发和真实供应商账号继续按部署核对验收。[四平台制品验证](testing/api-bundle-materials.md#pi-17-四平台-api-预览)

### 已安装 API 的协议与向量验收

桌面预览 `0.0.0-pi17-desktop-preview.1`（源码 `2ef29fb3`）的内装 API 在 Bun 和 Node 上通过了 Chat Completions、Responses 和 Messages 的流式和非流式校验。OpenAI Responses SDK 读回用量及函数调用 ID，传回工具结果后收到正常终态。Anthropic Messages SDK 在两种模式均读回两个独立思考块的各自签名、正文、工具 ID 与参数、缓存用量和停止原因。单条及批量向量请求均返回成功。向量请求的模拟 429 回传了秒数和 HTTP 日期，503 不传递无效等待提示，以上错误均省略上游正文。收到上游重定向时，目标端点没有收到调用。该验收使用环回上游，正式制品仍须复验。

### 已安装 API 的轮询与限流验收

macOS arm64 私有 `.27` API 使用验签 CLI、独立本机 Pod 和受控上游，在 Bun 与 Node 各执行三组测试。无亲和的六次请求按两条活跃连接交替，两条连接都取得有效响应。首段输出前遇到临时 429 时，只切换一次，冷却期间跳过受限连接。分别验证了 `Retry-After` 的秒数和 HTTP 日期，日期到期后原连接重新参与轮询。套餐耗尽时，即使另一条连接可用也返回原 429，上游只收到一次调用。已发出正文后再中断，客户端保留已收到的正文，上游同样只收到一次请求。此次实包装机验收的范围是两种响应头格式和受控连接。实际供应商的套餐许可与响应格式仍需按已授权范围验收。

macOS arm64 的 `.31` 私有实包也在 Bun 和 Node 验证了 `conversation_id` 亲和。两段新会话分配到不同连接，同一会话的请求与无亲和请求交错时仍保持原绑定。第一段会话遇到首段输出前的临时 429 后只接替一次。冷却到期后，两条连接重新参与无亲和轮询，已接替的会话仍沿新绑定发送，另一段会话的绑定保持一致。受控 OpenCode Go 套餐耗尽保持 429 和 Retry-After，仅触达原连接。已送出的流式正文在中断时保留，只有一次上游调用。

OpenCode Go 的推理 429 通过 `Retry-After` 给出等待时间，正文中的 `GoUsageLimitError` 和 `metadata.limitName` 标识套餐耗尽及对应周期。额度查询接口另行通过 `resetsAt` 返回各周期的重置时间。当前 Pi 推理路径从失败正文提取错误类型，从响应头读取等待时间。V10 中已声明的正文重试时间字段仍待协议注册及实测。 [OpenCode Go 429 契约](https://github.com/anomalyco/opencode/pull/60284) · [OpenCode Go 额度接口](https://opencode.ai/docs/console/go/#usage)

网关从结构化错误的 `code` 与 `type` 识别明确的额度耗尽标记。即使另一字段是通用限流码，回归仍确认请求停在原连接。有效的 `Retry-After-Ms` 以向上取整的标准秒数返回给调用方，并用于临时限流的冷却。OpenAI Codex 客户端在自身的用量错误协议读取 `resets_at`。Xpod 的 ChatGPT 计划使用公开 Responses 接入，额度耗尽码保留终止语义，重置时间仍采用实际收到的协议提示。[Codex 用量错误格式](https://github.com/openai/codex/blob/main/codex-rs/codex-api/src/api_bridge.rs) · [ChatGPT 计划错误说明](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery)

OpenAI 的公开 API 同时存在单模型和模型族共享的限额。其通用 `Retry-After` 只表示等待时间。百炼的限流诊断也说明同一错误码可能由多个维度触发。当前按连接记录冷却。V10 的单模型冷却仍需有明确适用范围的响应字段或已验证的接入声明，再按该范围落键和验收。[OpenAI 限流](https://developers.openai.com/api/docs/guides/rate-limits#how-do-these-rate-limits-work) · [百炼限流应对最佳实践](https://help.aliyun.com/zh/model-studio/rate-limiting-best-practices)

桌面预览 `0.0.0-pi17-desktop-preview.1`（源码 `2ef29fb3`）使用 ZIP 内装的 API 与 CSS，在 Bun 和 Node 各跑过轮询与会话亲和、HTTP 日期冷却、套餐耗尽三组回环用例。临时限流前没有输出时接替一次，秒数与日期冷却到期均恢复该连接的轮询资格，已接替的会话仍沿新绑定发送。模拟 Go 套餐耗尽时返回原 429 与 `Retry-After`，仅发出一次上游请求。流式正文中断后保留已收到的内容，未重发。当前源码 `e1806740` 的 Gateway、Pi adapter 与流式活性 110 项测试通过。真实套餐连接与正式制品矩阵仍待验收。

### 已安装 API 的回合与同步验收

续作对话框保持打开时，原执行设备的可达状态沿用既有设备发现周期刷新。浏览器回归让另一浏览器打开指向原设备的续作链接。原设备恢复后，仍未输入或发送任务，页面即清除「等待原设备」。设备再次离线后，提示恢复。对照使用修复前的组件，原设备恢复后提示仍停留。回归也覆盖后续向原设备送达、重新配对期间保留待发正文，以及使用选定摘要与交付物在另一设备新开会话。跨设备路线使用受控入口。

实际临时 Pod 和系统 Chrome 验证了交付物写入。使用 OIDC 登录的所有者可以读回文件，另一账号返回 403，匿名返回 401。切换账号后清除未发送的文件草稿，已有文件发生冲突时保留原字节。旧会话回归验证选定历史只导入一次，查看 ACP 历史时不调用模型或工具。

macOS arm64 的私有 `.27` API 通过验签 CLI 启动。在 Bun 和 Node 的本机 Pod 上，并发派发和重送读回同一 Run ID，每个到期回合只执行一次。下一回合取得另一 Run ID，设备绑定及授权保持，时间按间隔推进。两种运行时也都在待审批时强制终止进程树。重启读回同一回合和审批，过期提交返回 412，有效批准返回 205，重复决定仅读取，目标文件只修改一次。

Cloud 场景使用 Node 启动同一 API 制品和独立 CSS，并在隔离 Bun 进程运行 mini 的源码入口。Cloud Pod 接受第一个条件写入后，夹具丢弃其回执。mini 重启前后的游标都保持为 0，保留两条待同步记录。重新连通后以同一次执行尝试对账，读回版本 1 后仅提交剩余状态。Cloud 写入版本分别为 1 和 2，各一次。游标随后推进到 2，待同步记录清空。迟到的待派发状态返回 204，Pod 内容和 ETag 保持一致。该场景使用受控上游，正式托管设备与生产切换仍按部署核对验收。

同一真实 Local Pod 从 `.30` 升级到 `.31` 的实包复验，在 Bun 和 Node 上分别经历三次 Gateway 启动。旧版续作曾因重复同步 `.acr` 而报错，当时已保存用户和助手消息各一条。升级后以同一请求 ID 重送不增加消息或模型调用，新请求只调用一次并写入一对消息。两个过期日志条目保留为待对账，`.acr` 内容及修改时间保持一致。独立旧格式未配置会话也通过重启后重送去重，首次仍明确提示需要运行时。

### Models 依赖的切换顺序

候选版通过共享 Models 的 `aiConnectionModelSelectionResource` 和 `aiConnectionModelSelectionEntryResource` 按连接读写模型选择。已用 Node 和 Bun 读回注册表的 0.2.63 和本机的 0.2.64 候选包。0.2.63 缺少这两个运行时导出，本机 0.2.64 已包含它们。此前验收的本地安装包使用独立构建的 0.2.64 覆盖包。公开注册表现已提供 0.2.64，API 生产器和共享 AI 连接相关工作区已更新依赖与 Bun 锁文件。

合成候选树在干净的 macOS arm64 APFS 工作区运行了标准生产器的本机入口。冻结安装、依赖图核验、共享包构建和依赖状态检查都通过，API 编译在上述两个导出报错。随后仅在隔离工作区替换已安装的 Models 为摘要核对过的 0.2.64 私有候选，Node 成功导入两项，API 编译和预览暂存通过。该次历史构建使用了本机覆盖包。当前锁文件已切换至公开发行包。

Models 0.2.64 的本地候选固定在独立仓库提交 `04bfffdd7dd8`。冻结的 Bun 安装和按 Models 发布工作流执行的 Yarn 安装各通过 247 项测试，并生成字节一致的包。该包在独立消费者中通过 Bun 和 Node 的逐连接模型读回及审批条件写入。该次本地归档包含审批序列化结果检查。

.37 macOS arm64 私有 API 使用新 Models 包和签名桌面 CLI。Bun 与 Node 均从 Gateway 实际读回两份审批静态资源并校验摘要，再在等待审批时终止进程树。重启后读回同一审批和执行回合。旧 ETag 的批准返回 412，有效批准返回 205，重复批准只读取，目标文件只修改一次。Pod 的回合与审批元数据未保存私有编辑内容。

1. 公开注册表返回 0.2.64，下载的归档 SHA-512 与注册表及 Xpod 锁文件相符。Models 的 [v0.2.64 发布作业](https://github.com/undefinedsco/models/actions/runs/46628109970) 与 [CI](https://github.com/undefinedsco/models/actions/runs/46628038429) 均在标签指向的 `e328135adc7b` 成功。注册表元数据未提供 `gitHead` 或独立构建证明。
2. 独立工作树使用 `bun install --frozen-lockfile` 安装成功，Bun 1.4.2 和 Node 24 都从正式安装包加载了两个资源。逐连接模型选择、旧数据读取与审批送达还须在合并后的候选实包复验。
3. `f976a65fb3e954dc32d9d362b9c82a04d59d43bd` 的 macOS arm64 预览包通过冻结锁构建和安装健康检查。公开 Models 0.2.64 的 npm 归档完整性与锁文件一致，归档 201 个文件的库存 SHA-256 为 `475d8f0055087aa4e41d8a375a85a0074ebaffe8b133419c4c81e30a5a9ec22b`，与该预览的源码库存一致。正式候选仍须按上述部署范围验收。[API 预览包验证](testing/api-bundle-materials.md#带补件的-macos-arm64-预览包复验)

### .31 流式等待与取消

macOS arm64 的 .31 私有 API 由签名桌面 CLI 启动，使用独立本机 Pod 和环回上游。Bun 与 Node 各跑三组场景。首次正文在约 34 秒到达时正常完成，持续输出约 36 秒的场景完整交付九段。输出后的空闲窗口约 60 秒，先前内容仍可读，流以错误结束。仅有心跳和空增量时，约 60 秒后返回 504。分别在上游返回头部前、发出心跳后和收到正文后取消，受控上游连接在夹具中均于 5 毫秒内关闭。每个场景只有一次上游请求。源码级活性回归另覆盖推理与工具参数增量，共 53 项通过。

桌面预览 `0.0.0-pi17-desktop-preview.1` 的 ZIP 内装 API 在 Bun 和 Node 上再次通过上述场景。两种运行时首段正文均约 34 秒到达，持续流均完整交付九段。正文后约 60 秒无业务增量时保留已送达正文并结束流，仅有心跳与空增量时返回 504。三个阶段的取消均只发出一次上游请求，受控连接在 5 毫秒内关闭。

同一预览使用两条均已成功响应的连接，分别在客户端已收到推理增量和工具参数增量后注入上游 429。Bun 和 Node 上两类客户端均收到对应增量与流错误，每个请求仅调用一次上游。正式制品矩阵仍须复验。

### 原生 Pod 模型选择

本机 QLever 回归使用真实 Pod 写入并读回连接级模型选择，使用受控上游返回两个供应商的同名模型。OpenAI 的一个来源返回 503 后，新建的桌面存储仍能读回两条独立目录记录和原有成员选择。Gateway 用供应商限定的模型 ID 路由到各自凭据，并拒绝把请求交给只选择了其他模型的连接。[本机 Pod 模型选择验收](../tests/integration/localQleverCredentialRepository.test.ts)

### Cloud OAuth 刷新并发

与 .31 产品树一致的刷新源码在隔离 Cloud 中完成 Bun 与 Node 两进程竞争。独立进程经真实 Account 鉴权读写同一个 Pod，实际只交换一次环回 token，凭据只升一个版本，轮换后的内容完整保存。同进程串行、失败后重新授权、取消及撤销后的迟到写入也通过。此项是源码生命周期验收，正式包准入与真实订阅继续分别验收。

当前源码回归覆盖三种取消时点。上游交换尚未开始时释放认领，独立凭据视图能重新认领。交换已开始且结果未知时要求重新授权，独立视图也无法再用原刷新令牌。已经收到的轮换结果仍完整落库，避免调用方断开后丢失最新令牌。原生本机 Pod 回归另验证了持久版本对旧提交的拒绝，以及两个 Bun 进程竞争时只有一个发出令牌交换。获胜进程退出后，从 Pod 读回完整轮换结果和仅推进一次的版本。[本机 Pod 刷新验收](../tests/integration/OAuthPodRefreshExchange.test.ts)

Gateway 在会话已过期和上游首次返回 401 两条路径，都将请求的取消信号传给 Connect 和令牌交换。排队中的调用者取消后立即离开，持有刷新认领的调用者继续完成。组合回归覆盖 Gateway 到 Connect 的排队取消，并验证设备码与浏览器 OAuth 适配器均把取消信号传到 HTTP 请求。[Gateway 和 Connect 回归](../tests/api/ai-gateway/ProviderConnectAdapters.test.ts)

当前源码在隔离 Cloud 分别用两个 Bun 子进程和两个 Node 子进程复验。两种运行时都使用真实 Account 认证和 Pod，分别触发一次环回交换并成功读回。两种运行时也分别通过了交换前取消、交换中取消后重新授权、供应商失败后重连及撤销后拒绝迟到提交的生命周期检查。

### .33 Cloud 实包

签名桌面 CLI 使用 .33 macOS arm64 API 与 .7 CSS。在 Bun 和 Node 各自独立的 Cloud 测试环境中，PostgreSQL、Redis 和兼容 S3 的存储均为实际服务。两边均通过私有 Pod 读写、无效凭据 401、认证模型列表、流式 Chat 及单条和批量向量请求。受控 Chat 每次只向上游发出一条 Responses 请求，主 UI 的四份静态资源摘要也通过核对。429 和 503 每次只调用上游一次，重定向目的地未收到请求。本轮 Cloud 验收关闭 Inngest，索引冷启动和补投实包证据来自独立 Local 场景。

### .33 Standalone 实包

同一份 .33 macOS arm64 API 归档与 .7 CSS 经签名桌面 CLI 分别以 Bun 和 Node 启动。两个实例独立签发身份并提供授权、令牌与 JWKS 端点，创建自有 WebID 与 Pod，无需注册托管节点。两边均通过私有 Pod 读写、无效凭据 401、认证模型列表、流式及非流式 Chat、单条及批量向量请求。每种 Chat 各发出一次环回上游请求。受控 429 和 503 每次只发出一次请求，错误内容经脱敏，重定向目的地未被访问。四份静态资源摘要一致，两个实例停止后均无残留子进程。本轮关闭 Inngest，上游为测试夹具。

### .31 索引延期与普通 Chat

macOS arm64 的 .31 私有 API 使用签名 CLI、隔离本机 Pod 和真实 Inngest，以默认端口启动。在调度函数完成同步后提交向量重建，Bun 和 Node 均将缺少合格连接的作业保留为排队，写回 `embedding_connection_unavailable` 及下次重试时间。另一位用户看不到该作业，没有发出向量上游请求，期间普通 Chat 正常返回。另一次在首次观测到函数同步之前提交，接口返回 202，但作业在 100 秒内仍停在排队。修复后的源码在真实 Inngest 和隔离 SQLite 中验证了同一作业恢复，补投只执行一次，旧代投递无法领取。两个 PostgreSQL 补投者也均读回同一代，已领取任务不再补投。后续 .33 macOS arm64 私有实包用真实 Inngest 和签名 CLI 分别通过 Bun 与 Node 验收。夹具仅延迟调度回调注册，服务先收件，注册完成后同一作业的下一代自动获得执行。向量连接不可用时记录排队原因及重试时间，普通 Chat 正常完成。 另用 .31 实包收件后停止进程，再在相同账户、Pod 与身份库上启动 .33。Bun 和 Node 均确认旧作业编号不变，由新投递代自动恢复，原有排队状态得以继续推进。

### .34 Cloud 向量索引重建

在 .33 的隔离 Cloud 实包中，手动重建已领取任务，但 RDF 容器传递向量方法时丢失了其服务实例，导致调用失败并重新排队。修复后，.34 使用实际 Inngest 和独立 PostgreSQL，在 Bun 与 Node 上各完成一次手动重建。两边均用账户自己的 Solid 凭据保存索引策略并授予后台任务访问，目标 Markdown 文档各只向环回上游请求一次向量，随后从 PostgreSQL 查回一条模型与维度正确的索引记录。各实例的普通 Chat 也通过。该夹具关闭自动索引，确保向量来自手动重建。另用源码夹具验证 Local SQLite 写入后可在重开时检索。

同一 .34 实包在 Bun 与 Node 上分别验证了批次部分完成后的重启。第一份文档落库后，第二份收到受控 429，作业保存 PostgreSQL 检查点并重新排队。隔离实例随后被 SIGKILL。使用同一 Pod 和后端启动后，由 Inngest 按原作业 ID 补投下一代并完成。第一份文档总共调用上游一次，第二份总共调用两次，最终各有一条 1536 维索引记录。

在 .34 的 Cloud 独立 Inngest 部署方式下，Bun 和 Node 均实测了下一批执行中断。首批的第 100 项检查点已保存，下一批的向量请求等待响应时用 SIGKILL 终止 Xpod。Inngest 进程持续运行。Xpod 重启后恢复原作业及原投递代，已完成文档未重算，最终查回两条向量记录。.34 的嵌入式 Inngest 和 Xpod 同时终止后重启，两种运行时均在 220 秒内未完成原作业，检查点仍在。

向量索引沿用推理网关的等待提示解析和额度错误码识别。使用实际安装的 AI SDK 对环回上游验收时，毫秒提示按标准秒数进入重试时间，明确的额度耗尽类型优先于通用限流码，单次处理只向上游发出一次请求。

### .35 执行租约与双进程恢复

索引批次执行期间续租。正常补投只重新领取租约已到期的作业，保留作业 ID、检查点和已绑定的向量连接，并推进投递代。旧代无法提交检查点或完成状态。正在升级的旧版运行中作业没有租约，保留其状态，重新收到有效回调时才开始续租。部署切换前须先处理遗留的运行中作业。

.35 的隔离 Cloud 配置使用嵌入式 Inngest、PostgreSQL 和 Redis。Bun 与 Node 均在下一批向量请求等待响应时同时终止 Xpod 和调度器。重启后，原作业由第 1 投递代从第 100 项检查点续跑，已完成文档未重算，最终查回两条 1536 维向量。SQLite 已用旧表结构验证迁移和检查点保留。 服务回归还覆盖全文和向量两种重建。在第二批写入检查点前中断，租约到期后补投下一代，已提交批次未重做，旧代回调无法推进原作业。

.36 的 macOS arm64 Local 私有预览使用部署方配置的 OpenAI 端点和内嵌 Inngest。Bun 与 Node 均在第二批向量请求等待响应时终止 Gateway 和调度器，重启后同一作业从第 100 项检查点续跑。已完成文档共请求一次，中断文档共请求两次。两边均从 SQLite 查回两条 1536 维向量，且凭据内另一端点及代理均未收到请求。

### 定时任务的滚动切换

隔离 Cloud Pod 验收中，当前 `staging` 的旧调度器先读取了任务，候选设备随后认领同一到期回合并保存绑定。旧调度器用先前读取的快照继续执行，生成了第二个 Run ID，保存时清除了已提交的设备绑定。候选版本内的旧兼容路径和设备路径都经过共享占用与条件更新，已分别通过先到、重投和过时保存测试。

1. 在切换设备执行前，暂停仍使用旧保存路径的定时调度器，等已领取的回合结束。确认仍能调度该任务的实例都支持 [共享占用与条件更新](pi-native-provider-integration.md#63-定时任务切换竞态修复)。
2. 恢复调度并启用设备分派后，读回共享占用、Run ID、设备接收回执以及任务的设备绑定和下次到期时间。确认本次到期只执行一次，再核对下一回合使用独立 Run ID。如果读回与预期不符，暂停该任务的自动派发，保留当前占用和回执用于对账。

### 本机写者接管

隔离 Local Pod 中，Bun 子进程先持有写锁并把原回合停在审批检查点。第二个进程尝试打开同一份设备存储时被拒绝。终止原进程后，Node 接管并从原检查点恢复。夹具分别丢弃审批回执和已提交状态的响应，复连后原 Run 和 Session 均完成，审批回执按重复送达记账。整个回合只有一个工具结果和两次预期的模型调用。目标设备仍需用正式分发物重复接管验收。[进程接管与 Pod 审批](../tests/integration/PodRunApprovalDelivery.integration.test.ts)

## 回退验收

切换应用版本时保留当前 Pod 数据、本机 SQLite 和会话绑定。用拟回退的准确版本读回当前 Pod 上的凭据版本与原连接标识，并确认沿用旧版本号的写入被拒绝。再用同一个请求 ID 读回已有的本机提交，确认模型调用计数没有增加。任何一项无法证明时先暂停切换，再用兼容版本恢复。

隔离测试以验收树 `f00f1fba443a4` 保存回合，再用 `89d0b679d` 启动旧版本，最后恢复验收树。三个独立 Bun 进程使用同一份本机持久数据库和真实 Local Pod。旧版本的更新和 upsert 均因凭据版本过期而被拒绝，轮换后的凭据和原连接在两次切换后都能读回。同一请求始终返回原回合，三个进程合计只发出一次受控模型调用。部署时须按实际分发包及运行环境复验。
