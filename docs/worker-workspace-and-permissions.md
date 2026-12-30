# Worker 工作区与权限的统一管理

> 状态：**设计已获用户同意（2026-12-29）。第 4 节“工作区”已在 `xpod worker` 实现（见下方现状）；其余部分按第 7 节的步骤推进。**
> 范围：所有执行 Xpod 任务的 harness，不只 Claude。
> 本文取代 [`autonomy-approval-and-decision-model.md`](autonomy-approval-and-decision-model.md) §2.4 第 1 条（保留本机 `routine` 直通）。实现合入前，运行时仍按旧规则执行。

## 1. 目标

- 用户派任务时只说做什么、在哪个仓库。副本、依赖和回收由 Xpod 负责。
- 权限只有一套规则，对所有 harness 相同，能在 LinX 查看和撤销，换设备仍有效。
- 设备主人始终能给自己的电脑设上限，拿到 Pod 写权限的人不能越过它。

## 2. 现状

| 能力 | 现状 | 位置 |
|---|---|---|
| 权限判断 | AGY、Claude、Codex、DSH 共用一个权限桥，规则按操作判断，不看 harness | `createReviewedAcpInstallation.ts`、`RoutineWorkspaceApprovals.ts` |
| 免问范围 | 写在本机 `native-acp-review.json` 的 `routine` | `ApprovedNativeAcpReview.ts` |
| Pod 授权 | 模型和 LinX 页面已有，Xpod 执行时不读取 | `grantResource` |
| 自动建副本 | **`xpod worker` 已实现**：任务带 `--repository` 和 `--base` 时，worker 按本机登记建独立副本、以副本为目录运行任意已审核 harness、把改动存成来源仓库的新分支 `xpod/<任务名>`、再回收。经审核的启动路径仍拒绝 `worktree`；`GitWorktreeService` 不用于此 | `ManagedWorkCopies.ts`、`RepositoryWork.ts`、`AgentWorker.ts`、`WorkCopyBranchWriter.ts` |
| 仓库登记 | **已实现**：`xpod worker repo add/remove/list` 在本机登记来源目录、允许的 harness、设备上限（`--routine`）、可选准备命令、副本数和磁盘上限，并在 Pod 建立或复用 `repositoryResource` | `AgentWorkerRepositoryCommand.ts`、`WorkCopyRepositoryRegistry.ts`、`WorkCopyPodStore.ts` |
| 派任务 | **已实现**：`xpod task dispatch --repository <IRI> --base <分支或提交>` 写入 Task 的 `repository`、`baseRef`；`Task.workspace` 必填，仓库任务把它设为仓库 IRI，设备不从任务里读任何本机路径 | `packages/xpod-cli/src/commands/task.ts` |
| 准备命令 | **已实现**：只来自本机登记，程序按路径、摘要和版本固定，在系统沙箱里运行（只写副本和该仓库专属缓存，环境变量走短名单，仅此一次启动联网，有超时和进程树回收）；没有沙箱就不运行 | `SandboxedPrepareExecutor.ts` |
| 副本检查 | **已实现**：对副本的 git 检查读取本机另建的可信 git 目录，并在系统沙箱里运行（断网、副本只读）；没有沙箱时退回只用可信 git 目录并提示 | `SandboxedGitRunner.ts`、`WorkCopyGit.ts` |
| 副本状态回写 | **已实现**：每个副本的状态写入 `workCopyResource`（不含本机路径），写失败不影响本机状态，之后补发 | `WorkCopyPodStore.ts` |
| `xpod worker allow` | 只能登记 Claude 和 Codex；审批文件本身支持四种；行为不变，仍可与仓库登记并存 | `AgentWorkerCommand.ts` |
| Pi | 走自己的运行时，不经过上述权限桥 | `PiAgentRuntimeDriver.ts` |

所以主要工作是补齐共用层，不为每个 harness 各写一套。

## 3. 权限

### 3.1 取交集

一个操作要免问执行，必须同时满足：

1. **程序硬边界**：联网、安装依赖、git 写操作、副本以外的读写永远不免问。沿用现有规则。
2. **设备上限**：本机文件声明这台设备最多放到什么程度。
3. **Pod 授权**：存在未撤销、覆盖该仓库和该操作的 `grantResource`。
4. **任务限制**：`ownedPaths`、只读角色等只能收窄。
5. **系统沙箱**：本次启动已由运行时探测证实。

任一项不满足，就走现有审批。拒绝、读不到或无法判断，都不能当成允许。

### 3.2 Pod 授权的写法

复用 `grantResource`，不建新表：

- `target`：仓库的资源 IRI；
- `action`：`read`、`edit`、`test` 三个操作类，IRI 词表先在 `@undefineds.co/models` 定义；
- `effect`、`riskCeiling`、`revokedAt`：沿用现有含义。

只有所有者能写入和撤销。Worker 和 SuperAgent 都没有 `settings/` 的写权限，这一点保持不变。

这三类操作由程序确定判断，不经过决策模型，也不进入反悔窗口。其他操作仍按 Grant 加自动审批的流程处理。

### 3.3 撤销与断网

- 任务开始时读取授权，运行中最多缓存 60 秒。撤销后，新操作最迟 60 秒内恢复询问。
- 读不到 Pod 时不沿用过期缓存，恢复询问。已经在执行的单个操作不强行中断。
- 每次自动放行都记录规则、授权 IRI 和工具调用 id。

### 3.4 `routine` 的去向

