# Repository Guidelines

**AGENTS.md 编写原则**：本文件只放原则、流程指引和关键配置说明，具体细节（如代码示例、配置格式）放到 `docs/` 下的专题文档。

## Pod 数据读写原则

Pod 内数据的读写**第一优先级使用 drizzle-solid** 进行操作：
1. **优先 drizzle-solid**：所有 RDF 数据的 CRUD 操作首选 drizzle-solid API
2. **绕过前先报告**：如遇 drizzle-solid 无法解决的问题，**第一时间整理 issue 报告**，记录问题场景、复现步骤和根因分析
3. **持续改进**：通过 issue 驱动 drizzle-solid 的迭代，持续提高其易用性和健壮性
4. **临时绕过**：仅在 issue 已记录且确实阻塞开发时，才考虑使用原生 SPARQL 或其他方式绕过
5. **建模规则**：Pod/RDF schema、URI 字段、日期分桶和 exact id 操作以 `@undefineds.co/models` 仓库为权威；Xpod 只实现 adapter，不在本仓库维护共享建模规则副本。
6. **id 只表达布局**：资源 id 只表达存储布局，**不表达分类维度**。需要新维度（如 offering）时先在 models 补属性再在 adapter 写值；用文件名/路径段区分类型的写法一律视为建模缺口，先报再动（案例见 [`docs/ai-connections-storage-model.md`](docs/ai-connections-storage-model.md)）。
7. **业务层不处理存储地址兼容**：业务层使用共享模型的资源标识与关系，不推导 Pod 根地址，也不处理 Cloud / Local / Standalone 的 URL 差异。资源 IRI 与关系写读的解析归 ORM / 共享仓储；Xpod adapter 只提供已验证的存储绑定。出现兼容问题先核对现有 ORM 契约；真实能力缺口按上述流程报告并修复共享层，不把兼容分支散落到业务服务和 Handler。
8. **默认直接写 Pod，动作才用 API**：存取数据一律直接读写 Pod，变化靠订阅；只有执行动作、跨权限、代管密钥、转瞬即逝的内容或公开协议才新增接口，并在 PR 写明理由。判断标准见 [`docs/pod-or-api.md`](docs/pod-or-api.md)。

## Project Structure & Module Organization
Core TypeScript modules live in `src/`: `storage/` contains data accessors, `logging/` wraps Winston, and `util/` extends Community Solid Server helpers. CSS configuration templates reside in `config/` with two main entry points: `local.json` for development and `cloud.json` for production. Builds emit generated JavaScript and Components.js manifests into `dist/`; treat it as read-only. Runtime folders like `logs/` and `local/` should stay untracked, while utility scripts in `scripts/` should use Bun by default unless the script documents a Node-only requirement.

## 组件开发位置决策

开发新组件前，**先明确其职责**，再决定放置位置：

### 架构概览

```
Gateway (3000) - 统一入口
  ├── CSS (内部端口) - Solid Server，Components.js 管理
  └── API (内部端口) - 独立 API 服务，普通 TypeScript
```

### 决策流程

| 职责类型 | 放置位置 | 技术栈 | 示例 |
|----------|----------|--------|------|
| Solid 协议相关（LDP、SPARQL、认证） | CSS (`src/http/`, `src/storage/`) | Components.js + jsonld | `SubgraphSparqlHttpHandler`, `MixDataAccessor` |
| 管理/运维 API | API Server (`src/api/handlers/`) | 普通 TypeScript 路由 | `SubdomainHandler`, `NodeHandler`, `QuotaAdminHttpHandler` |
| 数据访问/存储 | 共享 (`src/identity/`, `src/dns/`) | 可被两边复用 | `EdgeNodeRepository`, `TencentDnsProvider` |
| 业务逻辑服务 | 共享 (`src/subdomain/`, `src/service/`) | 可被两边复用 | `SubdomainService`, `PodMigrationService` |

### 判断标准

**放 CSS (Components.js)**：
- 需要拦截/扩展 Solid 请求处理链
- 需要替换 CSS 默认组件（等位替换）
- 需要 CSS 的 DI 容器管理生命周期

