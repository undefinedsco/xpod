# CLI 与可选模块的分发规范

本规范落实用户决定：Xpod 是总产品，`xpod` 是独立发布的 CLI；CSS、API、AFS 按需下载。包边界、依赖和发布以本文为准。内部职责仍按 AGENTS.md：CSS 处理 Solid 协议，API 处理管理接口，共享服务处理业务逻辑。

## 本机 Pi 持久会话

Pi 持久会话的设备库（`src/api/runs/PiDurableDeviceModule.ts` 与 `@earendil-works/pi-durable` SDK）随 API 一起发布，不再是单独下载的模块（2026-12-06 决定）。它是 Local 执行任务的必需部分，单独发布只会多一个 npm 包、一套发布流程和首次运行时的联网依赖。`InstalledPiDurableModule` 在首次使用时加载这份内置库一次，并核对它与当前运行的 Pi SDK 版本一致。API 模块包、桌面单文件和 `tsc` 编译的服务包（根包与服务镜像，`@earendil-works/pi-durable` 为运行时依赖）都带有这份库。

`scripts/pi-durable/` 下的独立打包与验证脚本和 `pi-durable-module-product.yml` 已随 S6 删除（`docs/retire-source-registration.md` §8），只留 `build-host-loader.ts`（API 构建时生成设备库的 ESM 入口）。模块目录中的 `pi-durable` 条目与其 `pi-durable` 生成 notice profile 已删除；库模块机制的测试改以 `claude-acp`（同为 `library` 种类）为例。

## 本机 ACP 安装审批

Local API 在启动时从运行数据读取 `<身份 SQLite 文件>.pi-runs/native-acp-review.json`。文件和目录须由运行 Xpod 的用户独占。文件从当前设备已审核的二进制、工作区和任务凭据授权生成。文件缺失时本机执行器保持停用。

审批包含以下字段。

