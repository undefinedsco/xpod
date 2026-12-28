# 个人三层模型网关架构与一期实施规范（Personal 3-Tier Model Gateway）

- 日期：2026-12-28
- 状态：架构与一期实施规范草案（**设计已对齐仓库现状，未实现**）
- 适用范围：Xpod AI Gateway（`src/api/ai-gateway/`）、边缘节点控制面（`src/edge/`、`src/api/handlers/EdgeNodeSignalHandler.ts`）、AI 连接能力模块（`@undefineds.co/ai-connections-runtime` / `@undefineds.co/ai-connections`）以及客户端（LinX Web / Desktop / HarmonyOS NEXT）
- 关联规范：
  - [`docs/extension-abstraction.md`](../../extension-abstraction.md)
  - [`docs/catalog-ownership.md`](../../catalog-ownership.md)
  - [`docs/ai-connections-storage-model.md`](../../ai-connections-storage-model.md)
  - [`docs/edge-node-control-plane.md`](../../edge-node-control-plane.md)
  - [`docs/platform-gateway-models.md`](../../platform-gateway-models.md)
  - [`docs/docker-image-boundaries.md`](../../docker-image-boundaries.md)
  - [`docs/cli-dev-testing.md`](../../cli-dev-testing.md)

---

## 1. 背景与设计原则

### 1.1 为什么是「薄三层路由器」而不是重型分布式推理集群

个人 Pod 用户通常同时拥有三类异构算力：随身端侧设备（手机 / 桌面浏览器）、常驻家庭设备（Mac mini / NAS）以及云端模型服务（Xpod 平台内置容量与用户 BYOK）。用户的真实诉求是：

1. **静音零流量、短句秒回**：语音激活检测（VAD）、声纹预筛、轻量离线转写留在端侧，避免无意义上传音频与网络等待。
2. **家庭算力优先、隐私数据不出域**：家里空闲的 Mac mini / NAS 可承载开源本地模型或音频 sidecar（STT / TTS / 轻量决策 / 小参数 LLM），在局域网或受控隧道内完成推理。
3. **无感兜底、不破坏现有契约**：家庭节点休眠、断网或过载时，按用户策略平滑回退到云端 AI Gateway 或 Pod BYOK；用户无需学习集群调度器概念。

因此本方案**只做薄路由器（Thin 3-Tier Router）**：不做跨机张量并行、不做 GPU 队列编排器、不做权重分发系统，而是最大化复用 Xpod 既有的 OpenAI 兼容入口、Edge Node 心跳/路由表与 `AiGatewayService` 路由管线。

### 1.2 遵循的仓库硬约束

| 原则 | 本文约束 |
| --- | --- |
| **schema / 内容 / 行为归属**（`catalog-ownership.md`） | `@undefineds.co/models` 只维护 schema（实体/属性/枚举）；目录内容归 `@undefineds.co/ai-connections-runtime`（`@undefineds.co/ai-connections` 保留 UI 与薄转发）；交互与拦截行为留在客户端 applet。 |
| **一套接口 + 通用实现**（`extension-abstraction.md`） | 能力广告、路由策略、探测、执行走统一接口与声明式策略字段；**禁止**散落 `if (provider === ...)`、`switch (provider)` 或 UI 按 provider 身份分支。 |
| **用户凭据归 Pod，不进环境变量** | 用户的端侧/家庭后端地址、API Key、代理 URL 均按既有 Pod 凭据模型保存；禁止为个人家庭节点或代理新增服务器环境变量。平台内置容量继续仅由 `DEFAULT_API_BASE` / `DEFAULT_API_KEY` / `DEFAULT_API_MODEL_MAP` 声明。 |
| **最小配置**（`CONFIG_STRATEGY.md`） | 节点身份、在线状态、可达候选地址、云端源站尽量从现有 `nodeId` / `nodeToken` 心跳、OIDC issuer（`resolveCloudModelsGatewayOrigin`）与 Pod 绑定推导；不引入重复别名或冗余开关。 |
| **ID 只表达存储布局**（`ai-connections-storage-model.md`） | 资源 ID 不编码 tier、模态或 offering 分类维度；分层、模态与健康快照通过结构化属性或运行时广告承载。 |

### 1.3 与现有 OpenAI 兼容 API 表面的映射与现状差距

本文不新开私有推理协议，全部复用 Xpod 现有 HTTP 表面：

| 入口路径 | 注册位置 | 当前服务入口 | 当前已有能力 | 当前差距（需在 Phase 1 补齐） |
| --- | --- | --- | --- | --- |
| `POST /v1/chat/completions`（含兄弟协议 `/v1/responses`、`/v1/messages`） | `src/api/handlers/AiGatewayHandler.ts` (`registerAiGatewayRoutes`) | `AiGatewayService.execute()` / `complete()` | 支持 `DeploymentBuiltinConnection`（`xpod-builtin`）、Pod BYOK、`CloudGatewayModelsClient`（Local→Cloud 转发）；`executeWithCredentialFailover()` 仅在 `firstClientEventEmitted === false` 时容错。 | 1. `isCredentialFailoverError()` 仅匹配 `classification === 'rate_limited'`（429），不处理超时/502/503/不可达。<br>2. `canForwardInferenceToCloud()` 仅在无本地凭据/路由未解析时转发，不在 Tier 1 故障时回退。<br>3. 尚无 Tier 调度策略层。 |
| `POST /v1/audio/transcriptions` | `src/api/handlers/AiGatewayHandler.ts` (`handleAudioTranscription`) | `AiGatewayService.transcribeAudio()` + `src/api/ai-gateway/audio.ts` | 已具备 multipart 字节序列化（避开 Bun `FormData` 序列化缺陷）、大小限制（`DEFAULT_AUDIO_TRANSCRIPTION_LIMIT_BYTES` = 25 MiB、`MAX_TRANSCRIPTION_RESPONSE_BYTES` = 10 MiB）、秘密脱敏（`safeAudioUpstreamError`）。 | 1. `resolveAudioTarget()` 直接单次 `router.route()`，无重试/跨层回退。<br>2. `allowPrivateNetwork` 仅在 `this.deployment === 'local'` 为 `true`（`AiGatewayService.ts:663`），Cloud 不能直接访问任意 Pod 声明的私有 URL。<br>3. 需支持无鉴权或本地 sidecar 的 `local-none` / 可选 key 路径与健康探测。 |
| `POST /v1/audio/speech` | `src/api/handlers/AiGatewayHandler.ts` (`handleAudioSpeech`) | `AiGatewayService.synthesizeSpeech()` + `src/api/ai-gateway/audio.ts` | 已具备请求校验（`MAX_SPEECH_INPUT_CHARS` = 4096、`SPEECH_FORMAT_CONTENT_TYPES`）与 `concise-voice` 风格整形（`applyConciseVoiceStyle`）。 | 同 `/v1/audio/transcriptions`：缺跨层路由/回退、缺健康感知；流式响应一旦开始输出字节严禁重试。 |
| `POST /v1/embeddings` | `src/api/handlers/VectorHandler.ts` (`registerEmbeddingRoute`) | `VectorService.embed()` / `embedBatch()` → `AiGatewayService.executePodEmbedding()` | 已复用 `ModelRouter.route({ embedding: true })`、`EmbeddingModelPolicy` 白名单与 `WorkloadAdmission` 交互/索引并发隔离。 | 1. 尚不支持 Tier 1 节点 embedding 能力广告与策略回退。<br>2. 需确认同一向量索引任务**不得**在未显式重索引前跨维度模型静默回退（见 §3.2）。 |
| `GET /v1/models` | `src/api/handlers/AiGatewayHandler.ts` (`handleModels`) | `AiGatewayService.listModels()` + `GatewayModelProjection` | `parseGatewayModelList()` / `CAPABILITY_KEYS` 已支持 `audioTranscriptions`、`audioSpeech`、`embedding`、`fast`、`toolCalls`、`modalities`、`custom_capabilities`；`unionGatewayModelLists()` 已合并 builtin、local 与 cloud 模型列表。 | 缺少可选的运行时层元数据投影（tier、online、health/latency 快照、来源节点摘要），以便客户端在不破坏 OpenAI 兼容性的前提下做 Tier 0/UI 展示。 |