**放 API Server**：
- 管理功能（用户管理、节点管理、配额管理）
- 与 Solid 协议无关的 REST API
- 需要简单路由，不想折腾 Components.js

**放共享模块**：
- 纯业务逻辑，无 HTTP 层
- 可能被 CSS 和 API 两边调用
- 数据库访问、外部服务集成

## 共享定义归属 (models 还是 applet)
- **一句话**：**schema 进 `@undefineds.co/models`，内容进能力模块，行为留 applet。**
- **models 只放 schema**：实体与属性的定义（表、列、行类型、URI 词表、枚举取值、日期分桶规则）。models 不是内容仓库 —— 不存"内置了哪些 provider/offering"这类目录数据，也不该出现动作或展示语义。
- **目录内容跟能力走**：内置项清单及其 endpoint、console URL、展示名、授权动作，归实现该能力的模块；UI 与服务端都要用时放进本仓库共享包（如 `@undefineds.co/ai-connections`）。
- 归属确定后不得保留第二份副本；迁移期的回退副本必须显式标注，并把切换点收敛到**一个入口**。
- **文档与代码注释冲突时以本文档为准**：不要顺着注释走，也不要改文档迁就注释，而是把冲突当作问题上报。反例：`ProviderRegistry.ts` 曾写着"models 拥有 provider/offering catalog"，与本文档（models 只管 schema）冲突，已按文档修正注释。
- **口径先对齐再动手**：当需求里出现"数据""共享""公共"这类口径词时，先确认它指 schema、内容还是行为，不要自行默认成最宽的解释。
- 细则、判定流程，以及 provider/offering catalog 的当前归位与已发现的目录漂移见 [`docs/catalog-ownership.md`](docs/catalog-ownership.md)。

## 扩展抽象 (一套接口 + 通用实现)
- **一句话**：**独有实现允许存在，但必须是同一套接口的实现，并且每个能力轴都要有一个适应面足够宽的通用实现。**
- **独有也走同一套接口**：provider 专有逻辑（上游协议、额度端点、登录态文件格式、授权流程）一律做成该能力轴接口的插件，并有**注册/声明机制**；不得另开平行代码路径，也不得让同一个事实存在两套注册。
- **通用实现的适应面要写下来**：能声明式表达的真实用例（endpoint/protocol/region、`authModes`、`modelDiscovery`、quota 策略、`runtimeProviderIds` 等）就是它的适应面；"只能表达一半、剩下写成 provider 分支"算缺口，先补声明面。
- **禁止**：散落的 `if (provider === '…')` / `switch (provider)`、按 provider id 维护的第二张表，以及 **UI 按 provider 身份分支**。
- **判断顺序**：先问数据能不能表达，再问通用实现能不能覆盖，最后才允许独有。
- **"数据"指程序侧声明**：判断顺序里的"数据"是**随程序发布的目录常量/配置**（models discovery 目录、能力模块声明表、`config/` 配置），**不是用户数据**；程序能力（支持哪些 provider/offering、applet 服务身份的访问面）不得写进用户数据，用户数据只承载用户自己的东西（凭据、所选 offering、endpoint/key、授权选择）。
- 现状审计（各能力轴的接口/通用实现/独有实现对照表、provider 身份决策点分类、接口缺口与新增 provider 清单）见 [`docs/extension-abstraction.md`](docs/extension-abstraction.md)。

