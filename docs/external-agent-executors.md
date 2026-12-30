# 外部 Agent 执行器规格（AGY、Claude Code、Codex）

状态：Draft，供讨论。日期：2026-11-24。

本规格是 X 线：通过 ACP 把 Google Antigravity CLI（AGY）、Claude Code 和 Codex 作为 Task/Run 的**外部 Agent 执行器**接入。它依赖[模型执行与持久执行规格](pi-native-provider-integration.md)（下称“主规格”）的三项合同：

- 执行合同：主规格 §3.2 的 `RunExecutionBackend` 与合同操作表；
- 两层持久分工：主规格 §3.3，外部 Agent 由 Inngest 投递，执行内的会话与续跑归官方客户端；
- 本机会话位置与跨设备继续：主规格 §6。

外部 Agent 执行器是主规格 §0 接入原则的第 3 层。在厂商允许的范围内，通过 ACP 接入原生 API 未覆盖的 Agent 能力。AGY、Claude Code 和后续执行器都按同一 ACP 路径注册。

外部 Agent 按执行器分别验证、分别激活，作为可选组件按需下载。某个执行器未通过时只有它保持 blocked，不影响另一个执行器，也不影响主规格的 M、D 线。

## 1 依据与适用边界

- AGY 依据 2026-11-24 核对的官方 [Antigravity CLI ACP 文档](https://antigravity.google/docs/cli/acp/)：`agy acp --help` 用于核对已安装版本是否支持 ACP；登录由 `agy` 交互完成或 `agy acp --login` 发起；认证、设置和工具由 CLI 自己拥有。
- Claude 首版审核 [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp)，它以 ACP 接入 Claude Agent SDK。认证和计费分别依据 Anthropic 的[法律与合规说明](https://code.claude.com/docs/en/legal-and-compliance)和[套餐计费说明](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)，以实际适配器和认证模式验收。
- 本规格中的 **ACP 指 Agent Client Protocol**（[回合与取消](https://agentclientprotocol.com/protocol/v1/prompt-turn)、[会话恢复](https://agentclientprotocol.com/protocol/v1/session-setup)），不是仓库其他位置所说的 Solid Access Control Policy。两者不得混用命名、配置或权限判断。

## 2 现状与目标

**初版基线**：初版审查时，`AcpRunner` 和 `AcpAgentRuntime` 只经测试中的 `AcpRunExecutionBackend` 使用，正式容器使用 `PiAgentRuntimeDriver`。原测试路径每回合新建会话，直接允许权限请求。接入条件是把权限交给 Xpod 审批，通过真实回合结束事件确认完成，并按 §10 分别验收 AGY 与 Claude。

**目标**：

1. Task/Run 通过主规格 §3.2 的同一合同选择 pi、AGY 或 Claude 执行器；选择执行器不等于选择模型，不进入 `/v1/models` 或模型连接池。
2. AGY 用官方原生 `agy acp`，Claude 用经过审查的 ACP 适配器，两者共享 stdio JSON-RPC、审批、取消和会话恢复实现。认证、设置、工具和计费归相应厂商的运行时。
3. 已安装、已认证、能力可用、用户已配置和真实回合已验证分别记录；安装或登录成功不能自动宣称工具、取消、恢复均通过。

## 3 执行器合同

### 3.1 通用 ACP 执行器与 AGY

加固现有 `AcpRunner` 和 `AcpAgentRuntime`，经生产适配接入 `RunExecutionBackend`。版本和功能按 `initialize` 协商结果启用。AGY 注册 `agy acp`，Claude 注册经过审查的 ACP 适配器，共用传输和会话适配。

AGY 是独立执行器，不是合成模型：

- 激活前用 `agy acp --help` 核对已安装版本是否提供 ACP；不支持时报告“需要更新 AGY”，不伪装成可用。
- 登录由官方 CLI 负责：用户在终端交互运行 `agy`，或按文档运行 `agy acp --login`。
- 不把 Google token 复制到 Pod 或 pi；Xpod 只在现有 schema 允许的元数据中记录执行器身份、版本和用户选择。现有 schema 不能表达必要字段或 URI 布局时，先记录 schema 缺口，不自行发明字段、资源类型或 URI。
- 不读取 AGY 的 SQLite、缓存或全局认证文件，不实现 token 代理，不从浏览器或其他 CLI 导入登录态。

### 3.2 Claude Code

Claude 执行器与“Anthropic API 模型由 pi 执行”是两条不同路径。

- 首版复用通用 ACP 执行器，审核并锁定 `claude-agent-acp` 的版本与启动方式。会话恢复、工具审批、取消均通过协商后的 ACP 接口验收。
- **Claude 运行时使用用户自己安装的 `claude` CLI**（2026-11-28 用户决定），Xpod 不随包分发 Claude Code 可执行文件。适配器按需下载并锁定版本与摘要；用户 CLI 无法由 Xpod 预先锁定摘要，因此在激活时解析出绝对路径，用 `claude --version` 记录实际版本，不在支持范围内时报告“需要更新 Claude Code”。每次启动前复核同一路径与版本，变化后重新探测，不静默沿用旧结果。
- 分别验证适配器实际支持的认证模式、官方使用条件和计费。用户订阅登录运行 Agent SDK 时的计费说明，须结合这条 ACP 路径的官方接入条件及真实回合验证后，才能标记订阅模式可用。
- Claude 运行时负责用户登录态。Xpod 通过 ACP 管理交互和任务状态，登录 token 留在 Claude 运行时。
- **登录失效时任务暂停，不直接失败**（2026-12-22 用户决定）。设备在同一执行目录启动官方 `claude auth login`，把官方登录链接写成一条高风险审批（动作 `urn:xpod:acp:sign-in:claude`）。用户在 Claude 官网登录，再把一次性验证码交回；设备把验证码写给发起这次登录的同一个进程，成功后在原会话继续同一次执行。
  - 验证码由 LinX 用该次登录的临时公钥加密后写入审批答复，私钥只在设备内存中，登录结束即销毁。登录凭据不离开设备，验证码明文不进日志、聊天和 Pod。此加密不防能替换公钥的恶意 Pod 服务器。
  - 一次登录最多等 10 分钟、尝试 5 次，每个回合最多发起一次。拒绝、超时或设备重启后按 `sign-in-required` 结束。
  - 原生目录按工作区与执行器隔离，会话、设置和 hooks 不互通。登录按用户、设备、执行器与账号共用（2026-12-22 用户决定）：使用同一账号的目录只登录一次，多个任务同时需要同一账号时只发一张审批。
  - **一个用户可以有多个账号**（2026-12-22 用户决定）。审批条目的工作区可带 `account`，它只是用户起的名字，没有名字的工作区用默认账号。每个名字有独立的登录目录，登录请求会写明要登录哪个账号。Xpod 不核对名字与实际登录的官方账号是否对应。账号由用户逐个目录指定，额度用完时不自动换账号。
  - 共用登录依靠 `CLAUDE_SECURESTORAGE_CONFIG_DIR`，它决定 Claude 的钥匙串条目、凭据文件和刷新锁的位置。macOS 沙箱内没有可用的登录钥匙串，登录因此存为该私有目录下的凭据文件。该变量在 Claude Code 2.1.308 中核实，官方文档尚未收录；换用新版本时须重新核实，失效的表现是每个目录又各自要求登录。
  - 任一批准目录中的任务都能读写这份登录，因此只在同一用户内共用。旧版按目录保存的登录不迁移，升级后重新登录一次。
- 设备不运行本机 Xpod 服务时，由 `xpod worker` 接任务并启动同一执行器，见[模块分发规范](module-distribution.md#不运行本机服务只接任务xpod-worker)。
- **按任务自动准备工作副本**（2026-12-29 用户同意的设计，已实现，见[Worker 工作区与权限](worker-workspace-and-permissions.md)）：任务引用仓库资源和基线（`Task.repository`、`Task.baseRef`）而不写本机路径，设备主人用 `xpod worker repo add` 登记来源目录、允许的 harness 和设备上限。worker 为每个任务建一份独立副本（固定提交，不共享对象，不用 git worktree），以副本为工作目录启动执行器，结束后把改动存成来源仓库里的新分支 `xpod/<任务名>`，再按规则回收。这一层对所有执行器相同，不按执行器名分支：副本目录只来自 worker 自己登记的副本，不来自任务里的任何路径；执行器照常经审核的启动路径、审批桥和系统沙箱运行，判断 Pod 授权时的对象改为仓库 IRI，设备上限取自仓库登记。同一仓库的不同任务各用各的副本，工作区锁按副本分别计。准备命令只来自本机登记，在系统沙箱里运行（见[模块分发规范](module-distribution.md#不运行本机服务只接任务xpod-worker)）。Pi 走自己的运行时，不经这条路径。
- 实施时先核对已有原生会话和用户授权；普通已授权登录不重复索取确认，只有缺少必要用户操作、需要接受新协议或扩大权限时才按相应动作要求处理。

### 3.2.1 DeepSeek Harness（dsh）

DeepSeek Harness 经审批的 ACP 执行器作为后续执行器接入同一条 ACP 路径，模型由本机 Xpod 的模型配置提供，因此没有独立登录命令。

- 审核条目为 `id: "dsh"`、`version`、`node` 与 `entry`；`node` 和 `entry` 各自记录绝对路径 `executable` 和 `sha256`。条目是封闭形状，出现未知字段会被拒绝。
- 启动方式固定为 `<node> <entry> --profile acp`，版本探测为 `<node> <entry> --version`，预期版本行为 `0.2.1-rc.2`。`entry` 必须位于 `<...>/node_modules/@deepseek-ai/dsh/lib/bin.js`，且 `node` 与 `entry` 不得解析到同一文件。
- 环境只增加 `DSH_HOME=<原生目录>/.dsh`，不设 `loginArgs`，并拒绝会话 MCP 配置。`agent-login` 对 dsh 只说明它使用本机 Xpod 的模型，不需要单独登录。
- 已审批并做摘要校验的只有 `node` 与 `entry` 两个文件。`entry` 所属的 `node_modules` 目录以只读方式挂载供依赖读取，**其中依赖文件没有摘要覆盖**。
- 探测成功只说明 ACP 握手通过；`authenticated` 恒为 `unknown`，`verified` 恒为 `false`。

### 3.2.2 Codex（ChatGPT 订阅）

Codex 通过 [codex-acp](https://github.com/agentclientprotocol/codex-acp) 接入，由它启动官方 Codex CLI。登录、模型访问和计费都归官方 CLI。

- 审核条目为 `id: "codex"`、`version`、`node`、`entry`、`cli`，后三项各自记录绝对路径 `executable` 和 `sha256`，另可选 `model` 与 `startCheck`。出现未知字段会被拒绝。`entry` 必须是 `<...>/node_modules/@agentclientprotocol/codex-acp/dist/index.js`，三个文件不得解析到同一处。
- 启动固定为 `<node> <entry>`，版本探测为 `<node> <entry> --version`。`CODEX_PATH` 指向已审核的 CLI，适配器不会改用自带或 `PATH` 中的版本。
- 每个工作区有私有的 `CODEX_HOME=<原生目录>/.codex`。每次启动前，Xpod 重写其中的 `config.toml`，并删除之前的任务可能留下的指令、规则、技能和 hooks，只保留会话记录。工作区始终标为不受信任，仓库自带的 `.codex` 不生效。
- `auth.json` 是指向私有登录目录的链接，同一账号的工作区共用一次登录。Xpod 不读取、复制或导入用户自己的 `~/.codex/auth.json`。
- Codex 自带的沙箱不能嵌套在 Xpod 的沙箱里，所以命令都以提权方式发起。写文件和运行命令仍按 Codex 的规则请求审批，进入现有的 Xpod 审批；外层沙箱始终生效。
- **登录**：使用官方 `codex login --device-auth`。收件箱显示登录链接和验证码，所有者在 OpenAI 页面输入验证码后批准，不需要把任何内容传回设备。验证码只在这次登录中有效，过期后 Xpod 发出新的一条。ChatGPT 账号须先在安全设置中[允许设备码登录](https://learn.chatgpt.com/docs/auth)。
- 登录后以 `codex login status` 确认，只接受 ChatGPT 登录；API Key 登录会被拒绝。
- 拒绝会话 MCP 配置。

验证状态：适配器 2.16.1 已在 macOS 的真实沙箱内用模拟模型服务走通回合与审批。真实的 ChatGPT 登录和回合、多个工作区同时刷新登录、Linux 都还没有验证。

### 3.3 认证、计费与准入

外部 Agent 的认证和计费归官方客户端；Xpod 不成为 token 代理，不改写父级 Codex provider，也不改变 `dsh-worker` 路由。

| 路径 | 认证/计费权威 | 允许的 Xpod 行为 | 禁止与停止条件 |
| --- | --- | --- | --- |
| AGY 原生 ACP | `agy` 官方客户端 | 启动官方进程、协商能力、按用户授权发起官方登录、桥接会话与权限 | 复制 token、读 SQLite、代收密码、无 ACP 时静默 fallback |
| Claude ACP | Claude 运行时及用户账号 | 启动受审查的适配器、协商能力、桥接会话与权限、验证各认证模式；按用户授权启动官方登录，并把一次性验证码交给该登录进程 | 导入、复制或中介 token、代收密码、以 SDK 存在推断订阅包含、无依据扩大权限 |
| Codex ACP | 官方 Codex CLI 及用户的 ChatGPT 账号 | 启动受审查的适配器、协商能力、桥接会话与权限；按用户授权启动官方设备码登录，并向所有者显示链接与验证码 | 使用 Codex 的 client id 自行登录、读取或导入 `~/.codex/auth.json`、在账号之间自动切换以绕过额度 |
| API Key 模式 | 用户提供的 API Key 合同 | 作为独立能力明确标注和验证 | 伪装成订阅成功；与原生登录态混用 |

技术协商成功不等于订阅允许：ACP 只是 Agent 客户端协议，不改变官方授权、计费或套餐范围。无法证明合法模式时停止启用并报告未验证，不用其他账号、执行器或 API Key 透明替代。外部 Agent 也不得反向把 Xpod `/v1` 当作自身认证/订阅的替代通道。

### 3.4 进程、权限与隔离

- 运行时进程使用显式环境变量 allowlist，不继承宿主完整环境；只加入官方客户端完成原生认证所必需且有记录理由的变量。
- 网络出口由执行设备的宿主机统一管理。Claude、AGY 和后续 ACP 执行器共用进程监督器，沿用执行设备的网络路由，并原样继承宿主机传给 Xpod 服务进程的 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY` 及其小写形式。设备所有者可以在审批条目里为 AGY、Claude 或 Codex 登记 `proxy`，它只替换该执行器的代理变量。两种方式都不改写原生客户端的供应商地址。
- **工作区隔离分三层，由最外层兜底**。ACP 文件接口只能限制经协议发起的读写；官方 CLI 自己启动的 shell、hooks 和 MCP 子进程是普通操作系统进程，可以绕过 ACP 直接访问宿主文件。因此：
  1. **操作系统沙箱（强制边界）**：`AgentProcessSupervisor` 在沙箱中启动 ACP 进程及原生运行时，限制对整个进程树生效。macOS 使用 Seatbelt（`sandbox-exec` 配置），Linux 使用 Landlock 或 bubblewrap 命名空间，容器使用挂载边界。开放任务工作区、临时目录以及该执行器对当前用户和工作区所需的原生会话持久写入位置。程序和认证所需资源按已验证的最小权限开放。
  2. **官方 CLI 的权限与沙箱设置**：启用 CLI 自带的权限规则和沙箱选项，关闭工作区之外的 hooks 与 MCP 自动加载。这一层收窄行为，但不作为隔离依据。
  3. **ACP 协商的文件能力**：根目录限制在工作区。
- 所在平台无法提供第 1 层时，该执行器不能标为 verified，只能在用户明确知情同意后以“无隔离”状态运行，界面持续显示该状态；不得以第 2、3 层代替第 1 层宣称已隔离。
- 权限取官方客户端原生策略与 Xpod 策略的交集；默认不 bypass、不 auto-approve、不因“无人值守”自动放行。权限请求进入现有审批并表现为 `waiting_input`，批准前不执行工具，拒绝或超时不重放工具。
- **设备上限加 Pod 授权（不默认放行）**。机主可以在设备审批文件（`native-acp-review.json`，与 agy/claude/codex/dsh 执行器审批同一来源）的某个已批准工作区条目上加可选的 `routine` 声明。**`routine` 只是这台设备的上限，自己不再放行任何操作。** 范围内的请求只有同时满足以下全部条件，才由 [`RoutineWorkspaceApprovals`](../src/api/runs/RoutineWorkspaceApprovals.ts) 直接回复 `allow_once`，任一条不满足都原样进入审批；判断只看操作，所有 ACP harness 相同：
  1. 程序硬边界：联网、安装依赖、`git` 写操作、工作区外读写永远询问。
  2. 设备上限：该工作区声明了 `routine` 且覆盖该操作；没有声明时全部走审批。
  3. Pod 授权：所有者自己的 Pod 里有覆盖该操作的 `grantResource`（见下）。没有 Pod 授权时，声明了 `routine` 也询问，不保留回退。
  4. 任务限制：`ownedPaths`、只读角色在外层先行拒绝，只会收窄。
  5. 执行器进程由 `AgentProcessSupervisor` 在 OS 沙箱中启动，且启动前的运行时探测已证实边界（`isolation: os-sandbox`、`verifiedBy: runtime-probe`，探测执行、工作区可写、沙箱外金丝雀文件不可读不可写）。`AcpAgentRuntime` 据此给权限请求打上 `outerSandbox` 标记；不经监督器启动或证据不全时不打标记，也不放行。

  Pod 授权（[`WorkerPodGrants`](../src/api/runs/WorkerPodGrants.ts)）：经 drizzle-solid 以所有者自己的上下文读取 `settings/autonomy/grants/`，匹配规则如下。
  - `effect` 为 `allow`、未撤销（`revokedAt` 为空）、`decisionBy` 是该 Pod 所有者、`decisionRole` 为 `human`；存在匹配的未撤销 `deny`（不论谁决定）一律不放行。
  - `action`：`odrl:read`（对应 `workspaceRead`、`readCommand`）、`odrl:modify`（`workspaceWrite`）、`udfs:testAction`（`testCommand`）；一行命令含多类操作时每类都要有授权。`superagentControl` 不属于这三类，仍只由设备上限决定（保持原行为）。
  - `target`：任务引用的仓库 IRI；任务还没有仓库引用时用工作区 IRI。只做精确匹配，不做前缀或容器包含。
  - `riskCeiling`：读风险为 `low`，编辑与测试为 `medium`；上限低于操作风险或取值不识别时不匹配，缺省视为无上限。
  - 决策模型不参与这三类操作。
  - 时效：读取结果最多缓存 60 秒（按所有者、Pod、设备隔离，并发共用一次读取），撤销最迟 60 秒内恢复询问；读取失败、超时（10 秒）或无法解析按没有授权处理，不沿用过期缓存。
  - 审计：每次自动放行记录规则、授权 IRI 和工具调用 id，不记录参数和本机路径。

  声明格式（封闭结构，未知字段、类型错误、程序不认识的命令都会使整份审批文件解析失败）：

  ```json
  {
    "uri": "<已批准的工作区 URI>",
    "directory": "<已批准的本机目录>",
    "executor": "dsh",
    "routine": {
      "workspaceWrite": true,
      "workspaceRead": true,
      "readCommands": ["ls", "cat", "head", "tail", "wc", "grep", "rg", "sed", "find", "cd", "pwd", "echo", "git"],
      "testCommands": ["vitest run", "tsc --noEmit"],
      "superagentControl": true
    }
  }
  ```

  - `workspaceWrite`：写入或新建工作区内的文件。目标解析后必须仍在工作区内，不能经符号链接或硬链接指向外部，不能进入 `.git`、`node_modules`。
  - `workspaceRead`：读取工作区，以及执行器自己的临时目录（原生会话目录下的 `tmp/`，用于读回被截断的工具输出）。
  - `readCommands`：从程序内置的只读命令集合（`ROUTINE_WORKSPACE_OPERATIONS.readCommands` 与 `versionCommands`）中选用；机主只能收窄，不能加入集合外的命令。一行命令里的每条命令都必须被选中。
  - `testCommands`：从程序内置的测试命令中选用，目前是 `vitest run` 和 `tsc --noEmit`，且只认工作区自身 `node_modules/.bin` 下的程序。
  - `superagentControl`：`xpod superagent …`、`xpod task dispatch`、`xpod report submit`，带 `--url`、`--pod-url`、`--workspace`、`--repository` 时不算。
  - 修改后的声明在服务下次加载审批文件后生效；运行中途改动不会扩大放行范围，期间按“未声明”处理。

  程序侧的硬性边界不受声明影响，始终进入审批：联网、安装依赖、`git` 写操作（commit/push/fetch/checkout 等）、工作区外读写、经链接逃逸、未知工具或命令，以及命令行里的变量展开、命令替换、文件重定向、通配符、环境变量前缀。命令行只接受引号、管道、`&&`/`||`/`;` 以及 `2>&1`、`>/dev/null`。`cd` 只接受一个不以 `-` 开头、确实存在的工作区目录，同一行只能用 `&&`/`|` 连接，且 `cd` 本身不在管道中，保证算出的工作目录与 shell 实际所在目录一致。递归读取时跟随链接的选项（grep `-R`、rg `-L`/`--follow`、find `-L`/`-H`/`-follow`、ls `-L`、递归 diff）按命令声明拒绝。
  - ACP 权限请求可能只带 `toolCallId`（如 dsh）。`AcpAgentRuntime` 按协议把同一回合先前 `tool_call`/`tool_call_update` 公布的状态合并进请求，再交给审批桥判断。
  - 自动放行逐条写入服务日志（logger `RoutineWorkspaceApprovals`，记录规则名与 `toolCallId`），工具调用本身仍保存在执行器会话历史中。工作区代码（如测试）可以在 OS 沙箱内任意执行，所以“测试命令”这一类的安全边界就是第 1 层沙箱。
  - 仍需人工审批的请求，Pod 审批记录只使用固定文案：外层沙箱已证实时注明“Xpod's outer OS sandbox remains in effect (外层沙箱仍然有效)”；执行器申请扩大自身沙箱（如 dsh 的 `sandbox_permissions`）时说明“执行器自带沙箱在此不可用”，不展示 `danger-full-access` 之类的模式名。工具参数、输出和本机路径不写入 Pod。
  - 审批文件与数据目录的存放位置（例如不要放在仓库内）不属于本节范围。
- 审批绑定具体回合、请求和动作。客户端仍在线时，将审批结果回复给原请求；进程已退出且客户端无法恢复待审批请求时，旧审批到期，后续由客户端发出新请求。ACP 回合以 `session/prompt` 的最终结果或明确的失败、取消结束；空闲超时按中断处理。
- 固定可执行文件身份与版本：按绝对路径/受控查找结果和版本记录，argv 以数组传递，不经过 shell 插值；命令、参数和环境来自程序侧声明，不来自 Pod 任意脚本。
- stdout 只承载协议/结构化输出；stderr 有界采集并脱敏后用于诊断，不无限缓冲、直接回显或写入用户可见错误。处理输出背压，慢消费者不能导致无界内存增长。
- 能力探测失败时，Xpod 把脱敏、截断（约 600 字符）的 stderr 摘要写入服务日志（用户目录折叠为 `~`，令牌样式串移除），状态接口仍只给 `probe-inconclusive` 等原因码；摘要不写入 Pod。
- **数据目录不要放在代码仓库里**：数据目录放在带 `node_modules` 的仓库（包括本仓库约定的 `.test-data/`、`local/`）内时，执行器的模块解析会命中仓库的 `node_modules`，DSH 探测可能报 `Cannot find package '@deepseek-ai/dsh-acp'`；移到仓库外即恢复。请把数据目录设在仓库之外。
- 未知或未协商的能力返回可辨识的“不支持”状态，不猜测执行。
- 取消和超时收敛整个子进程组，关闭标准流并等待回收；重启、异常退出和取消后不留下僵尸进程或孤儿工具进程。
- 执行器身份或用户作用域变化后，拒收旧执行尝试迟到的结果。
- AGY 和 Claude Code 各自写自己的原生会话。Xpod 本机只保存用户、设备、工作区、执行尝试与原生 session ID 的绑定，并通过协商后的 ACP 能力打开同一会话。执行器注册时记录其原生存储所需的最小范围。启动配置须让该会话在重启后可读写，同时隔离其他工作区和用户的会话。无法满足时，相应隔离模式保持未验证。
- 任务中途不透明切换执行器：不重放已完成的工具副作用，不把配额耗尽自动转成另一账号/另一执行器的透明继续。需要换执行器时创建新的显式 run，并按主规格 §6 选择交接内容。

外部 Agent 的本地进程能力受部署网络和工作区边界约束，不因“本机 CLI”自动获得 Cloud 权限。

## 4 界面、状态与额度

模型用途和执行器由用户分别选择。任务界面单独展示执行器选择（pi/AGY/Claude）；安装 Claude/AGY 不能使模型列表多出名为 `claude`/`linx` 的假模型，也不能创建重复的服务商入口或池连接。任务保存执行器引用，本机保存会话绑定；旧会话 ID 和待审批请求仍归原执行器。

每个执行器显示真实状态和未知原因：

| 状态 | 含义 |
| --- | --- |
| installed | 找到官方可执行文件并记录版本；不代表已登录 |
| authenticated | 官方客户端以文档化方式确认的登录状态；不能靠猜文件推断 |
| available | 版本与能力协商通过，可发起该执行器 |
| configured | 用户为任务选择了该执行器及其工作区/权限 |
| verified | 真实完成一次文本回合，并在受控验收中通过工具、审批和取消/恢复 |

选定外部 Agent 后，可以在该会话内展示它实际声明可选的模型和思考级别；这些是 Agent 的会话选项，不因此成为 Xpod `/v1` 可调用模型或共享连接池成员。

额度与用量只取官方 CLI/API 的文档化输出；未知、失败、过期不显示为 0，不从进程输出猜一个数字。可观测性记录执行器身份、固定版本、协商能力、会话/任务作用域和取消/回收结果，不记录登录 token、验证码、原始 stderr 或用户文件内容。官方登录链接只出现在登录审批中，推送和邮件不带链接。

执行器失败不自动切到另一执行器，也不把配额耗尽转成另一账号。

## 5 分发

首版检测用户已有的 AGY CLI 和 Claude Code CLI。用户自行安装和登录厂商 CLI。未安装或版本过低时，Xpod 显示原因和官方安装或升级入口。ACP 适配器（如 `claude-agent-acp`）作为 Xpod 可选组件，按[模块发布与安装合同](module-publication-v2.md)锁定版本与摘要，由 API 和桌面按需下载。登录沿用各运行时自己的流程。二进制再分发须有明确许可与分发设计。

AI Connections 是订阅、API Key 与 CLI 的统一入口：已安装的厂商 CLI 在其中作为一类连接展示安装、版本、登录与可用状态，经 ACP 访问；它与 API Key 连接并存，由用户选择连接决定执行时走哪条路，不出现假模型，也不形成第二套连接目录。

## 6 实施阶段与文件所有权

| 阶段 | 主要文件范围 | 交付和退出条件 |
| --- | --- | --- |
| E1 执行器合同 | `RunExecutionBackend`、容器装配、现有 ACP 实现和审批桥接 | 命令来源、进程取消、回合终态和权限回复通过受控测试，覆盖审批与进程退出 |
| E2 AGY 原生 ACP | 加固 `AcpRunner`、`AcpAgentRuntime`，注册 `agy acp` | 版本探测、能力协商、文本、工具、审批、取消和恢复通过 |
| E3 Claude ACP | 在通用 ACP 执行器注册受审查的 Claude 适配器及测试 | 复用 ACP 传输、审批和取消，验证原生会话恢复及实际认证和计费模式 |
| E4 选择与状态投影 | `AgentRuntimeRegistry` 的目录投影、UI host slots、状态/额度展示和文档 | 模型与执行器分离、五态显示、未知额度、任务绑定和无假模型通过；不新增服务商入口 |

E2 与 E3 分别达到可激活状态即可分别启用。

| 路径 | 所有权职责 |
| --- | --- |
| [AgentRuntimeRegistry](../src/api/runs/AgentRuntimeRegistry.ts) | 单一执行器注册/发现及其 UI 目录投影，独立于 `/v1/models`；注册 AGY/Claude 描述，不建第二张品牌目录。Claude ACP 注册仅在审查过的适配器和真实合同下启用 |
| `src/api/chatkit/runtime/AcpRunner.ts`、`AcpAgentRuntime.ts` | 复用 stdio 传输及回合处理，补齐协商、权限和生命周期；生产适配以 `tests/helpers/AcpRunExecutionBackend.ts` 为现状参考，补上取消和续跑语义 |
| [AgentProcessSupervisor](../src/api/runs/AgentProcessSupervisor.ts) | 以操作系统沙箱（macOS Seatbelt、Linux Landlock/bubblewrap、容器挂载）启动整个进程树；固定可执行文件与版本，管理参数、环境、工作区和原生会话写入范围，限制输出并回收子进程组 |
| [AgentPermissionBridge](../src/api/runs/AgentPermissionBridge.ts) | 官方权限请求与 Xpod 审批的交集、`waiting_input`、拒绝/超时、禁止 tool replay |
| `packages/tasks/src/`、`ui/src/extensions/` 中的任务宿主适配 | 模型用途与执行器分离的共享视图/host 适配；实施前按已有 slots 确定具体文件，不在 API 包内放 UI |
| [执行器注册](../tests/api/runs/AgentRuntimeRegistry.test.ts)、[AGY 能力](../tests/api/runs/AgyAcpCapability.test.ts)、[Claude 能力](../tests/api/runs/ClaudeAcpCapability.test.ts)、[进程监督](../tests/api/runs/AgentProcessSupervisor.test.ts)、[设备执行与权限](../tests/integration/InstalledAcpDevice.integration.test.ts) | 统一合同、AGY 协商、Claude 认证/计费边界、进程清理、权限交集和未知状态；夹具放 `.test-data/pi-agent-spec/`，不放真实 token 或用户文件 |

外部 Agent 的真实模式验收由父级执行或复核，不能由 worker 自报代替。

## 7 验收矩阵

编号沿用原合并规格，与主规格不重复。

| 编号 | 场景 | 通过条件 |
| --- | --- | --- |
| V17 | AGY ACP 协商 | 记录 `agy` 路径与版本；`agy acp --help` 结果和实际协商能力一致；未知/未协商能力明确拒绝；无 ACP 的版本报告需更新，不静默改用其他模式 |
| V18 | AGY 真实回合 | 在获授权的真实模式下完成文本与工具请求，审批进入 `waiting_input` 且不自动批准，取消能结束回合，恢复后会话仍属于同一用户/工作区/任务 |
| V19 | ACP 能力缺失 | AGY 版本或 Claude 适配器不支持所需 ACP 能力时给出对应原因，保留会话归属，执行器按缺失能力显示状态 |
| V20 | Claude ACP 真实回合 | 经受审查的 ACP 适配器完成真实文本、工具、审批、取消和会话恢复，分别记录已验证的认证与计费模式 |
| V21 | 会话完整性与切换 | 更换执行器不破坏已有会话；session id 不互换；中途切换不重放已完成工具副作用，只允许新的显式 run |
| V22 | 隔离与权限 | 在同一沙箱配置下，每个执行器能保存并在进程重启后恢复自己的原生会话。分别由 ACP 文件接口、shell、hook、MCP 子进程验证无法读写用户主目录中未授权的路径、其他工作区及他人会话。环境 allowlist 和原生/Xpod 权限交集生效。用受控代理与 `NO_PROXY` 验证沙箱进程遵循宿主机提供的出口规则。平台不支持沙箱时执行器不显示 verified |
| V23 | 进程与诊断清理 | 取消、超时、异常退出、重启后无僵尸/孤儿进程或悬挂管道；stderr 有界、脱敏，不泄漏 token、用户文件或原始供应商正文 |
| V24 | 无模型旁路 | Agent 不出现在 `/v1/models`，不创建合成模型/连接；Agent 输出不经假 API 包装成模型或订阅通道 |
| V26 | 未验证状态 | 缺凭据、未登录、版本不支持或真实模式未授权时，状态显示 unverified/blocked 及原因；不显示 verified、可用、零额度或已支持 |
| V27 | 选择与状态 UI | 模型用途和执行器分开选择；五态分别显示；无重复服务商入口，无因安装 Agent 而出现的假模型 |

外部 Agent 使用 fake ACP/CLI 进程验证协议和生命周期，但 fake 通过不能替代真实 AGY/Claude 模式的证据。真实验收提供官方 CLI/ACP 的实际版本、认证模式、真实文本+工具回合、审批、取消/恢复和进程清理证据，并记录进程启动到协商完成、权限等待和回收耗时。未持有授权账号、未完成合法登录或真实模式未获授权时，只报告受控测试或 unverified。

## 8 兼容与回退

外部 Agent 的启用/停用是独立开关，不与主规格的迁移捆绑。停用 AGY/Claude 只移除执行器选择并保留已有任务/会话记录；不删除用户官方客户端的登录态，不重建 Key，不把会话转交其他执行器。回退时终止本任务启动的子进程并确认无遗留。

## 9 启用前必须解决的条件

1. **执行器合同**：统一 driver、进程监督、操作系统沙箱、权限交集、会话绑定和取消回收先通过受控测试；没有这些基础不得直接接真实 CLI。
2. **AGY 官方 ACP 可用性**：确认目标安装版本提供 `agy acp` 且官方原生登录路径可用；不支持时先报告更新，不引入 SQLite 抓取、token 代理或静默替代。
3. **Claude ACP 的认证与计费**：锁定并验证适配器与运行时，在同一 ACP 路径上逐一核对计划启用的认证模式。订阅、API Key 或受支持的云供应商模式分别记录。
4. **法律与用户授权**：先核对已有授权和官方会话，不重复确认已经授权的常规动作；新协议、权限扩张及必须由用户完成的登录步骤按各自动作要求处理，并只在授权范围内验收。

## 10 完成标准

按执行器分别判定，不以“已声明支持”或只完成文档替代：

| 执行器 | 完成条件 |
| --- | --- |
| 公共部分 | V21–V24、V26、V27 通过 |
| AGY | 公共部分 + V17–V19：官方 `agy acp` 在获授权真实模式下完成文本、工具、审批、取消和恢复 |
| Claude | 公共部分 + V19、V20：经统一 ACP 执行器完成真实回合并验证实际启用的认证与计费模式 |

共同条件：未验证状态诚实显示原因；环境 allowlist、工作区隔离、权限交集、审批、无重放、无僵尸进程、stderr 有界脱敏和过期身份拒绝均有测试或真实证据；由父级复核真实验收证据，本规格本身不执行安装、登录、生产切换或发布。

## 11 运行期间的模型访问与控制

模型访问适用于使用用户 Xpod 模型的执行器。自带厂商登录的执行器（如 AGY、Claude）不走模型转发；它们担任 SuperAgent 时，仍使用下文的控制转发。

这里有两种凭证，有效期不同：

- **设备授权**：用户把设备配对给自己的 Pod 时建立，长期有效，直到用户撤销。它只保存在设备上的 Xpod 中。
- **调用凭证**（`xpod_inv_v1.`）：Xpod 凭设备授权签发，默认 10 分钟，最长 15 分钟。有效期短，泄漏后的影响也小；但一次编码任务可能运行几小时，所以不能在启动时发一张用到底。

因此 Xpod 为每次运行在本机 `127.0.0.1` 上开转发地址。Agent 把请求发到这里；Xpod 每次都重新检查设备授权，取得当前有效的调用凭证，再转发给 Gateway。凭证到期会自动更换，Agent 不需要处理。两个地址使用同一套转发实现（`RunRelay.ts`），但令牌和允许的请求各自独立：

| 转发地址 | 谁有 | 允许的请求 |
| --- | --- | --- |
| 模型 | 使用 Xpod 模型的每次运行 | 模型列表、对话 |
| 控制 | 仅 SuperAgent | `xpod` 命令需要的四种请求：带目录范围的只读 SPARQL、SuperAgent 控制、修改任务索引、提交审查报告 |

其他请求一律拒绝（404），不会签发凭证。控制地址不能直接读取 Pod 文件，也不能调用模型。

- **Agent 能看到**：转发地址、模型名，以及只对本次运行的转发地址有效的随机令牌。
- **Agent 看不到**：设备授权、服务商 Key 和任何调用凭证。
- **普通 Worker**：没有控制地址、控制令牌文件和 `xpod` 命令。

### 令牌放在哪里

同一用户的其他进程可以读到运行中进程的环境变量，所以令牌只写进权限为 0600 的文件，环境变量里只有路径和地址。

- **模型令牌**：写入 DSH 自己的凭据文件 `$DSH_HOME/.credentials.yaml`，`cordis.patch.yml` 只按名称引用它。两个文件每次运行都重新生成；写入时先建新文件再改名，不会顺着 Agent 留下的符号链接写到别处。
- **控制令牌**：写入设备私有存储中的一次性目录，Agent 的沙箱只能读、不能写。环境变量 `XPOD_AGENT_CREDENTIAL_FILE` 给出路径，`xpod` 命令从中读取。文件不可用时命令直接报错，不会改用本机用户的登录。变量名不含 token 或 key，因为 DSH 启动子命令时会去掉名称像凭据的变量。

0600 只能挡住其他用户。同一用户的未受限进程仍能读取这些文件，但令牌在运行结束后即失效。

### 撤销、故障与结束

- **撤销设备授权**：下一次请求被拒绝（403，`grant_unavailable`）；已经开始返回的那次回答不会因此中断。
- **暂时无法检查授权或连接 Gateway**：返回 503 或 502（`gateway_unavailable`），可以重试。
- **运行结束或取消**：转发地址立即关闭，令牌随之失效，未完成的请求中止，控制令牌文件被删除。

### 代理

执行器默认沿用宿主机的代理设置。使用转发地址的运行会在宿主机原有的 `NO_PROXY` / `no_proxy` 后追加 `127.0.0.1,localhost`，避免把本机请求和令牌发给代理；其他运行的代理变量保持原样。

审批条目可以带可选的 `proxy`，AGY、Claude 和 Codex 都支持，例如 `"proxy": "http://127.0.0.1:7897"`。填写后，这个执行器的每次启动（任务、登录、能力探测、历史读取和启动检查）都改用该地址，宿主机的代理变量和 `NO_PROXY` 不再传入，只有 `127.0.0.1` 与 `localhost` 直连。地址须是 `http://` 或 `https://`，不能带用户名、密码或路径。它对该执行器的所有目录和账号生效。
