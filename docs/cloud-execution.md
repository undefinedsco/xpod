# 云端执行位置（第一阶段：内测）

Cloud 部署可以给指定账号提供一个由部署方托管的执行位置，让没有本机设备的用户也能运行 Pi 会话和定时任务。本阶段只开放给白名单账号，**只计量、只限流，不计费，不上线收费**。

## 1. 它是什么

- 云端执行位置是一台普通的「已安装任务设备」：`CloudExecutionDevice`（`src/api/runs/CloudExecutionDevice.ts`）实现 `InstalledTaskScheduleProvider`，由 Cloud 部署注册进 `InstalledTaskDevices`，设备 id 固定为 `xpod-cloud`。
- 创建、绑定、目录、调度都走现有入口：`taskExecutors` / `bindTaskExecution` / `managedTaskAgent` 与 Task 路由、`TaskService`、`TaskMaterializer`。没有平行代码路径。
- UI、CLI 和调度**不按设备 id 分支**。区分靠共享契约里的声明字段：`DeviceTaskExecutors.hosting: 'cloud' | 'user'`（缺省为 `user`），以及设备级 `unavailable: { code }`（`packages/extension-host-contracts/src/task-execution.ts`）。
- 只支持 `pi:pi`，工作区必须位于用户选中的 Pod 内；`file://` 等主机路径一律拒绝。

## 2. 唯一准入点

所有入口（目录、建任务、绑定、ChatKit 新会话和后续轮次、每次定时触发）都只问 `CloudExecutionAdmission.decide()`（`src/api/runs/CloudExecutionAdmission.ts`）。ChatKit 和 TaskHandler 不另加判断。检查顺序固定，未开通的账号走不到任何主机侧检查：

| 顺序 | 检查 | 失败时的 reason |
|---|---|---|
| 1 | Solid 身份 + 该 WebID 在身份库里关联的 Pod（选中的 Pod 必须属于它；未选时必须只有一个） | `scope-missing` |
| 2 | 账号能力位 `cloudExecution` | `entitlement-required` |
| 3 | 沙箱网络隔离证据（见 §4） | `isolation-failed` |
| 4 | `computeLimitSeconds` 与 `tokenLimitMonthly`（与 token 限额同一准入点） | `quota-exhausted` |
| 5 | 账号在途云端 Run 数 < `MAX_CONCURRENT_CLOUD_RUNS_PER_ACCOUNT`（代码常量 2） | `concurrency-limit` |

查询失败按「不准入」处理（目录显示 `probe-inconclusive`）。不可用的云端设备仍然出现在目录里，只带 reason code；文案由 UI 维护（`packages/shared-ui/src/executor-status.ts`），保持中性，不放价格和升级链接。

### 白名单

`cloudExecution` 是 `AccountEntitlement` 上的声明式能力位，解析顺序与配额一致：本地覆盖 > 远端 entitlement > 未授予。没有环境变量默认值。本地覆盖存在 `identity_usage.cloud_execution`（账号 scope），只能通过管理员鉴权的 CSS 接口写：

```http
PUT /api/quota/accounts/{accountId}
Authorization: Bearer <admin token>
Content-Type: application/json

{ "cloudExecution": true }
```

`false` 显式拒绝，`null` 清除覆盖、回到远端 entitlement。远端 entitlement 的 `capabilities.cloudExecution` 为布尔值时生效。

> 注意：API Server 的 `/v1/quota/*` PUT 目前对任意 Solid 用户放行（`QuotaHandler.requireScope` 里的 "admin check can be added later"），因此本阶段**没有**把 `cloudExecution` 放进那个接口；同理，用户可通过它改写自己的 `computeLimitSeconds`。这是既有问题，需单独修复。

## 3. 会话与调度

- **Pi 会话**：用户在 UI/CLI 明确选了云端后，ChatKit `threads.create` 带 `execution_device_id`。准入通过后沿用现有的 Pod 正文写入和整轮执行路径（不启用 pi-durable），首条输入写进用户自己的 Pod。服务端在线程元数据里记录 `executionDeviceId`（客户端传入的同名字段会被丢弃），之后每一轮都重新准入，撤销能力位后立刻停止。
- **不选设备**：仍然返回原来的拒绝错误（`A new Agent conversation requires an explicitly selected verified execution device` / `请先为该任务绑定已验证的执行器`），不恢复「静默落到云端」。UI 也不默认选中云端。
- **定时任务**：Cloud 的 `acceptsScheduledTask` 接收两类任务：`executionDeviceId === xpod-cloud` 的任务，以及已有的无设备旧任务（只读兼容；新的无设备 AI 任务仍在创建时被拒）。云端任务没有投递通道，由本部署进程内执行：`TaskMaterializer` 的 `hostedExecution` 让设备对每次触发重新准入，准入通过后用该设备 id 认领本次 occurrence，再走与旧任务相同的「原子排队 Run + 租约」路径。准入失败保留 `requires its registered execution device` 错误，没有回退。
- **单写者**：同一会话同时只有一个活跃 Run，靠 Pod 上的条件认领和 `claimRun` CAS 租约保证（`tests/integration/CloudHostedSingleWriter.integration.test.ts`：两个实例同时触发同一 occurrence，只启动一次）。

## 4. 沙箱网络隔离（SEC-3 ①）

Cloud 的 Pi runtime 使用 `sandboxNetwork: 'gateway-only'`（`src/api/runs/PiAgentRuntimeDriver.ts`）：