## Build, Test, and Development Commands
- `bun install` — Sync dependencies after pulling changes.
- `bun run build` — Run TypeScript compilation and regenerate Components.js output.
- `bun run build:ts` / `bun run build:components` — Execute each build stage independently during debugging.
- `bun run start` — Boot the production profile defined by `config/main.json`.
- `bun run dev` / `bun run local` / `bun run cloud` — Launch CSS against dev, local, or cloud stacks（分别加载 `.env.local` / `.env.local` / `.env.cloud`，建议由 `example.env` 模板复制）。
- `bun run clean` — Reset local SQLite data and CSS internals.
- 需要新增 CLI 参数时，直接在 `config/cli.json` 的 `YargsCliExtractor.parameters` 数组里追加 `YargsParameter` 条目（示例字段：`name`、`options.type`、`options.describe`）。Components.js 会自动把这些字段暴露为 `community-solid-server` 的命令行开关，例如我们现有的 MinIO、Redis、Email、`identityDbUrl` 等参数就是这样挂载的。
- **环境变量分类规范**：新增配置变量前，务必参照 `docs/CONFIG_STRATEGY.md` 的三层分类——CLI 参数（只放核心模式开关如 `edition`、`edgeNodesEnabled`）、ENV 参数（用 EnvExtractor 直接读 `process.env`，不进 cli.json）、推导值（从 baseUrl 等已有变量在组件构造函数里推导）。
- **最小配置原则**：优先实现零配置启动，并尽量减少 CLI 参数、环境变量和配置文件字段。能够从运行模式、规范 URL、OIDC discovery、已持久化状态或其他权威输入可靠推导的值，必须作为内部推导值，不得要求用户重复配置。只有无法可靠推导、确实属于部署者决策且不同部署需要不同取值的内容，才允许新增配置项；新增前必须说明为何现有输入不足。一个语义只保留一个规范配置键，不得同时维护大小写、前缀或历史别名；迁移旧键后应删除兼容入口，避免配置优先级和状态来源不明确。
- **Docker 构建问题**：如遇 `bun install` SSL 握手失败、磁盘空间不足等问题，参考 `docs/docker-build-troubleshooting.md`。
- **镜像边界**：Cloud / Local / Standalone 共用同一 Xpod 服务镜像，通过运行配置区分；桌面壳、构建/测试工具与数据库侧原生扩展不得混入服务运行产物。依赖裁剪须先核对实际运行依赖，再以同一 digest 验收三种模式；细则与当前偏差见 [`docs/docker-image-boundaries.md`](docs/docker-image-boundaries.md)。

## Coding Style & Naming Conventions
Strict TypeScript is enforced; keep code ES2022-compatible (the single supported Node LTS, 24) and prefer async/await. Use PascalCase for classes (`ConfigurableLoggerFactory`), camelCase for functions and variables, and mirror existing JSON key casing. Default to single quotes in imports, follow the prevailing two-space indentation, and expose shared symbols via `src/index.ts`. When instrumenting behavior, rely on CSS logging helpers (`getLoggerFor`) instead of raw `console` calls.
- JSON-LD 配置里引用自研组件参数时，先在 `@context` 里声明短别名，再用短名键（如 `UsageTrackingStore_source`），不要直接写长 IRI。

## 代码品味 (Code Taste)
- **消除重复**：发现两处以上相同逻辑时立即抽取，不等"以后再说"。复制粘贴是设计缺失的信号。
- **单一职责的初始化**：连接、认证、客户端实例等资源的创建只应出现一次，通过工厂函数或构造器提供给消费方。
- **先审视再动手**：写完一个模块后，回头通读一遍，检查是否有可合并的路径、多余的参数传递、或本该内聚的逻辑散落在调用方。
- **最小惊讶**：API 的签名和行为应符合使用者的直觉，不要让调用方做本该由被调用方承担的工作。

## 等位替换原则 (Component Override Principle)
Xpod 采用**等位替换**策略扩展 CSS：用自定义组件替换 CSS 同层级的默认组件，保持接口兼容，不破坏 CSS 调用链。

### 核心原则
1. **接口兼容**：替换组件必须实现与被替换组件相同的接口/基类
2. **行为扩展**：只增强功能，不删减 CSS 原有能力
3. **配置隔离**：通过 `config/xpod.base.json` 定义通用组件，`local.json` 和 `cloud.json` 按需 Override

