# Xpod Components Guide

This document provides a comprehensive overview of all custom components developed for Xpod, extending the Community Solid Server (CSS) framework.

## 等位替换对照表

Xpod 遵循**等位替换原则**：用自定义组件替换 CSS 同层级的默认组件，保持接口兼容，不破坏 CSS 调用链。

| CSS 默认组件 | Xpod 替换组件 | 功能区别 |
|-------------|--------------|----------|
| `BasicResponseWriter` | `HeadSafeResponseWriter` | HEAD 错误响应也不写正文，避免 Bun CSS 子进程向 Node Gateway 输出额外 HTTP 字节；保留原状态、metadata writer 和 GET 流式响应 |
| `ErrorHandler` (`SafeErrorHandler`) | `LoggingErrorHandler` | 包装 `SafeErrorHandler` -> `TargetExtractorErrorHandler`；在 `ConvertingErrorHandler` 按 `showStackTrace` 删除 `stack`/`cause` 前，对 HTTP `>= 500` 错误记录 `error` 级服务端日志（含方法、URL、状态码、堆栈与 `cause`），不改变对外响应体 |
| `IntermediateCreateExtractor` (`urn:solid-server:default:ModesExtractor`) | `SafeIntermediateCreateExtractor` | 保留 `CachedHandler` 与父容器 `Create` 权限推导逻辑，仅在 `strategy.isRootContainer(key)` 时跳过 `getParentContainer(key)`，避免根容器缺失（404）时触发 HTTP `500` |
| `DataAccessorBasedStore` | `SparqlUpdateResourceStore` | 拦截 PATCH 操作，能处理的直接执行 SPARQL UPDATE，不能处理的抛出 `NotImplementedHttpError` 让 CSS 回落到 get-patch-set |
| `SparqlUpdatePatcher` | `XpodSparqlUpdatePatcher` | 保留默认图 DELETE/INSERT DATA、BGP WHERE 与复合更新的 CSS 语义；N3 Store 直接匹配与修改，不调用 Comunica |
| `BasicETagHandler` | `StorageETagHandler` | 读、条件请求、通知共享持久 HTTP metadata revision；不以截秒修改时间充当强版本 |
| `PutOperationHandler` | `StoragePutOperationHandler` | 复用 CSS PUT 授权，返回当前提交的版本回执，并处理带强 If-Match 的冷层迁移 |
| `LockingResourceStore` | `HierarchyLockingResourceStore` | 按根到目标取得祖先写锁，保护递归创建与空容器删除；已存在文档 PUT 与单目标 PATCH 使用祖先读锁+目标写锁，不存在或跨图/容器/辅助资源回退全祖先写锁；写锁内重新建立 metadata cache 并清空请求级 authorization data cache |
| `BaseAuthorizationManager` | `RequestScopedAuthorizationManager` | 在单次 HTTP 请求的 `metadataRequestContext` 内去重 ACR/ACL 读取（含并发合并与缺失缓存），写锁边界清空缓存，不做跨请求权限缓存；通过 `config/authorization/request-scoped-manager.json` 仅在 `acp`/`acl` 模式启用 |
| Cloud `WrappedExpiringReadWriteLocker` + `RedisLocker` | `UrlAwareRedisLocker` | Redis owner 校验释放；实例启停不清其他锁。读锁和写锁都有租约，持有者活着就续约；进程崩溃后，写锁 30 秒、读锁 60 秒过期，旧版本留下的读锁在挡住写入 10 分钟后清除。删除整个 Pod 的锁（`PodLifecycleRedisLocker`）不过期，崩溃残留需停写后人工恢复 |
| `ServerInitializer` | `LoopbackServerInitializer` | 保留 CSS 初始化契约（`serverFactory`/`port`/`socketPath`，socket 模式不变）；TCP 监听固定绑定 `127.0.0.1`，因为 CSS 只给同机 Gateway 用，且 CSS 自身没有绑定地址参数。位于 `src/http/LoopbackServerInitializer.ts`，配置在 `config/xpod.base.json` |
| `RepresentationConvertingStore` | `RepresentationPartialConvertingStore` | **能转尽量转，不能转保留原始**。CSS 默认遇到不能转换的会报错；我们的实现让 JSON、二进制等非 RDF 内容直接通过 |
| `FileDataAccessor` | `MixDataAccessor` | 混合存储：`.ttl` / `.jsonld` 先落真实本地文件作为权威事实，再同步 Quadstore/SPARQL 索引；普通文件按配置走本地盘或版本化冷层（S3 / 自部署挂载盘 / [Google Drive](personal-cloud-drive-spec.md#google-drive) / [百度网盘](personal-cloud-drive-spec.md#百度网盘-openapi) / [通用 WebDAV](personal-cloud-drive-spec.md#通用-webdav)） |
| RDF `DataAccessor` (Local/Standalone) | `SolidRdfDataAccessor` | 从主 RDF 引擎读写；首次启用空索引时先完成旧 quints 数据迁移，再允许 CSS 读取资源及 ACR 元数据 |
| `SparqlDataAccessor` | `QuadstoreSparqlDataAccessor` | 基于 Quadstore + SQLUp 的 SPARQL 存储，支持 SQLite/PostgreSQL/MySQL |
| `BaseLoginAccountStorage` | `LoginMethodGuardStorage` + `DrizzleIndexedStorage` | 数据库存储账户信息，支持集群部署，替代 CSS 的文件存储；保留"最后一个登录方法不可删除"的防锁定保护，但允许 SP 托管账户无密码存在（不要求登录方法、不做孤儿账户过期） |
| `BaseEmailSender` | `ConfigurableEmailSender` | 保留 CSS `nodemailer` 邮件发送路径；优先使用 `CSS_EMAIL_CONFIG_FROM`，未配置时若 `CSS_EMAIL_CONFIG_AUTH_USER` 为邮箱地址则自动推导发件人 `Undefineds Support Team <authUser>`，并提供带短缓存的 `verifyDelivery()` 预检 |
| `ForgotPasswordHandler` | `CheckedForgotPasswordHandler` | 查邮箱之前先调用 `emailSender.verifyDelivery()`；SMTP 未配置或鉴权失败时统一返回 `503`（不假返回 `200` 且不泄露邮箱是否存在）；SMTP 正常时保留未知邮箱静默 `200`，发信突发失败则清除缓存并返回 `503` |
| `DPoPWebIdExtractor` | `ConfiguredLoopbackDPoPWebIdExtractor` | 保留 issuer、签名、audience/expiry 与完整 DPoP 校验；仅为与 CSS `baseUrl` 完全同源的 HTTP `127/8` 或 `::1` 桌面回环地址放开 upstream 的 localhost-only URI 限制 |
| Account `AuthorizingHttpHandler.credentialsExtractor`（暂缓方案） | `CachedHandler` + `AccountHostDPoPCredentialsExtractor` | 未接线的审计原型；基于错误 Local-profile 前提的方案已撤回，Draft PR #29 暂缓，不进入发布产物 |
| `PassthroughStore` | `UsageTrackingStore` | 包装 Store，添加带宽/存储用量追踪和限速功能 |
| `ResourceStore` 写入通知边界 | `ObservableResourceStore` + `PostgresDerivedIndexJournal` | Cloud 写成功后、响应返回前追加一条 Pod 级持久化 outbox；FTS/VEC 异步消费且 Pod 内保序。Local 继续复用 SolidFS 文件 journal |
| `HttpHandler` (HandlerServerConfigurator.handler) | `MainHttpHandler` (ChainedHttpHandler) | 用链式中间件替换单一 handler，支持洋葱模型。包含 `TracingMiddleware` (请求追踪) 和可选的 `SignalAwareHttpHandler` (集群模式) |
| `StaticAssetHandler` (`/app/*`) | `AppStaticAssetHandler` | 保留 CSS Account UI 的同源静态路径；内置小型 bundle 不依赖共享异步文件池，以完整 Buffer 响应并等待 HTTP `finish`，避免登录并发期间出现悬空模块请求 |
| `IdentityProviderFactory` | `SessionBoundIdentityProviderFactory` | 固定 Desktop client 可取得绑定 IdP 会话的在线 refresh token；保留 offline 策略、授权检查和默认有效期 |
| `IdentityProviderHttpHandler` | `ValidatingIdentityProviderHttpHandler` | 校验账户 Cookie；自身 host 会话只能解析到当前唯一且存在的 Account；对 interaction 路径先执行原生签名/会话校验并匹配 UID，再复用 CSS Account 操作路由 |
| `PickWebIdHandler` | `ScopedPickWebIdHandler` | OIDC consent 选择 WebID 时只展示当前 SP 可解析的 Pod，避免 Cloud IdP + Local SP 登录选回 Cloud Pod |
| `HandlebarsTemplateEngine` | `RdfHandlebarsTemplateEngine` | 仅在 CSS 内置 Profile、WAC ACL 和 ACP ACR 模板中校验并原样输出完整身份 IRI，避免 HTML 转义改变 WebID；拒绝 Turtle IRIREF 禁字符，保留 EJS、HTML、Markdown 与非受控模板行为 |
| `PodCreator` | `ProvisionPodCreator` | 同源创建保留 CSS 原生资源；managed Local 核验当前 Account 的 Cloud WebID 和 Local 签名回执，将 canonical storage URL 登记到 Account 和 Cloud card |
| `WebSocket2023Storer` | `ReclaimingWebSocket2023Storer` | 保留原有 socket 记账与过期清理；某个通道的最后一个 socket 关闭/出错时一并删除通道记录，避免通道在 KV 里留到 `endAt`（CSS 默认 2 周） |
| `WebSocketServerConfigurator` | `FinalizingWebSocketServerConfigurator` | 保留 CSS upgrade 与 handler 契约；App 停止时移除自身 upgrade 监听、关闭已有 WebSocket，并等待实际连接关闭；超时终止仍报告失败 |
| Account Pod resource/view | `PodDeletionInteractionHandler` + `PodDeletionInventoryHandler` | 保留 GET/POST owner 管理，新增创建账号授权的 DELETE，并单独声明 `podDeletionControls` 能力 |
| `BaseHttpHandler` 数据写入边界 | `PodMutationLockingHttpHandler` | 包装原有处理链，让完整写入参与 Pod 删除屏障；避免子资源与删除快照并发提交 |
| Local `DELETE /provision/pods/:podName` | `LocalPodDeletionHttpHandler` | Gateway 精确转交 CSS，在既有节点认证下执行统一数据/metadata 生命周期，替代 API 只删目录的路径 |

Pod 删除的计划持久化、Cloud/Local 回执、重建代次与验收边界见 [Pod 删除生命周期](pod-deletion-lifecycle.md)。

`FinalizingWebSocketServerConfigurator` 位于 `src/http/FinalizingWebSocketServerConfigurator.ts`；
配置、正常关闭和超时失败契约见 [CSS WebSocket 生命周期](css-resource-lifecycle.md)。

### 桌面应用授权记忆

`SessionBoundIdentityProviderFactory` 通过 oidc-provider 的 `issueRefreshToken` 配置，仅为允许 refresh grant 且授权码 `expiresWithSession` 为真的固定 Desktop client 启用在线续期，不添加 `offline_access`、不延长 TTL、不覆盖默认会话绑定策略；配置已有自定义 issuance hook 时优先保留。其他客户端继续要求 `offline_access`。Bun 的 CSS 包补丁仅在 `initConfig` JSON 深拷贝后恢复该函数，避免上游静默丢弃支持的 hook；升级 CSS 时须检查此克隆边界并跑真实 refresh/会话失效回归。

`RememberedConsentHandler` 装饰 CSS `ConsentHandler`，保留原有授权和交互完成流程，额外记录用户明确的“记住应用”选择。页面停留期间 grant 到期时，先返回 Provider 重新计算授权要求并要求再次确认，不能延长旧 grant 或沿用过时的 scope 缺口。`RememberedClientPromptFactory` 复用默认账号 Cookie、WebID 归属检查，在 consent 检查前恢复有效授权；仅对固定 Xpod Desktop client 免除已记住的重复 native 提示，新权限和显式 consent 仍须确认。

`RememberedClientGrantStore` 将账户 WebID/client 到真实 grant 的单一权威记录保存在服务端 `KeyValueStorage` 的 `/idp/remembered-clients/` 子路径。有效期不超过 grant，撤销或到期的 grant 不可复用；记录不是应用注册信息，不进入用户 Pod 或浏览器存储。三种模式共用 `config/xpod.base.json`，Cloud 复用 PostgreSQL 内部存储，Local 复用 SQLite。

`ScopedPickWebIdHandler` 在固定 Desktop client 仅因 `no_session` 触发的普通登录交互中，可为已登录 Account 的唯一归属 WebID 返回只读 `resumeWebId` 提示；要求仍存在有效记忆授权。显式 `login`、`select_account`、`max_age`、多身份、过期或撤销授权不返回提示。Account 页面只提交 WebID 选择并整页返回 IdP；新增权限与显式 consent 仍由 IdP 要求用户批准。

桌面客户端的唯一程序声明位于 `src/identity/oidc/xpod-desktop-client.json`。`SessionBoundIdentityProviderFactory` 使用同一声明注册内置 client；Vite 从该源生成 `/app/xpod-desktop-client.json`，UI 也从声明读取固定 client ID。已有显式客户端配置保留，其他 client 继续走原 CSS adapter。这样 Standalone 本地登录不必为读取已知桌面客户端元数据访问公网；对外文档仍供外部 IdP 使用。固定 ID 不随账户、节点或版本变化。详见 [登录与应用授权记忆](consent-session-reuse.md)。

### Store 调用链对照

目录版本、回执、锁的并发及部署限制详见 [HTTP 条件写边界](agent-directory-storage-versions.md)。

```
CSS 默认链:
MonitoringStore → BinarySliceResourceStore → IndexRepresentationStore
  → LockingResourceStore → PatchingStore → RepresentationConvertingStore
    → DataAccessorBasedStore → FileDataAccessor

Xpod 等位替换后:
MonitoringStore → BinarySliceResourceStore → IndexRepresentationStore
  → LockingResourceStore → PatchingStore → RepresentationPartialConvertingStore [替换]
    → SparqlUpdateResourceStore [替换] → MixDataAccessor [替换]
                                           ├─ rdfFileDataAccessor → FileDataAccessor (.ttl/.jsonld 权威文件)
                                           ├─ unstructuredDataAccessor → FileDataAccessor/RemoteDataAccessor (普通对象内容)
                                           └─ structuredDataAccessor → QuadstoreSparqlDataAccessor (RDF/SPARQL 索引)
```

### OIDC interaction 路径隔离

Account 授权入口使用 `/.account/interaction/<uid>/`。现有 CSS 包补丁仅把 provider 提供的 interaction UID 传入原生 `IdInteractionRoute`；Cookie 的路径、签名、有效期与 session principal 校验仍由 oidc-provider 管理。浏览器的登录、注册、选 WebID、consent 与取消请求保留该路径；Account authority 和宿主共享 Session 不按 UID 分裂。

`ValidatingIdentityProviderHttpHandler` 必须先调用 `provider.interactionDetails` 并检查返回 UID 与路径一致，才把内部 operation target 规范化到原有 `/.account/` 路由。缺失/无效 Cookie、失效 interaction、UID 不符必须拒绝，不能降级成普通 Account 写操作，也不能通过 `Interaction.find(客户端 UID)` 绕过原生校验。不要恢复跨页面登录锁。

失效/缺失的 scoped interaction 只对**严格偏好 HTML 的 GET 文档**（CSS `cleanPreferences`/`getTypeWeight`，HTML 权重必须大于 JSON）返回 303 到 provider 配置 issuer 下的 `/.account/`。这样浏览器刷新过期授权页可以回到既有 Account 入口；目标只来自 `provider.issuer`，不读取 path uid、`returnTo`、查询参数或 Host。JSON/API、通配或无 Accept、HTML/JSON 权重相同以及全部非 GET 请求仍返回 400 `Invalid OIDC interaction`。重定向不调用内部 InteractionHandler、不读取/删除 Account Cookie、不创建 token、不重放旧交易；有效 interaction 与其他并存的交易不受影响。

Account Cookie 之外，该组件还接受**宿主自己的 Solid 会话**作为 Account 来源：只有当 CSS 的 `DPoPWebIdExtractor` 校验通过（签名、有效期、`cnf.jkt` 与 DPoP proof 配对、`htu/htm` 匹配）、token 的 `client_id` 属于 `hostClientIds`（默认 `XPOD_DESKTOP_CLIENT_ID`），且该 WebID 确实已链到某个 Account 时才生效。Cookie 优先，会话只做补充；未链接的 WebID、第三方客户端与不可校验的会话一律保持匿名，不得报错或猜测 Account。

## Table of Contents

- [Storage Components](#storage-components)
- [Identity & Authentication](#identity--authentication)
- [Quota & Usage Management](#quota--usage-management)
- [Edge & Cloud Coordination](#edge--cloud-coordination)
- [HTTP Handlers](#http-handlers)
- [Utility Components](#utility-components)
- [Notifications](#notifications)

## Storage Components

### SolidRdfDataAccessor / ShadowRdfQuintStore
- **Paths**: `src/storage/accessors/SolidRdfDataAccessor.ts`, `src/storage/rdf/ShadowRdfQuintStore.ts`
- **Deployment**: Local/Standalone 的 `local.json` / `bun.json` 将现有 `QuintStore` 作为可选 `legacyIndex` 注入。Cloud 的 PostgreSQL 存储链不变。
- **Initialization**: 主引擎打开后，等待旧索引迁移完成，才刷新派生索引并响应资源读写；并发初始化共享同一个 Promise。权限检查仍由 CSS 执行，不补写或放宽 ACL/ACR。
- **Recovery boundary**: 自动迁移只填充从未写入的主索引，不清空已有索引。持久化的 `migration:legacy-quints` 状态允许中断后重试；已完成迁移或用户有意删空的索引不得重新导入旧数据。显式管理 backfill 与自动启动迁移分开。
- **Durability**: 默认索引必须随配置的 SQLite 数据目录持久化，不能落入容器临时 runtime 目录。显式索引路径继续优先；详见 `docs/issues/2026-08-28-local-rdf-index-persistence.md`。

### MixDataAccessor

普通文件的冷层配置、后端注册（`ColdFileBackendRegistry`）、版本切换和验收见 [个人云盘存储 Spec](personal-cloud-drive-spec.md)。
- **Path**: `src/storage/accessors/MixDataAccessor.ts`
- **Purpose**: Unified storage interface combining structured and unstructured data access
- **Functionality**: Keeps line-addressable RDF resources (`.ttl`, `.jsonld`) as real local files first, then parses them into the structured RDF index; routes binary/object content to MinIO/FileSystem
- **Configuration**: Uses `rdfFileDataAccessor` for RDF authority files, `unstructuredDataAccessor` for ordinary object content, and `structuredDataAccessor` for RDF/SPARQL index state
- **Deployment**: All modes. Local can let `rdfFileDataAccessor` default to the same `FileDataAccessor`; cloud pins `rdfFileDataAccessor` to `FileDataAccessor` while `unstructuredDataAccessor` points at `RemoteDataAccessor`

`MixDataAccessor.getData()` intentionally keeps CSS's internal RDF contract by returning `internal/quads` for RDF resources. User-facing HTTP reads and SolidFS/tool reads use the explicit local RDF path (`getLocalRdfDocument()` through `SparqlUpdateResourceStore`) so `cat`, `rg`, `grep`, and editors operate on real `.ttl` / `.jsonld` files instead of hidden DB rows.

### MinioDataAccessor
- **Path**: `src/storage/accessors/MinioDataAccessor.ts`
- **Purpose**: S3-compatible object storage backend
- **Environment Variables**: 
  - `CSS_MINIO_ENDPOINT` - MinIO server endpoint
  - `CSS_MINIO_ACCESS_KEY` - Access key for authentication
  - `CSS_MINIO_SECRET_KEY` - Secret key for authentication
  - `CSS_MINIO_BUCKET_NAME` - Bucket name for storage
- **Functionality**: Handles file upload, download, deletion with S3 API
- **Deployment**: Server mode only

### Pod 客户端与 CSS PATCH 的查询引擎
- **客户端注入**：`src/runtime/configure-drizzle-solid.ts` 统一装配 `PodSparqlEngine`。文档来源通过会话 fetch 读取，复用 SPARQL 前端与 SQLite RDF-3X；显式 SPARQL 来源通过同一 fetch 下推 SELECT/ASK。写后失效、HTTP freshness 与会话缓存隔离均由该入口维护。
- **独立依赖面**：SQLite 使用 AFS 的 `./sqlite/standalone` 公共入口，客户端 bundle 不经过服务端 barrel，不引入 PG/PGlite。ORM 工厂补丁只移除隐式旧引擎加载并共享 ESM/CJS 注册状态，不改变查询生成；问题记录见 [ORM issue](issues/drizzle-solid-comunica-fallback-bundle.md)。
- **CSS 等位替换**：`config/xpod.base.json` 的 `PatchHandler_RDF` 保持 N3Patcher 优先，随后使用 `XpodSparqlUpdatePatcher`。后者保留默认图 DELETE/INSERT、BGP WHERE、复合更新与上游错误语义；整体校验通过后才修改资源。
- **供应链约束**：CSS 启动仍加载的 `@comunica/query-sparql` 由随包 vendor stub 满足，任何执行调用都抛错。完整集成测试以进程退出断言检查没有调用。`@comunica/context-entries` 与格式转换 actor 按 spec §9.4 保留，不能称 CSS 中所有 Comunica 包归零。
- **测试参照**：`RdfQuerySparqlEngine` / `XpodComunicaQueryEngine` 保留测试源码，已移除生产 barrel 导出。浏览器的显式旧引擎初始化不属于本次 Node/SQLite 注入替换。
- **验收证据**：见 [实施与验收记录](testing/comunica-replacement.md)；隔离集成测试不能替代 staging exact SHA 的 RC 与桌面验收。

### QuadstoreSparqlDataAccessor
- **Path**: `src/storage/accessors/QuadstoreSparqlDataAccessor.ts`
- **Purpose**: SPARQL query capabilities over the derived RDF index stored in relational databases
- **Environment Variables**: `CSS_SPARQL_ENDPOINT` (supports SQLite, PostgreSQL, MySQL)
- **Functionality**: Stores parsed quads as query/index state, supports SPARQL queries
- **Deployment**: All modes (SQLite locally, PostgreSQL in server)

### RepresentationPartialConvertingStore
- **Path**: `src/storage/RepresentationPartialConvertingStore.ts`
- **Purpose**: Content-type conversion for storage compatibility
- **Functionality**: Converts incoming RDF representations to quads for the CSS internal store path while skipping unnecessary conversions when the representation already satisfies requested preferences
- **Integration**: Used in ResourceStore chains for both local and server modes

### UsageTrackingStore
- **Path**: `src/storage/quota/UsageTrackingStore.ts`
- **Purpose**: Bandwidth and storage usage monitoring wrapper
- **Functionality**: 
  - Tracks ingress/egress bytes for all resource operations
  - Records account/pod-scoped usage in `identity_usage`
  - Applies bandwidth throttling via `createBandwidthThrottleTransform`
- **Deployment**: Server mode only

### PostgresDerivedIndexJournal
- **Path**: `src/storage/PostgresDerivedIndexJournal.ts`
- **Purpose**: CSS subscribe 写入口到 FTS/VEC 派生索引的持久化 outbox
- **Ordering**: 顺序边界是 `(consumerId, Pod)`；同一消费者失败会阻止该 Pod 后续事件，但不重复其他已成功消费者，也不阻止其他 Pod
- **Recovery**: processing lease 超时后只重置对应 consumer delivery；`reconcilePod` 的参数必须是一个 Pod 的完整权威清单，当前路径生成 repair update，已消失路径生成 delete tombstone
- **Consumer**: `RdfDerivedIndexingListener` 使用稳定 ID `rdf-fts-vec-v1`，对每个事件只读取一次资源权威内容，随后更新 `PostgresRdfTextIndex` 与 `PostgresRdfVectorIndex`；两者都成功后才完成该消费者的 delivery
- **Durability**: `derived_index_change_journal` 保存单份不可变事件；`derived_index_consumers` / `derived_index_event_deliveries` 保存独立 retry、lease、done 状态；`derived_index_resource_checkpoints` 保存成功应用到资源的最后事件
- **Delivery**: 采用 at-least-once 语义，因此 FTS/VEC 的 source replace/delete 必须保持幂等
- **Deployment**: Cloud 使用 PostgreSQL；Local 不创建第二份日志，继续由 `SqliteSolidFsSyncJournal` 驱动 composite RDF/text/vector syncer

## Identity & Authentication

### AccountHostDPoPCredentialsExtractor（前提撤回，暂缓）

Cloud / managed Local 的独立 `profile/card` 始终在 Cloud，用于身份与 Pod 发现。曾基于 Local profile 不可达提出的 Account host 原型已撤回配置接线与公共导出，不进入本次发布；Draft PR #29 不作为发布来源。原方案及测试只保留审计记录，见 [Account host 会话授权边界](account-host-session-authorization.md)。当前实现通过 Cloud profile 准备与 Local storage 绑定修复归属，不能用原型的测试结果代替该链路验收。

### ConfiguredLoopbackDPoPWebIdExtractor
- **Path**: `src/authentication/ConfiguredLoopbackDPoPWebIdExtractor.ts`
- **Purpose**: 本地桌面 Xpod 的 Solid 凭据提取器；DPoP 与 Bearer 共用已配置的 WebID/issuer/JWKS 读取路由，支持 socket 运行时的规范地址。
- **Security boundary**: 仅当 token 的 `webid` 与 `iss`、以及 DPoP 请求 URL 都与 CSS 当前 `baseUrl` 的 HTTP loopback origin 完全一致时启用例外；LAN、不同端口和不同 loopback origin 均拒绝。
- **Verification retained**: 继续验证 WebID 声明的可信 issuer、issuer JWKS 签名、`aud=solid`、token 时间约束、DPoP 公钥 thumbprint、HTTP method/URI、JTI 防重放以及可选 `ath`。
- **Bearer boundary**: 普通 Bearer 不绑定请求 URL；包含 `cnf` 的令牌仍必须提供有效 DPoP proof，不接受将绑定令牌改用 Bearer 来绕过校验。
- **Fallback**: HTTPS 与 `localhost` 配置直接使用 upstream `createSolidTokenVerifier()`，不改变现有行为。

### DrizzleIndexedStorage
- **Path**: `src/identity/drizzle/DrizzleIndexedStorage.ts`
- **Purpose**: CSS IndexedStorage adapter for account authentication and management
- **Wiring**: Cloud 模式下由 `LoginMethodGuardStorage` 包裹后作为 `AccountStorage`（`config/cloud.json`）。
- **Table**: `identity_store(container, id, payload)`
- **Containers**:
  - `account` - User account payload, including account-level role flags.
  - `pod` - Pod metadata and ownership mapping.
  - `owner` / `webIdLink` - CSS account links used to resolve WebID and storage relationships.
- **Functionality**: Account creation, authentication, Pod links, and role lookup without side tables.
- **Semantics**: `set`/`setField` 对不存在的对象抛 `NotFoundHttpError`（与 CSS `WrappedIndexedStorage` 对齐）；`setField` 为单语句原子 JSON 更新，`undefined` 值表示删除该键；`create` 忽略调用方自带的 `id`，以生成的 id 为准。
- **Deployment**: Server mode (PostgreSQL) and local testing (SQLite).

### LoginMethodGuardStorage
- **Path**: `src/identity/LoginMethodGuardStorage.ts`
- **Purpose**: 等位替换 CSS `BaseLoginAccountStorage` 的账户保护层，包裹底层 `IndexedStorage`。
- **保留**: 删除某账户最后一个登录方法（如唯一密码）时抛 `BadRequestHttpError`，防止用户把自己锁在门外。
- **刻意不做**: 不要求创建非登录类型前必须已有登录方法，也不清理无登录方法的账户——SP 托管账户（`provisionCode`/`provisionReceipt` 流程）设计上就是无密码账户。

### ScopedPickWebIdHandler
- **Path**: `src/identity/oidc/ScopedPickWebIdHandler.ts`
- **Purpose**: Keep OIDC WebID selection scoped to the selected storage provider.
- **Functionality**:
  - Standard Cloud/Standalone login: filters linked WebIDs by Pods known to the current issuer/storage provider.
  - Cloud IdP + Local SP login: validates `provisionCode` for the selected canonical storage target, then reads the remote Pod ownership already verified during provisioning and persisted in the CSS account stores.
  - Both GET and POST require the intersection of the account's WebID links, account-owned Pods, matching canonical storage scope, and recorded Pod owners. Missing or mismatched bindings fail closed.
  - Never sends remote lookup or managed-route credentials to ownership resolution while CSS holds the Account lock. An offline Local node must not turn consent into a network wait or a six-second Account lock timeout.
- **Boundary**: Cloud/managed Local identity discovery uses an independent Cloud-hosted `profile/card`, served by CSS native resource/authorization handlers, not by an API proxy. Its path is not derived from the Local Pod URL; preparation is handled by `CloudProfileCreator` below.

### AccountStorageBindingsHandler

- **Path**: `src/identity/AccountStorageBindingsHandler.ts`
- **Authority**: CSS `AuthorizedRouteHandler` supplies the authenticated Account. The response derives exact WebID/storage pairs from `PodStore.findPods(accountId)` and each Pod's owners; it does not pair independent browser arrays or accept an account id from the request body.
- **Scope**: The existing `edition` variable is injected by `xpod.base.json`. Cloud/server includes the Account's recorded remote SP Pods with their canonical URLs. Local retains its own storage-root filter. A Cloud Account's binding must not disappear merely because its storage URL differs from the IdP origin.
- **Security**: Both modes reject malformed/non-HTTP storage identifiers, embedded credentials, query strings and fragments. This endpoint exposes ownership metadata, not permission to read the Pod; CSS resource authorization remains unchanged.

### CssPodOwnershipResolver
- **Path**: `src/identity/oidc/PodOwnershipResolver.ts`
- **Purpose**: Resolve account WebID ownership through the CSS `WebIdStore` and `PodStore` already managed by the current runtime.
- **Functionality**:
  - Lists WebIDs linked to the account and matches them to Pods owned by that account.
  - Verifies local Pod placement against the selected storage root without opening a second identity database connection.
  - Verifies remote Pod ownership through the provision lookup endpoint when a lookup URL and service token are supplied.
- **Boundary**: The resolver only returns ownership entries that can be established by the CSS stores or authenticated remote lookup; it does not inspect Pod files directly.
- **Deployment**: All modes through `config/xpod.base.json`.

### CloudProfileCreator / CloudProfilePreparationHandler

- **Paths**: `src/provision/CloudProfileCreator.ts`, `src/identity/CloudProfilePreparationHandler.ts`.
- **Control**: authenticated `controls.account.profile` (`/.account/profile/`) accepts a Pod name and returns the current Account’s Cloud WebID and link. It rejects an externally managed Local issuer; identity preparation occurs at Cloud.
- **Resources**: reuses CSS native profile and authorization templates, creates ordinary identity containers and card-specific owner permissions, and denies arbitrary uploads into the Cloud identity namespace. No Account user-storage Pod entry is created. Existing Cloud data Pods and their permissions are preserved.
- **Ownership**: current Account existence and the globally unique exact WebID association are checked before reuse or storage binding. Signed Local receipts do not confer ownership of an arbitrary Cloud identity.
- **Deployment**: `config/xpod.base.json`; Local and Cloud provisioning share one interface. Source-level regression and actual deployment acceptance are separate evidence.

### ProvisionPodCreator
- **Path**: `src/provision/ProvisionPodCreator.ts`
- **Purpose**: Extend CSS Pod creation without replacing the account/consent flow.
- **Functionality**:
  - Leaves `PodResourcesGenerator` untouched so the installed CSS version is the sole owner of native Pod files and the public `profile/card` ACP/WAC rules.
  - After CSS finishes creating a same-origin Pod, adds or updates only the Xpod-specific `solid:storage` relation in the CSS-native profile card.
  - Keeps `solid:oidcIssuer` under CSS ownership. Managed Local requires an already linked Cloud WebID and finalizes storage discovery in its independent Cloud-hosted card. It does not mint a Local WebID or create a Cloud user-storage Pod.
  - Serializes ordinary Cloud Pod creation with standalone card preparation using the same namespace lock. A failed discovery update remains an error; same-owner retry reuses the existing remote Account metadata instead of creating another Pod entry.
  - In remote provisioning, verifies the signed receipt from the Pod that the Account UI prepared on the selected SP before entering CSS's Account resource lock, then records the canonical Cloud-issued storage URL in CSS account Pod data. The creator performs no cross-service network call and no remote profile read/write while that lock is held.
  - Removes `provisionCode` before handing settings to CSS Pod storage.
- **Deployment**: All modes through `config/xpod.base.json`.

### ProvisionStatusHandler
- **Path**: `src/api/handlers/ProvisionHandler.ts`
- **Purpose**: Expose the selected Local SP provision status to LinX and refresh short-lived `provisionCode` values.
- **First-run behavior**: Local starts with the official Cloud API default (`https://api.undefineds.co`). If no `nodeToken`/`serviceToken` is configured or restored, API startup auto-registers the Local node with Cloud `/provision/nodes`, persists the returned `nodeId`/`nodeToken`/`serviceToken`/`provisionCode`, and then registers Local provision routes in the same process. The request is bounded by `XPOD_LOCAL_AUTO_PROVISION_TIMEOUT_MS` (default 5000ms) and can be disabled with `XPOD_LOCAL_AUTO_PROVISION=false` for hermetic standalone/test runs.
- **Boundary**: Long-lived Local setup/provision state is a single local setup JSON. `XPOD_LOCAL_SETUP_PATH` can override the path; otherwise it defaults to `${CSS_ROOT_FILE_PATH}/.xpod-cloud-registration.json`. `XPOD_PROVIDER_ID` can override the key; otherwise it defaults to `local`. `XPOD_ENV_PATH` is only the runtime input file for process startup; it must not become a second persistent authority for node credentials, canonical SP URL, or refreshed provision tokens.
- **Storage split**: Local stores its own setup/provision state in that setup file. Cloud stores cluster-coordinated state that needs uniqueness/indexes/concurrency in Cloud cluster tables (`cluster_node`, `cluster_ddns_record`, `cluster_service_token`). Do not persist Local setup-only state into Cloud cluster tables, and do not model Cloud cluster records as identity business tables.

## Quota & Usage Management

### PerAccountQuotaStrategy
- **Path**: `src/storage/quota/PerAccountQuotaStrategy.ts`
- **Purpose**: Per-account storage quota enforcement
- **Configuration**: 
  - `defaultAccountQuotaBytes` - Default quota (10GB in server mode)
  - `quotaService` - Service for custom quota logic
- **Functionality**: Checks available quota before writes, rejects over-quota operations
- **Deployment**: Server mode only

### DefaultQuotaService / DrizzleQuotaService / NoopQuotaService
- **Path**: `src/quota/`
- **Purpose**: Different quota enforcement strategies
- **DefaultQuotaService**: In-memory quota tracking with configurable defaults
- **DrizzleQuotaService**: Database-backed quota with per-account overrides
- **NoopQuotaService**: Disabled quota checking (local mode)

### createBandwidthThrottleTransform
- **Path**: `src/util/stream/BandwidthThrottleTransform.ts`
- **Purpose**: Factory returning一个用于限速的 `Transform`
- **Parameters**: `bytesPerSecond`、`measure`、`objectMode`
- **Functionality**: 根据传入配置延迟 `Transform` 输出，常用于 Service/Handler 里的限速逻辑

## Edge & Cloud Coordination

### EdgeNodeAgent
- **Path**: `src/edge/EdgeNodeAgent.ts`
- **Purpose**: Coordinates local nodes with server instances
- **Functionality**: 
  - Heartbeat reporting to server
  - Certificate management integration
  - Tunnel configuration synchronization
- **Deployment**: Local mode with edge coordination enabled

### EdgeNodeDnsCoordinator
- **Path**: `src/edge/EdgeNodeDnsCoordinator.ts`
- **Purpose**: Dynamic DNS management for edge nodes
- **Integration**: Works with DNS providers (Tencent, Cloudflare, etc.)
- **Functionality**: Automatic A/AAAA record updates for node IP changes

### Dns01CertificateProvisioner
- **Path**: `src/edge/Dns01CertificateProvisioner.ts`
- **Purpose**: Automatic ACME certificate management with DNS-01 challenge
- **Functionality**: 
  - Certificate issuance and renewal
  - DNS challenge automation
  - Certificate distribution to edge nodes

### FrpTunnelManager
- **Path**: `src/edge/FrpTunnelManager.ts`
- **Purpose**: FRP tunnel management for nodes behind NAT
- **Functionality**: 
  - Automatic frpc configuration generation
  - Tunnel health monitoring
  - Fallback routing for unreachable nodes

## HTTP Handlers

> **注**：旧版 Admin Console Handler 已移除，如需后台 UI 请基于现有 API 自行实现。

### QuotaAdminHttpHandler
- **Path**: `src/http/quota/QuotaAdminHttpHandler.ts`
- **Purpose**: RESTful quota management API
- **Endpoints**: `/api/quota/*` for quota CRUD operations
- **Authentication**: Admin Bearer token required for write operations
- **Deployment**: Server mode only

### EdgeNodeSignalHandler (API Server)
- **Path**: `src/api/handlers/EdgeNodeSignalHandler.ts`
- **Purpose**: Edge node heartbeat API (nodeToken + WebID 双认证)
- **Endpoints**: `POST /v1/signal`
- **Functionality**:
  - Node heartbeat handling (nodeToken / WebID 认证)
  - 健康检查 → DNS 同步
  - Status monitoring
- **Deployment**: API Server (cloud + local)

### SubgraphSparqlHttpHandler
- **Path**: `src/http/SubgraphSparqlHttpHandler.ts`
- **Purpose**: Per-account SPARQL endpoints with usage tracking
- **Endpoints**: `/{pod}/sparql` (container), `/{resource}.sparql` (resource)
- **Functionality**:
  - SELECT, ASK, CONSTRUCT, DESCRIBE queries (GET/POST)
  - SPARQL UPDATE (POST only)
  - WAC-based authorization (read/append/delete)
  - Graph scope validation
  - Emits one CSS change activity (`as:Create` / `as:Update` / `as:Delete`) per affected document after a successful write, on the injected `emitter` (`urn:solid-server:default:ResourceStore`, the `MonitoringStore` that `ListeningActivityHandler` listens to), so notification channels see `.sparql` writes like store writes
- **Deployment**: All modes
- **Documentation**: See [docs/sparql-support.md](sparql-support.md) for full details and [docs/pod-collections.md](pod-collections.md) §8.8 for the write-path notification boundary

### EdgeNodeProxyHttpHandler
- **Path**: `src/http/EdgeNodeProxyHttpHandler.ts`
- **Purpose**: 反向代理 proxy 模式下的 Pod 流量
- **Functionality**:
  - 根据节点 metadata 选择直连或隧道入口
  - 在响应头中暴露 `X-Xpod-*` 诊断信息
- **Deployment**: Server / mix 模式

### EdgeNodeRedirectHttpHandler
- **Path**: `src/http/EdgeNodeRedirectHttpHandler.ts`
- **Purpose**: 调试阶段的 307 跳转
- **Notes**: 默认关闭；仅在需要手动验证节点入口时启用

### ChainedHttpHandler
- **Path**: `src/http/ChainedHttpHandler.ts`
- **Purpose**: 链式 HTTP 处理器，支持洋葱模型中间件
- **Functionality**:
  - 支持透传型中间件（实现 `MiddlewareHttpHandler` 接口，有 `before()`/`after()` 钩子）
  - 支持拦截型 Handler（标准 `HttpHandler`，通过 `canHandle()` 决定是否处理）
  - 洋葱模型执行：`before()` 顺序执行，`after()` 逆序执行
- **Configuration**: 通过 `handlers` 数组配置链中的处理器
- **Deployment**: All modes
- **Documentation**: See [docs/chained-http-handler.md](chained-http-handler.md) for full details

### RouterHttpHandler
- **Path**: `src/http/RouterHttpHandler.ts`
- **Purpose**: 按路径前缀路由 HTTP 请求（单 baseUrl 模式）
- **Functionality**:
  - 依次匹配 `routes`，命中后转发给对应 handler
  - 未命中时走 `fallback`
- **Configuration**: `routes` + `fallback`
- **Deployment**: All modes (when routing multiple internal handlers)

### AgentDirectoryHttpHandler
- **Path**: `src/http/agent-directory/AgentDirectoryHttpHandler.ts`
- **Purpose**: 在 CSS 授权和存储链内提供 `/-/agent-directory` 的目录元数据、按范围读取与精确内容搜索。
- **Functionality**: 逐资源执行 CredentialsExtractor、PermissionReader 与 Authorizer；权限拒绝不得泄漏文件名、正文或计数。索引不完整时明确报告未扫描范围。
- **Configuration**: `config/xpod.base.json` 声明组件，`config/local.json` 和 `config/cloud.json` 的 BaseHttpHandler waterfall 注册。
- **Deployment**: Local / Cloud（需发布包含此组件的新服务版本）。
- **Override target**: 不替换 CSS 的文件协议；作为现有 HTTP 链的附加 handler，普通 LDP 请求继续由 CSS 处理。
- **Documentation**: [Agent 目录 MVP](agent-directory-mvp-implementation.md)。

### RequestIdHttpHandler (TracingMiddleware)
- **Path**: `src/http/RequestIdHttpHandler.ts`
- **Purpose**: 请求追踪中间件，为每个请求分配唯一 ID
- **Functionality**:
  - 读取或生成 `X-Request-ID` 请求头
  - 在响应头中返回 `X-Request-ID`
  - 将 ID 注入 AsyncLocalStorage，供日志系统使用
  - 记录请求耗时和状态码
- **Interface**: 实现 `MiddlewareHttpHandler`，需配合 `ChainedHttpHandler` 使用
- **Configuration ID**: `urn:undefineds:xpod:TracingMiddleware`
- **Deployment**: All modes

## Utility Components

### ConfigurableLoggerFactory
- **Path**: `src/logging/ConfigurableLoggerFactory.ts`
- **Purpose**: Enhanced logging with configurable output formats
- **Configuration**: `config/logging/configurable.json`
- **Features**: JSON structured logging, custom formatters, log level control

### PostgresKeyValueStorage
- **Path**: `src/storage/keyvalue/PostgresKeyValueStorage.ts`
- **Purpose**: PostgreSQL-backed key-value store for clustering
- **Design**: Uses TEXT columns with JSON strings for cross-database compatibility
- **Deployment**: Server mode for session storage and caching

## Notifications

### ReclaimingWebSocket2023Storer
- **Path**: `src/notifications/ReclaimingWebSocket2023Storer.ts`
- **Override target**: `urn:solid-server:default:WebSocket2023Storer`（等位替换）
- **Purpose**: 最后一个 socket 消失时回收 WebSocketChannel2023 通道记录
- **Functionality**:
  - 保留 CSS 原有行为：socket 存入 `WebSocketMap`、关闭/出错时从 map 移除、按 `cleanupTimer` 关闭已过期通道的 socket
  - 追加：某个通道名下不再有任何 socket 时删除该通道（`SubscriptionStorage.delete`）
  - 同一个通道有多个 socket（多标签页共用订阅）时只在最后一个关闭后回收
- **Configuration**: `config/notifications.json`

### NotificationChannelSweeper
- **Path**: `src/notifications/NotificationChannelSweeper.ts`
- **Purpose**: 清扫没有活动 socket 的孤儿通道记录，覆盖客户端 DELETE 失败、页面崩溃、进程被强杀等路径
- **Functionality**:
  - 作为 `Initializer` 挂在 `urn:solid-server:default:PrimaryParallelInitializer` 上，在 CSS 开始监听之前执行一次**启动清扫**：进程刚起来时 `WebSocketMap` 必为空，任何持久化通道都不可能还有活动 socket，因此无 socket 者一律回收
  - 之后每 **5 分钟**（`intervalMinutes`，`setSafeInterval` + `unref()`，单一定时器、不重叠执行）清扫一次：无 socket 的通道需要**连续两次**被判定为孤儿才删除，给“POST 已返回、socket 仍在握手”的通道留出一个间隔的宽限期
  - 通过 `urn:undefineds:xpod:NotificationChannelIndexStorage`（`ContainerPathStorage`，前缀 `/notifications/`）枚举通道记录，判定依据是本进程 `WebSocketMap`
  - 只处理 id 以本实例 `baseUrl` 开头的通道：通道 id 由本实例订阅路由生成，共享 `internal_kv` 的其他节点的通道由各自实例负责
- **Configuration**: `config/notifications.json`（`intervalMinutes: 5`）
- **Deployment**: All modes（`config/xpod.base.json` 引入，local/cloud/xpod/bun 入口都会加载）

### 通道寿命上限（背板）
- CSS 的 `NotificationSubscriber.maxDuration`（分钟，默认 20160 = 2 周）在 `config/notifications.json` 收紧为 **720 分钟（12 小时）**：即使清扫整体失效，孤儿通道也不会累积两周；长开的页面最多被强制重新订阅一次（客户端在 socket 关闭后会重新订阅并补读一次）。
- 该参数通过 Components.js 的参数合并写入 CSS 的 `urn:solid-server:default:WebSocket2023Subscriber` 实例（只声明 `maxDuration`，其余参数仍由 `css:config/http/notifications/websockets/subscription.json` 提供）。

### 已知限制
- 清扫依据是本进程内存中的 `WebSocketMap`，因此要求一个 `internal_kv` 只被一个 CSS 进程服务（xpod 运行时每个 gateway 只派生一个 CSS 子进程，未使用 `--workers`）。若多个 CSS 进程共享同一个 `internal_kv` 且使用同一个 `baseUrl`，清扫会误判其它进程里的活动通道；跨进程的通道存活判定需要心跳/广播，超出当前范围。
- topic 索引行里指向已不存在通道的悬空 id 不由清扫器改写（改写会绕过 `KeyValueChannelStorage` 的写锁）；正常路径不会产生这类记录，见 `docs/notification-subscription.md`。
- 开发态放大器：5173 的 UI dev server 必须跑在 Node 上（`scripts/dev-repair.ts` 目前仍用 Bun 拉起 Vite）。Bun 版 Vite 的 WS 代理在客户端关闭连接时会崩掉并吞掉 `close`，制造清扫**无法**回收的僵尸 socket；生产路径不经过 Vite，不受影响。详见 [`notification-subscription.md`](notification-subscription.md) 的“通道生命周期与回收”。

## Configuration Architecture

### Component Loading
All components follow CSS's Components.js dependency injection pattern:

1. **Component Discovery**: TypeScript decorators define injectable components
2. **Context Registration**: `dist/components/context.jsonld` maps simplified names
3. **Configuration**: JSON-LD files in `config/` wire dependencies
4. **Environment Variables**: `urn:solid-server:default:variable:*` pattern maps to `CSS_*` env vars

### Deployment Mode Differences

| Component | Local Mode | Server Mode |
|-----------|------------|-------------|
| Storage | SQLite + FileSystem | PostgreSQL + MinIO |
| Authentication | File-based accounts | Database accounts |
| Quota | NoopQuotaService | PerAccountQuotaStrategy |
| Usage Tracking | Disabled | Full bandwidth/storage monitoring |
| Edge Features | Optional via Agent | Built-in coordination |

### Key Configuration Files

- `config/main.json` - Core CSS imports and overrides
- `config/xpod.base.json` - Common component definitions
- `config/local.json` - Development entry point
- `config/cloud.json` - Production entry point
- `config/xpod.cluster.json` - Cluster-specific components
- `config/notifications.json` - 通知通道生命周期（等位替换 + 孤儿清扫 + 寿命上限）

## Data Layer Architecture

### Database Technology Strategy

Xpod uses a **layered database approach** that combines different ORMs for optimal performance and maintainability:

#### Bottom Layer: Knex.js (Infrastructure)
**Purpose**: High-performance, cross-database infrastructure components
**Use Cases**:
- **SQLUp**: Universal key-value storage supporting SQLite/PostgreSQL/MySQL
- **Quadstore Backend**: RDF data storage with binary/streaming requirements
- **Performance-critical paths**: Large data processing, streaming operations
- **Cross-database compatibility**: Components that need to work across different databases

**Characteristics**:
- Direct SQL control for maximum performance
- Mature cross-database abstraction layer
- Handles complex data types (binary, RDF quads)
- Minimal abstraction overhead

```typescript
// Example: SQLUp infrastructure component
class SQLUp<T extends TFormat> extends AbstractLevel<T> {
  private db: Knex; // Direct SQL for performance
  
  async _put(key: T, value: T) {
    await this.db.insert({key, value}).into(this.tableName);
  }
}
```

#### Top Layer: Drizzle ORM (Business Logic)
**Purpose**: Type-safe business entity management with rich relationships
**Use Cases**:
- **Account Management**: Users, roles, permissions
- **Pod Management**: Pod metadata, ownership mapping
- **Admin Operations**: Complex business queries with joins
- **API Endpoints**: HTTP handler data operations

**Characteristics**:
- Full TypeScript type safety
- Automatic relationship handling
- Schema migrations and validation
- Developer-friendly APIs

```typescript
// Example: Business logic component
class AccountRepository {
  constructor(private db: DrizzleDatabase) {}
  
  async createAccountWithRole(data: CreateAccountData, role: string) {
    const account = await this.identityStore.createAccount({
      ...data,
      roles: [role],
    });
    return account;
  }
}
```

### Technology Selection Guidelines

| Criteria | Use Knex.js | Use Drizzle ORM |
|----------|-------------|-----------------|
| **Data Complexity** | Simple key-value, binary data | Structured business objects |
| **Performance Needs** | High-throughput, streaming | Standard CRUD operations |
| **Type Safety** | Infrastructure (stable APIs) | Business logic (frequent changes) |
| **Cross-DB Support** | Must work on SQLite+PostgreSQL | PostgreSQL primary, SQLite optional |
| **Development Team** | Framework maintainers | Business feature developers |
| **Query Complexity** | Custom SQL, optimized queries | Standard relationships, joins |

### Migration Strategy

**Bottom-up approach**: Infrastructure components can gradually adopt Drizzle without breaking existing functionality:

1. **Keep stable infrastructure on Knex**: SQLUp, Quadstore backends
2. **New business features use Drizzle**: Account management, admin APIs
3. **Gradual migration**: Move business logic from Knex to Drizzle as needed
4. **No forced unification**: Mixed approach is acceptable long-term

This strategy provides **performance where needed** and **developer experience where it matters most**.

## Development Guidelines

### Adding New Components

1. **Choose appropriate data layer**:
   - Infrastructure/performance-critical → Knex.js
   - Business logic/type-safety critical → Drizzle ORM
2. **Create TypeScript class** with appropriate CSS decorators
3. **Add to context** by running `yarn build:components`
4. **Configure in JSON-LD** using simplified component names
5. **Add environment variables** following CSS variable naming pattern
6. **Update documentation** in this file and CLAUDE.md

### Testing Components

- **Unit tests**: Test individual component logic
- **Integration tests**: Test component interactions with CSS framework
- **Deployment tests**: Verify components work in target deployment modes
- **Database tests**: Test both Knex and Drizzle components with appropriate databases

### Common Patterns

- **Store Wrappers**: Extend CSS store interfaces for additional functionality
- **Handler Chains**: Use WaterfallHandler pattern for request processing
- **Override Pattern**: Replace default CSS components with Xpod implementations
- **Environment Integration**: Use Variable types for configuration flexibility
- **Layered Data Access**: Infrastructure uses Knex, business logic uses Drizzle

### RDF 模板身份边界

`RdfHandlebarsTemplateEngine` 仅信任已安装 CSS 的五个精确模板路径：`base/profile/card$.ttl.hbs`、`wac/.acl.hbs`、`wac/README.acl.hbs`、`wac/profile/card.acl.hbs`、`acp/.acr.hbs`。它仅为这些模板内的 `webId`、`oidcIssuer` 和 `mailto:` email 变量提供经校验的 IRI 原文；`name` 等 literal 不参与此处理。任意同后缀文件或字符串模板仍使用原有 HTML 转义。

IRI 必须是绝对 URL，WebID/issuer 限 HTTP(S) 且无用户密码部分；禁止 Turtle IRIREF 禁字符、控制字符及孤立 UTF-16 代理字符。URL 解析仅校验，不使用规范化结果替换身份。查询参数、大小写、显式端口、Unicode 与 percent 编码原文均保留。本修复只影响新生成资源；不会自动改写已存在 Profile 或授权文件。

### SolidFS journal component boundary

`RootedSolidFsSyncJournal` and `SqliteSolidFsSyncJournal` retain their service component IRIs and constructor parameters through thin adapters. Journal behavior and shared interfaces are canonical in `@undefineds.co/xpod-afs`; the canonical service package publishes its declarations and Components metadata. Local configuration imports the AFS context before the service context. Platform AFS CLI modules do not declare service DI metadata.