> 说明：现有 `AiGatewayHandler.ts` 的 `POST /v1/responses`、`POST /v1/messages` 与 `POST /v1/chat/completions` 共用 `AiGatewayService.execute()` / `complete()`；分层路由器挂载在 `AiGatewayService` 内部即可同时覆盖三种对话协议，而无需复制三套逻辑。

---

## 2. 三层拓扑与数据流

```mermaid
flowchart TD
  Client["客户端 (HarmonyOS NEXT / Desktop / LinX Web)"] --> T0["Tier 0 · 端侧本地拦截器 (VAD + 声纹 + 许可友好离线 STT)"]
  T0 -- "静音 / 非目标说话人 (零网络流量)" --> Drop["本地丢弃"]
  T0 -- "命中本地能力且策略允许" --> LocalOut["端侧直接返回"]
  T0 -- "需更强模型 / 音频需转写且允许上行" --> Selector["路由选择 (ManagedRouteSelector / 策略)"]

  Selector -- "LAN / P2P / 直连优先" --> T1Direct["Tier 1 · 家庭边缘节点 (Mac mini / NAS · Xpod Local / Runner)"]
  Selector -- "公网入口 / 无法直连家庭节点" --> T2["Tier 2 · 云端 Xpod AI Gateway"]

  T1Direct --> T1Chat["本地 LLM (OpenAI 兼容后端)"]
  T1Direct --> T1Audio["外部 HTTP Sidecar (STT / TTS · GPL 进程隔离)"]
  T1Direct --> T1Other["本地 Embedding / 轻量决策后端"]

  T1Direct -. "不可达 / 超时 / 502 / 503 且策略允许云回退" .-> T2
  T2 -- "经已验证控制面/隧道路由 (禁直连任意私网)" --> T1Direct

  T2 --> Builtin["平台内置容量 (DeploymentBuiltinConnection: linx / linx-lite)"]
  T2 --> BYOK["用户 Pod BYOK (AiGatewayService + ModelRouter + ProviderRuntimeRegistry)"]
  T2 --> CloudRelay["Local → Cloud 转发 (CloudGatewayModelsClient)"]
```

### 2.1 各层职责边界

#### Tier 0 · 端侧本地（On-Device Local）
- **载体**：HarmonyOS NEXT 原生端、Xpod Desktop 宿主、LinX Web（WASM / WebGPU）。
- **职责**：
  - 实时 **VAD**（语音活动检测）与可选的 **声纹预筛**（本地完成，静音与非本人语音**零网络请求**）。
  - 轻量级、**宽松许可证**的离线 STT / 唤醒 / 意图初筛。
  - 在发起远端请求前结合当前 `RouteSet`（`src/edge/reachability/types.ts`）判断能否经 `loopback` / `lan` / `p2p` 直达 Tier 1，避免无谓绕行 Cloud。
- **不做什么**：不在端侧保存云端平台密钥；不打包任何 GPL-3.0 推理运行时。

#### Tier 1 · 家庭边缘节点（Home Edge Node）
- **载体**：Mac mini、NAS 或常驻家用 PC，运行 Xpod Local / Runner 与 `EdgeNodeAgent`（`src/edge/EdgeNodeAgent.ts`）。
- **暴露方式**（两种均复用现有机制，二选一或并行）：
  1. **Edge Node 控制面 + 隧道/直连路由**：通过 `POST /v1/signal` / `POST /v1/signal/heartbeat`（`src/api/handlers/EdgeNodeSignalHandler.ts`）上报节点能力快照、可达候选（`routes`、`directCandidates`、`tunnel`、`reachability`）。控制面写入 `cluster_node.metadata`（`src/identity/drizzle/EdgeNodeRepository.ts`）。
  2. **Pod 自建 OpenAI 兼容 Provider**：在 Local 部署内通过既有 `custom` / `openai-compatible` offering（`packages/ai-connections-runtime/src/contract/provider-catalog.ts` 的 `CUSTOM_DEFAULT_OFFERINGS`）登记本地 sidecar 或本地 LLM（如 `http://127.0.0.1:<port>/v1`）。
- **关键安全约束**：
  - `AiGatewayService.ts:663,1350` 中 `allowPrivateNetwork` 仅对 `this.deployment === 'local'` 开放。**Cloud 部署绝不得根据 Pod 里填写的私网/回环 URL 发起请求**（防止 SSRF）。
  - 当 Cloud Gateway 需要调用用户的 Tier 1 节点时，只能经由**控制面已验证的节点路由**（如已鉴权的 `public-direct`、`user-tunnel` 或 `xpod-relay` 入口，并由节点校验鉴权），且仍须遵守 `ProbeTargetGuard` / 隧道白名单语义。