### 当前等位替换清单
| CSS 默认组件 | Xpod 替换组件 | 功能区别 |
|-------------|--------------|----------|
| `DataAccessorBasedStore` | `SparqlUpdateResourceStore` | 拦截 PATCH 操作，能处理的直接执行 SPARQL UPDATE |
| `RepresentationConvertingStore` | `RepresentationPartialConvertingStore` | 能转尽量转，不能转保留原始 |
| `FileDataAccessor` | `MixDataAccessor` | 混合存储：RDF 走 Quadstore，非结构化走 FileSystem/MinIO |
| `BaseLoginAccountStorage` | `DrizzleIndexedStorage` | 数据库存储账户信息，支持集群部署 |
| `PassthroughStore` | `UsageTrackingStore` | 添加带宽/存储用量追踪和限速功能 |
| `HttpHandler` (HandlerServerConfigurator.handler) | `MainHttpHandler` (ChainedHttpHandler) | 链式中间件，支持洋葱模型 |

### 新增组件开发流程
1. **创建组件**：在 `src/` 下创建 TypeScript 类，继承/实现 CSS 对应接口
2. **导出组件**：在 `src/index.ts` 中导出新组件
3. **生成定义**：运行 `bun run build:components` 生成 `.jsonld` 定义文件
4. **配置组件**：在 `config/xpod.base.json` 或 `local.json`/`cloud.json` 中配置
5. **CLI 参数**（如需要）：在 `config/cli.json` 添加参数定义，在 `config/resolver.json` 添加变量映射
6. **更新文档**：在 `docs/COMPONENTS.md` 等位替换表中添加记录
7. **验证配置**：确保 local 和 cloud 模式配置可正常加载

### 文档对位原则
- **新增组件必须同步更新文档**：`docs/COMPONENTS.md` 的等位替换表和组件说明
- **复杂组件单独文档**：如 `docs/chained-http-handler.md` 详细说明中间件系统

## Testing Guidelines
- `bun run build:ts` — 快速类型检查（只含 `bin/` + `src/`）。
- `bun run typecheck:test` — 测试程序类型检查（`tsconfig.test.json`，含 `tests/` 与测试 import 的 UI 源码）；这是唯一检查测试代码类型的门禁，现状与欠账见 [`docs/testing/test-typecheck.md`](docs/testing/test-typecheck.md)。
- `bun run test:integration` — 完整集成测试。
- 针对存储或数据库逻辑，可在 `scripts/` 下编写专项 Node 脚本验证。
- 端到端检查：启动对应配置（`bun run dev` 最快），访问 `http://localhost:3000` 验证。
- **CLI 本地开发测试**：全栈启动、凭据申请、认证架构等详见 [`docs/cli-dev-testing.md`](docs/cli-dev-testing.md)。
- **原生夹具契约**：QLever/RDF/C++ 生成夹具必须与生产接口和 ABI 同步，并先通过快速编译门禁；不得用产品 fallback 迁就过时夹具。详见 [`docs/testing/native-fixture-contracts.md`](docs/testing/native-fixture-contracts.md)。
- **依赖状态自检**：补丁依赖必须"版本对齐且恰好应用一次"，工作区包构建产物必须存在；`bun run test` 会先跑 `bun scripts/check-dependency-state.ts`。漂移时用 `bun install` / `bun run build:packages` 修复，不要手改 `node_modules`。详见 [`docs/testing/dependency-state.md`](docs/testing/dependency-state.md)。

### 必须执行的回归检查
1. **修复后**：实现修复并通过单元/集成测试后，**必须**运行完整集成测试 `bun run test:integration`，防止局部修复引入全局副作用（如 Auth、Quota、单例状态）。
2. **提交前**：在完成任务或提交代码前，**必须**再次运行完整集成测试，确保代码库处于全部通过状态。
3. **真实 Xpod 验收不可替代**：用户要求“集成测试”“真实 Xpod”“实际账号/Pod”或桌面端完整链路时，必须连接当前实际运行的 Xpod Gateway，按 [`docs/cli-dev-testing.md`](docs/cli-dev-testing.md) 的“真实 Xpod 集成验收”证据链逐层验证。Vitest、临时端口、mock 或隔离测试栈通过，不得表述为真实实例通过。
4. **AI 链路分项报告**：Pod 读写、Gateway 客户端认证、`/v1/models` 和 `/v1/chat/completions` 是四个独立验收层级。`/v1/models` 返回空数组不代表 Chat 可用；只有真实 Chat 请求获得并校验有效响应，才可以声称 Chat 已打通。