`routine` 改为设备上限，不再单独放行。已有声明按同样范围迁移为上限，并提示用户在 LinX 确认一次对应的 Pod 授权；确认前全部询问。不保留“没有 Pod 授权就用本机声明”的回退。

## 4. 工作区

### 4.1 任务怎么写

任务引用一个仓库资源，附带基线（分支或提交）。不写本机路径。仓库、基线和本次副本的字段先在 models 定义；资源 id 不表达这些含义。

### 4.2 设备怎么准备

设备主人对每个仓库登记一次：本机来源目录、允许的 harness、权限上限、准备命令、副本数量和磁盘上限。此后每个任务自动执行：

1. 从来源目录建独立副本，检出固定的提交 SHA。
2. 在沙箱里运行登记过的准备命令，例如 `bun install --frozen-lockfile`。命令只来自本机登记，不来自任务或 Pod。
3. 启动 harness。
4. 结束后保存改动和测试结果，再按规则回收。

**改动存成来源仓库里的新分支 `xpod/<任务名>`**（2026-12-29 用户决定）。只新增分支：不切换、不改动用户的工作区、index 和已有分支，不推送到远端。同名分支已存在时另取名字，不覆盖。没有改动就不建分支。

**用独立副本，不用 git worktree。** worktree 的 `.git` 指向原仓库，沙箱只开放副本目录时读不到；放开原仓库又会让任务能改到它。也不能用硬链接共享对象。支持写时复制的文件系统可用它节省空间。

### 4.3 回收

- 改动已保存的副本在任务结束 7 天后删除，超出数量或磁盘上限时先删最早的。
- **改动没有保存成功的副本不自动删除**，并提示用户。
- 只删除 Xpod 创建并登记过的目录，删除前核对登记和真实路径。
- **副本一旦交给任务或准备命令，它的 `.git` 就不可信。** 沙箱外检查副本时，不读取其中的配置、hooks、忽略规则或 index，否则任务能借 git 过滤器在沙箱外执行命令。
- 空间不足时任务保持等待并写明原因，不中途失败。

## 5. 各 harness 的接入

| harness | 权限 | 工作区 | 多个订阅账号 |
|---|---|---|---|
| Claude | 共用权限桥 | 共用 | 支持 |
| Codex | 共用权限桥 | 共用 | 支持 |
| AGY | 共用权限桥 | 共用；`worker allow` 待补 | 不支持，尚未声明共享登录 |
| DSH | 共用权限桥 | 共用；`worker allow` 待补 | 不适用，使用 Pod 里的模型连接 |
| Pi | 在工具执行前接入同一判断 | 共用 | 不适用，使用 Pod 里的模型连接 |

每个 harness 只声明自己的差异：怎么启动、怎么登录、是否支持多账号。新增 harness 不得新增权限分支。CodeBuddy 等未经审核的 harness 不在本期。

## 6. 一个 harness 多个订阅

**已有**：Claude 和 Codex 可以给账号起名，每个名字的登录目录互相独立，例如 `--account 公司`。

**限制**：账号绑定在目录上，同一目录、同一 harness 只能有一个；额度用完不会自动换。

**改为**：

- 账号按“设备 + harness”登记一次，与目录脱钩。仓库可设默认账号，任务可指定账号。
- 不同副本可以同时使用不同账号。
- 同一会话固定使用同一个账号，续接时不更换。
- 额度用完时任务暂停，由用户选择等待或换账号。**不自动轮换**，以免绕过供应商的额度限制。
- Pod 只保存账号名字，登录凭据留在设备。

## 7. 实施顺序

| 步骤 | 内容 | 验收 |
|---|---|---|
| 1 | models：仓库、基线、副本、账号名字段和三个操作词 | 发布并通过往返读写测试 |
| 2 | 工作区准备与回收 | 同一仓库两个任务并行，互不影响；未保存的改动不会被删 |
| 3 | 权限取交集，`routine` 改为上限 | 五项条件逐一缺失时都会询问；撤销 60 秒内生效 |
| 4 | `worker allow` 覆盖四种 ACP harness，Pi 接入同一判断 | 同一组用例在每个 harness 上结果相同 |
| 5 | 账号与目录脱钩 | 同一仓库用两个账号并行；续接不换账号 |
| 6 | LinX：仓库、授权、账号的查看与撤销 | 真机走通登记、派活、撤销 |

第 2、3 步可以并行，都依赖第 1 步。每一步都要用真实 harness 验收，模拟通过不算。

## 8. 待核实

- Pi 的工具执行前接入点能否覆盖它的全部写入路径。
- AGY 官方登录能否按账号隔离目录。
- 两个真实订阅同时运行；目前没有找到这项的验收记录。
- 准备命令需要联网，沙箱内能否只对它放开网络。**已核实（macOS Seatbelt）**：沙箱的网络开关按次启动设置（`AgentProcessPolicy.isolateNetwork`），准备命令那一次放开、其余启动（harness 以外的 git 检查）断网，测试用同一程序在两种设置下分别连接本机端口证实。放开是整体的，不能只开放部分主机，也不过滤域名；联网时沿用宿主机的代理环境变量。Linux（bubblewrap）路径没有在本机核实。
- 保存改动用来源仓库里的新分支，不推送。任务 `amend` 或 `reset` 丢弃、只剩 reflog 的提交不存进分支，只在结果里写明个数，副本保留到保留期满，名额或磁盘不够时最后才回收。带有 stash、HEAD 之外有分支指向的提交、子模块引用的副本不保存、不回收，待所有者处理。