#### Tier 2 · 云端 AI Gateway / Pod BYOK
- **载体**：现有 `AiGatewayService`（`src/api/ai-gateway/AiGatewayService.ts`）+ `ModelRouter`（`src/api/ai-gateway/routing/ModelRouter.ts`）+ `ProviderRuntimeRegistry` + `CloudGatewayModelsClient` + `DeploymentBuiltinConnection`。
- **职责**：
  - 作为高可用兜底和重推理层，统一提供 `linx` / `linx-lite`（平台内置容量）与用户 Pod BYOK 凭据路由。
  - 在 `local` 部署中，若本地无可用凭据或策略允许回退到云端，复用 `CloudGatewayModelsClient`（携带调用方身份，不写入 Pod、不泄漏本地 key）。
  - 维持既有 `preserveOfferingOf` 语义：同 provider 内 429 轮换不得静默切换计费合约（`src/api/ai-gateway/routing/CredentialRoutingScope.ts`）。

---

## 3. 声明式路由策略、容错语义与能力广告契约

### 3.1 声明式策略（Declarative Routing Policies）

策略通过纯数据描述，**禁止**按模型名或 provider id 硬编码分层逻辑：

| 策略名 (`RoutingPolicyId`) | 默认尝试顺序（仅筛选具备目标模态且健康在线的层） | 典型场景 | 计费/延迟倾向 |
| --- | --- | --- | --- |
| `local-first` | `tier0` → `tier1` → `tier2` | 语音输入预处理、短命令、日常实时转写 | 最快首响应、最低流量 |
| `home-first` | `tier1` → `tier0`（仅当能力匹配时）→ `tier2` | 家庭常驻 Mac mini 跑本地 STT/TTS/LLM/Embedding | 零边际 API 成本、数据尽量留家 |
| `quality-first` | `tier2` → `tier1` → `tier0` | 复杂代码/推理、长文总结、多工具 Agent | 质量优先、断网时优雅降级 |
| `cost-free` | `tier0` → `tier1` → `tier2(free/builtin-only)` | 预算敏感任务、后台非关键批处理 | 拒绝触发付费 BYOK，仅允许免费/内置层（无可用则返回 503/402 语义错误） |

与策略**正交**的隐私边界约束（硬约束，优先级高于策略回退顺序）：

```ts
export type ModelPrivacyBoundary =
  | 'default'      // 允许在策略顺序内按需跨层回退（含 Tier 2）
  | 'local-only';  // 硬边界：请求（含原始音频字节）严禁离开 Tier 0 / Tier 1，禁止回退到 Tier 2
```

> **重要语义**：`local-only` 是硬安全阀，而非偏好提示。当 `privacy === 'local-only'` 且 Tier 0/1 全部不可用时，Gateway **必须**返回明确错误（如 `503` + `code: 'provider_error'` / `details.reason = 'privacy_boundary_blocked_cloud_fallback'`），**严禁**回退至 `DeploymentBuiltinConnection`、Pod BYOK 或 `CloudGatewayModelsClient`。

此外，沿用现有 `AiGatewayService` 契约：
- 若请求显式指定了 `credential` / `credential_id` / `xpod_credential_id`（`GATEWAY_CREDENTIAL_SELECTION_FIELDS`），**关闭跨层回退**，严格命中指定凭据。
- 若请求为 **Embedding** 且用于向量索引写入（`resolveIndexEmbedding` / `runIndexRequest`），**严禁**跨不同输出维度或不同模型的层静默回退，以免污染向量空间；只有同一规范模型 ID、同一向量维度的副本层允许在交互检索前按策略切换。

### 3.2 健康检查、超时预算、熔断与流式安全

全部复用仓库已有原语，避免造第二套轮子：

1. **分阶段超时预算（复用 `src/api/ai-gateway/StreamLiveness.ts`）**：
   - `StreamLivenessWindows` 已将等待拆分为 `responseMs`（等响应头）、`eventMs`（等首个真实业务事件）、`activityMs`（后续业务事件间隔），且仅 `isBusinessProgress()` 规定的业务帧会续期（心跳注释与 `response.started` 不会假续期）。
   - 推荐默认预算（可在节点策略中声明覆盖，属于内部默认值，非必填环境变量）：

     | 路径 / 层 | `responseMs`（连接 + 响应头） | `eventMs`（首业务事件） | `activityMs`（流式空闲） | 说明 |
     | --- | --- | --- | --- | --- |
     | Tier 0 → Tier 1（LAN/P2P） | `1_500` ms | `5_000` ms | `30_000` ms | 局域网快速失败，避免拖慢语音体验 |
     | Tier 1（经隧道/公网） | `3_000` ms | `10_000` ms | `45_000` ms | 覆盖轻量 NAT 穿透开销 |
     | Tier 1 音频 STT / TTS（非流式） | `3_000` ms | — | 总请求 `30_000` ms | 超过即按策略回退或报错 |
     | Tier 2（Cloud / BYOK） | `10_000` ms | `30_000` ms | `60_000` ms | 与 `DEFAULT_INFERENCE_IDLE_MS = 60_000` 对齐 |

2. **健康快照与心跳 TTL**：
   - Tier 1 在线状态由 `cluster_node.metadata.lastHeartbeatAt` 与 `healthProbeService`（`src/edge/EdgeNodeHealthProbeService.ts`）共同判定：建议心跳 TTL = `90s`（3 个常规心跳周期），超时即视为 `offline`，路由器跳过该节点，无需等业务请求撞超时。
   - 对本地 sidecar 的轻量探测（如 `GET /models` 或可配置的 `GET /health`）由 `EdgeNodeAgent` 在本机回环执行并汇总入心跳，**不暴露**内网端口给 Cloud。

3. **熔断与冷却（复用 `SessionAffinityStore` 思路）**：
   - 连续失败阈值（如 3 次超时 / 502 / 503 / 连接拒绝）触发节点级或 `(nodeId, modality)` 级短期熔断（`open`，默认冷却 `30s`，指数退避上限 `5min`），避免每次语音输入都反复等待坏节点。
   - 冷却到期进入 `half-open`：仅放行单次探测或单次业务试探，成功即恢复 `closed`，失败则重新开启冷却。
   - 429 限流继续遵循现有 `retryAfterDelayMs` 与 `router.recordCooldown()`（按 `credentialIri` 隔离，禁止跨 Pod 串扰）。

### 3.3 错误分类与回退矩阵

结合 `src/api/ai-gateway/providers/ProviderRuntimeAdapter.ts` 的 `classifyProviderStatus()` 与 `AiGatewayService.ts` 的现有守卫：