### 常见问题
- 如果集成测试出现 `invalid_client` (401)，通常是 `.env.local` 凭据与运行中的服务器不同步（数据库被清理/重启导致），需更新凭据。
- PR 描述中应包含手动验证步骤、示例请求或 curl 命令。

### 测试数据存放规范
测试产生的中间数据（如 SQLite 数据库、临时文件等）必须归类存放，**禁止直接放在项目根目录**。统一使用 `.test-data/` 目录，按测试套件分子目录存放，例如：
- `.test-data/server-mode-root/`
- `.test-data/vector-store/`

测试结束后应在 `afterAll` 中清理这些临时数据。

## Commit & Pull Request Guidelines
History favors emoji-prefixed, imperative commit titles such as `🐛 Fix quadstore writes`; follow that format and keep changes cohesive. PRs should summarise intent, call out config or environment updates, and link to tracking issues. Attach screenshots or log excerpts when altering runtime behavior, and confirm which build or run command you executed.

### Git Add 规范
- **谨慎使用 `git add -A` 或 `git add .`**：容易误提交临时文件、测试数据、密钥文件、IDE 配置等。
- **使用前必须检查**：运行 `git status` 确认没有临时文件、`.env` 文件、密钥、测试数据等敏感或无关文件。
- **推荐做法**：明确指定要提交的文件或目录，例如：
  ```bash
  git add src/api/handlers/NewHandler.ts tests/api/handlers/NewHandler.test.ts
  git add config/cli.json config/resolver.json
  ```
- **提交前检查**：始终运行 `git diff --cached` 确认暂存区内容正确。

### 版本发布
RC 只从 `staging` 发起：开发分支先完成隔离验证和 PR 审查，普通 merge 合入 `staging` 保留祖先后再对不可变 SHA/digest 排队验收；通过后 squash 同步到 `main`，stable tag 仍绑定已验收的 `staging` SHA。开发持续沿 `staging`，不把 `main` 反向合回；`main` 不接独立改动。不得从其他分支占用或覆盖共享 RC，不得自动中断在验候选；跨仓库或手工发布须协调同一环境的独占权。具体流程与锁的边界见 `docs/RELEASE.md`。

RC 失败时**先拿到真实错误再改代码**：读取加密诊断或在保留的 RC 上本地复现，不靠"合入—等 RC—看失败码"试错；RC 未恢复绿色前冻结新增门禁，且不得把文件字节哈希写进其他源码或测试。见 `docs/RELEASE.md`"失败排查"与"门禁冻结"。

发布新版本的详细流程参见 `docs/RELEASE.md`。

## Security & Configuration Tips
Do not commit secrets; generate `.env.local` / `.env.server` from `example.env` and keep credentials local. When adding components, update both the relevant `config/*.json` and `extensions.*.json`, and list any new environment variables so deployments stay synchronised.

### ACME 与隧道（frp）集成备忘
- cluster 侧已支持通过 `Dns01CertificateProvisioner` 写入/移除 `_acme-challenge` 记录；节点配合 `EdgeNodeAgent` 的 `acme` 配置即可自动申请/续签证书。
- 环境变量：`XPOD_TENCENT_DNS_TOKEN_ID`/`XPOD_TENCENT_DNS_TOKEN`、`XPOD_DNS_RECORD_TTL` 等需在 cluster 配好；DNS 根域名默认取自 CSS `baseUrl`。
  - Agent 需提供 `acme.email`、`acme.domains`、证书/账号私钥存放路径；成功后可直接把 PEM 文件交给 CSS 或本地反代。
- FRP 兜底通过 `FrpTunnelManager` 实现，配置项位于 `XPOD_FRP_*` 系列（server host/port/token、自定义域后缀、remote port 计算等）。未配置时默认禁用，保持纯直连。
- 心跳响应含 `metadata.tunnel.config`，Agent 可据此生成 `frpc.ini` 或调用自定义脚本；如果不想让数据流量经过 cluster，请勿启用 frp 相关变量。
- 管理端策略：cluster 侧运维入口完全依赖外部系统/门户（旧 Admin Console 已退场，不会在仓库内扩展 UI）；local 端若推出桌面版，可在桌面客户端整合这些配置与状态展示。

