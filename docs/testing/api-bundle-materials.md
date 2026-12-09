# API bundle 与原始源码材料

API 主入口和 Pi worker 的源码、公开入口、实现文件由 `packages/xpod-api/scripts/bundle-runtime.ts` 的同一份内部声明驱动。构建保留两个实际 metafile、每个输入和输出的 SHA-256、原始源码对应的构建适配版本。stage 前重新验证这些绑定；同一源码在两个 bundle 中允许重复出现，但适配版本与原始哈希必须一致。显式 `workerPath` 仍优先，worker 被 import 时不启动。

metafile 的输入路径相对实际构建 cwd，不假设从仓库根启动。构建保留原始 metafile，另将 input、内部引用、output.inputs 和 entryPoint 归一化为通过真实路径边界验证的 canonical repo-relative 路径；记录归一化版本并在使用前重放校验。不会改变整个进程的 cwd。

跨 Node/Bun 的 builtin 判定由构建工具链真实的受支持 Node 一次检查全部实际 runtime specifier。记录其版本、可执行文件真实路径和 SHA-256、请求集合 SHA-256 及每项 boolean 结果；Node 缺失或检查失败会阻断。Bun 的 `isBuiltin('ws')` 与 Node 不同，不能代替该权限来源。这个检查器只用于构建和验收，不引入产品运行时回退。

bundle 构建材料与运行资格分开。无法声明闭合的非字面量 import/require/createRequire 调用记录在 `dynamicLoads` 中；默认验证拒绝这些调用，构建器的显式 material-only 检查不授予安装权限。新增动态能力必须先补真实调用来源和完整资源声明，不能因为 output.imports 为空而跳过。

已进入 bundle 的代码不能再通过 metafile 全量播种运行时 node_modules。共享 stage 的可选 bundle 分支仅复制已验证的产物，以及显式声明的动态依赖和它们的完整依赖闭包；CSS 原有分支继续编译 canonical source。Pi SDK 等声明依赖保留完整内容和实际版本身份。

## 两种材料角色和固定边界

- **运行产物**：ModuleStore 和发布归档仍使用原有 50,000 个成员边界，不提高、不通过运行时解压依赖绕过。
- **source-only 原材料**：所有 sourcekits 合计最多 100,000 个成员，包含各自的索引。该独立固定边界用于保留完整第三方原材料；当前单份去重原材料库存约 54,982 文件，不能用运行依赖裁剪代替源码材料保存。sourcekit 永远不作执行入口、依赖查找目录或启动时解包来源。
- **总资源预算**：运行产物展开量、所有 sourcekit 声明并实际校验的展开量和 sourcekit 归档本身的字节数保守相加，不超过 2 GiB。归档字节重复计入是有意保守核算；不得拆成多份归档绕过 aggregate 边界。

`scripts/sourcekit.ts` 使用有界流式读取验证源码材料，绝不先解包。外部索引最多 32 MiB，单个路径最多 4096 UTF-8 字节，所有文件必须有精确 size/hash/mode；只允许普通 USTAR 文件，拒绝路径穿越、重复路径、symlink/hardlink、稀疏文件、扩展元数据头、未列成员和缺失成员。512 字节头先检查类型和 checksum，再读内容；gzip 每次只解出所需的有界块，不把扩展头交给 tarfile 自动分配。实际字节预算包含内容、header 和 padding。归档自身也先绑定 SHA-256。

只允许单个 gzip stream（或未压缩 tar）。两个 tar 结束块之后，可以直接 EOF，或补零至当前 10 KiB USTAR record 的末尾；拒绝非零尾部、附加 tar/gzip member 和过量零 padding。不能用正常成员哈希掩盖未检查的尾部。无法用 USTAR 表达的长路径必须由独立、无损的索引映射设计解决，当前验证器不会退回接受 PAX/GNU 扩展头。

每份索引的 `schemaVersion` 为 1、`role` 为 `source-only`，包含单段 `rootName` 和 `files`；每个文件记录 `path`、`sha256`、`sizeBytes`、规范模式 `0644` 或 `0755`。归档中的 `<rootName>/source-kit.json` 必须和外部索引逐字节一致。

构建时生成的两份 UI 原始日志保存在包外的 `source-materials/static-builds/`。制品内 `provenance/static-products.json` 绑定对应日志摘要、源码与静态资产。历史校验使用该次生产的构建记录和日志。 新构建记录声明 UI 工作目录，输出参数相对该目录，便于在另一处检出路径复验。早期绝对路径记录仍按当时的路径核验。

## 当前验收边界

bundle/sourcekit 的独立夹具验证不能替代正常静态页面构建、真实 API 安装、原生依赖绑定或真实 Gateway/Chat 验收。未知动态资源、缺失原材料或 notice 都必须阻断 stage。共享 ORM 初始化问题另见 `docs/issues/drizzle-solid-bundled-comunica-initialization.md`，不得用工作目录或运行时回退掩盖。

## 构建适配与依赖声明