| 错误类型 / 状态 | 示例 / 现有分类 | 允许跨层回退？ | 行为规范 |
| --- | --- | --- | --- |
| 连接失败 / 超时 / DNS 失败 | `ECONNREFUSED`, `ETIMEDOUT`, `UND_ERR_CONNECT_TIMEOUT`, `StreamLiveness` `response` 阶段超时 | **是**（受 `privacy` 与显式凭据限制） | 计入该层熔断计数；切换至下一候选层。 |
| 上游网关/服务不可用 | HTTP `502`, `503`, `504` / `upstream_unavailable` | **是**（仅在**未输出任何客户端事件/字节之前**） | 同上；若 `audio` 已开始流式回传字节或对话已 `firstClientEventEmitted === true`，立即中止报错，**严禁**静默重试或拼接输出。 |
| 限流 | HTTP `429` / `rate_limited` | **受控是** | 同层内按现有 `preserveOfferingOf` 轮换健康凭据并记录 `cooldownUntil`；仅当该层无可用凭据且策略允许跨层回退时才进入下一层（`cost-free` 不得切到付费 BYOK）。 |
| 请求非法 / 能力不匹配 | HTTP `400`, `413`, `415`, `invalid_request`, `invalid_tool_arguments` | **否** | 快速失败（fail-fast），直接返回给调用方；换层只会掩盖客户端 bug。 |
| 鉴权 / 授权 / 需要重登录 | HTTP `401`, `403`, `authentication`, `authorization`, `reauthRequired === true`, 缺少 scope / 未验证 execution grant | **否**（除非本层 `tryRenewCredential()` 单次续期成功） | 按 `AiGatewayService.ts:974-993` 先尝试一次 OAuth 续期并校验重载后的行仍 eligible；仍失败则向用户明确暴露，不得悄悄用另一层账单替用户吞掉鉴权错误。 |
| 客户端主动取消 | `AbortSignal.aborted` | **否** | 立即透传 `AbortError`，不写健康失败、不触发熔断、不发下游请求（对齐 `AiGatewayService.ts:968`）。 |
| 隐私硬边界阻断 | `privacy === 'local-only'` 且 Tier 0/1 无可用目标 | **否** | 立即返回 `503`（`details.reason = 'privacy_boundary_blocked_cloud_fallback'`）。 |
| `cost-free` 无免费层 | Tier 0/1 均不可用且无免费/内置可用模型 | **否** | 返回明确错误，不得回退到付费 BYOK。 |

> **关键分层说明**：现有 `AiGatewayService.executeWithCredentialFailover()` 的 `isCredentialFailoverError()` 仅处理 `rate_limited`（429），确保单一 provider 内不会静默跨越计费边界。**跨层回退（Tier 1 → Tier 2）作为独立的外层编排器挂载在 `executeWithCredentialFailover()` 之上**，只在「未发送首个客户端事件、无 `explicitCredentialId`、策略与隐私边界均允许」时执行。

### 3.4 能力广告契约（Capability Advertisement Contract）

```ts
export type ModelGatewayTier = 'tier0' | 'tier1' | 'tier2';

export type ModelGatewayModality =
  | 'chat'
  | 'stt'
  | 'tts'
  | 'embedding'
  | 'decision';

export type ModelRuntimeLicenseClass =
  | 'permissive'             // MIT / Apache-2.0 / BSD 等，允许端侧或基础镜像按需使用
  | 'proprietary-remote'     // 云端闭源 API
  | 'copyleft-sidecar-only'; // GPL-3.0 等，只允许作为外部独立 HTTP Sidecar 运行

export interface ModelNodeHealthSnapshot {
  status: 'healthy' | 'degraded' | 'offline' | 'unknown';
  latencyMs?: number;          // 最近一次探测或业务请求 RTT（仅非敏感聚合值）
  lastCheckedAt: string;       // ISO 8601
  circuitState?: 'closed' | 'open' | 'half-open';
  errorCode?: string;          // 受控错误码，不含原始响应体或 URL 秘密
}

export interface AdvertisedModelEntry {
  /** 逻辑模型 ID（OpenAI 兼容，如 whisper-small / sensevoice-small / qwen2.5-7b） */
  id: string;
  /** 模型承载的模态列表 */
  modalities: ModelGatewayModality[];
  /** 映射到现有 GatewayModelProtocol（若适用） */
  protocols?: Array<'chatCompletions' | 'responses' | 'anthropic' | 'audioTranscriptions' | 'audioSpeech'>;
  /** 若为 embedding 模型，须声明输出维度以阻止跨维度误回退 */
  embeddingDimensions?: number;
  /** 上下文窗口（对话/决策模型可选） */
  contextWindow?: number;
  /** 许可证与部署隔离声明（用于合规守卫，禁止写死 provider 名判断） */
  licenseClass?: ModelRuntimeLicenseClass;
  isolationMode?: 'in-process' | 'external-http-sidecar' | 'remote-api';
  /** 最近一次测得的单模型健康/延迟快照（可选，缺省继承节点级） */
  health?: ModelNodeHealthSnapshot;
}

export interface EdgeNodeModelCapabilityAdvertisement {
  schemaVersion: '1';
  tier: 'tier1';
  nodeId: string;
  online: boolean;
  reportedAt: string;          // ISO 8601
  ttlSeconds: number;          // 建议 90
  health: ModelNodeHealthSnapshot;
  models: AdvertisedModelEntry[];
  /**
   * 仅声明已通过控制面/节点路由机制暴露的逻辑协议入口标识（例如与 metadata.routes 对齐的 route id），
   * 不直接携带私网 IP/凭据给公网消费者。
   */
  routeIds?: string[];
}
```

