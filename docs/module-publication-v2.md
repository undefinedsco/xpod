# 模块发布 v2：用标准供应链保证替代逐文件登记

2026-11-28 用户决定（方案 B）。本文定义 CLI、client、API、CSS、AFS 模块的新发布方式，替代 `independent-publication.yml` 及其中央准入。服务 RC 与 stable 发布（`candidate.yml`、`release.yml`）不在本文范围，保持现状，是否同样简化另行决定。

## 1 为什么换

现有中央准入要求产物的每个源码文件哈希都与事先人工登记的“已审源码版本”逐一相符。`package.json`、`bun.lock` 在每次升服务版本、改依赖时都会变化，于是每发一个服务版本，模块发布准入就失效一次，要先做一轮登记。

2026-11-27 的实测：用 staging `c33f7427` 的真实产物以 `prepare` 模式运行 `independent-publication.yml`，依次遇到三个缺口——批次须含 CLI/client；收集器不认 CLI 构建的 `.raw.json`/`.canonical.json` 元数据文件名；CLI 的 `package.json`、`bun.lock` 等 4 个文件未登记。该工作流此前从未运行过，模块包从未发布到 npm。

规模：2026-10-01 以来 staging 的 910 个提交中有 296 个修改 `scripts/lib/independent-admission/`（198 个文件、4.8 MB），`tests/scripts` 另有 628 个文件。

## 2 目标与非目标

目标：

- 模块能随版本常规发布，升服务版本或改依赖不需要人工登记。
- 每个发布的包都能追溯到构建它的 staging 提交和工作流运行。
- 发布前后都有真实的安装验收：装得上、能启动、平台对得上。
- 许可义务照常满足：每个包带完整 NOTICE 与许可证；需要提供源码的组件，其源码可从公开位置获取。

非目标：

- 不改服务 RC、stable 与生产部署流程。
- 不改模块产物契约 v1（`xpodModule` 清单、逐文件摘要/size/mode）与 `ModuleStore` 的下载校验，它们继续是安装端的权威检查。

## 3 新流程

每个模块一条流水线，CLI 与 client 合在一条（CLI 依赖 client 的确切版本）：

1. **构建**：只接受 `staging` 上的提交。在对应平台 runner 上用现有 producer 构建，产物保持契约 v1。
2. **包检查**（发布前，阻断）：
   - 清单：`xpodModule.files` 覆盖除 `package.json` 外的全部文件，摘要/size/mode 与实际一致。
   - 平台：所有 ELF/Mach-O/PE 原生文件都能在目标平台加载；universal Mach-O 须含目标切片。
   - 许可：生成 SBOM（CycloneDX）与 NOTICE；许可证不在允许清单内时阻断。
   - 体积：包大小超过该模块的预算时阻断，预算写在模块目录声明里。
3. **安装验收**（发布前，阻断）：在干净目录用随包 Bun 和 Node 分别安装该 tarball，经 `ModuleStore` 激活并真实启动模块，探测就绪；CLI 额外跑 `xpod --help` 与 `xpod module list`。
4. **发布**：`npm publish --provenance --tag next`。provenance 由 GitHub Actions OIDC 签发，把包绑定到仓库、工作流文件、提交和运行编号，可用 `npm audit signatures` 校验。上传命令失败时，限时回读同一版本。只有注册表完整性摘要与本地包一致时才进入后续验签。版本缺失、摘要冲突或回读超时会停止本次发布。
   - 发布形态：曾以内层 `payload.tar` 绕开 npm 对上万个文件的上传返回 503（#260）；API 改为依赖安装时解析（第 10 节）后，发布包只有模块自身文件，内层包已删除。
5. **发布后验收**（阻断提升）：从 registry 重新下载，核对 SRI 与 provenance 指向本次运行，再按第 3 步装一遍。
6. **提升**：通过后把 dist-tag 改为 `latest`，打 `<模块>-v<版本>` Git tag。失败时停在 `next`，`latest` 不变。

同一模块的四个平台包共用一个版本，全部通过才提升。跨平台单包（API）只构建一次，四个原生 runner 安装同一个包；注册表验签后，每个原生 runner 分别用 Bun、Node 经 ModuleStore 从注册表按精确版本安装。