`ObservableResourceStore` 的 canonical value import 和生成的 d.ts 保留 CSS 根入口，避免 Components.js generator 将合法运行时子路径拼接成 `dist/dist`。API 专属 onLoad 只对 canonical realpath 的该文件应用 AST 适配：唯一非 type CSS import 必须仅导入未改名的 `PassthroughStore`，唯一目标类必须直接继承它；只替换这个 module specifier。原始源码 SHA-256、适配版本随构建材料记录，验证器在该文件属于实际输入时要求对应适配记录。CSS 编译路径不应用此适配。

显式运行依赖通过实际导入 owner 的 manifest 声明范围解析。查询包根时走正常 `package.json` 子路径查找位置与真实文件身份，不能把 Bun 的 `require.resolve('undici') === 'undici'` 当成磁盘路径，也不能用仓库顶层同名版本替换 owner 的嵌套版本。能力包自己的依赖从能力包 manifest 上下文解析，包含只有 bin 或仅 import 导出的包。

PGlite 保留完整原始 JS/WASM/data 目录作为外部包；它产生的 Node socket 分支引用 ws，而当前上游 manifest 未声明 ws，因此 API 能力包显式声明 ws 8.21.1，不伪造 PGlite 的 owner 声明。独立 PGlite SQL 夹具通过只证明其常规初始化和查询，不证明 socket 分支或完整 API。

## 正常 stage / pack 的接线条件

正常 `stage.ts` / `pack.ts` 已接入 bundle 分支，下列同一入口验证链用于阻断缺失或漂移材料。代码接线与小夹具通过，仍不代表完整 API 产物已验收：

1. stage 从正常 build 的 `bundle-products.json` 取得两个产物，使用默认严格 `verifyApiBundleProducts`；未知 external 或非字面量加载在创建 stage 之前拒绝。不得把构建器的 material-only 选项传给 stage。
2. 以两个真实 metafile 的输入并集构建源码库存；运行代码仅复制已绑定的公开入口、实现和证明材料，显式外部包使用 `runtimeImports` 的 owner 身份与能力 manifest。正常静态页面通过现有 `verifyStaticProducts`，静态源码与构建工具材料加入同一原材料库存。
3. 按物理来源去重，流式生成 source-only 原材料索引和 USTAR/gzip 源码归档。索引、归档哈希及精确预算作为 stage 材料声明；在 pack 前验证 sourcekit 总成员、实际展开量和运行归档的联合预算。不能以缺省空 sourcekit 或现有夹具验收替代真实材料。
4. notice 和原生材料使用现有原件收集/验证接口，归属覆盖 bundle 输入和完整外部包闭包。pack 重验 sourcekit、bundle、静态材料及上述原件后才调用现有运行归档打包入口；preview 保持 `publishReady: false`。

剩余严格项须先处理：Comunica 的默认 ORM engine 字面量 require 与 Xpod 自定义 engine 共用同一能力，不能删除默认工厂；Comunica 内带的 yargs 动态配置加载必须由完整原始包闭包承担或有可复核的静态适配。Awilix 的模块/glob 加载属于其公开能力，不能仅因业务当前只显式 register 就豁免；provider-utils 的 `import(id)` 与安全 Node fetch/undici 也不能当作无用代码删除。两者若选择完整包外置，应先绑定每个真实 owner 的版本和完整资源，再做脱离源码的 Node/Bun 回归。

### 完整外部包与 observer 实例身份

API 的程序声明同时外置 Comunica Solid engine、两个直接导入的 ActionObserver、Awilix 和 provider-utils；全部复用 owner manifest 范围与哈希验证。两个 observer 必须与 engine 使用同一物理模块身份，不能把其中一方留作 bundle 内副本。canonical 源码直接导入的 observer 也必须在 canonical 根 manifest 显式声明；不得冒用 engine 的依赖声明替代源码 owner。

完整包外置保留上游的模块加载能力，并不豁免动态资源审计。运行归档仍须包含原始发布布局、依赖闭包、optional/native 的原有语义和原材料。Awilix 的 CommonJS 和 ESM 插件加载需要分别验证；API 公开入口已有的 createRequire shim 也属于该调用契约。provider-utils 在 Node 默认 fetch 下需验证其安全 fetch 路径确实解析 owner 的 undici 5.x，不能误用仓库顶层 7.x，Bun 则保留上游既有运行时分支。

仅在当前安装树验证默认 ORM 工厂、自定义工厂优先级、两份 observer 类身份、初始化幂等和真实 SELECT，仍不代表 Comunica 已通过脱离源码的安装验收。sourcekit、NOTICE、正常静态产品以及完整 API stage/pack 的门禁均保持独立。


## 正常命令与当前资格

在 `packages/xpod-api` 内执行 `bun run build`、`bun run stage <fresh-stage> preview <exact-version>` 和 `bun run pack <stage> <fresh-archive>`。stage 首先严格重验正常 build 的 bundle 和静态凭据，再调用共享 runtime stage、生成 sourcekit；pack 在处理材料前重验，在最终 ModuleStore manifest 写入后、归档创建前再次校验联合字节预算。stage 与 pack 缺 bundle 凭据时均在创建新输出之前拒绝，不接受旧诊断目录的 gate=1 输出。