### 带宽配额与限速
- Cloud 配置默认启用带宽统计：`UsageTrackingStore` 负责资源读写、`SubgraphSparqlHttpHandler` 负责 `.sparql` 入口，均会更新 `identity_usage` 表中对应 `scope_type` / `scope_id` 的 `ingress_bytes`、`egress_bytes`。
- 默认限速 10 MiB/s（`config/cloud.json` 中的 `options_defaultAccountBandwidthLimitBps`），设置为 0 或删除该字段即表示不限速。
- `identity_usage.storage_limit_bytes` / `bandwidth_limit_bps` 用于存储 account/pod scoped 配额与带宽上限；account/pod 只是 usage scope，不再拆成两套表。

### AI Provider 配置原则
- **禁止使用环境变量配置用户级 AI 参数**：AI provider 的 API Key、Base URL、Proxy URL 等配置**必须存储在用户 Pod** 中，而非服务器环境变量。
- **原因**：用户无法管理服务器环境变量，每个用户的 AI 配置（包括代理）应由用户自行在 Pod 设置中录入。
- **Pod 配置位置**：`modelProviderTable` schema，字段包括 `baseUrl`、`apiKey`、`proxy`、`defaultModel` 等。
- **回退顺序**：Pod 配置 > 环境变量（仅用于开发/测试兜底） > 默认值（如 Ollama localhost）。
- **代理配置**：用户在配置 AI provider 时一并填写 `proxyUrl`，代码中**不要为代理添加环境变量支持**。

### 生态集成原则
- **优先对接生态，不重复造轮子**：通用基础设施能力优先复用成熟生态；Xpod 优先提供兼容 API、Backend、Adapter 或 Provider，而不是 Fork 或重写对方内核。
- **优先封装知名协议 API 以降低迁移成本**：如生态已形成稳定主流协议，优先在 Pod 边界提供兼容 API，让外部系统可用熟悉协议接入 Xpod。
- **协议插件作为次一级扩展机制**：非一等原生能力应通过协议插件或带路径前缀的兼容入口提供支持，并保持产品抽象独立于具体后端。

## Package Manager
- **CLI 与可选模块边界**：`xpod` CLI 独立发布，CSS/API/AFS 按需下载；包归属、单一认证来源、平台产物、下载校验与迁移边界以 [`docs/module-distribution.md`](docs/module-distribution.md) 为准。CLI 默认构建不得带入服务端/UI/原生引擎，也不得跨包穿透源码；根 `src/cli` 已迁移文件只允许作为转发 adapter。
- **主线使用 Bun**：根目录默认使用 Bun 管理依赖、执行脚本和启动服务。
- **运行时 Bun 优先**：Gateway、CSS 和 API 优先使用 Bun；Bun 单文件产物的子服务复用自身可执行文件，不依赖系统 Node。Node 仅用于未安装 Bun 的 JS 分发兼容路径，以及已确认需要 Node ABI/工具链的构建或测试工具。不得因为使用 `node:` API 就认定必须使用 Node，也不得在服务启动失败时静默切换运行时掩盖配置或代码错误。
- **禁止 npm**：不要使用 `npm install`，避免生成 `package-lock.json`。
- Lock 文件：以 `bun.lock` 为主；`yarn.lock` 若仍存在，仅视为过渡兼容产物，不作为主线来源。

## 网络代理
npm、git、docker、bun 等工具拉取外部资源时，如遇网络问题应使用代理：
- **bun/npm**：`bun pm config set --global registry https://registry.npmjs.org && npm config set proxy http://127.0.0.1:7890 && npm config set https-proxy http://127.0.0.1:7890`
- **git**：`git config --global http.proxy http://127.0.0.1:7890`
- **docker**：配置 `~/.docker/config.json` 中的 `proxies` 或 `HTTPS_PROXY` 环境变量
- 代理地址以本机实际配置为准，上述端口仅为示例。

## Communication
- 与用户互动时默认使用中文进行回复，除非用户另有明确要求。