- 每个 Run 一个独立的沙箱进程（bubblewrap，macOS 开发环境为 Seatbelt）和一个新建的临时目录，Run 结束后删除；工作区是 `copy` 投影的临时副本。
- 网络隔离：bubblewrap `--unshare-net`（新网络命名空间只有 `lo`）；Seatbelt `deny network*`。沙箱内连不上内网地址、云元数据端点、数据库和 Redis。
- 唯一出口：本 Run 自己的 Unix socket 桥（`src/api/runs/SandboxGatewayBridge.ts`），只把 `chat/completions`、`responses`、`messages`、`embeddings`、`models` 这些推理路径转发到配置的那一个网关；Pod、设备、管理路由一律 403。网关自身的 socket 不再挂进这种沙箱。
- 隔离必须先被证明：bubblewrap 用同一套参数构造器跑 `cat /proc/net/dev`，只能看到 `lo`；Seatbelt 必须连不上宿主机的回环监听。拿不到证据时，云端设备在目录里显示 `isolation-failed`，driver 也拒绝启动 Run，**不会降级为主机网络**。
- 资源上限（`GATEWAY_ONLY_SANDBOX_LIMITS`）：CPU 30 分钟、数据段内存 2 GiB（仅 Linux）、单文件 512 MiB、墙钟 60 分钟（到时 SIGKILL）。由沙箱内 `/bin/sh` 设置 rlimit 后 `exec` 进入 worker，内核拒绝某个上限时启动直接失败。
- 多租户：沙箱只挂载本 Run 的工作区、只读的程序代码和桥 socket；`/tmp`、`/home` 是私有 tmpfs，`--unshare-pid` 加新的 `/proc`，看不到其他 Run 的进程和环境变量；worker 环境变量走 `buildSandboxedWorkerEnv` 白名单。

## 5. 用量

`CloudComputeMeter`（`src/api/runs/CloudComputeMeter.ts`）包在 Cloud 的 runtime 外层：每个在 Cloud 算力上执行的 Agent Run 结束时（含失败和取消），把实际耗时向上取整到秒，调用 `UsageRepository.incrementComputeUsage` 累计到账号和 Pod 两级 `identity_usage.compute_seconds`，并维护在途计数供准入的并发上限使用。只计量，不计费。

## 6. 迁移期口径与边界

- **会话正文位置不同**：云端会话的正文在用户 Pod 里（UI 写明「会话内容保存在你的 Pod 中」）；本机设备的 Pi 会话正文仍在设备本地，由设备投影到 Pod。两者在同一个任务列表里并存，用户可见的区别只来自 `hosting` 声明。
- **保留期和删除**：跟随 Pod 数据，本阶段不另定。
- **本阶段不包括**：计费与收费；SEC-3 ④（`PodSolidFsSyncer` 缺 `If-Match`，留到第二阶段）；跨实例的全局并发上限（当前按实例计数）；按 Run 的磁盘总量配额（当前只有单文件上限）；`gateway-only` 沙箱内 SuperAgent 的 `xpod` CLI（网络隔离后 CLI 无法直连网关，云端设备不提供 SuperAgent 控制面）；云端设备的事件触发任务（`/api/tasks/events` 不接收）。

## 7. RC 验证

本地 macOS 只能实测 Seatbelt 路径（见测试）。bubblewrap 的隔离、rlimit 与证据探针**必须在 RC 的真实 Linux 镜像上验证**：

1. 进入 RC 的 Xpod 容器，确认 `bwrap --unshare-user --unshare-net --ro-bind /usr /usr --proc /proc /bin/cat /proc/net/dev` 成功且只列出 `lo`；若容器禁用了 user namespace，这一步会失败，此时云端设备必须显示 `isolation-failed`（同样是需要确认的结果）。
2. 用管理员 token `PUT /api/quota/accounts/{测试账号}` `{"cloudExecution": true}`，确认 `GET /api/tasks/execution` 返回 `hosting: "cloud"` 且带 `piWorkspace`；未开通账号返回 `unavailable.code = "entitlement-required"`。
3. 用测试账号选「云端」发起一个 Pi 会话，让 Agent 在 bash 里执行：`curl -m 3 http://169.254.169.254/`、`curl -m 3 http://<数据库/Redis 内网地址>`、`curl -m 3 http://127.0.0.1:<API 端口>/`，三者都必须失败；同一会话的模型回复正常（说明桥可用）。
4. 在沙箱内执行 `sh -c 'ulimit -t; ulimit -d; ulimit -f'`，确认分别为 1800、2097152（KiB）、1048576（512 字节块，bash 非 POSIX 模式下会显示为 524288）；写一个超过 512 MiB 的文件应失败；确认 Bun/Node worker 在 2 GiB 数据段限制下能正常完成一轮对话。
5. 创建一个 `--interval-seconds 60` 的云端定时任务，等两次触发，确认每次只有一个 Run；对 RC 的两个实例同时触发同一任务（若 RC 是多副本）确认只有一个 Run。
6. 查询 `GET /v1/usage/accounts/{测试账号}` 与对应 Pod，确认 `computeSeconds` 增长。
7. 撤销能力位（`{"cloudExecution": null}` 或 `false`）后：已有会话的下一轮返回 `execution_device_unavailable`，定时任务的下一次触发失败且不产生 Run。
