# OpenCode Go 额度与调度准入

OpenCode Go 是 Custom 下的显式套餐，使用标准 API Key 连接、现有凭据池和额度适配器接口。普通 OpenAI/Anthropic Compatible 连接不会根据 URL 自动识别套餐，也不会自动把凭据发送到其他站点。

## 调度准入

Go 的官方条款只允许兼容编码客户端使用该 Key，因此本构建在程序目录里为 `custom/opencode-go` 声明了一条**调度要求**（`OfferingDispatchDeclaration`）：

- 只在 `local` 部署声明；Cloud 不提供 `custom`，因此 Cloud 上该接入一律 `deployment_unavailable`。
- 必须由本部署自己签发、密封并仍在有效版本的 **task 层执行授权**证明，否则 `execution_grant_unverified`。

本机 Pi 设备重新取得有效授权后，为执行请求签发短期证明。Gateway 先核对证明绑定的 WebID、Pod 和授权版本，再比对已有密封授权存储（`TaskCredentialStore`）内的 client 凭据。普通 client 凭据和授权登记都无法单独证明请求来自执行器。以下请求会在打开供应商密钥、续期或发出上游请求之前以 `credential_unavailable` 失败：

- 只拿着一个已保存的 Key（`storedKeyOnly`）；
- 调用方自己的 Pod Bearer、浏览器 DPoP 会话或普通 Gateway 调用令牌；
- 请求头、prompt 文本、模型名、`localhost`、用户填写的标签；
- 自行声明的“编码用途”或 `x-opencode-session`。

模型列表与额度读取不经过这条闸门：它们读的是用户自己的元数据，不触发推理。也就是说，能看到 Go 模型、能刷新额度，与能否用它发起推理是两件事。

证据绑定本机原生会话的派生标识。Gateway 使用程序身份 `Xpod/<package version>` 和从已验证授权及会话派生的 `x-opencode-session`。同一会话重试沿用标识，不同会话各自使用自己的标识。原生会话 ID 保留在执行设备。

## 显式迁移

已有 OpenCode Go 连接可在“编辑凭证”的“套餐 / 区域”选择 OpenCode Go；Key 留空即可保留，凭据 id、模型关系、标签、优先级、启用状态和现有 Base URL 不变。迁移路径由程序目录的 `credentialMigrationFrom` 声明，未声明的套餐切换会拒绝。

因为迁移会保留原有密钥，所以只有当前 Base URL 已经正好是该目标套餐声明的地址（同一 scheme、主机、端口与路径，仅忽略末尾斜杠）时才允许迁移；否则拒绝（服务端与 UI 分别报 `invalid_request` / `invalid_credential_offering_endpoint`）。这防止一次“改标签”把既有 Key 发到别的主机，或缩窄到别的路径。系统不会自动迁移任何已有连接，也不会轮换它们的密钥。

程序目录声明 Chat 地址 `https://opencode.ai/inference/go/openai/v1`、独立模型目录地址 `https://opencode.ai/inference/go/v1/models`；服务端额度能力声明 `https://opencode.ai/inference/go/v1/usage`。额度地址取自程序声明，不从用户 Base URL 推测。通用 `usage-percent-windows` 适配器根据声明的窗口映射读取 `usage`，归一化为五小时、周、月三个百分比窗口，保留代理、取消信号和错误语义。

刷新每条连接的额度时使用该条连接的凭据，界面展示剩余百分比及重置时间。上游 `percent` 是已用的整数百分比，0 不代表精确零使用；空或畸形响应不算可用额度。月窗口重置时间只表示额度周期重置，不能据此声明订阅到期或续费日。

官方契约：[OpenCode Go Usage](https://opencode.ai/docs/console/go/#usage)。此功能不修改账号订阅、付款方式或 upstream Key，也不从额度证据推断计费资格或到期时间。

服务端区分临时限流和套餐耗尽。Go 推理返回已识别的 `error.type: GoUsageLimitError` 时保留 HTTP 429 和有效的 `Retry-After`，本次请求结束。临时限流才按同套餐、同端点和用途准入判断能否接替。额度接口的 `resetsAt` 用于额度展示，推理退避读取推理响应携带的重试时间。公开的历史推理处理器把重试时间写在响应头，正文包含错误类型和面向用户的文字。[上游历史实现](https://github.com/anomalyco/opencode/blob/5caf1f9f6f5f30e13fc50a788ad953d97ae3748f/packages/console/app/src/routes/zen/util/handler.ts#L507-L531)

## 通用适配器的适应面

`DeclaredUsageQuotaAdapter` 实现既有 `ProviderQuotaAdapter`，由 `QuotaCapabilityRegistry` 按 `usage-percent-windows` 分派。程序目录可为其他服务声明 HTTPS `url` 及 `windows`（上游 meter key → Xpod 窗口名），适用于返回 `usage[key].status/percent/resetsAt` 的 API-key 接口；不需要新增 provider 判断。不同响应形状继续实现同一接口的其他协议 handler。模型发现支持独立、程序声明的 `modelDiscovery.baseUrl`，不会由用户的推理地址反推额度地址。

`OfferingDispatchDeclaration` 同样是声明式内容：其他套餐若将来需要同类限制，只需在 `OFFERING_DISPATCH_DECLARATIONS` 里增加一条声明，不需要在 Gateway 里写 provider 分支。