#### 与现有协议的对齐方式
1. **Tier 1 心跳承载**：在 `EdgeNodeAgent` 心跳 `metadata` 中增加 `modelGateway?: EdgeNodeModelCapabilityAdvertisement`（或归入 `metadata.capabilities.modelGateway`）。`EdgeNodeSignalHandler.ts` 的 `mergeMetadata()` 已支持 `capabilities` 与 nested `metadata` 落库 `cluster_node.metadata`，同时需补齐结构化校验、数组长度/字节上限保护与 `lastHeartbeatAt` 权威时间戳覆盖（节点不得伪造他人的 `nodeId` 或 `subdomain`，沿用 `EdgeNodeSignalHandler.ts:64-71` 的安全模式）。
2. **`GET /v1/models` 投影（向后兼容）**：保持 OpenAI 标准字段 `{ id, object: 'model', owned_by }` 与现有 `GatewayModelProjection`（`src/api/ai-gateway/models/GatewayModelProjection.ts`）完全兼容。
   - **已有字段直接复用**：`capabilities.audioTranscriptions`、`capabilities.audioSpeech`、`capabilities.embedding`、`protocols`、`modalities`、`custom_capabilities`（`ModelRouter.ts:1388-1450` 已包含 `STT_CAPABILITY_TOKENS` / `TTS_CAPABILITY_TOKENS` 推导逻辑）。
   - **可选扩展命名空间**：可在响应对象上增加可选 `xpod_routing?: { tier: ModelGatewayTier; online: boolean; health?: 'healthy' | 'degraded' | 'offline' | 'unknown'; latency_ms?: number; node_id?: string; isolation_mode?: string }`；未感知该字段的通用 OpenAI SDK 会自动忽略它。

### 3.5 `@undefineds.co/models` 是否需要 Schema PR？

**明确结论：Phase 1A 与 Phase 1B 均不需要向 `@undefineds.co/models` 提交 schema PR。**

理由如下（逐项核对仓库现状）：

1. **节点能力广告属于瞬时运行时遥测，不是用户 Pod 实体**：
   - 在线状态、RTT、熔断状态、可用 sidecar 模型列表随机器休眠和心跳实时变化，权威载体是 `cluster_node.metadata`（`EdgeNodeRepository`）+ Gateway `/v1/models` 内存投影。
   - 按 `docs/catalog-ownership.md` 与 `docs/ai-connections-storage-model.md` §11 的原则，把高频心跳状态写进 Pod `.ttl` 只会制造无意义 RDF 写入与订阅风暴。
2. **家庭本地 STT/TTS/LLM 后端已可复用现有 `custom` / `openai-compatible` 凭据模型**：
   - `CUSTOM_DEFAULT_OFFERINGS`（`packages/ai-connections-runtime/src/contract/provider-catalog.ts:103-133`）与 `credentialResource`（含 `offeringId`）已经能表达用户自建 OpenAI 兼容端点，无需新表或新 URI。
3. **避免违反现有 `ProviderModelType` 约束**：
   - `src/api/ai-gateway/models/ProviderModelType.ts` 已明确说明：Pod `aiModelResource` 的类映射（`@undefineds.co/models` 的 `toAIModelClassUri`）当前只识别 `chat` 与 `embedding`，若强行把 `'audio'`/`'stt'`/`'tts'`/`'decision'` 写入 `modelType` 列会抛 `Unsupported AI model class`。
   - 因此一期严格保持 `DiscoveredProviderModelType = 'chat' | 'embedding'` 不变，把 `stt` / `tts` / `decision` 表达在模型 **capabilities / protocols / modalities**（`GatewayModelProjection.ts` 已内置 `audioTranscriptions`、`audioSpeech`、`modalities`、`custom_capabilities`）与节点能力广告里。
4. **相邻待核验项（非本规范阻塞）**：
   - `docs/ai-connections-storage-model.md` §9.2 曾记录 `@undefineds.co/models@0.2.55` 移除 `credentialResource.metadata` 列导致的静默丢字段风险；当前 `origin/staging` 已升级到 `@undefineds.co/models@0.2.65`（见 `package.json`）。Phase 1B 实施前应先写一条针对 `0.2.65` 的实测验证：确认用户自建 sidecar 的 `baseUrl` / `compatibility` / 自定义模型能力在 Pod 往返读写中是否完整保留；若确认仍缺显式列，应独立发起 models schema issue/PR 修复，**禁止**在 Xpod 业务层绕过或拼接字符串 ID。
5. **未来何时才可能需要 `@undefineds.co/models` PR（Phase 2+ 可选）**：
   - 仅当需要**跨设备同步用户持久化的默认分层路由偏好**（例如把 `local-first` / `local-only` 写入 Pod settings）且现有 Pod settings 表没有对应通用属性时，才按规范先提 `@undefineds.co/models` schema 变更。

---

## 4. 许可证隔离边界（强制要求）

本节是合入与发版的**红线**，不存在例外：

| 层次 / 组件类型 | 许可证示例 | 允许的运行形态 | 严格禁止 |
| --- | --- | --- | --- |
| **GPL-3.0 模型 / 推理运行时**（如 Telegram `TinyASR` 等强 copyleft 栈） | GPL-3.0 / AGPL-3.0 | **仅限**独立安装的**外部 HTTP Sidecar 进程**，监听本机回环或家庭内网受控端口，对外仅暴露标准 OpenAI `POST /v1/audio/transcriptions`（或 `/v1/audio/speech`、`GET /v1/models`）。进程间严格通过 HTTP 通信。 | 1. 静态链接或同进程 FFI/动态库加载进 Xpod、桌面壳或移动 App。<br>2. 打入 Xpod 通用服务 Docker 镜像（遵守 `docs/docker-image-boundaries.md`）。<br>3. 作为 MIT/闭源包（含 `@undefineds.co/*`）的直接依赖或构建产物分发。 |
| **Tier 0 端侧运行时**（尤其闭源/商业移动应用，如 HarmonyOS NEXT、桌面壳） | **宽松许可证**：Apache-2.0 / MIT / BSD（如 `sherpa-onnx` + `SenseVoice-Small` 及对应宽松许可 VAD / 声纹模型） | 允许随客户端按需内置或动态下载，须在发版清单中核验权重与运行时双方的许可证（代码宽松但权重非商用同样不合格）。 | 在商业/闭源客户端内嵌 GPL/AGPL 代码或未核验商业许可的模型权重。 |
| **Tier 1 通用网关适配层** | MIT（Xpod 主仓） | 仅消费标准 OpenAI HTTP 协议与声明的 `licenseClass` / `isolationMode` 元数据。 | 为某个 GPL sidecar 在 Xpod 主仓编写专用协议绑定、专用二进制打包脚本或 `if (provider === 'tinyasr')` 分支。 |

**机械守卫建议**：
- 在 CI / 发布校验中为 sidecar 声明保持独立外部安装说明；Xpod 服务镜像构建清单不得包含任何 GPL 推理运行时二进制或模型权重。
- `AdvertisedModelEntry` 携带 `licenseClass: 'copyleft-sidecar-only'` 与 `isolationMode: 'external-http-sidecar'`，便于 UI 展示“外部本地服务”标签及打包合规检查。

---

## 5. 分阶段实施计划（对齐仓库真实路径）