## 4 源码与许可材料

- 运行包只带 NOTICE、许可证全文和 SBOM，不再带源码归档（API 现在随包的 `provenance/sourcekits/originals.tgz` 约 207 MB）。
- 需要随二进制提供源码的组件（例如 LGPL 的 libvips），由构建收集其对应源码，作为该模块 GitHub Release 的附件发布；NOTICE 里写明获取地址。
- 自建原生二进制（Inngest、QLever 等）的构建原件同样作为 Release 附件保留，不进运行包。

## 5 保留、冻结与删除

| 现有部分 | 处理 |
|---|---|
| 模块产物契约 v1、`ModuleStore` 下载校验、`module-catalog.ts` | 保留，安装端权威 |
| 平台原生文件检查（`physical-module-native.ts`）、安装验收脚本 | 保留，接入新流程 |
| 各模块 producer（`api-module-producer.py` 等） | 保留构建部分；去掉“源码归档进包”和与逐文件登记相关的输出 |
| `independent-publication.yml`、`independent-publication-wave.yml`、发布组中央准入 | 入口已删除（2026-11-29，新流程首发 run 46221518632 通过回读与安装验收后）；发布组准入库代码仍被服务准入共享，见 `retire-source-registration.md` |
| `scripts/lib/independent-admission/` 中只服务模块发布的部分 | 删除；同时被服务 RC 使用的部分保留，逐项核对后再动 |
| 冻结的历史快照（`consumer-execution-*-snapshot.json` 等） | 不改写；只在确认没有服务路径读取后整体删除 |

## 6 版本与兼容

- 模块独立版本，tag 为 `cli-v`、`api-v`、`css-v`、`afs-v`（沿用 `docs/module-distribution.md`）。
- 兼容关系由 `cliApiVersion` 与模块目录声明表达；`ModuleStore` 拒绝不兼容版本，不静默降级。
- 桌面按需下载时锁定确切版本，首次安装后复用，更新只通过显式安装。

## 7 实施步骤