源码归档直接从已绑定原件分块读取并写入 USTAR/gzip，不创建第二份展开源码。写前校验 USTAR 可表示性、成员与字节预算；读取前后核对文件身份、size、mode、时间戳与内容哈希。流写失败清理本次新建的半成品，不覆盖或清理既有归档。index 逐条编码，超过 32 MiB 即拒绝；完整归档随后使用同一个有界验证器复核。pack 还会重新计算实际原件库存，与归档索引逐字节对位。

sourcekit 的原始 package manifest、具名条款和 README 中的完整原始条款另有可重算库存。README 只从包根按 sourcekit 路径、大小和 SHA-256 重新验证，复用运行侧的完整文本校验。只有许可名称、链接或不完整文本的包继续留在 `missingOriginalTerms`。`missingNamedOriginalTerms` 单独记录缺少具名条款文件的原始库存。

正式发布重验运行侧保留的 npm 发行物和原始条款，所用锁文件须与生产者的 `bun.lock` 字节相同。只有包名、版本、完整文件路径集合和每个文件的大小及 SHA-256 一致的源码原件可以复用这份证据。打过补丁、增删文件或仅同名同版本的包仍需自己的证据。两个库存字段仍记录附加证据验证前的状态。受控预览不授予发布资格。正式发布要求原始条款库存无缺项，并通过 NOTICE 原件、native 原件和干净 Git 权威的独立验证。

### API 预览的运行依赖原件

已从 API 预览 `0.0.0-pi17-validation.24` 的归档读取模块清单、运行时导入和实际的 683 个依赖安装位置。归档 SHA-256 为 `daa8ae7d7a80e6e9a2818477eba85963045eaa851bdd2075dd82c5b07bb30093`。下表按依赖入口归纳 12 个仍缺原件的精确版本。依赖链说明它们如何进入归档。具体调用仍须在对应功能上验证。

| API 依赖入口 | 仍缺原件的包 |
| --- | --- |
| Pi 推理与 Agent | `@aws-sdk/credential-provider-http@3.972.87`、`@aws-sdk/credential-provider-login@3.972.93`、`@aws-sdk/nested-clients@3.998.4`、`proxy-agent-negotiate@1.1.0`、`@earendil-works/pi-tui@1.7.0` |
| Comunica Solid 查询、结果序列化及 `cross-fetch` | `asyncjoin@1.2.4`、`negotiate@1.0.1`、`sparqlalgebrajs@4.3.8`、`sparqlalgebrajs@5.0.2`、`tr46@0.0.3`、`uritemplate@0.3.4` |
| Codex ACP | `@zed-industries/codex-acp-darwin-arm64@0.9.5` |

补件时分别绑定实际发布包和精确版本。含原生制品的包还需核对实际构建输入及适用条款。源码包库存单独复验。

macOS arm64 的 `.24` 预览解包为 384.26 MiB，其中 Codex ACP 的入口和平台包占 75.61 MiB。生产 API 的通用运行入口注册 Pi，本机 ACP 路径只装配已审查的 Claude 和 AGY。移除 API 专属依赖声明后，实际重打包的 `.25` 预览解包为 323,484,359 字节（308.50 MiB），通过模块发布 v2 的 360 MiB 包检查，同时保留根包原有的 Codex 兼容依赖。用正式注册表取得的 CLI 和 client 安装后，Bun 与 Node 均通过 API 健康检查。独立安装验收也通过真实 Pod 读写、无效凭据拒绝、模型列表和受控 Chat。

`.25` 仍缺 11 个运行依赖的原始条款。Codex ACP 的可选组件已通过私有预览包的首次安装、离线复用和 ACP 协商。正式分发与执行切换仍需审核原件，并核实已有会话可以续接。[私有预览打包入口](../../scripts/codex-acp/pack-preview.ts)

干净 APFS 工作区的标准 API 生产器使用正式锁完成冻结安装和依赖检查。公开 Models 0.2.63 缺少两个模型选择资源导出，API 编译因此失败。仅在隔离工作区换入已校验的私有 Models 0.2.64 后，实际打出的 macOS arm64 API `.26` 预览解包为 322,253,164 字节（307.32 MiB）。在 `umask 077` 下，仓库元数据盖章前后逐一比对其余 34,421 个归档成员，内容及权限一致。包检查使用归档权限验证清单，仍会拒绝真实的权限不匹配。

`.26` 经模块发布 v2 检查和实际 CLI 安装。Bun 和 Node 各自启动独立 Standalone Gateway，通过已认证的 Pod 读写、无效凭据 401、模型列表及回环上游的 Chat 和 Embeddings。它仍是私有预览。正式锁的编译阻塞与 11 项运行原件缺口仍待解决。

同一源码树也在 Apple Silicon 的 Rosetta 环境，以实际 x64 Bun 和 Node 构建了 macOS x64 API `.26` 私有预览。正式锁同样在两个 Models 导出处停止。隔离替换后通过原件校验、盖章、包检查及 CLI 安装，Bun 和 Node 的 API 健康检查均通过。解包为 322,223,981 字节。两种 macOS 架构的 681 个运行依赖落点逐一核对了包名、版本与文件数。同一 x64 归档随后由 Bun 和 Node 分别启动 API-only Gateway，连接独立的 arm64 CSS 签发方和 Pod。两次都验证了 Pod 读写、无效凭据 401、模型列表、回环上游的流式和非流式 Chat、单条和批量 Embeddings。双服务均正常退出。全 x64 部署仍需同架构 CSS 制品，Intel 实机和 Linux 当前制品也待验收。