- `schemaVersion` 为 `1`，`deviceId` 为当前节点身份。
- `executors` 记录精确的已审核原件。AGY 条目含 `id: "agy"`、`executable`、`sha256`、`version`。Claude 条目含 `id: "claude"`、`adapter`、`cli`、`version`，两个可执行文件分别记录绝对路径 `executable` 和摘要 `sha256`。默认使用适配器同目录的 CLI。单独安装的 CLI 需在审核条目中显式写入 `"cliSource": "installed"`。版本使用适配器探针核对的完整版本行。
- 使用可选 `claude-acp` 模块时，`cli` 仍记录本机独立安装的 CLI 路径与摘要，`cliSource` 为 `"installed"`。审核条目的 `adapter` 使用精确的 `packageVersion` 和官方适配器文件的 `sha256`。`version` 仍是适配器探针核对的版本行。
- DeepSeek Harness 条目含 `id: "dsh"`、`version`、`node` 与 `entry`，两个字段各记录绝对路径 `executable` 和摘要 `sha256`；条目出现未知字段会被拒绝。`entry` 必须是 `<...>/node_modules/@deepseek-ai/dsh/lib/bin.js`，启动固定为 `<node> <entry> --profile acp`，版本探测为 `<node> <entry> --version`（已核实输出 `0.2.1-rc.2`）。dsh 使用本机 Xpod 的模型，不需要单独登录；它所属的 `node_modules` 目录作为只读资源挂载，其中依赖文件没有摘要覆盖，只有 `node` 与 `entry` 两个文件在启动前核对摘要。
- Codex 条目含 `id: "codex"`、`version`、`node`、`entry` 与 `cli`，可选 `model`，见[外部执行器规格](external-agent-executors.md#322-codexchatgpt-订阅)。
- `scopes` 的每项包含 `webId`、带尾部斜杠的规范 `podIri`、`grant` 和 `workspaces`。`grant` 记录已授权任务凭据的 `credentialRef` 和 `version`。`workspaces` 的每项含当前 Pod 的工作区 `uri`、已审核的规范本机目录 `directory` 和对应执行器 `executor`。

审批原件留在本机私有目录。Xpod 核对精确版本和摘要，启动后再分别记录能力、官方登录状态和真实回合结果。从审批中移除某个执行器会撤销它的启动资格，并停止它在此设备上仍活跃的回合。仍获批准的执行器可以继续运行。设备范围和任务授权保留时，已提交的状态仍可同步到 Pod。新增执行器、目录或授权版本由 Local API 重启加载。执行器网络默认沿用宿主机设置，AGY、Claude 和 Codex 条目可用可选的 `proxy` 指定[单独的代理](external-agent-executors.md#代理)。

Claude 条目可选 `model`，启动时作为 `ANTHROPIC_MODEL` 交给 Claude；缺省时用 Claude 自己的默认模型。

### 不运行本机服务，只接任务：`xpod worker`

`xpod worker` 供没有本机 Xpod 服务的设备使用。它从所有者的 Pod 读取派给本机的任务，在已批准的目录里启动 Claude 或 Codex，再把状态和结果写回 Pod。它不监听端口，也不启动 CSS、Gateway 或调度器。命令本身在默认 CLI 中只负责转发，执行代码在按需下载的 `api` 模块里。

```sh
xpod auth login
xpod worker allow ~/develop/app --model <模型>                  # 批准一个固定目录
xpod worker repo add ~/develop/app --prepare -- bun install --frozen-lockfile   # 或登记一个仓库，由设备给每个任务建副本
xpod worker status
xpod worker
xpod task dispatch --instruction "<任务>" --workspace <工作区 URL> --runner acp:claude --execution-device <设备 id>
xpod task dispatch --instruction "<任务>" --repository <仓库 IRI> --base main --runner acp:claude --execution-device <设备 id>
```

`xpod task dispatch` 是所有者用自己的登录给 `xpod worker` 派活的正规入口：它把任务写进所有者自己的 Pod，设备上的 worker 读到后执行。它不是 Run 内部专用命令；Run 内部（持 `xpod_inv_v1.*` 调用令牌）派活仍走调用代理，二者的令牌边界互不放宽。

- **批准**：`allow` 把目录、适配器和 Claude CLI 的绝对路径与摘要写进 `~/.xpod/worker/native-acp-review.json`，格式与上文相同。适配器或 CLI 升级后摘要会变，须再次执行 `allow`。`remove` 撤销目录。运行中的 worker 会读到新的批准。
- **执行器**：默认是 Claude，`--executor codex` 改为批准 Codex。同一个目录可以分别批准两者，派单时用 `--runner acp:codex` 选择。
- **账号**：`--account <名字>` 让这个目录使用同一供应商的另一个账号，Claude 和 Codex 都支持，例如 `--account 公司`。名字相同的目录共用一次登录，再次 `allow` 时不写就保持原账号，`--account default` 改回默认账号。改动在正在执行的任务结束后生效；由 Local API 执行时须重启它。额度用完时不会自动换账号。
- **适配器**：默认在 `PATH` 查找 `claude-agent-acp` 与 `claude`，也可用 `--adapter`、`--cli` 指定。找不到时报错，不自动下载。`--cli` 须是可执行程序本体；读取用户主目录的包装脚本会被沙箱拒绝。Codex 查找 `codex-acp`、`codex` 与 `node`，`--node` 指定运行适配器的 Node.js；CLI 是脚本时直接报错。
- **启动检查**：`--start-check <程序>` 登记所有者自己的检查程序。每次启动执行器前（包括登录、能力探测和历史读取），Xpod 先在沙箱外运行它，退出码不是 `0`、超过 5 分钟或文件摘要已变化时都不启动。它对应审批条目中可选的 `startCheck`（`executable` 与 `sha256`）。
- **免问范围**：默认每个操作都发审批，审批 12 小时内有效，手机上的审批卡不显示命令和文件内容。`--routine read` 把这个目录的设备上限设为读取，`--routine work` 再加上目录内的编辑、`vitest run` 和 `tsc --noEmit`，`--routine default` 改回全部询问。**它只是设备上限，自己不会让任何操作免问：** 还需要所有者 Pod 里有覆盖同一工作区和同一类操作（读、编辑、测试）的未撤销授权，没有就照常询问，撤销最迟 60 秒内生效。再次 `allow` 时不写就保持原值，每个执行器分别设置。它只在操作系统沙箱经探测证实后生效；联网、安装依赖、`git` 写操作和目录外读写始终询问，见[机主声明的常规范围](external-agent-executors.md)。
- **代理**：执行器默认沿用启动 `xpod worker` 时的代理环境变量。`--proxy <地址>` 为当前执行器登记单独的代理，例如 `--executor codex --proxy http://127.0.0.1:7897`，对这个执行器的所有目录生效，不影响另一个执行器。再次 `allow` 时不写就保持原值，`--proxy default` 改回环境变量。地址不能带用户名或密码。worker 自己连接 Pod 时不使用它。Codex 须能访问 `auth.openai.com`、`chatgpt.com` 和 `api.openai.com`。
- **仓库与自动副本**：`xpod worker repo add <目录>` 把一个 git 仓库登记到本机，之后派给本机、带 `--repository <仓库 IRI> [--base <分支或提交>]` 的任务不再需要工作区，设备自己建副本、运行、保存、回收。登记内容留在本机私有文件 `~/.xpod/worker/work-copy-repositories.json`：来源目录、允许的 harness（`--harness claude|codex`，再次执行即追加，`--revoke-harness <名字>` 撤销）、设备上限（`--routine read|work|default`，含义与 `allow` 相同，仍只是上限）、可选准备命令、副本数（默认 4）、磁盘上限（默认 20 GiB）和已保存副本的保留天数（默认 7）。Pod 里只建立或复用对应的仓库资源（`.data/repositories/repo-….ttl`；有 `origin` 的仓库在各设备上得到同一个资源），不含本机路径。`repo list` 显示登记，`repo remove` 撤销登记（已有副本继续按创建时写入账本的保留期和同样的安全规则回收，未保存的仍不删）。`allow` 的行为不变，两种方式可以并存。
  - **任务怎么写**：`--repository` 与 `--base` 写入共享模型 Task 的 `repository` 和 `baseRef`。`Task.workspace` 是必填字段，仓库任务把它设为仓库 IRI 本身（它指明工作发生的位置；设备只用自己的登记找目录，从不读取任务里的路径）；同时给 `--workspace` 与 `--repository` 会被拒绝。不写 `--base` 时从来源仓库当前的 `HEAD` 起步。
  - **流程**：核对仓库已登记且 harness 被允许、执行器已审核并通过探测、模型相符 → 从来源目录建独立副本并固定在基线提交（不用 git worktree，不共享对象）→ 在系统沙箱里运行准备命令 → 以副本为工作目录启动 harness → 结束后保存改动 → 标记 → 回收。同一任务重试、续接或 worker 重启复用同一个副本；同一仓库的不同任务各有各的副本，互不影响。未登记、基线不存在、子模块、LFS 等情况把任务标为 `blocked` 并写明不含路径的原因；副本数或磁盘上限已满时任务保持 `blocked` 等待，写明 `Waiting for room`，有空间后自动继续。
  - **准备命令**：`--prepare -- <程序> <参数…>`，不经 shell，程序须支持 `--version`。登记时固定程序的绝对路径、摘要和版本，运行前核对，不符就不运行。它在系统沙箱里运行，只能写新副本和专属于该仓库的缓存目录（用作 `HOME`），环境变量只有短名单（`PATH`、`HOME`、`TMPDIR`、`CI` 等），看不到 Pod 凭据、harness 登录目录或其他目录；超时 15 分钟，结束或超时后整个进程树被回收。**它可以联网**（装依赖需要）：沙箱的网络开关按次设置，只有准备命令这一次启动放开，保存改动时对副本的 git 检查始终断网；放开是整体的，不能只开放部分主机。没有可用沙箱、程序未固定或沙箱拒绝启动时，命令不运行，任务标为 `blocked`，不会在沙箱外执行。
  - **保存改动**：副本里的改动保存为来源仓库中的新分支 `xpod/<任务名>`（标题转成最多 40 个小写字母、数字和连字符，没有可用字符时用 `task-<哈希>`；同名已存在则加短后缀，绝不覆盖）。任务自己的提交保留历史，未提交和未跟踪的文件另加一个提交，被忽略的文件不进。来源仓库只新增这一个 ref：不切换分支，不改工作区、index、stash、配置和已有 ref，不运行 hooks，不推送。没有改动就不建分支。副本不可信：沙箱外绝不读取副本的 `config`、`hooks`、`info`、`index`，只用本机另建的可信 git 目录读取它；对象先在临时仓库里通过 `index-pack --strict` 的逐个检查并确认与来源已有对象相连，之后才写入来源并创建分支。任务结果（`notes`）写明分支名和提交，例如 `Changes saved to branch xpod/fix-parser (commit …)`。任务自己 `commit --amend` 或 `reset` 丢弃的提交（只剩 reflog 能找到）不挡保存：照常保存最终状态，任务结果写明 `N commit(s) replaced or discarded by the task … not saved to the branch; the work copy is kept on this device until its retention ends or its space is needed`。副本标记为已保存，保留到保留期满；数量或磁盘不够时，先回收其他副本，最后才轮到它，不会让新任务一直等。保存失败、保存期间副本又有改动、或副本带有 stash、HEAD 之外还有分支指向的提交、子模块引用时，不标记已保存，副本保留，任务保持 `blocked` 并写明原因，条件消失后自动重试。
  - **回收**：已保存的副本在保存后 7 天、或空间不足时最早的先删；没有保存成功的副本不自动删除。worker 启动时和运行中每 5 分钟检查一次。每个副本的状态（`preparing`、`ready`、`changes_saved`、`failed`、`reclaimed`）写入 Pod 的工作副本资源，不含本机路径；写 Pod 失败不影响本机状态，之后补发。
  - **对 git 的检查在沙箱里**：对副本运行的 git 命令在系统沙箱里执行（断网、副本只读、只有这一次检查的私有目录可写）；本机没有可用沙箱时退回到只在沙箱外用可信 git 目录读取，并在 worker 输出里说明。
  - **权限**：带仓库的任务，Pod 授权的 `target` 是仓库 IRI，设备上限来自仓库登记；其余判断与固定目录相同。
- **接单**：只接受 `executionDeviceId` 等于本机 id 的任务。目录未批准、模型不符或执行器不受支持时，任务标为 `blocked` 并写明原因；批准后自动继续；启动不了的执行器在空闲时每分钟重新检查一次，恢复后自动继续。每个派单对应一个固定的本机任务编号，重启不会重复执行。
- **回写**：任务状态和执行器的最后一段非空回复（最多 4000 字符）写入所有者 Pod 中该任务的 `notes`。取不到正文时，`notes` 与 worker 输出都会加一行 `Reply unavailable: <原因>`，区分找不到 Run、历史状态（含底层原因）、执行器没有回复文字和读取异常；原因只写归类后的说明，不带本机路径、令牌、登录链接或进程原始输出，异常细节只进本机日志。找不到 Run（可能只是 Pod 写入延迟）、设备尚未恢复、超时或读取异常属于暂时失败：任务保持 `active`，两次读取至少间隔 20 秒（间隔内的轮询直接返回，不计次也不重复输出），最多读 3 次，仍取不到则带原因定稿；已取消的任务不会被覆盖，也不会重复执行。登录密钥不写入 Pod 和批准文件。
- **登录**：需要带 client credentials 的 `xpod auth login`。登录失效时走手机登录审批（[Claude](external-agent-executors.md#32-claude-code)、[Codex](external-agent-executors.md#322-codexchatgpt-订阅)），使用同一账号的目录共用一次登录。
- **版本**：需要包含 `agent-worker` 的 `api` 模块。已安装较早版本时先执行 `xpod module install api`；较早版本不认识这个命令，会按 API 服务启动。发布时先发 `api` 模块，再发 CLI。

设备操作者可在本机终端使用 `xpod api agent-login --help` 查看登录参数。选择正在使用的审批文件，并填写其中已审核的设备、WebID、Pod、工作区和执行器。若设备范围正被 Local API 使用，请在停止该 Local 运行实例后登录。登录期间持有与执行器相同的写入锁。

当审核使用可选模块且该确切版本已有受信归档时，操作者可在相同命令上显式使用 `--install-adapter`，先安装审核的包再进入官方 CLI 登录。启动、状态读取和普通登录只从本机已验证的模块读取。包内含适配器，Xpod 用独立审核的摘要确认它，再与已有 CLI 一起交给系统沙箱。

使用 `bun scripts/claude-acp/pack-preview.ts` 可从已独立审核的适配器成员生成私有验证归档。命令参数为 `--output`、`--package-version`、`--adapter-version`、`--adapter` 和 `--sha256`。预览归档用于本地验证，正式分发还需要原件来源与发行许可。

Claude 登录通过已审核的适配器调用官方 CLI。用户直接在终端完成授权。登录使用临时工作目录，并与后续 ACP 会话共用私有原生目录和 `CLAUDE_CONFIG_DIR`；登录另存于各工作区共用的私有登录目录（`CLAUDE_SECURESTORAGE_CONFIG_DIR`）。独立安装模式下，Xpod 从同一次启动审核的文件记录设置 `CLAUDE_CODE_EXECUTABLE`，包括登录状态读取、会话恢复和历史读取。

独立安装模式拒绝带有会话 MCP 配置的回合，并在启动适配器或占用执行尝试前返回原因。官方适配器在这种模式下会把会话 MCP 配置转换为 CLI 参数，环境变量和请求头可能进入进程参数。[Claude ACP 0.112.0 独立安装说明](https://github.com/agentclientprotocol/claude-agent-acp/blob/v0.112.0/README.md#standalone-executables)

Codex 登录在终端显示链接和验证码，所有者在浏览器中输入后自动完成。登录写入同一账号共用的私有登录目录。

交互登录结束后，Xpod 持续持有同一写入锁，在同一沙箱和原生目录运行 `claude auth status`。状态读取不占用终端输入，最多读取 64 KiB，超过 15 秒或取消时回收进程。只有 CLI 以状态码 `0` 退出、报告 `loggedIn: true` 与 `authMethod: claude.ai`，并且回报的 `configDirectory` 等于当前工作区的 `<原生目录>/.claude`，命令才确认本地登录。Codex 使用 `codex login status`，只接受 ChatGPT 登录。Xpod 不输出或保存原始状态 JSON。登录能否用于真实 ACP 回合、套餐用途及计费仍需分别验证。[Claude CLI 命令参考](https://code.claude.com/docs/en/cli-reference) · [Claude 配置目录与凭据](https://code.claude.com/docs/en/authentication)

受审核的 ACP 进程回报需要登录时，Xpod 提示在执行设备上使用官方客户端登录后，再手动发起回合。登录状态须在审核的原生目录内验证。初始化成功或收到会话 ID 只说明相应协议操作成功。断网夹具中，未登录的 AGY 在新建会话时拒绝请求，Claude ACP 则能创建会话，在执行回合时拒绝请求。两者均返回 ACP 的认证错误。 [ACP 认证规范](https://agentclientprotocol.com/protocol/v1/authentication)

执行设备为该次失败的运行保存固定的登录原因。设备重启后，仍获授权的所有者可以在一次性任务的送达记录或定时任务的运行详情中，通过本机历史读取原因。即使暂时无法载入原生会话，该次运行的原因也可单独读取。Pod 收到的是任务状态。

AGY 的官方客户端会尝试读取操作系统钥匙串。Xpod 的 AGY 登录命令暂不可用，启用前需验证官方钥匙串能按审核范围隔离。 [Google Antigravity 认证文档](https://antigravity.google/docs/install/#local-silent-keyring-sign-in)

AI 连接中的 CLI 状态按执行设备显示。页面通过当前 Pod 的会话读取本机和已确认配对设备的执行目录，配对地址须为 HTTPS，设备返回的标识须与配对记录一致。部分设备无法确认时，仍显示已确认的状态。缺少 CLI 或需要升级时，可打开供应商的官方指南，在执行设备上操作。状态读取不会启动 CLI 或修改设备配置。

## 包与依赖方向

| 产物 | 所有权与默认安装内容 | 依赖限制 |
| --- | --- | --- |
| `@undefineds.co/xpod-cli` | `xpod` 命令、交互与输出、模块管理；通过共享运行包使用认证与 Pod HTTP | 不依赖 CSS/API/AFS 实现、UI、Agent SDK、数据库引擎或原生 helper |
| `@undefineds.co/xpod-client` | 认证上下文、凭据存储、CSS 账户与 OIDC 会话、原始 Pod HTTP；无命令与展示行为 | 运行时不依赖 CLI、服务或 AFS；认证 SDK 通过既有 peer 契约提供 |
| CSS 模块 | Solid 协议处理、Components.js 配置及需要的存储引擎 | 可依赖共享业务/存储 adapter，不依赖 CLI 实现 |
| API 模块 | 管理/业务 HTTP 入口及运行依赖 | 可依赖共享服务，不直接穿透 CSS 实现 |
| API 模块（查询引擎替换） | 生产 `dependencies`、`apiRuntimeImportDeclarations` 与客户端 bundle 无 Comunica 查询引擎 | 旧引擎仅作为根包 dev 测试参照；构建输入独立审计 |
| CSS 模块（查询引擎替换） | 默认 PATCH 走 `XpodSparqlUpdatePatcher`；随包 `file:./vendor/*.tgz` 替换完整 query-sparql | 格式转换 actor 按 spec §9.4 保留；禁止把保留 stub 的包名误报为完整引擎 |
| AFS 模块 | 目录客户端、挂载/搜索/工作副本能力和平台 helper | 连接远端 Pod 时不要求本机 CSS/API；服务端目录扩展依赖 CSS 的授权/存储契约 |
| 共享模块 | schema、协议或业务服务，按既有所有权规则归属 | 使用包的公开接口，禁止跨包引用源码；schema 继续归 models |

入口与功能模块分别版本化。模块不是独立产品，不另造凭据库；认证实现与凭据存储保持一个权威来源。共享认证与 Pod HTTP 的源码归 `packages/xpod-client/src`，CLI 命令、提示与输出归 `packages/xpod-cli/src`。CLI 的 `./client` 公开接口保留转发兼容，根 `src/cli/lib` 同样只保留 adapter；不得在转发层恢复实现。`auth-helper` 含交互提示，仍归 CLI。CJS 与 ESM 必须引用同一个运行库，保持错误类、会话和认证缓存身份。

共享运行包的认证 SDK 是可选 peer：原始 HTTP 与错误类型入口不提前加载它，真正需要 SDK 的认证操作按需加载。CLI 宿主通过同一 SDK loader 接口提供其产物中已绑定源码与通知的认证 SDK，保留默认安装后的 OAuth 能力，不要求用户另装 SDK。程序消费方未注册宿主实现时，通过随包交付且不参与 bundle 的 `peer.cjs` 加载真实 peer；解析以实际安装目录为准，并与 `./session` 共用同一 SDK 实例。默认 loader 缓存成功和失败，宿主 loader 一旦绑定或开始加载就不能更换，显式宿主失败不回退到其他来源。真实 `Session` 构造器由运行包的显式 `./session` 子路径导出，保持 SDK 类身份。旧 CLI `./client` 保留其 `Session` 值导出，因此使用这个完整 SDK 兼容接口的程序须安装 peer；不能用代理类替代 SDK，也不能把完整接口的要求反向施加给默认 CLI 安装。

AFS 的 SQLite、工作副本与目录接口属于共享运行库；命令入口单独构建，不得让共享库反向加载 CLI 命令。命令展示通过 CLI 的窄 `./output` 构建接口复用同一份实现，CLI 是这条构建路径的工具依赖，不是 AFS 的运行依赖。共享错误类仍来自 `xpod-client`，不得在命令 bundle 中生成第二个类。

服务启动及内部 CSS/API 子进程使用 `src/runtime/service-entry.ts`，完整兼容 CLI 仍使用 `src/cli/index.ts`。这两个入口对应不同产物的依赖面：服务产物只交付服务运行闭包，兼容 CLI 保留完整命令及其依赖。仅改变启动时的动态 import 不足以证明分离，必须检查实际单文件输入、npm manifest、安装后的依赖和产物库存。拆分迁移期间的旧服务兼容包仍可依赖 CLI，但不得据此声称服务产物已完成裁剪。公开 npm 兼容包通过真实版本依赖和标准 `bundledDependencies` 保留完整命令及模块接口。内部服务产物的 `runtime-packages/*.tgz` 仅用于外层解包后的 Bun 生产安装，库存分别绑定公共 tarball、源码 manifest 与规范发布 manifest 的摘要；这个内部传输方式不作为公开 npm 安装契约。两个产物分别验证预算、实际安装与运行。

## 用户操作与下载

```sh
xpod --help
xpod auth --help
xpod module list
xpod module install afs --version 0.1.0
xpod afs mount ...
xpod module remove afs
```

安装 CLI、看根帮助、登录、调用原始 Pod HTTP 或列出模块，不下载可选模块。首次运行 `css`、`api`、`afs`（兼容命令 `agent-fs`）时下载该模块。首次解析 `latest` 后保存确切版本；再次使用复用已选版本，不在每次命令执行前检查更新。更新只通过显式 `module install` 完成。下载失败、版本/平台/API 不匹配、文件损坏都明确失败，不静默启动其他版本、引擎或整套服务。

安装目录为 `~/.xpod/modules/<id>/<platform>-<arch>/<version>/`，唯一当前指针为同平台 `current.json`。模块与用户 Pod、凭据、工作副本数据分开；删除模块不删除用户数据。不允许同时修改/运行同一平台模块的可变安装状态。

## 模块产物契约 v1

唯一能力声明在 CLI 的 `module-catalog.ts`，不写进用户 Pod。目录以 `crossPlatform` 声明单包模块：包名即 `packagePrefix`（`@undefineds.co/xpod-<id>`），清单平台为 `any`，按平台不同的原生文件放在包内 `platforms/<platform>-<arch>/`。目前 css/api/afs 都是单包；未声明 `crossPlatform` 的模块仍按 `@undefineds.co/xpod-<id>-<platform>-<arch>` 拆包，平台为 darwin/linux，架构为 arm64/x64。后续扩展在同一声明与同一安装接口内完成，不按 id 另开下载路径。

模块是自包含 npm tarball，运行依赖和原生 helper 随模块产物交付；安装不执行 lifecycle 脚本，也不在用户设备上编译。`package.json` 的 name/version 与 registry 元数据一致，并声明：

```json
{
  "xpodModule": {
    "schemaVersion": 1,
    "id": "afs",
    "cliApiVersion": 1,
    "platform": "darwin",
    "arch": "arm64",
    "entry": "dist/entry.mjs",
    "files": [
      { "path": "dist/entry.mjs", "sha256": "<64 hex>", "size": 1234, "mode": 420 }
    ]
  }
}
```

`files` 覆盖除 package.json 外的全部普通文件，包括 helper、LICENSE/NOTICE 和需要的源码材料。entry 是库存内的 Node 兼容 `.mjs`，通过当前 Bun/Node 运行；模块自行调用自己的 native payload。接口 v1 传递 argv、继承环境与 stdio，并传播退出状态；不通过 argv 或安装记录传递凭据。关闭的服务路径不得回落到另一模块。统一运行计划、Gateway 路由与 readiness 由独立服务宿主负责，接口见下文；CLI 下载与安装成功仍须与宿主启动、真实模块功能分别验收。

下载使用 npm registry 的 SHA-512 SRI；验证后才解包。拒绝路径穿越、符号/硬链接、特殊文件和超限归档；校验包身份、平台、接口与每个文件摘要/size/mode 后原子激活。调用时复核安装内容，失败保持明确失败状态。失败安装不替换当前版本，不留下半安装目录。

安装、卸载和执行使用本地模块 store 中每模块/平台/架构一个固定的私有 SQLite 文件事务锁，要求 Bun 或 Node.js >=22.13。锁文件不删除或替换，创建与 SQLite 初始化之间崩溃留下的空文件可正常重新打开。`BEGIN IMMEDIATE` 零等待获取唯一写事务，竞争返回 `module_busy`；正常完成释放事务，进程 SIGKILL 后操作系统释放 SQLite 锁。没有基于 PID、mtime 或超时删除锁的回收路径，因此不会因 PID 复用或并发回收偷取存活操作的锁。此契约适用于本地文件系统，不承诺网络文件系统锁语义。旧格式 `.lock` 目录/未知对象仍拒绝操作，需人工确认后处理，不自动删除。

模块执行等待直接子进程的 `close` 后返回实际退出码或常规信号退出码，并清理转发监听器。持久挂载模块有意留下的受监督 daemon 由模块自身生命周期管理，主 CLI 不进行无差别进程组清理。

## 独立构建与发布

CLI：`bun run --cwd packages/xpod-cli typecheck`、`test`、`build`，之后在包目录 `bun pm pack`。默认 build 不编译 CSS/API/UI/AFS 或原生引擎；构建输入检查拒绝意外服务依赖。npm tarball 交付 CLI payload、启动器、公开的 `client` 兼容接口、`output` 与 `build-tools` 接口，以及 producer/source 材料、原始依赖通知、LICENSE 与说明；不携带 CSS/API/AFS 运行实现，也不包含工作区路径依赖。清洁目录安装后分别验证 Bun 和 Node；不能用仓库内直接运行替代安装验证。

独立门禁为 `node scripts/check-cli-package.cjs`：复制 CLI 与共享运行包的必要构建输入，以及共用的认证兼容补丁/测试类型声明，使用独立构建 lock，不安装根服务依赖。`packages/xpod-cli/build.bun.lock` 是这个派生构建环境的 lock；变更构建依赖时通过 `--update-lock` 更新，普通验证使用 frozen lock。共用补丁仍由根 scripts 管理，在 bundle 前应用，不为独立包复制第二份长期实现。

共享运行包拆分后的清洁构建先生成 CLI 的公共构建工具，再构建 `xpod-client`，最后构建 CLI 与 AFS。构建工具只有一个源码生产者，不允许靠工作区里残留的 `dist` 打破构建循环。清洁消费者须安装实际 `xpod-client` tarball，并分别检验 Node/Bun 与 CJS/ESM；工作区别名只证明本地链接，不证明 registry 已可获取。发布 CLI 或 AFS 前，其依赖版本的实际 tarball、SRI 和可获取状态须独立验证；新运行包的原始通知、源码材料和 Bun 生成代码 provenance 也须独立绑定，不能借用旧 CLI bundle 的摘要。

CLI 使用独立版本和 `cli-v<version>` release 标识；不得因此改服务版本、占共享 RC、触发服务镜像构建或生产部署。发布仍必须从 staging 的不可变源码构建，完整通知/源码与既有 release 审核要求继续有效，不能用“CLI 没有 native”消除 JS 分发审核。服务发布的 accepted SHA/digest 和安装包验收保持原规则。模块发布各自执行接口、平台/native、通知与真实功能验收，并在正式产物可获取后开放使用；缺模块时返回 unavailable，不借用服务整包冒充拆分完成。

## Tag 与版本边界

CLI、AFS、API、CSS 独立版本与独立发布，分别使用 `cli-v<version>`、`afs-v<version>`、`api-v<version>`、`css-v<version>`。同一模块的各平台产物共用一个 tag，并绑定各自的不可变摘要。整体服务/桌面发行保留既有 `v<version>` 与服务 RC 规则。需要联合交付时可协调一次触发多个模块发布，但仍分别打 tag，不要求模块版本号一致；兼容关系由模块接口版本与经过验收的依赖约束表达。

上述 tag 是独立发行的命名约定，当前尚未接通 Git release tag 的自动创建。`cli-package.yml` 的 PR/手动入口交付构建、消费者证据及 publication-preparation 原件；模块发布走 `module-release.yml`（[`module-publication-v2.md`](module-publication-v2.md)）：从 staging 构建、包检查、安装启动验收、带 npm provenance 发布到 `next`、注册表回读，按需再提升 `latest` 并打模块 tag；不触发服务部署。旧的 `independent-publication.yml` 入口已于 2026-11-29 删除。

开发任务名称不自动等于分发包。Matrix、Fabric 等业务能力先明确 API 路由、共享服务、CSS adapter 与客户端的职责；只有独立安装/更新需求与接口边界成立后，才在同一目录和宿主接口中登记独立能力包。不得把整个服务换一个包名作为业务模块交付。当前开发任务的落实责任见 [拆包交接清单](module-distribution-handoff.md)。

## 本轮迁移范围

### 独立产物的 CI 接线

`cli-package.yml` 保留私有 `file:` 消费者夹具及其测试归档，另以正常最小 workspace、独立 `publication.bun.lock` 和既有 hoisted 配置构建 CLI/client publication-preparation 原件。准备工具检查正常 tar 的精确版本依赖、原 source manifest，以及 CLI 内嵌 client 与独立归档的逐字节身份；准备成功不等于 registry 发布或消费者读回通过。

完整旧服务包的 Node/Bun 兼容矩阵已移至 `legacy-root-compat.yml`，继续作为服务 RC/stable 的必需门禁；独立 CLI/模块检查不能覆盖其失败，证据职责见 [服务发布流程](RELEASE.md#完整旧包兼容门禁)。

模块产物只经 `module-release.yml` 生产：`api-module-product.yml` 与 `css-module-product.yml` 已删除，其 PR `contract` 只是重跑 `tests/bun/*` 生产者测试（CI 的 Bun-only tests 已覆盖），`products` 预览由 `module-release` 的 check 模式取代。`scripts/api-module-producer.py` 只接受 `module-release.yml` 与 `candidate.yml`，`scripts/css-module-producer.py` 只接受手动触发的 `module-release.yml`。

Linux 模块原生构建使用隔离的 Bookworm/GCC12 SDK profile，保留默认 Trixie/Clang19 服务 profile。既有 SDK workflow 在模块 profile 下依次交付 exact SDK digest、runtime 与原生归档材料；模块源码必须与 workflow checkout 一致。归档复制、压缩与中央产品快照均有字节预算和实际文件系统余量检查。新的 profile、工作流或格式检查不能替代实际冷构建、完整 ABI/源码材料和最终 staging SHA 的消费验收。

模块 SDK 将源码准备与编译分开：`sourcePrepare` 独立拥有 clone、补丁和源码规范化的实际进程及原件；后续 configure/compile 继承同一源码树，并以只读挂载保护主源码、组件、已安装工具和 loader/package 元数据。Git 原件的时间窗绑定源码准备阶段，不能归到后续 configure。FetchContent 在构建目录中取得的第三方源码仍须另行证明来源和读写闭包，主源码只读不能替代该证明。

配置与编译由同一个内层进程持有一个内核跟踪观察器，跨阶段保留生成文件的 FD，并记录实际生成、替换及消费者读取的字节。跟踪阶段使用自己的实际 wait 原件格式，不能冒充已退出的进程组；异常由外层 PID1 owner 实际回收。trace、capture、双原始输出及跨目录回执共同计入原件预算，阶段之间只允许收紧剩余额度。接收端从同一私有 SDK 原件能力及完整分片重验这些事实；字节关系通过不代表工具链源码、FetchContent 依赖或完整 SDK 来源已通过。

Bookworm profile 从明确的 backports 索引精确安装同版本 `cmake` 与 `cmake-data`，不整体切换发行套件。生产端的固定 `gpgv` 采集可以保留实际退出码 2 的完整、已结束原件，但它只表示未分类材料；签名资格仍由外层独立执行验证并调用唯一 Debian suite/key/status 策略取得，不把退出码改成 0，也不在 Python 维护第二份信任规则。

发布组从实际 manifest 与共享平台目录校验完整目标集合、组内版本/源码一致性及精确依赖顺序。结构检查不签发发布权限；中央构建阶段观察只核对真实原件的顺序、命令、日志摘要和关闭状态，也不单独授予完整源码资格。共享包注册、完整源码/原生/许可准入和真实 registry 安装消费者仍须分别接通并通过。

旧的产物取件与投影链路（`acquire-independent-product-input.ts`、`project-*-product-input.ts`、`module-installed-consumer.yml`）已随 S6 删除；模块产物的检查、安装与发布统一走 `module-release.yml`（`docs/module-publication-v2.md` §10）。

已执行的第一步是 CLI 核心源码归属、独立 npm 构建与通用按需模块下载/校验入口。默认 test/verify 同样只覆盖 CLI 核心；test:preview/verify:preview 显式保留旧预览兼容门禁。既有 `build:preview`/`build:cli-only` 保存旧客户端+helper 预览的证据链，不是新的默认发行路径；其 `src/main.ts`/`src/entry.ts` 为显式迁移期入口，公共 npm 包只运行 `npm-entry.ts`，切换点是 package.json 的 build/bin。

截至本轮验收，CLI 的安装/执行锁已与服务宿主生命周期接通，CLI/AFS/CSS/API 的独立 producer 已产生实际包并完成对应消费者验收；桌面也已完成独立端口上的真实组合启动。之后各模块改为单包并经 `module-release.yml` 发布：API 已在 npm（`latest`/`next`），AFS `0.1.0-preview.1` 已发到 `next`、首发待维护者批准，CSS 尚未发布（状态以 [`module-publication-v2.md`](module-publication-v2.md) §7、§10.7 为准）。各产物来源分别如下，不能将后续测试提交视为这些产物的重新构建：

| 产物 | 已验产物来源 | 已确认范围与入口 |
| --- | --- | --- |
| CLI / AFS | `dd5e04b4` 实际包 | 正常包消费者与模块验收；构建和专项验收入口分别见 [CLI](../packages/xpod-cli/README.md)、[AFS](../packages/xpod-afs/README.md) |
| CSS | 原 `25f44885` dirty 候选，归档摘要 `4593e11e…` | 独立 producer、正常包消费者及桌面组合中的实际 CSS；材料边界见 [CSS scoped components](testing/css-scoped-components.md) |
| API | clean `25f44885` 构建/消费者链，原归档摘要 `b9c60dfa…` | 独立 producer、实际包与正常消费者；构建材料见 [API bundle materials](testing/api-bundle-materials.md) |
| 桌面 / 随包 CLI | `e6de7863` 实际 `.app`，组合运行使用上述原 CSS/API 归档 | 空 PATH、随包 Bun/正常 CLI、独立端口真实 CSS/API/QLever、HTTP 就绪、窗口/托盘、正常退出及签后封印；入口见 [桌面 runtime 材料与验收](../desktop/RUNTIME-MATERIALS.md) |

桌面组合验收后，安装库存、逐文件摘要/权限、manifest、原归档 provenance、签前/签后及进程证据已封存，再由同一公开 CLI 正常卸载可重建模块，未删除原归档、签名应用或测试数据库。本地单入口记录为 `.test-data/module-isolation-integration-20261014/desktop-split-acceptance.final.safe.json`；该记录保留桌面与原模块各自来源，不声明同一 SHA 的整套重构建。

`e9cb5b5b` 是当前代码/测试基准，不是上述产物的新构建身份。registry 发布与实际 tarball/SRI 读回、完整原生与法律/源码材料资格、真实交互登录后的 Pod 读写及 Chat 等仍未完成；桌面窗口当时显示“正在登录”，不构成这些功能通过的证据。OS 挂载及其他模块功能以各自专项验收为准，不能用下载成功或联合 HTTP 就绪替代。

拆分后的 mounted 验收 driver 要求 `module-source-kit.publicClientMaterials` 显式声明唯一 `runtimeClients` 和 `workspaceSources`。它核对公开客户端的完整文件集合、大小与摘要，并将声明绑定到实际 producer index、源码库存和逐成员验证的源码归档；缺少声明直接拒绝。历史归档继续使用其原提交绑定的 driver，不由新 driver 根据文件存在情况回退。安装回执以 `installedClientPath` 和 `installedClientSHA256` 记录实际客户端入口。


### 独立客户端的 CI 产物

模块挂载 CI 先安装并构建声明依赖，再调用原生材料查询工具；工具的共享运行包不能依赖 runner 预留的构建目录。构建后显式执行 `node --test tests/scripts/service-runtime-boundary.node-test.cjs`，该文件不由默认 Vitest 门禁发现。共享客户端的包测试由主 CI 与挂载 CI 显式执行 `bun test ./packages/xpod-client/tests`；独立 CLI 的隔离脚本在其最小构建树中执行同一包测试，客户端源码变更也必须触发 CLI 包 CI。

产品 artifact 的 inventory schema 2 包含三个实际打包的归档：`client.tgz`、`cli.tgz`、`afs.tgz`。每个归档独立记录大小、SHA-256 和 SHA-512 SRI，并绑定源码 SHA、实际运行及尝试编号。客户端归档核验公开入口、类型、Session/peer 桥接、完整 dist 和原始通知材料，不能用 CLI 内嵌客户端替代其独立发布材料。历史 schema 1 只有 CLI/AFS 两个归档，不提供独立客户端的发布证明。

这些产物属于开发验收证据；本地实际 tarball 消费者与模块安装验收的来源见上表。客户端及依赖模块的实际 registry 归档与 SRI 读回、staging 发布条件仍须分别通过。

### AI runtime 与宿主契约的发布材料

`ai-connections-runtime` 是能力模块的运行包，`extension-host-contracts` 提供无 UI 的宿主类型；旧 `ai-connections` 与 `extension-sdk` 的兼容入口转发到这两个包。共享包发布列表按依赖顺序包含新包，已发布旧版本不可改写，迁移必须正常增版。实际 tarball 消费者须覆盖全部公开 JS、类型和 CSS 入口；现有消费者对外部依赖声明诊断的排除属于其验证边界，不能表述为所有依赖声明均无错误。

两包的 `dist/materials` 保存 canonical 源码、原始许可证、逐文件大小与 SHA-256 库存和构建 provenance。Git 来源按完整源码目录核对 tracked 清单与删除状态；dirty、untracked 或缺失源码的快照不得冒充提交的清洁构建。AI 的三份 CJS 输出分别保存实际 payload、metafile 和生成代码原始通知。新生成 helper 逐项与同版本 pin 的 Bun runtime 或既有已审生成前缀比较，并记录每项权威对象和完整两级绑定；AST 比较保留声明类型、字面量和块结构，仅规范化 export 修饰符与冗余括号。任何不匹配都阻断构建，不能借旧 profile 摘要批准新生成体。

本地构建、tar 库存校验和消费者通过仍不是 registry 发布证明。正式发行须从已审 staging 不可变源码重新构建，按依赖顺序发布，再读回实际 tarball 与 SRI；client/CLI/AFS 的独立模块门禁继续有效。

### AFS Note 契约与命名空间

AFS 的文件元数据和 reader coverage Note 输入类型、枚举与 noteKind 由 models 的轻量公共契约入口提供；该入口发布并读回后才冻结 adapter 依赖版本。Adapter 使用共享 UDFS 命名空间 `https://undefineds.co/ns#` 生成新 RDF；旧的 `https://vocab.undefineds.co/udfs#` 不再作为新写入契约。没有生产调用证据或已有资源清单时，不推测并批量改写用户 Pod。现有资源若含旧谓词，须单独审计后迁移；本次不提供第二套共享建模定义或隐式命名空间回退。
### 服务模块关闭路径前置契约

Gateway 的 API host、API path、web product 和 API WebSocket 路径属于 API 能力；没有 API target 时返回 503，不回落 CSS。正常 CSS HTTP/WebSocket 路径保持既有路由。Supervisor 的停止 Promise 只在真实 child close 后成功，包含已排空的子进程输出；发送 SIGTERM 的回调不代表停止完成。并发停止共用同一 Promise，超时或信号失败明确失败，重启先等待原进程关闭。关闭中的服务不计入 readiness。

这些关闭契约、独立 producer、实际依赖闭包及单一运行计划已分别验证，并完成上表所列实际产物的联合运行；这不等于平台模块已正式发布，仍须保留各模块的来源与功能验收边界。

### 已验证模块的服务宿主入口

`src/runtime/module-host.ts`（公开子路径 `@undefineds.co/xpod/runtime/module-host`）接收安装器已经验证且保持执行锁的 `RuntimeModuleDescription`，用同一个 `RuntimePlan` 注册子进程和设置 Gateway target。部署 edition 不选择 CSS/API 能力，宿主不扫描安装目录、不解析版本、不执行安装，也不加载 CSS/API 初始化实现。API-only 须传入独立 OIDC issuer；重复角色、进程角色不匹配和无效 endpoint 在创建资源前拒绝。

`startModuleRuntime` 等所选 endpoint 可连接后才开放 Gateway。返回的 handle 暴露 plan、supervisor、gateway、closed 与 stop；closed 仅在所有关闭成功后完成。模块实际启动由当前 Bun/Node 执行安装器提供的入口参数。停止同时清理所有 listener 和所拥有的子进程；并发 stop 共用结果，失败可重试，超时不代表资源已关闭。启动失败且清理未完成时抛出 `ModuleRuntimeStartupError`，保留启动与清理错误及 runtime handle，调用方须保留安装锁并重试清理，不能在 finally 无条件释放。

独立 CLI 的正式 core 注册 `start`，通过 `ModuleStore.withAdmittedModules` 校验真实安装入口并在整个宿主生命周期持有所有所选模块锁。`--modules` 只选择 css/api，`--mode` 同时写入两者既有运行模式；API-only 继续要求独立 OIDC issuer。关闭拒绝时保留进程存活句柄和锁，记录失败状态，允许再次发送停止信号重试，不能靠自然退出释放锁。CLI 构建只引入 `canonical-host-sources.json` 声明的宿主源码及其类型源码，并随 producer source 材料保留；不引入 CSS/API 初始化实现。

`POST /service/stop` 返回 `202 {accepted:true}`，仅确认请求被接受。异步关闭失败会记录错误并保留所有权；HTTP 成功不能当作子进程或监听器已关闭的证据。

这条入口、独立 producer 与 CLI 安装锁接线已分别验收，真实组合运行的产物来源见上表；平台模块的 registry 发布与正式发行资格仍单独验证。

## 独立模块 producer 的 CI 调度边界

PR 与 `staging` 上默认只自动运行**便宜的 contract 检查**（target 投影、producer 单测、
owned container identity 回归）。各预览 producer 的调度如下。

- API、CSS：不再有单独的预览工作流，生产者测试随 CI 的 Bun-only tests 运行，产物由 `module-release.yml` 的 check/publish 生产。
- `agentfs-module-mounted-acceptance.yml`：PR/push 自动跑快速 `contract`（含 owned container
  identity 回归）；实际 FUSE/NFS `mounted-module` 手动。

人工运行必须指定**已评审的 staging SHA（及 target）**，并在独立模块发布前完成；
自动 contract 不能替代 producer，服务 RC 的 28 项服务门禁也不覆盖每一次独立模块发布。
候选服务 Trixie SDK 仍随 candidate 自动运行，不受本调度影响。

### 查询引擎替换的本地 archive

`dependency-form` 仅保留实际 staging 依赖需要的本地 resolution，并把原始 archive 字节复制到产物 `vendor/`；不依赖源码工作树中的绝对路径。CSS 携带 query-sparql stub 及 models 0.2.68 的同源依赖修订归档。后者只删除废弃引擎补丁和运行依赖，216 个模型/schema 等文件与固定 npm 原始包逐字节相同；来源、重建与证明见 [models packaging](../vendor/MODELS-PACKAGING.md)。上游能力缺口分别记录为 issue，不在 Xpod 复制共享模型定义。

本轮体积、差分与产物检查的实际结果见 [验收记录](testing/comunica-replacement.md)。预览包检查不授予注册表发布、RC 或桌面验收资格。

旧服务宿主使用 `@undefineds.co/xpod-cli/host` 获取 CLI 共享行为与模块交付库，避免通过完整 `/client` 接口提前加载可选 SDK peer。`/client` 复用同一套实现并保留真实 Session 导出；`/host` 不导出 Session 值。旧 CLI 在自己的入口通过现有 SDK loader 接口绑定宿主直接依赖，认证与原始 Pod HTTP 仍归 xpod-client。正常 producer 分别保留 host CJS/ESM、类型与原始输入/产物摘要；两种 CJS 入口复用逐字节验证的同一份 Bun runtime prefix 材料。实际 npm 布局问题见 [SDK owner issue](issues/legacy-root-sdk-owner.md)。