### Phase 1A · 家庭节点能力广告 + Gateway Tier 1 → Tier 2 路由与回退

**目标**：打通最小闭环——Mac mini / NAS 上的 Xpod Local 节点能通过现有心跳上报本地能力；AI Gateway 在 `/v1/chat/completions`（含 `/v1/responses`、`/v1/messages`）、`/v1/audio/transcriptions`、`/v1/audio/speech` 上能按声明式策略路由并在 Tier 1 不可用时安全回退至 Tier 2（或按 `local-only` 阻断）。

| 文件 / 模块 | 变更内容（最小边界） |
| --- | --- |
| `src/edge/reachability/types.ts`（或同目录新模块 `src/edge/model-gateway/types.ts`） | 定义 `ModelGatewayTier`、`ModelGatewayModality`、`ModelRuntimeLicenseClass`、`ModelNodeHealthSnapshot`、`AdvertisedModelEntry`、`EdgeNodeModelCapabilityAdvertisement` 及 `validateModelGatewayAdvertisement()` 纯校验函数（字段白名单、大小与模型数量上限、拒绝非法 URL/秘密字段）。 |
| `src/edge/EdgeNodeAgent.ts` | 在 `buildHeartbeatMetadata()` 支持可选 `modelGatewaySupplier?: () => Promise<EdgeNodeModelCapabilityAdvertisement \| undefined>`，定时探测本机注册的 OpenAI 兼容端点（`GET /models` / `/health`）并上报快照。 |
| `src/api/handlers/EdgeNodeSignalHandler.ts` | 在 `mergeMetadata()` 中对 `capabilities.modelGateway`（或 `modelGateway`）执行 `validateModelGatewayAdvertisement()`；用服务端 `now` 覆盖接收时间，防止节点伪造新鲜度；沿用 `isNodeAuth(auth)` 鉴权，禁止越权覆盖其他节点。 |
| `src/api/ai-gateway/routing/TieredModelRouter.ts`（新增，纯逻辑） | 接收 `RoutingPolicyId`、`ModelPrivacyBoundary`、请求模态、可用 `EdgeNodeModelCapabilityAdvertisement[]` 快照（来自 `EdgeNodeRepository` 或本机直连状态）与熔断器状态；输出有序候选层计划（`tier1` → `tier2` 等）。不包含任何 provider 名称分支。 |
| `src/api/ai-gateway/routing/TierCircuitBreaker.ts`（新增，纯逻辑） | 按 `(nodeId, modality)`（可选 `(credentialId, modality)`）维护 `closed / open / half-open` 状态、失败计数与退避冷却时间，可注入 `now()` 便于单元测试。 |
| `src/api/ai-gateway/AiGatewayService.ts` | 1. 在 `execute()` / `complete()` 外层接入可选的 `TieredModelRouter`：当 `firstClientEventEmitted === false` 且无 `explicitCredentialId` 时，对 §3.3 定义的可回退错误（超时/502/503/504/不可达）按策略尝试下一层，保留现有 `executeWithCredentialFailover()` 的 `preserveOfferingOf` 语义。<br>2. 在 `transcribeAudio()` / `synthesizeSpeech()` 接入同一分层编排与错误分类（非流式失败可回退；流式语音一旦开始回传字节严禁重试）。<br>3. 扩展 `canForwardInferenceToCloud()` 仅在分层策略允许云回退且 `privacy !== 'local-only'` 时触发 `CloudGatewayModelsClient`；严禁 `local-only` 泄漏至 Cloud。<br>4. 保持 Cloud `allowPrivateNetwork = false`；Cloud 访问 Tier 1 仅走经控制面校验的节点路由。 |
| `src/api/ai-gateway/models/GatewayModelProjection.ts` | 允许可选透传 `xpod_routing` 摘要对象（白名单字段，剥离任意上游字段），保持现有 OpenAI `/v1/models` 字段与 `parseGatewayModelList()` 安全过滤语义。 |
| `src/api/handlers/AiGatewayHandler.ts` | 解析可选请求头（例如 `X-Xpod-Routing-Policy`、`X-Xpod-Privacy-Boundary`），做严格枚举校验（非法值返回 `400 invalid_request`，不静默忽略）；在日志摘要 `InferenceLogSummary` 中仅记录策略名、命中 tier、是否发生 fallback 及脱敏错误码，不记录 prompt/音频/密钥。 |
| `src/api/handlers/VectorHandler.ts`（仅评估/接线） | 若请求携带策略头，透传给 `executePodEmbedding()`，但保持**禁止跨维度静默回退**与 `WorkloadAdmission` 并发控制。 |

**Phase 1A 验收测试（必须新增）**：
- `tests/api/ai-gateway/TieredModelRouter.test.ts`：覆盖 `local-first` / `home-first` / `quality-first` / `cost-free`、`local-only` 硬阻断、embedding 跨维度禁止回退、显式 `credential_id` 禁用跨层回退。
- `tests/api/ai-gateway/TierCircuitBreaker.test.ts`：覆盖连续失败跳闸、冷却期跳过、`half-open` 单次探测恢复/再跳闸、客户端 `AbortSignal` 不触发计数。
- `tests/api/ai-gateway/AiGatewayTierFallback.test.ts`：覆盖 Tier 1 超时/502/503 → Tier 2 成功；400/401/403 不跨层回退；流式输出首个业务事件后断开**绝不**重试；音频 `transcribeAudio` / `synthesizeSpeech` 回退与 `local-only` 阻断；Cloud 部署拒绝 Pod 传入的私网 `baseUrl`。
- `tests/api/handlers/EdgeNodeSignalHandler.test.ts`：补充 `modelGateway` 心跳广告校验、超大 payload/非法字段拒绝、节点隔离。

### Phase 1B · 家庭节点本地 Sidecar STT/TTS 注册与健康探测 UX

**目标**：让用户在 Xpod Local 设置界面像添加普通 OpenAI 兼容服务一样登记本机 STT / TTS / LLM sidecar（零代码特判、零 GPL 绑定），并提供一键连通性/延迟探测。