| 步骤 | 内容 | 依赖 |
|---|---|---|
| S1 | 包检查与安装验收脚本独立成可单独运行的命令（复用现有平台检查与 consumer 脚本） | 无 |
| S2 | 新发布工作流（构建 → 检查 → 验收 → `--provenance` 发布到 `next` → 回读验收 → 提升），先用 CLI/client 跑通 | S1 |
| S3 | API 瘦身：剔除其他平台原生文件并移出源码归档；[#254](https://github.com/undefinedsco/xpod/pull/254) 移除 API 包内的 Claude Code ACP 和 Codex ACP，未安装时给出明确提示，调用方可显式指定 `argv` | ACP 按需安装由独立执行器主线交付 |
| S4 | API、CSS、AFS 接入新工作流，四平台首发到 `next`，验收后提升。API 已接入；[移出 ACP 前的基线](https://github.com/undefinedsco/xpod/actions/runs/46278016883) 为 darwin-arm64 398.8、darwin-x64 406.4、linux-arm64 413.7、linux-x64 422.7 MiB。PR #254 的合入提交 `0fde7c400` 在四个平台通过 `api/check`。解包大小依次为 darwin-arm64 260.20、darwin-x64 260.17、linux-arm64 260.05、linux-x64 260.00 MiB，均低于 360 MiB。 [原始报告](https://github.com/undefinedsco/xpod/actions/runs/46695743286)。Pi 私有预览已在四个目标检查 API 包并用同源 CLI 验证启动。[`staging` 的 API 发布运行](https://github.com/undefinedsco/xpod/actions/runs/46812562362) 中，四平台包检查和 Bun/Node 安装通过，解包为 darwin-arm64 259.90、darwin-x64 259.87、linux-arm64 259.75、linux-x64 259.70 MiB。npm 在首个 darwin-arm64 包返回 E503，注册表回读和提升待完成。补件纳入候选后的四平台 `api/check` 尚待实跑。AFS 改为单包（P10）：2026-12-08 [check 运行](https://github.com/undefinedsco/xpod/actions/runs/47989414002) 四平台构建、合并与安装验收通过；[发布运行](https://github.com/undefinedsco/xpod/actions/runs/48022755585) 已把 `@undefineds.co/xpod-afs@0.1.0-preview.1` 发到 `next`，新包首发须维护者批准（P8），批准前回读 404 | S2、S3 |
| S5 | 桌面去掉 API 预置，改为首次使用时经 `ModuleStore` 下载；RC 与 stable 的桌面构建删去 API 构建步骤。RC 验收方式（2026-12-07 用户决定，方案 A）：RC 按 `module-release` 的步骤构建本次源码的 API 包，用本机 registry 提供给桌面，其余依赖转发到上游，桌面验收测到的是候选的 API，不是已发布版本。前提：`ModuleStore` 遵从 npm 的 `registry` 设置（`NPM_CONFIG_REGISTRY` / `npm_config_registry`，Bun 安装依赖时也读它），不新增 Xpod 配置项；只接受 https，http 仅限本机回环地址，模块归档必须来自同一来源。国内用户指向镜像也因此可用。实现：`ModuleStore` 读取 registry 设置（#308）；桌面种子只放 CSS（#318 起 CSS 也是跨平台单包，种子按模块而非按是否跨平台选择），API 写进 `modules/pins.json` 的确切版本，打包运行时只安装种子钉住的版本、从不解析 `latest`；RC 的 `build_api_rc` 按 `module-release` 的步骤构建 API 包，`.github/actions/rc-module-registry` 用 `scripts/module-release/local-registry.ts` 在本机提供它并设置 `NPM_CONFIG_REGISTRY`，自更新与权限两次桌面验收都经它安装；stable 桌面构建前确认钉住的 API 版本已在 npm 上 | S4 |
| S6 | 删除旧独立发布工作流与只服务模块发布的准入代码。已删除 `scripts/lib/independent-admission`、三个旧工作流（`independent-release-prepare.yml`、`module-installed-consumer.yml`、`pi-durable-module-product.yml`）、只服务它们的入口脚本，以及登记测试与夹具；进度见 `docs/retire-source-registration.md` §8。收尾以 staging RC 全绿为准：[48026134531](https://github.com/undefinedsco/xpod/actions/runs/48026134531)（`395a0b732`）服务验收、三模式验收与桌面验收全部通过 | S4 稳定运行后 |

Pi Durable 不再单独发布：设备库随 API 发布（`docs/module-distribution.md`）。`module-release` 接受 `cli`、`api`、`css`、`afs`（见 §10.7 P9、P10）。

## 8 验收

- CLI/client：新工作流从 staging 构建并发布到 `next`，`npm audit signatures` 校验通过，干净目录安装后 `xpod --help` 正常；提升到 `latest`。
- API 四平台：包检查通过（无他平台原生文件、体积在预算内），安装验收中模块真实启动并就绪；发布后回读验收通过。
- 桌面：安装包不含 API 模块；首次使用 API 功能时下载、校验、启动成功；断网时显示明确原因。
- 升一次服务版本（改 `package.json`/`bun.lock`）后，无需任何登记即可再次发布模块。

## 9 待定

- 服务 RC/stable 是否也改用同样的方式：本文不处理，S6 时按核对结果再议。
- 国内用户的下载速度：`ModuleStore` 是否支持配置镜像 registry，或在镜像同步之后再提升 `latest`。
- npm 发布凭据：`module-release` 用 npm Trusted Publishing（OIDC），不存 npm 令牌。`publish`、`promote`、`promote-existing` 三个作业持有 `id-token: write`，发布前要求 npm ≥ 11.21.0（OIDC 下 `npm dist-tag` 的最低版本）。每个模块包（含 `xpod-cli`、`xpod-client` 与各 `-materials` 包）须在 npmjs.com 配置 GitHub Actions 发布者 `undefinedsco/xpod` / `module-release.yml`，并勾选 Allow npm dist-tag。npm 只允许为已存在的包配置，新包名先由维护者在本机手动发布一次占位版本；新配置须在 2 天内完成首次发布，否则失效。

## 10 依赖在安装时解析（2026-12-02 决定）

### 10.1 为什么改

模块包目前把运行时依赖整体放进包里：API 的 `node_modules` 有 236 个顶层包、302 MB，`package.json` 不声明任何依赖。体积带来了三个问题：每个平台一个约 300 MB 的包；npm 对首发的 `xpod-api-*` 上传连续返回 503；为了压低文件数又加了内层 `payload.tar`（#260）。而平台相关的原生文件只有约 0.3 MB，且都由依赖自己按平台挑选。

pi 的扩展包是普通 npm 包：只放自己的代码，依赖写在 `dependencies`，安装时由包管理器解析，平台相关的可选依赖由包管理器按本机选择。Xpod 模块改用同样的形态，与 `docs/xpod-extension-todo.md`“一个 Xpod 扩展就是普通 npm 包、统一安装器”一致，之后 applet 也走这条路。

### 10.2 包形态

- 是否按平台拆包由 `module-catalog.ts` 声明，与 `kind`（`executable` / `library`）并列，不按模块名写分支。不拆的模块只有一个包，包名即 `packagePrefix`（`@undefineds.co/xpod-api`）。
- 按模块归类（2026-12-05，#266 合入后）：

  | 模块 | 平台相关内容 | 形态 |
  |---|---|---|
  | API | 约 0.3 MB，均由依赖自行按平台选择 | 跨平台单包，依赖安装时解析 |
  | `pi-durable` | 设备库与 Pi SDK，约 8 MiB，无原生文件 | 不单独发布，随 API 一起发布（2026-12-06） |
  | `claude-acp`、`codex-acp` | 适配器原生二进制、按平台的 ripgrep | 按平台拆包 |
  | CSS | SQLite 的平台依赖由安装器选择 | 跨平台单包，依赖安装时解析 |
  | AFS | AgentFS 原生 helper | 按平台拆包 |
- 包内只有本模块构建出的文件（`dist`、`entry.mjs`、`static`）、`LICENSE`、`NOTICE`、SBOM，以及：
  - `package.json` 的 `dependencies`：生产者实际安装闭包里每个外部包的确切版本；
  - `bun.lock`：锁定整棵依赖树的版本与 integrity；
  - CSS 依赖的同源 AFS 和 Xpod Client workspace：各自作为随包归档由 `xpodModule.files` 绑定，冻结安装从同一份归档解析直接及传递引用；
  - `patches/` 与 `patchedDependencies`：需要补丁的依赖（`jose`、`@inrupt/*`、comunica 的 undici 入口等）。现在以 `postinstall` 脚本打的补丁先转成 bun 补丁文件，因为安装时不运行任何脚本。
- `xpodModule.files` 只覆盖包内文件；新增 `xpodModule.install = { lockfile: 'bun.lock' }` 表示需要安装依赖。

### 10.3 安装（`ModuleStore`）

1. 下载、核对 integrity、扫描、解包、按 `xpodModule.files` 逐文件校验（与现在相同）。
2. 在暂存目录运行 `bun install --frozen-lockfile --ignore-scripts --production`。bun 按锁文件核对每个依赖的 integrity，平台可选依赖按本机选择；锁文件与 `package.json` 不一致即失败。macOS 使用写时复制，Linux 使用普通复制，两者的安装文件均独立于共享缓存。
3. 安装完成后对 `node_modules` 生成本机清单（路径、大小、sha256），写入本机安装记录；之后每次启动按它校验，与包内文件同一套校验。
4. 原子落盘到版本目录，再切换当前指针（与现在相同）。失败时暂存目录整体清理，不留半装状态。

需要 Bun：桌面内置 Bun；CLI 在 Bun 下运行时用 `process.execPath`，否则找 PATH 上的 `bun`，都没有时报“安装该模块需要 Bun”并给出安装入口，不改用其他包管理器。registry 沿用 npm/bun 的配置（`NPM_CONFIG_REGISTRY`），模块包本身与依赖都从这里取，国内可指向镜像；Xpod 不新增配置项。

### 10.4 发布前检查

- 包检查：在干净目录按 10.3 安装一次，再对安装出的完整闭包做许可证与原生文件检查，并分别检查包本身和安装后闭包的体积预算。
- 安装验收：在 linux-x64、linux-arm64、darwin-arm64、darwin-x64 四个 runner 上，各自经 `ModuleStore` 安装同一个包并真实启动。构建只做一次。
- 无脚本可用：安装验收本身就在 `--ignore-scripts` 下进行，依赖若必须靠安装脚本才能工作，会在这里失败。

### 10.5 桌面与离线

桌面内置种子保存“已安装依赖”的目录与本机清单，种子导入照旧复制并校验。S5 后 API 不再预置：种子的 `pins.json` 记下 API 的确切版本，首次使用时按 10.3 在线安装该版本，之后复用；断网时安装失败并给出 `module_unavailable` / `module_download_failed`。

### 10.6 待验证

- 已验证（2026-12-02，Bun 1.4.2）：包目录作为项目根时，全新目录、空缓存下 `bun install --frozen-lockfile --ignore-scripts --production` 会应用 `patchedDependencies`。剩下要确认的是现有 `postinstall` 补丁脚本能否逐个转成补丁文件；转不了的依赖随包携带（`bundleDependencies`）。
- 首次安装时间与失败率：国内经 npmmirror 拉取约 600 个包的实测。
- `@undefineds.co/xpod-api` 需要在 npm 上建好包名并加进发布 token 的授权。
- 首发记录：`@undefineds.co/xpod-afs@0.1.0-preview.1`（2026-12-08，四平台注册表安装通过）、`@undefineds.co/xpod-css@0.1.0-preview.1`（2026-12-08，npm 审查后回读暴露内嵌 `file:` 依赖无法由 npm 直接安装，见 #336）。

### 10.7 步骤

| 步骤 | 内容 |
|---|---|
| P1 | 生产者照旧组装完整产物；发布时 `scripts/module-release/dependency-form.ts` 把 `node_modules` 换成 `dependencies`（运行时根依赖与 peer 依赖的提供者，取产物中的确切版本）、仓库 `resolutions`、由仓库 `bun.lock` 裁剪的锁文件和补丁。补丁不再从 `postinstall` 脚本转换：先按锁文件装一棵不打补丁的树，与产物逐包比对，内容不同的文件生成 bun 补丁（只删 `bin` 字段的清单改写不算）。最后按发布描述实装一次，要求“名字@版本”集合、依赖边与产物文件逐字节一致，否则转换失败。2026-12-05 本地实测：623 个依赖包，13 个直接依赖，4 个补丁（两个 `@inrupt`、两个 `jose`），发布包 1,648 个文件、28 MB |
| P2 | `ModuleStore`：声明 `xpodModule.install` 的包在暂存目录运行 `MODULE_DEPENDENCY_INSTALL_ARGS`（`--frozen-lockfile --ignore-scripts --production --backend=copyfile --linker=hoisted`），本机清单记录每个依赖文件与 `.bin` 链接（链接须指向包内文件），每次启动按清单校验。模块目录以 `crossPlatform` 声明单包模块，包名为 `packagePrefix`，清单平台为 `any`。本地实测安装 8 秒、启动校验 1.2 秒，Bun 与 Node 下 `/health` 均就绪 |
| P3 | 发布工作流：`api-build` 在 linux-x64 构建一次、包检查读取完整产物后转换；`api-install` 在四个平台经 CLI 安装同一包并以 Bun、Node 启动；发布与回读只处理 `api.tgz` |
| P4 | 先发布支持依赖安装的 CLI，再首发 `@undefineds.co/xpod-api` 到 `next`，四平台回读安装验收后提升 |
| P5 | 删除内层 `payload.tar` 形态（`payload-pack.ts`、`ModuleStore` 展开逻辑）：已无模块使用 |
| P6 | Pi Durable 不再单独发布（2026-12-06）：RC 线上任务验收揭示 `@undefineds.co/xpod-pi-durable-*` 从未发布，Local 运行任务时 `Module pi-durable is unavailable (404)`。设备库随 API 发布，`InstalledPiDurableModule` 直接加载内置库；`module-release` 删除 Pi Durable 的构建、安装、回读与提升任务及 `prepare-pi-durable.ts`。保留的 `physical-module-archive.ts` 改动：跨平台模块（API）打包时清单平台即写 `any`，`check-package.ts` 对其要求 `any`，桌面预置种子与安装共用同一平台匹配 |
| P7 | API 公开发布（2026-12-06 用户决定）：`stamp-repository.ts` 不再拒绝把 API 包标为可公开，公开发布只依据发布检查本身：许可证检查（拦下不允许的许可与需要提供源码的依赖）、NOTICE、四平台安装验收和 npm provenance。生产脚本记录的第三方许可原文补集仍在 `provenance/terms`，补齐属于后续工作，不再阻断发布 |
| P8 | API 首发完成（2026-12-06）：`@undefineds.co/xpod-api@0.0.0-preview.1`，`latest` 与 `next` 均指向它，注册表回读与四平台安装验收通过。**新包首次发布**时，npm 先建 `0.0.0-stage` 占位版本，真实版本处于 **Validating**（npm 自动审查，包页面显示 “Automated review hasn't finished”），审查完成前对外 404，发布后的回读会超时失败；AFS（约 80 MB）与 CSS 首发各等了约一小时，无需人工操作。审查结束后，元数据可能先于 tarball 可用（`verify` 已等待 tarball，#332），然后重跑失败的 `verify` 即可。已存在的包不受影响 |
| P9 | CSS 使用单个 `@undefineds.co/xpod-css` 包。 `css-build` 在 Linux x64 生成并检查完整闭包，再转换为安装时依赖归档 `css.tgz`。 `css-install` 在四个平台用 CLI 安装同一归档并用 Bun 和 Node 启动，通过后才发送发布。 `css-registry-install` 在四个平台检查注册表副本，通过后才提升。CSS 生产中无需构建 QLever。四平台工作流实跑待完成 |
| P10 | AFS 进入 `module-release`（2026-12-06），并改为单个 `@undefineds.co/xpod-afs` 包（2026-12-08，#320）。`afs-native` 在同一次运行里调用 `agentfs-native-acceptance.yml` 构建四个平台的原生 helper；`afs-build` 按平台在对应 runner 上取本次运行的原生 ZIP（产物须属于本次运行，ZIP 摘要须等于产物摘要），从 ZIP 内的 `final.json` 与 `native-receipt.json` 推出钉值交给 `afs-module-producer.py`，只上传本平台产物。`afs-merge` 用 `scripts/module-release/merge-platform-packages.ts` 合成一个包：helper 与原生回执移到 `platforms/<platform>-<arch>/`，原生许可文本取并集，源码归档要求条目一致，其余文件必须逐字节相同，否则拒绝；随后盖章、包检查（`platforms/<t>/` 下的原生文件按 `t` 检查）、转为安装时依赖形态。`afs-install` 在四个平台经 CLI 安装同一包、以 Bun 和 Node 运行，通过后才发布；`afs-registry-install` 对注册表副本再做一次。AFS 运行时先在 `platforms/<platform>-<arch>/helper/` 找 helper。失败的原生作业证据以 `-failed-<attempt>` 后缀上传，重跑后只留一个被消费的产物名（#321） |
| P11 | 版本顺序（2026-12-08）：`module-release` 的 publish 模式用 npm 上已发布的 CLI 安装新模块，所以模块形态变化（如单包 AFS/CSS）须先发布认识它的 CLI。CLI 发布连带发布它精确依赖的 client，npm 上同版本字节不同即拒绝，改了 client 构建就要升 client 版本。升 CLI 或 client 版本用 `bun scripts/sync-cli-version.ts --cli <v> --client <v>`，它一并改 `package.json`、`bun.lock`、`packages/xpod-cli/publication.bun.lock`（`check-cli-publication.cjs` 用它 `--frozen-lockfile` 安装）、`manifest.ts` 与 README；`tests/scripts/cli-version-sync.test.ts` 要求各处一致。根包按确切版本依赖 CLI/client，legacy root 检查在其发布到 npm 前必红：版本 PR 带着这一项红检查合入，随即发布 CLI，再重跑该检查（让 legacy 检查从本机 registry 供应 CLI/client 属后续结构修复） |
| P12 | 只提升（2026-12-08）：`module-release.yml` 的 `mode=promote`（输入模块与 `version`，只从 `staging`；其余构建/发布作业全部跳过。工作流须已在默认分支注册才能触发，故不另建工作流）把已由 `module-release` 发布到 `next` 并完成注册表回读与四平台安装的版本移到 `latest`，不重建。`scripts/module-release/promote-existing.ts` 读取 npm 上该版本的 SLSA provenance，严格核对仓库、`staging`、`module-release.yml` 与发布摘要，取构建它的 commit；CLI 连同其精确依赖的 client 一起提升。tag `<module>-v<version>` 打在该 commit 上，已存在且指向别处则失败。用于 CSS 这类包内带生产运行身份、无法逐字节重建的模块，也省去 CLI/AFS 提升时的整轮重建 |
| P13 | 发布复用 check 产物（2026-12-09）：`module-release` 的 `from_check_run` 输入（仅 publish）让发布直接使用同一 commit 上一次已通过的 check 运行的包，跳过全部构建与安装作业。`scripts/module-release/reuse-check-run.ts` 先核对该运行是 staging 上的 `module-release.yml`、`workflow_dispatch`、commit 相同、`completed/success`、本模块四平台 install（CLI 为 `check`）全部通过且包产物未过期；随后跨运行下载并以本运行名重新上传，发布后的回读与四平台注册表安装照常执行。AFS 省去约一小时的原生重建 |
| P14 | 构建证据移出安装包（2026-12-09）：`api-build` 在 `check-package` 与 `dependency-form` 看过完整包之后运行 `scripts/module-release/split-materials.ts`。运行包保留程序与许可文本（`LICENSE`、`NOTICE`、`provenance/terms`）并重算清单；`source/` 与其余 `provenance/` 移到同版本的 `@undefineds.co/xpod-api-materials`，同样带 provenance 发布，`NOTICE` 写明坐标。API 的检查报告 `sourceOffer` 为空，依赖均为宽松许可，许可只要求声明随程序分发。已发布 API 实测：解包 90 → 37 MB，下载 43.6 → 20.6 MB，拆后 `check-package` 通过。AFS（2026-12-10）同样拆分：`sources/` 与顶层 `provenance/` 移到 `@undefineds.co/xpod-afs-materials`，`licenses/`、`LICENSES.txt`（写明坐标）与 `platforms/` 保留；293 个原生 crate 中唯一的 source-offer 依赖是 `option-ext`（MPL-2.0），其源码随材料包同版本公开，libgit2 为 GPLv2 加链接例外、不产生源码义务；实测解包 111.8 → 42.1 MB、下载 76.5 → 13.8 MB，拆后 `check-package` 通过。CSS（2026-12-10）：`source/` 与 `provenance/` 移到 `@undefineds.co/xpod-css-materials`，只把编译 `dist/` 的 TypeScript 的 `LICENSE.txt` 与 `ThirdPartyNoticeText.txt` 留在 `provenance/compiler-originals/typescript/`；CSS 原无 `NOTICE`，拆分时新建一份写明这两份声明与材料包坐标并补入清单；检查报告 `sourceOffer` 为空；以已发布 preview.2 实测解包 44 → 7.2 MB、下载 9.4 → 2.0 MB，拆后 `check-package` 通过。`mode=promote` 一并把同版本的材料包移到 `latest` 并核对其 provenance |
| P15 | PGlite 仅用于开发与测试（2026-12-10）：发布的三种模式都不选 `driver: 'pglite'`（Cloud 显式 `pg`，Local / Standalone 用 SQLite），`@electric-sql/pglite`（约 21 MB）从 root 与 `xpod-api` 的运行时依赖移到 root `devDependencies`，并从 API 打包的运行时 import 声明中去掉。生产代码只保留类型引用，`driver: 'pglite'` 经 `src/storage/database/pglite.ts` 打开由入口注册的工厂；`tests/vitest.setup.ts` 与 `scripts/rdf-postgres-models-benchmark.ts` 注册 PGlite，未注册时明确报错，不再在缺少连接串时静默改用内嵌库 |
