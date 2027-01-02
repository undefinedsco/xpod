# Worker 工作区与权限的统一管理

> 状态：**设计已获用户同意（2026-12-29）。第 4 节“工作区”已在 `xpod worker` 实现（见下方现状）；其余部分按第 7 节的步骤推进。**
> 范围：所有执行 Xpod 任务的 harness，不只 Claude。
> 本文取代 [`autonomy-approval-and-decision-model.md`](autonomy-approval-and-decision-model.md) §2.4 第 1 条（保留本机 `routine` 直通）。实现合入前，运行时仍按旧规则执行。

## 1. 目标

- 用户派任务时只说做什么、在哪个仓库。副本、依赖和回收由 Xpod 负责。
- 权限只有一套规则，对所有 harness 相同。副本里自动做，出了副本才问；助理代做的每个决定都能在 LinX 查看，并按类收回。
- 设备主人始终能给自己的电脑设上限，拿到 Pod 写权限的人不能越过它。

## 2. 现状

| 能力 | 现状 | 位置 |
|---|---|---|
| 权限判断 | AGY、Claude、Codex、DSH 共用一个权限桥，规则按操作判断，不看 harness | `createReviewedAcpInstallation.ts`、`RoutineWorkspaceApprovals.ts` |
| 免问范围 | 写在本机 `native-acp-review.json` 的 `routine` | `ApprovedNativeAcpReview.ts` |
| 停下来问 | **`xpod worker` 已实现**：用户同意、不同意，或由助理定（第 3.2 节） | `ApprovalJudge.ts`、`DelegatedApproval.ts` |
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

> 2026-12-30 用户决定：仓库任务不再使用 Pod 逐项授权（原 3.1–3.4）。用户平时让 AI 自动干活，逐项批准只增加负担，不增加保护。

### 3.1 副本里自动做

Xpod 为任务建的副本里，读写、运行命令、测试和本地提交都不问。两件事就是用户的同意：在这台电脑登记仓库，以及 harness 运行在已探测证实的系统沙箱里。沙箱没有证实时，每一步仍然询问。

规则在共用权限桥里（`withWorkCopyAutonomy`），不看 harness。harness 要做副本以外的事（联网、安装依赖、推送、读写副本以外的路径、程序不认识的工具）时，它的请求照常发出，也就是 worker 停下来问。

用 `xpod worker allow` 直接登记的目录不是副本，仍按“设备上限 + Pod 授权”判断（`withRoutineWorkspaceApprovals`）。

### 3.2 停下来问的时候谁来定

同一条 Approval 上有三种结果：用户同意、用户不同意、交给助理（LinX，名字由用户取）定。

| 助理的把握 | 做法 |
|---|---|
| 高 | 10 秒后按它的意见办 |
| 中 | 10 分钟后按它的意见办；用户正在看这条时，客户端把时间提前到 1 分钟后 |
| 低 | 一直等用户 |

- **用户永远优先。** 每次先读用户自己的决定。助理写决定时带条件，别人已经定了就不写。
- **判断在执行设备上做**（`ApprovalJudge.ts`、`DelegatedApproval.ts`），所以手机和网页都关着也能继续。设备只认自己作出的助理决定；Pod 里写着助理名字但不是本设备作出的决定不算数。
- **worker 写的内容只当材料，不当指令。** 判断用单独的模型调用，不在干活的会话里进行。
- 删除、发布、花钱、动账号这几类难以撤回，同意时把握自动降一档；不同意不降。没有固定的禁止清单。这条固定降档已决定改为由判例决定，见 [`decision-material-and-precedents.md`](decision-material-and-precedents.md) §5。
- 判断用助理自己的模型（Pod 里 `agents/__secretary__/` 的 `model`），经 Pod 的 Gateway 调用，设备上不用配置。连不上时换用户的其他模型；全都不行就停下来写明原因，并自己重试。每条新请求都先试助理自己的模型。
- 登录账号的请求不经过助理，只能本人办。

### 3.3 与客户端的约定

不新增模型字段：

| Approval 字段 | 含义 |
|---|---|
| `assignedTo` | 用户的 WebID；改成助理的 IRI 表示“让它定” |
| `leaseOwner` = `linx:auto-judge`、`leaseExpiresAt` | 助理作决定的时刻。客户端只能提前，推后不生效 |
| `context` | JSON。`assistantDecision` 是 `AssistantDecisionState`（问题、原因、意见、把握、阶段），原有文字在 `text` |
| `decisionBy`、`decisionRole` = `secretary`、`onBehalfOf`、`reason` | 助理作的决定 |

每次决定另写一条 `auditResource`（`inbox.approval.auto_approved` 或 `auto_rejected`）。

**收回一类**：写一条 `grantResource`，`effect` 为 `deny`，`action` 为 `urn:xpod:decision-kind:<类别>`，`target` 为助理 IRI。类别清单是 `DECISION_KINDS`。倒数开始时和作决定前各读一次；读不到就不替用户决定。

写进 Pod 的问题和原因由判断模型用平常话概括，不含命令原文和本机路径。命令、改动等细节会发给用户自己选的模型，判断结束后从设备删除。2026-12-31 已决定改为去掉密钥后存进 Pod 作为判例，实现前仍按本段执行，见 [`decision-material-and-precedents.md`](decision-material-and-precedents.md)。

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
| 3 | 副本内自动做；停下来问时由用户或助理定 | 四种 harness 结果相同；用户优先；收回一类后立即改为询问 |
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