修复自定义连接模型选择串线后的同一 `.27` 源码树，已在原生 Linux ARM64 虚拟机复验。正式锁完成冻结安装和共享包构建，API 编译仍因 Models 0.2.63 缺少两个导出而停止。隔离环境换入同一份私有 0.2.64 后，原件重验、打包及模块发布 v2 包检查通过。实际 CLI 安装后，Linux ARM64 的 Bun 和 Node 均通过 API 健康检查。归档解包为 322,092,841 字节，仍缺 11 项运行原件。同树的 Linux x64 私有归档也已在 ARM64 虚拟机内由 Rosetta 转译的 x64 Bun 与 Node 完成成包、检查和安装验证，解包为 322,044,325 字节。至此四个目标的私有 API 归档均通过包检查和两种运行时的 API 健康检查。Linux ARM64 的同一归档也在独立虚拟机完成 Gateway 业务复验。两种运行时连接宿主机真 CSS 签发方，读取测试账号签发时的真实身份存储快照，验证 Pod 读写、鉴权、模型目录、Chat、Responses 工具续作、Messages 和 Embeddings。该夹具使用环回上游。Linux x64 随后在 Rosetta 转译的 Linux 虚拟机通过同一组业务复验。四个目标的私有 API 均已用 Bun 和 Node 验证，Linux 两种架构通过独立 CSS 签发方和签发时的身份快照完成。完整 Linux 联合部署、身份增量同步、x64 实机及正式分发仍待验收。

发布输入收集器从四份 `.27` 原归档和各自的打包回执复验了包摘要、成员库存和源码绑定。四份归档的 778 个源码文件逐一匹配验收树，包内记录的提交仍是四个不同的本地验证提交。将另一平台的提交号作为期望值时，收集器拒绝通过。正式四平台制品须从同一不可变提交重新生产，各自携带对应的原生及许可材料，再按正式消费者流程验收。

### 合并 staging 后的 macOS arm64 API 预览

在干净工作树的提交 `2cb40a132afbc3bf8bf6d8f3e6a3484f022aa5a5`，以公开 Models 0.2.64、Bun 1.4.2 和 Node 24 执行桌面所用的 API 生产器。冻结安装、实际依赖图、API 编译、静态材料及预览打包均通过。原始 API 归档 SHA-256 为 `8796991725701c2196230c1db4a5c461ec30e2691d587e3a26f04b2340ea0ee8`。包检查测得解包 283,150,633 字节（270.03 MiB），预算为 360 MiB。

同一归档按 registry 写入形态封装后，使用已发布 CLI `0.1.0-preview.3` 和 client `0.1.0-preview.2` 完成安装，Bun 和 Node 的 API 健康检查均通过。这是兼容性验证。公开 CLI 包内的 `module-store.ts` 和 `module-catalog.ts` 与候选源码不同，候选 CLI 使用新版本 `0.1.0-preview.4`。正式四平台检查仍由同一已合入提交生产，并用候选对应的公开 CLI 验收。

已全量安装的工作树曾在过滤安装后留下旧的嵌套 TypeScript 副本。两个 6.0.3 副本的文件内容相同，但 `bin/tsc` 和 `bin/tsserver` 分别为 0700 与 0755，实际 peer 校验按原有规则拒绝。过滤安装现在先清理根目录与已选工作区的依赖树，再按原冻结锁安装。

### 84cca08e4 的原始条款补件

已从 macOS arm64 原始归档（SHA-256 `2e9e17b69c87addd73a57fcb037d8136fb9871dc7d02ee6a229f7852db84344a`）读回源码和运行侧清单。源码有 66 项缺完整原始条款，运行侧库存另记录 24 项缺具名文件。两份库存采用各自的成员口径。