| 文件 / 模块 | 变更内容（最小边界） |
| --- | --- |
| `packages/ai-connections-runtime/src/contract/provider-catalog.ts` | 保持复用 `CUSTOM_DEFAULT_OFFERINGS` 的 `openai-compatible` 通用形态（若需要可补充通用能力提示声明，但**禁止**按 `tinyasr` / `whisper` / `ollama` 身份写分支）。 |
| `src/api/ai-gateway/providers/CustomRuntimeAdapter.ts` | 核验并保持 `allowCredentialBaseUrl` 在 `local` 模式可用、`cloud` 模式关闭；无需新增 provider 专属 adapter。 |
| `src/api/ai-gateway/models/ProviderModelsService.ts` + `src/api/ai-gateway/models/ProviderModelsAdapter.ts` | 对通用 `openai-models` 发现结果复用 `ModelRouter.ts` 已有的 `inferAudioProtocols()` / `STT_CAPABILITY_TOKENS` / `TTS_CAPABILITY_TOKENS` / `modalities` 规则，识别 sidecar 暴露的 `audioTranscriptions`、`audioSpeech` 能力（不往 `modelType` 写非法值）。 |
| `src/api/handlers/AiGatewayManagementHandler.ts` | 增加或复用通用的协议级探测入口（如对用户已配置的自定义 OpenAI 兼容端点发 `GET /models` 与受限超时探针，返回 `{ status, latencyMs, detectedProtocols, errorCode }`），严格复用 `local` 私网许可边界与 `safeAudioUpstreamError` 脱敏。 |
| `packages/ai-connections/src/AiCustomProviderDialog.tsx` | 复用现有自建 OpenAI 兼容表单，展示通用探测结果（在线状态、RTT、识别到的 `chat`/`stt`/`tts`/`embedding` 标签）与可选“外部本地服务 / 不随主程序打包”提示文案；**禁止**按 provider 名称分支。 |
| `src/api/ai-gateway/AiGatewayService.ts` | 支持本地免鉴权 sidecar 在 `local-none` / 空 API Key 时的安全放行（对齐现有 `isLocalOfferingRoute` 模式），且不得放宽 Cloud 对密钥的校验。 |

**Phase 1B 验收测试**：
- 先验证 `@undefineds.co/models@0.2.65` 下 `credentialResource` 写入 `baseUrl` / `compatibility` / 自定义模型能力后的 Pod 往返完整性（见 §3.5#4）。
- 端到端 Mock OpenAI 兼容 STT/TTS sidecar（如 `tests/api/ai-gateway/AiGatewayAudio.test.ts` 扩展）：完成注册 → `GET /models` 探测 → `POST /v1/audio/transcriptions` → 停掉 sidecar → 触发回退或 `local-only` 阻断。
- 机械守卫测试：`grep` 检查新增代码不含任何 `tinyasr` / GPL sidecar 名称分支或 UI provider-identity `switch`。

### Phase 2 · Tier 0 客户端本地拦截器（LinX Web & HarmonyOS NEXT）

**目标**：把语音静默过滤、声纹预筛、轻量离线 STT 真正下沉到随身端，并与 Tier 1/2 形成完整三层体验。

| 端 / 模块 | 职责与接口边界 |
| --- | --- |
| **共享策略类型**（`@undefineds.co/ai-connections-runtime`） | 仅导出纯类型与无平台依赖的策略常量（`RoutingPolicyId`、`ModelPrivacyBoundary`、`xpod_routing` 读取辅助），不携带任何原生音频库或 UI 组件。 |
| **LinX Web 拦截器**（独立 applet 行为层） | 集成宽松许可 WASM/WebGPU VAD + 可选轻量 STT；静音帧直接在浏览器丢弃（零网络请求）；需要远端服务时优先经 `ManagedRouteSelector.ts` 选择 `lan` / `p2p`，再携带 `X-Xpod-Routing-Policy` 与 `X-Xpod-Privacy-Boundary` 请求 Xpod Gateway。 |
| **HarmonyOS NEXT 原生拦截器** | 集成 **Apache-2.0 / MIT** 许可栈（如 `sherpa-onnx` + `SenseVoice-Small` 及对应宽松许可 VAD / 声纹模型）；系统级音频采集与离线推理，仅在命中置信度不足或需大语言模型时发起 OpenAI 兼容请求。 |

**Phase 2 验收**：
- 静音与非本人语音 10 分钟抓包：上行网络请求数 = `0`。
- 许可证 SBOM 扫描：HarmonyOS NEXT 与 Web 构建产物中无 GPL/AGPL 组件或非商用权重。
- 真实设备在局域网（命中 Tier 1）、外出切蜂窝（经隧道命中 Tier 1 或按策略回退 Tier 2）、开启 `local-only` 断开家庭节点（明确失败且零云请求）三类场景逐项通过。

---

## 6. 非目标、安全风险、开放问题与验证矩阵

### 6.1 非目标（Non-Goals）
- 不构建多机分布式推理集群（不涉及 vLLM/Ray/Kubernetes 调度、张量并行、模型分片或自动权重同步）。
- 不把用户的家庭节点地址、API Key 或代理写入服务器环境变量。
- 不在 Xpod 主仓或基础 Docker 镜像内打包、静态链接或托管任何 GPL-3.0 模型与运行时。
- 不在流式推理开始输出首个业务事件/音频字节后做静默跨层重试。
- 不引入新的私有推理 REST 协议替代现有 OpenAI 兼容表面。
- 不在 Phase 1 修改 `@undefineds.co/models` schema，除非实测确认 `0.2.65` 的现有列无法持久化自建 sidecar 必要配置。

### 6.2 安全风险与缓解措施

| 风险 | 威胁描述 | 缓解措施 |
| --- | --- | --- |
| **SSRF / 私网探测** | 恶意用户在 Pod 填入 `http://169.254.169.254` 或内网管理口作为 Tier 1 地址，诱导 Cloud Gateway 代为请求。 | Cloud 维持 `allowPrivateNetwork = false`（`AiGatewayService.ts:663,1350`）；Cloud 访问 Tier 1 仅走控制面已认证的 `cluster_node` 路由；主动探测复用 `src/edge/ProbeTargetGuard.ts`。 |
| **跨租户节点冒充** | 节点在心跳中伪造其他用户的 `nodeId` 或 `subdomain`，劫持他人 Tier 1 流量。 | `EdgeNodeSignalHandler.ts` 仅信任 `nodeToken` 推导的 `nodeId`，忽略 payload 中自称的 `subdomain`/`nodeId`；路由器按 Pod 所有者绑定关系匹配节点。 |
| **隐私降级泄漏** | 策略要求 `local-only`，但节点异常时被默认兜底代码（如 `canForwardInferenceToCloud`）悄悄发送到 Cloud。 | `privacy === 'local-only'` 作为外层不可覆盖的硬断言，并配专门单测/集成测试抓包断言云端零请求。 |
| **凭据与原始音频泄漏** | 上游错误消息、堆栈或日志回显 Bearer token、API Key、prompt 或音频内容。 | 复用 `safeAudioUpstreamError()`、`redactSecret()`、`safePodFailureCode()`；日志仅保留策略、tier、延迟、脱敏错误码（对齐 `InferenceLogSummary`）。 |
| **超大音频 / 响应 DoS** | 异常或恶意 sidecar 返回无限流或超大 JSON 拖垮 Gateway 内存。 | 复用 `DEFAULT_AUDIO_TRANSCRIPTION_LIMIT_BYTES`（25 MiB）、`MAX_TRANSCRIPTION_RESPONSE_BYTES`（10 MiB）、`MAX_SPEECH_INPUT_CHARS`（4096）与 `readBoundedResponseBytes()`。 |
| **许可证污染** | GPL-3.0 代码误入 MIT/闭源包或移动端商店构建。 | §4 强制外部 HTTP Sidecar 隔离；发版前运行 SBOM / Docker 镜像边界核验。 |

### 6.3 开放问题（需在对应阶段编码前拍板）

1. **Cloud → Home Tier 1 的默认数据面选择**：Phase 1A 优先支持「客户端直连 Tier 1（`lan`/`p2p`）+ 节点离线时直连 Tier 2」，还是同步要求「Cloud Gateway 反向经 FRP/公网隧道调用 Tier 1」？后者涉及隧道带宽配额与端到端延迟评估（见 `docs/edge-node-control-plane.md`）。
2. **`decision` 模态的精确协议**：轻量决策/意图分类（`decision`）一期是直接复用 `POST /v1/chat/completions`（带结构化 JSON schema / `max_tokens` 限制），还是需要单独约定轻量端点？建议一期直接复用 `/v1/chat/completions`，不新增端点。
3. **跨设备同步路由策略的持久化位置**：用户选择的默认策略（如 `local-first` / `local-only`）一期先作为请求头 + 客户端本地设置（零 schema 变更），还是后续在 Pod settings 中新增字段（需 `@undefineds.co/models` 评估）？
4. **Embedding 模型对齐标识**：多端/多节点部署同名 embedding 模型时，是否要求 `embeddingDimensions` 强一致外加模型版本摘要校验才允许跨层切换？
5. **`@undefineds.co/models@0.2.65` `credentialResource.metadata` 复核**：实施 Phase 1B 前需确认 §3.5#4 提到的列存在性与 Pod 往返持久化行为。

### 6.4 验证矩阵（遵循 `docs/cli-dev-testing.md` 分项验收）

按仓库规定，**Pod 读写、Gateway 认证、`/v1/models`、真实推理请求**为四个独立验收层级，Vitest / mock 通过不得表述为真实实例通过：

| 场景 ID | 测试环境 | 策略 / 隐私 | 注入条件 | 预期结果 | 必查证据 |
| --- | --- | --- | --- | --- | --- |
| **V1 · 心跳广告与隔离** | 单元测试 + 真实 Edge Node → Cloud | — | 上报合法/非法/越权 `modelGateway` 心跳 | 合法写入 `cluster_node.metadata` 并带权威时间戳；非法字段返回/丢弃；不可覆盖他节点 | `EdgeNodeSignalHandler` 测试 + DB 实查快照 |
| **V2 · 局域网语音闭环（Tier 1 命中）** | 真机（HarmonyOS / Desktop）+ Mac mini（Xpod Local + 外部 STT/TTS HTTP sidecar） | `home-first` / `default` | sidecar 正常在线 | `/v1/models` 含对应能力且标示 `tier1`；`/v1/audio/transcriptions` 与 `/v1/audio/speech` 由 Mac mini 处理，零 Cloud 请求 | Gateway 路由日志 + Cloud 抓包 0 请求 + 真实转写/音频校验 |
| **V3 · 家庭节点离线平滑回退** | 真实家庭节点 + 真实 Cloud Pod | `home-first` / `default` | 停止 Mac mini sidecar（分别测连接拒绝与超时） | 首次快速回退至 Tier 2 并返回有效结果；连续失败后熔断生效，后续请求不再白等超时 | 耗时对比 + 熔断状态切换 + 真实 Tier 2 有效响应 |
| **V4 · `local-only` 硬隐私阻断** | 真实家庭节点 + 真实 Cloud Pod | `home-first` / `local-only` | 停止 Mac mini sidecar | 返回 `503` 及 `privacy_boundary_blocked_cloud_fallback`；**Cloud 收到 0 个推理/音频请求** | 客户端错误体 + Cloud 访问日志 0 条 |
| **V5 · `cost-free` 成本红线** | 隔离集成测试 + 真实 Pod（含付费 BYOK） | `cost-free` / `default` | Tier 0/1 不可用且无免费模型 | 返回明确错误，**不触发**付费 BYOK 凭据调用 | mock/审计计数 BYOK 调用 = 0 |
| **V6 · 流式半途失败不重试** | 集成测试 | `home-first` / `default` | Tier 1 吐出首段 SSE `text.delta` 后强制断流 | 立即向客户端报错并结束流，**不**重试 Tier 2，不拼接两段输出 | 客户端收到的 chunk 序列 + Tier 2 请求数 = 0 |
| **V7 · 鉴权/参数错误快失败** | 集成测试 | `local-first` / `default` | Tier 1 返回 `400` / `401` / `403` | 直接透传对应错误语义（`401` 仅在允许时尝试单次 OAuth 续期），不跨层回退 | 响应状态码 + Tier 2 请求数 = 0 |
| **V8 · Cloud 防 SSRF 边界** | Cloud 模式集成测试 | `home-first` / `default` | Pod 中写入 `http://127.0.0.1:9` / 内网 IP | Cloud 拒绝直接访问 Pod 私有 URL，不发起外发连接 | 服务端安全拒绝 + 抓包 0 外发 |
| **V9 · Tier 0 静音零流量**（Phase 2） | 真机 HarmonyOS NEXT + LinX Web | `local-first` / `default` | 连续 10 分钟静音及非本人环境声 | 端侧 VAD/声纹拦截，上行网络请求数 = 0 | 真机抓包报告 |
| **V10 · 许可证与镜像边界审计** | CI / 发布构建 | — | 扫描 Xpod 服务镜像、MIT 包与移动端构建 | 无 GPL-3.0 推理运行时/权重混入；GPL sidecar 仅以独立进程示例文档存在 | Docker 镜像与 SBOM 检查输出 |