`packages/xpod-api/notice-supplements` 保留 `type-fest@2.19.0` 的 npm 元数据、发行包、精确发布提交的归档及 MIT 和 CC0 两份原始条款。用同一 `bun.lock` 在原 stage 的隔离副本中生成 notice 并读回复验，完整文件库存与实包对应。[type-fest 发布源码](https://github.com/sindresorhus/type-fest/tree/d07df21f8b79e35ad8411cb9ceb8b5cb8f40f9d4)

同一目录补入 `@rubensworks/saxes@6.0.1` 的锁定 npm 发行物、发布提交归档及其原始 ISC 条款。校验器重新匹配了运行副本与源码库存中的完整发行物，确认两份库存都可使用这份原件。[saxes 发布源码](https://github.com/rubensworks/saxes/tree/0f36739ccb43a87c50408e1e713382cda09e0b05)

从先前保留的原件补入 `undici-types@5.26.5` 与三个 Inrupt 3.1.1 包的原始 MIT 条款。实包中四个运行副本均通过验证，源码库存中 `undici-types`、`oidc-client-ext` 和 `solid-client-authn-node` 的发行物文件指纹相符。`solid-client-authn-core` 的源码库存指纹与 npm 归档不同，该项仍待补。这一批补件完成后还缺 61 项源码条款和 19 项运行侧具名条款。[Undici 发布源码](https://github.com/nodejs/undici/tree/9197790ae0d015b40b75fd0c5cdb7420704b5272) · [Inrupt 发布源码](https://github.com/inrupt/solid-client-authn-js/tree/94e54693a4fabf67c331c7b9af2bdb5e9d390992)

同一快照另补入七个 Pi 1.7.0 包的 npm 发行物、发布签名、信任根及 Git 对象证明。证明仅保留发布签名绑定的提交、根树和原始 LICENSE blob，压缩为 2,054 字节。以 macOS arm64 审核版验证器从仓库中保留的补件重建并读回后，七项均匹配源码库存和运行副本。这一批补件完成后还缺 54 项源码条款和 12 项运行侧具名条款。Pi TUI 的原生材料继续单独验收。[Pi 发布提交](https://github.com/earendil-works/pi/tree/fb0fe823539f6d04850f6e34748c01f01f212e1f)

`standardwebhooks@1.3.0` 的 npm 包声明 MIT。精确发布提交的仓库根 LICENSE 是 Apache-2.0，MIT 原件位于 `libraries/LICENSE`，且源码中的 JavaScript 包清单也声明 MIT。npm 元数据未声明包目录。已用锁定发行包离线验签，确认其绑定到该提交及 `javascript-release.yml@refs/tags/v1.3.0`。该发布工作流从 `libraries/javascript` 执行 `npm publish --provenance`，提供了包目录的上游证据。条款校验器核对这一精确发布的签名、发布工作流、包清单和 MIT 文件的 Git 对象，只收录 `libraries/LICENSE`。使用相同 API stage 和锁文件复验后，运行副本与源码库存均匹配。累计还缺 53 项源码条款和 11 项运行侧具名条款。[Standard Webhooks 发布源码](https://github.com/standard-webhooks/standard-webhooks/tree/daee8284cfe9d4e435ec16e3e68a8f30084d6aaf)

`@undefineds.co/models` 0.2.60 和 0.2.64 的发布元数据均缺 `license` 和 `gitHead`，对应源码标签的根目录未找到具名条款。两项在实包中的源码库存均无完整条款。需要 Models 发布方提供适用于这些发行物的原件与来源绑定。[Models v0.2.60](https://github.com/undefinedsco/models/tree/v0.2.60) · [Models v0.2.64](https://github.com/undefinedsco/models/tree/v0.2.64)

API 模块发布的 `check` 和 `publish` 共用同一生产器和仓库内补件目录。生产器根据不可变索引选择目标平台的审核版验证器，构建后按原有流程检查并安装归档。独立 API 制品工作流也向生产器传入同一补件目录。生产器把验证器原件保存在 `source-materials/notice-tools`，随成功制品一并上传。当前预览生产器不再执行 Inngest 原生输入阶段。来源复验现在按生产器、监督器和材料脚本的精确摘要选择规则，从已留存的 `notices` 阶段命令恢复目录，并校验补件获取、许可汇总和打包的完整命令。已用同版生产器留存的 macOS arm64 本地预览回执复验全部 12 个阶段，并确认修改 `notices` 命令会导致拒绝。该次预览早于补件接入。GitHub 来源按当前 `staging` 的手动工作流、成功构建及证据上传作业、产物摘要与运行坐标核对。工作流修改不需要新增逐文件摘要登记。四平台实际回执复验仍待完成。

### 带补件的 macOS arm64 预览包复验

以 `84cca08e4` 的实际 API `0.0.0-preview.1` stage 为基线，回放 13 项补件后重新归档。库存逐项核对显示，34,238 个已有成员的内容、大小和权限一致。`NOTICE` 和条款索引更新，新增 53 个许可材料文件，发布状态仍为 `publishReady: false`。盖章后归档 SHA-256 为 `6675014d8df2d84be772733a5ba291b63877c0f427956d6dcf91356b63b8bdcb`。

正式包检查命令在这份诊断归档上通过。解包为 299,123,665 字节（285.27 MiB），预算 360 MiB。转换为内层归档后，用同源私有 CLI 和 client 实测安装，并在 Bun 和 Node 上分别通过 API 健康检查。此记录对应上述 macOS arm64 预览 stage 的补件回放。

随后以干净源码 `f976a65fb3e954dc32d9d362b9c82a04d59d43bd`、冻结锁和仓库内的补件目录，在原生 macOS arm64 从头生成 API `0.0.0-preview.1`。生产器完成 13 个阶段，留存验证器获取原件。原始归档 SHA-256 为 `61e43eb0550ddfb2ac77ffcecc75fa726eb9cd8471a4c293ac98957d5cde6054`。包检查通过，解包为 317,597,761 字节（302.88 MiB），预算 360 MiB。由同一干净提交生成的私有 CLI 和 client 已实际安装内层归档，Bun 和 Node 均通过 API 健康检查。

`module-release.yml` 的 API `check` 模式保留包清单的私有状态，允许执行包检查和安装。GitHub 的四平台检查共用同次运行、同一提交构建的 CLI 和 client。正式发布仍从公开 npm 取锁定版本。查询此候选的 CLI `0.1.0-preview.4` 返回 404，client `0.1.0-preview.2` 返回 200。发布仍要求正式准入。此 macOS 预览仍列出 11 项缺失的运行依赖条款原件，当前提交的四平台正式准入和 npm 发布回读仍待验证。

再次核对 client `0.1.0-preview.2` 时，注册表归档和当前版本的打包产物都包含 26 个文件，入口、运行时、输入清单和归档摘要存在差异。实际调用发布预检后，在进入上传前按不可变版本规则拒绝。工作区 client 因此升至开放的 `0.1.0-preview.3`，根锁与 CLI 发布锁同步更新。CLI 保留仍未占用的 `0.1.0-preview.4`。两个新坐标的公开版本端点均返回 404。正式 CLI/client 发布和 API 公开安装回读仍待完成。[client 注册表版本](https://registry.npmjs.org/%40undefineds.co%2fxpod-client/0.1.0-preview.2)

本地修改树已通过 CLI/client 的正式打包入口。生成的 CLI 清单精确依赖 client `0.1.0-preview.3`，两个包均通过包检查。用该组合安装先前的 macOS arm64 私有 API 归档后，Bun 与 Node 均通过健康检查。这个结果验证了新消费者与既有预览归档的兼容性。正式验收仍需在 staging 的同一不可变提交重新构建并读回注册表制品。

现有 staging 提交 `5c173e753a04bfbd1d55d05582f5a327f6bd3787` 的模块发布运行 `46812562362` 四个 API 构建任务均成功。首次上传 macOS arm64 时，npm 对 `PUT` 返回 HTTP 503，注册表验证和安装任务未执行。随后查询四个 `0.0.0-preview.1` 精确坐标皆返回 404。该运行绑定的源码早于本规格候选。[staging 模块发布运行](https://github.com/undefinedsco/xpod/actions/runs/46812562362)

### 旧版运行依赖的原始条款

`negotiate@1.0.1` 的锁定 npm 包和发布源码提交 `5f9490076026a88a5b5420f69862f238f983531e` 均含完整 BSD 两条款文件头。发布包、源码归档和 macOS arm64 预览包中的 `negotiate.js` 字节一致，SHA-256 为 `aeb5ab8b7942d769681b559bb1271cea5673089484e1eecd4d6329c6b1742818`。校验器要求包清单的旧版 FreeBSD 声明、JS 入口文件和完整文件头同时匹配。补件保留整个原始文件，并校验其与两份上游归档中的成员一致。源码库存中该包的完整文件集摘要也与 npm 发行物一致。用相同冻结锁在 `f976a65fb` 的 macOS arm64 预览 stage 副本重放和复验后，缺失的运行侧条款从 11 项降至 10 项。此记录为原件收集，正式准入仍待完成。[发布源码](https://github.com/RubenVerborgh/negotiate-js/tree/5f9490076026a88a5b5420f69862f238f983531e)

并行核对的 `asyncjoin@1.2.4` 和 `sparqlalgebrajs@4.3.8/5.0.2` 在各自发布源码提交和 npm 归档中均未找到完整条款，现存包清单仅声明 MIT。保留为缺件。[asyncjoin 发布源码](https://github.com/comunica/asyncjoin/tree/46721bc5fbe3e71bd264bf8df8a0884322243650) · [SPARQLAlgebra.js 4.3.8 发布源码](https://github.com/jvherweg/SPARQLAlgebra.js/tree/3b7d4cb389ba804f1d85d46ab9fda0053fb440f6) · [SPARQLAlgebra.js 5.0.2 发布源码](https://github.com/jvherweg/SPARQLAlgebra.js/tree/92b1f000c393b826cb37a883f1a295bf41e84324)

保留 `tr46@0.0.3` 的缺件状态。带条款的 `tr46@1.0.0` 超出 `whatwg-url@5.0.0` 的 `~0.0.3` 依赖范围，且移除了该父包读取的 `PROCESSING_OPTIONS`。在父包原始实现中换入该版本后，三个测试 URL 均抛出 `TypeError`，包括一个 ASCII 域名和两个国际化域名。升级需要从父包及其调用方验证 URL 行为。[tr46 1.0.0 npm 原始归档](https://registry.npmjs.org/tr46/-/tr46-1.0.0.tgz)

Comunica Hydra 元数据提取器的 `5.5.1` 仍固定依赖 `uritemplate@0.3.4`。三个替代归档都携带具名条款文件，但有兼容差异。`url-template@2.0.8` 直接替换时无法通过真实提取器的搜索表单调用，绑定 `parse` 后三条普通搜索样例通过。它与 `3.1.1` 在原包 29 条发布夹具中各匹配 11 条。`uri-template@2.0.0` 匹配 23 条，并引入 `pct-encode`。已检查的 `pct-encode@1.0.0` 和 `1.0.1` 归档均缺具名条款文件。锁与发布准入维持现状。[Comunica Hydra 提取器 5.5.1 npm 元数据](https://registry.npmjs.org/@comunica%2factor-rdf-metadata-extract-hydra-controls/5.5.1) · [url-template 原始仓库](https://github.com/bramstein/url-template) · [uri-template 原始仓库](https://github.com/grncdr/uri-template)

### AWS SDK 运行依赖的发布来源

AWS SDK 的 [v3.1175.0 发布](https://github.com/aws/aws-sdk-js-v3/releases/tag/v3.1175.0) 附件 `assets-3.1175.0.zip` 经 SHA-256 校对，内含的 `updated-packages.md` 列出 `nested-clients@3.998.4`、`credential-provider-http@3.972.87` 和 `credential-provider-login@3.972.93`。标签解引用至 `a13f8d793abd952cf86ec4452d6dd24ae12c7b1b`。三处包清单的版本和 Apache-2.0 声明与 npm 元数据一致，源码根目录有原始 LICENSE。该提交下 `nested-clients` 的实际源码目录是 `packages-internal/nested-clients`，npm 元数据仍指向 `packages/nested-clients`。

发布清单未列出这三份 npm 归档的摘要，标签和提交未签名，npm 元数据也未提供 `gitHead` 或发布证明。这些材料用于定位发布，三项仍保留在缺件清单。另检查了当时公开的后续版 `3.998.5`、`3.972.88/3.972.89` 和 `3.972.94`，其 npm 归档同样未带具名条款文件。

### Pi 1.7 四平台 API 预览

四个 `0.0.0-pi17-validation.31` 私有 API 归档从源码树 `ab2a3d7abe6f2531430e8ee8399fdd36b4ccfa15` 分别生成。不同平台的本地验证提交各自写入包内。两种运行时均通过安装和健康检查，原归档的清单成员逐字节检查，并与包内记录核对了权限和大小。

| 目标 | 原始归档 SHA-256 | 清单成员 | 构建环境 |
| --- | --- | ---: | --- |
| darwin-arm64 | `b1e98c344be7f9bdecef1d735939d546cd218caa527c1784f7d90891906e7735` | 34,421 | 原生 macOS |
| darwin-x64 | `f8201f9a5354d54a0a0af577d973304b2fb5594275f417c1cf7ba3e40d5c0e25` | 34,421 | Apple Silicon 上的 Rosetta |
| linux-arm64 | `743dcb33d82f09d16f21679b75d1f53acf6b063fa22bb1cf30038dda85b0665e` | 34,414 | 原生 ARM64 Linux 虚拟机 |
| linux-x64 | `458b18db0fe124c426704f957aad4b97754106ca03dae169dbe0dc9fee6d0b88` | 34,414 | ARM64 Linux 虚拟机内的 Rosetta |

四次构建都保留两份原始 UI 构建日志，其摘要与包内收据一致。两个 macOS 目标也保留并核验了各自的外置 sourcekit，其发布输入收集结果仍为阻塞。两次 Linux 验收保留了原始日志，未留存这两份归档对应的外置 sourcekit。四次正式锁构建都因公共 Models 0.2.63 缺少两个模型选择导出而停止，私有预览使用已核验的 0.2.64。每个目标仍缺 11 项运行依赖原件。[部署环境与正式验收](../pi-runtime-migration.md#pi-17-候选的验收状态)

同一产品源码树重新生成的 Linux `.32` 私有预览为两个架构分别留存了同次构建的外置 sourcekit 和原始 UI 构建日志。ARM64 核对了 68,881 个 sourcekit 成员，x64 核对了 68,884 个 sourcekit 成员。每个成员的字节、模式和大小与索引一致。两种架构的运行文件清单与各自的 `.31` 归档一致。发布输入收集器在两种 Linux 构建环境中完成源码校验，正式结果仍为阻塞。两份重新生成的 sourcekit 也分别与对应 `.31` 归档记录的 SHA-256 完全一致，因此可以按原摘要找回 `.31` 的外置源码材料。随后在两个新 Linux 工作区恢复了原源码提交及每个目标的 101 个构建输入，其中 88 个为静态资产。复验仅重装依赖和构建共享包，API 和 UI 的已验证输出取自原归档。两次源码门禁均通过，单独篡改测试副本的构建日志后均被拒绝。11 项运行原件以及正式原生、许可和消费者准入继续列为发布条件。

API 的 Bun 构建类型位于模块内部的 `bun-build-api.ts`，producer 与真实 Bun 夹具共用实际 `Bun.build` binding。API 专用 tsconfig 显式使用 Node 类型及仓内既有的窄 `bun:test` / ImportMeta 声明；不安装完整 Bun 全局类型，也不改变业务 fetch。仅给完整 Bun 类型包取 alias 仍不隔离：上游 drizzle-orm 0.28.6 的 sqlite blob 声明显式引用 `bun-types`，正常 hoist 会使其全局 fetch/stream 声明进入其他模块。修复依赖声明后，旧安装中的 orphan 类型目录可能仍被 Bun 保留，需通过已授权的完整自有安装目录 clean reinstall 恢复实际解析图；不得改第三方文件或给业务 wrapper 增加 preconnect 来掩盖。

实际 bundle 输入的最近 package manifest 决定原材料归属：installed distribution（含 workspace 内嵌套 node_modules）保留完整原包；同仓 workspace 输入同时保留其已绑定 dist 与权威 Git 源码。UI 与 workspace 复用同一份 NUL 分隔的 Git 文件枚举，包含 tracked 和未忽略的 untracked 源文件，排除测试中间目录、运行数据目录和常见密钥文件；逐层拒绝 symlink 和跨仓路径。不能只把 workspace 的编译文件列入源码材料，也不能借收集源码打包用户本地数据。

完整 installed distribution 仅在每个相对路径、内容 SHA-256、size、规范 mode 与原始 package manifest 身份都相等时共享一份源码副本。每个实际物理来源及其 bundle 输入、实际 manifest 声明或依赖解析事实都保留在同一 `source-kit.json` 的可选 `originMappings` 中；该索引同时置于归档内并与外部索引逐字节绑定，schemaVersion 仍为 1。运行依赖树不按源码副本去重改变。归档验证器核对映射格式、完整 inventory 身份、原始 manifest 和 owner 文件在归档中的哈希；pack 重新读取所有物理来源重建同一映射，不能只验证代表目录。来源遗漏、别名改写、任一来源内容/版本/规范 mode 漂移或 owner 哈希失配都会拒绝。来源映射只有这一处权威入口，外层材料记录不维护第二份别名目录。

`apiProducerSourcePaths` 是 API producer 原件和 pack 源码复制的同一权威入口，复用上述 Git/路径过滤，不能原始扫描整个 API 目录收进 `.test-data`、嵌套 node_modules 或本地密钥。staged `source/` 的文件必须属于已验证 source index 的 canonical 项并保持原字节；正常构建的 static 资产另依其原有 receipt 允许，其他 runtime/material 文件继续按各自显式角色验证，不将它们当源码删除。额外 source 文件或已声明 source 字节漂移都会在归档创建前拒绝。

### API 静态构建目录

API 的正常构建继续执行 Dashboard、Settings 各自的 UI 构建命令，通过命令参数将输出定向到 `packages/xpod-api/dist/static/<target>`。这些目录必须被 Git 忽略且没有已跟踪文件；主线 UI 命令的默认输出和 CSS 静态资源契约保持原样。

`static-products.json` schema 2 使用同一份 roots 声明绑定生产者 `sourceRoot` 与安装包 `destinationRoot`。资产同时记录 `sourcePath`、运行路径 `path`、大小和摘要；stage 先验证 receipt，再将实际输出复制到安装包 `static/dashboard`、`static/settings`，保留运行 URL。旧 schema、越界或未知 root、重复映射、源文件或资源漂移及符号链接均拒绝。

仅出现在 sourcekit 的包也可以收录上游许可原件。收录和回读都必须校验锁文件中的 npm 完整性摘要，且发布包的完整文件集合指纹必须匹配实际 sourcekit 包。此类条目的运行时 placements 为空。正式校验重新读取归档原件，并用生产者锁文件和重新计算的 sourcekit 文件指纹判定覆盖范围。

已验证发布签名的源码补件可声明 `sourceOriginals.archiveFormat: git-object-paths-v1`。原件保留提交、路径经过的 Git 树及原始 blob。收录和离线复验均从发布签名绑定的提交出发，校验 Git 对象、路径及 SHA-256。只接受普通文件，原件计入现有聚合预算。Pi TUI 的原生历史核验也可使用 Git 对象证明。校验器仍逐项查验当前发行版的 LICENSE 和所有原生文件。

Pi TUI 1.7.0 的许可补件可以附带 `nativeHistory.archive`。收录和回读从已验证的发布签名出发，核对历史 Git 对象、父提交关系、发布包中六个预编译件及其对应的历史源文件。归档计入现有许可预算，旧版 MIT 原文独立保留并列入 NOTICE。已在同一 macOS arm64 API stage 生成并读回这份补件，复验绑定 19 个发布提交内的文件、两个历史提交及 npm 包里的六个原生预编译件。当前发布提交的 Git 对象归档为 52,292 字节，历史归档为 969,624 字节，两者均保留发布方原件。对六个原始预编译件直接读取链接表。两种 macOS 架构声明系统框架与系统库，两种 Linux 架构均声明 `libxcb.so.1`，两种 Windows 架构均声明 `KERNEL32.dll` 和 `USER32.dll`。这份记录覆盖直接动态依赖。运行侧仍有 11 项具名条款待补，其中 Pi TUI 仍需核对原生依赖的完整条款。

离线打包与复验可以合并多批已保留的原件，每次最多检查 128 份 npm 归档。线上获取每批仍最多尝试 16 次。离线处理继续校验锁文件完整性、原件身份和内容，并保留每份归档的大小限制。每次离线复验的累计上限为压缩 64 MiB、解压 160 MiB，线上获取的大小限制保持原值。

### AWS SDK 发布源材料

.33 归档中的 `@aws-sdk/nested-clients@3.998.4`、`@aws-sdk/credential-provider-http@3.972.87` 和 `@aws-sdk/credential-provider-login@3.972.93` 均核对到 AWS SDK 的同一个发布提交。实际子包路径位于 `packages-internal`。三个 npm 原包均匹配锁文件的完整性值，版本和 README 与发布树匹配，依赖范围差异可由发布时移除 `workspace:` 前缀解释。仓库根 LICENSE 原文也与发布树的 Git 对象匹配。子包和 npm 原包均未附独立具名条款，npm 元数据也未提供签名或源码绑定。发布标签和提交均未签名，正式原件门禁仍保留这三项缺口。 [AWS SDK 发布标签](https://github.com/aws/aws-sdk-js-v3/tree/v3.1175.0)
