# SuperAgent 交接后的跨执行端通信

## 用户场景

我把规格放进 Pod，主脑 A 派出两个 Worker。Worker 开始工作后，我把主脑切到 B。B 在另一台设备上从同一个 Pod 找回原 Worker。B 和它委派的复核 subagent 都能向正在运行的 Worker 提问，并收到原回合的回复。Worker 继续原任务。B 收齐两份结果后，回到同一份规格完成复核。

SuperAgent 和受委派 subagent 使用同一套发现和通信接口。复核 subagent 只获得发现指定 Worker、向其提问和读取相关回复的权限。主脑的派工、取消与最终复核权限仍由 B 持有。

## 已有能力和本轮缺口

| 能力 | 当前基础 | 本轮要接通的行为 |
| --- | --- | --- |
| 找到在跑的 Worker | 派工会创建独立 Task 和 Run，并记录父任务与上下文引用。主脑可以按父任务列出 Worker，再按精确 ID 读取状态与结果。 [SuperAgentHost](../src/api/runs/SuperAgentHost.ts) | B 从 Pod 恢复父任务和规格，用原 Task ID、Run ID 定位其活跃执行绑定。 |
| 在运行中沟通 | 设备通过已接受的任务 Run 和执行尝试定位本地收件箱。Worker 工具在原回合中读信、答复，收件箱记录排队、已读和回复。 [PiDurableHarnessHost](../src/api/runs/PiDurableHarnessHost.ts) · [Worker 侧工具](../src/api/runs/LocalPiWorkerMessageTools.ts) | 把跨执行端的寻址与授权接到这一入口，让 B 和复核 subagent 可以收回原 Worker 的回执。 |
| 通知与复核 | Worker 完成会先保存 Evidence，再唤醒指定 Agent。派工工具默认记录发起者的 Agent ID，当前反向唤醒固定走 `pi:pi`。现有串联测试覆盖同一主脑下的派工与复核。 [SuperAgentTools](../src/api/runs/SuperAgentTools.ts) · [SuperAgentHost](../src/api/runs/SuperAgentHost.ts) · [现有串联测试](../tests/api/runs/SuperAgentEndToEndWiring.test.ts) | 运行中回复与完成通知按逻辑 Agent ID 加当前主脑代次寻址，不再按 runner 固定走 `pi:pi`，交接后送达 B。B 可从共享记录读回两份证据并完成一次复核。 |
| 主脑交接 | 客户端协调器已有线程级租约和 fencing token，可参考其做法。 [ClientReconcilerCoordinator](../src/api/reconciler/ClientReconcilerCoordinator.ts) | 使主脑归属在两个实例间可见，并在派工、取消、发送主脑消息、提交复核等写入点校验当前归属。 |

T3 Code 提供两个可直接借鉴的设计：把切换建模为显式状态变更，以及把命令接单回执与异步效果分开展示。这里用同样的区分来表达「B 已接管」「Worker 已收到」「Worker 已回复」。Pod 承载 Xpod 的工作区与共享任务状态，主脑和 Worker 各由自己的执行端运行。 [T3 Code 架构](https://github.com/pingdotgg/t3code/blob/0667e88b047a546ec605a3e7b997292d546b8821/docs/internals/01_architecture.md) · [T3 Code ProviderSwitchService](https://github.com/pingdotgg/t3code/blob/0667e88b047a546ec605a3e7b997292d546b8821/apps/server/src/orchestration-v2/ProviderSwitchService.ts)

## 术语

- **主脑代次**：主脑归属的单调递增代次。每次交接加一，写入点用它拒绝旧主脑的新动作。`xpod superagent claim/handoff/status` 输出里的 `current.generation` 就是它。
- **执行代次**：Worker 本机 Harness 的执行 generation。运行中收信按它定位原回合的接收点，与主脑代次无关；两者在代码里都叫 generation，读字段时按所属对象区分。
- **正文摘要**：消息正文的摘要。Pod 中的控制记录只保存它和必要引用，正文本身只在执行端。

## 正例配置

- 同一 WebID、Pod、父任务、父线程和固定版本的规格。Pod 可以部署在 mini 或云端，任务引用和控制接口一致。LinX 可用于观察，验收过程中可关闭。
- A 和 B 使用同一逻辑 Agent ID `superagent`，分别从两个独立执行端启动。Worker 1 在 A 的执行端之外运行，复核 subagent 与 Worker 2 分别在不同执行端运行。A 和 Worker 可独立启停。这里的“执行端”指独立进程及其设备配对；首轮验收中这些进程可以在同一台机器上运行，跨物理机器另列场景。
- 规格要求 Worker 1 生成 `implementation.txt`，Worker 2 生成 `verification.txt`。两者在各自授权的路径写入验收工作区，开始后分别到达可接收消息的工作边界。测试用显式信号控制完成时机。这是功能验收场景；“模块边界与自举”一节的自举验收是另一个场景，用真实开发任务作为 Worker 工作。

## 从派工到复核

1. **A 派工。** A 读取 Pod 中的规格，创建两笔后台 Worker Task/Run。测试记录每笔 Task ID、Run ID、执行尝试 ID 和执行端实例。等两笔原 Run 都进入运行状态，再开始交接。
2. **B 接手。** A 交出父任务的主脑写权限，B 获取新的主脑代次并从同一个 Pod 读回父任务、规格和两笔运行中的 Worker。A 此时可退出自己的主脑进程。两笔 Worker 继续各自的执行尝试和输出路径。
3. **跨端发信。** B 向 Worker 1 问「实现产物会写到哪个文件？」。复核 subagent 用 B 授予的父任务范围从 Pod 查到 Worker 2，再问「验证产物会写到哪个文件？」。两位发送方都用 Task ID 和 Run ID 寻址。Xpod 校验父任务与访问权限，再按目标 Run 的当前执行绑定递送。发送方可看到接单回执，Worker 读到消息后才标记为已收到。
4. **原 Worker 回答。** 两个 Worker 在各自的原 Run 内，分别回复对应路径并关联原消息 ID。B 和复核 subagent 各自收到对应答复。复核 subagent 把答复的引用回报给 B，B 在两笔 Run 仍未结束时可从同一父任务读回两份回复。
5. **Worker 完成，B 复核。** 收到回复后，测试允许两笔原 Run 继续收尾。两份产物写入 Pod，各自产生一份完成证据。B 收到完成信号后按原 Run ID 读回结果，对照规格生成一份最终复核。

## 可观察验收

| 检查点 | 通过条件 |
| --- | --- |
| 交接生效 | A 和 B 的执行端实例不同。B 的主脑代次高于 A，写权限归 B。关闭 A 自己的主脑进程后仍能完成步骤 3–5。 |
| 旧主脑被拒 | 交接后 A 以旧主脑代次提交的派工、取消、发信和复核都被拒绝，且不产生待执行记录；交接前已接纳的 A 动作按原动作 ID 完成，各只有一份结果。 |
| 复核权限边界 | 复核 subagent 只能发现被授权的 Worker、向其发信并读取相关回复；它发起的派工、取消和最终复核都被拒绝。主脑再次交接后，它对该 Worker 的授权失效，新的发信被拒绝。 |
| 跨端发现 | B 发现两笔原 Run，复核 subagent 用受委派范围查到 Worker 2。发送方只以任务和回合标识寻址，路由器自行查找执行端。 |
| 实时双向通信 | 有两条发送记录和两条可关联的 Worker 回复。两条回复都早于各自 Run 结束，且发送、接收、回复三个状态各自可读。 |
| Worker 连续运行 | 交接前后两组 Task ID、Run ID、执行尝试 ID 和执行端实例相同。父任务下 Worker 一共两笔，状态历史中无取消、重排队或重启。 |
| 证据与复核 | B 在同一父任务下读到两份 Worker Evidence 和 Pod 中两份产物，最终只有一份 B 提交的复核记录。 |

[功能验收测试](../tests/integration/LiveSuperAgentHandoff.integration.test.ts) 与 [HTTP 编排测试](../tests/api/runs/SuperAgentHttpOrchestration.test.ts) 已覆盖上述正例及三类安全反例：交接后 A 以旧主脑代次提交新派工/取消/发信/复核被拒（409）；复核 subagent 发现未授权 Worker（403）或发起派工/取消/最终复核被拒（401/403）；主脑再次交接后复核授权立即失效（403）。

消息控制记录至少包含消息 ID、目标 Run、发送方及投递状态。正文走授权执行通道，由目标执行端接收并存入本机运行状态，沿用现有本地优先约定。共享工作成果和复核仍通过 Pod 读写。消息投递以稳定消息 ID 去重，完成证据沿用 Run ID。

首轮采用 A 主动在操作边界交接，覆盖在线执行端、运行中问答和原回合完工。主脑崩溃后的抢占、离线消息对账、切换不同逻辑 Agent ID 以及迁移 Worker 执行端另列场景。

## 模块边界与自举

本场景属于整套 Agent 工作能力。Pod 工作区保存可交接的共享状态，Worker 执行负责固定环境内的连续性，SuperAgent 编排负责可移动的主脑归属，跨端协作负责稳定寻址、回执及回复。会话提供观察和操作入口，审批与复核沿原任务关联。非目标：外层持久化存储（Pod + device.sqlite）只负责粗粒度的任务、主脑控制、收件箱和交接状态，任何情况下都不改写每个 Harness 内部的细粒度工具循环与压缩（compaction）崩溃恢复语义。

- Worker 绑定已验证的设备、工作区和执行尝试。未提交改动及本机 Harness 会话仍由原执行端持有。将来切换 Harness 时，必须单独证明它能接续所需状态。
- SuperAgent 交接在持久化的操作边界发生。A 停止受理新动作并记录已完成的动作，B 接手后从 Pod 恢复同一个任务。交接记录必须带当时的主脑代次。迟到的写操作要在接纳动作的事务中核对该代次。
- Xpod 已有精确条件更新，资源变更用强 ETag 提交，遇到并发冲突才重新读取并重新判定。现有客户端租约的读取与写入分开，不能作为这条主脑交接路径的原子归属证据。 [ConditionalResourceDocument](../src/api/runs/ConditionalResourceDocument.ts) · [ClientReconcilerCoordinator](../src/api/reconciler/ClientReconcilerCoordinator.ts)
- 共享关系沿用 models 的资源标识。消息传递优先评估现有 Delivery 的 `steer` 和 `delegated_response`，确认其关系能表达精确 Run、回复关联和投递状态。出现共享关系缺口时在 models 补齐，运行尝试绑定和本机消息正文由执行端存储负责。
- 自举验收（与“正例配置”中的功能验收是两个场景）用实现本模块的一项实际 DeepSeek 开发任务作为 Worker 工作。通过用户的 Xpod Gateway 启动，记录同一个已认证任务、Run、执行尝试、设备和 worktree。A 派工后，在 Worker 仍运行时交接到独立实例 B，关闭 A 自己的进程。B 通过模块入口向原 Worker 提问并收到答复，随后检查该 Worker 在同一 worktree 提交的工作产物和复核证据。直接启动的外部 DeepSeek 开发辅助进程仅能证明 Gateway 通路，自举凭证必须由模块的派工、交接和收信入口共同产生。自举验收目前没有自动化命令，下文的测试命令只覆盖功能验收。

### 主脑动作的接纳边界

主脑归属和动作接纳使用同一个独立的 Pod 控制记录。该记录用现有 `Delivery` 的 `runtime_intent` 表达，关联同一个父任务和父线程。旧 Task 仅保存自己的字段，无法覆盖该记录。交接变更归属，动作提交在同次条件更新中核对主脑代次并写入带固定动作 ID 的待执行记录。并发提交遇到版本冲突时重新判定。写入发生在交接前的动作由执行端按原动作 ID 完成。交接后才尝试写入的 A 动作会被拒绝。派工、发信和复核的最终结果分别回读。本地正文保存和 Pod 控制记录的关系沿用派发约定，控制记录只保留必要引用和投递状态。

控制记录的范围与增长：每个父任务一份控制记录，同一父任务下的派工、发信、复核授权都在这份记录上做条件更新，因此会互相产生版本冲突，靠重新读取与判定解决，首轮接受这个代价。记录只保留未结束动作的接纳项和当前主脑代次。修剪严格按动作完成判定，与主脑代次无关：只有结果已在 Run、Evidence 或投递记录中回读确认，并且对应消息已回复或已关闭的动作，其接纳项才移出控制记录，结果只留在 Run、Evidence 或投递记录中。同时修剪已过期的旧代次复核授权，交接指针只保留最新一条。首轮不设硬性条目上限；动作接纳的兜底幂等按目标 Run 与 Evidence 是否已存在判定。这样控制记录不随父任务的生命周期无限增长。

该边界需要精确读回和条件写入。先核对共享 models 对归属与动作的表达，再把实现接到生产派工、取消、发信和复核入口。验收应能从同一个父任务读回交接前后的接纳记录与执行结果。

首轮 Worker 在可接收消息的工作边界显式处理来信。Pi Durable 的通用 `steer` 提交在某些收尾阶段仍可能排到下一轮。运行中收信要校验设备已接受的 Run、执行尝试和当前执行代次，并把递送绑定到该执行代次的接收点。如果目标执行代次已结束，返回已关闭。只有原回合实际读到消息才给送达回执。

### 把消息送到原执行端

发送方从已提交的 Run 绑定解析执行设备和当前尝试，使用该设备已验证的连接投递。消息动作 ID、收件箱与回执身份均不含 `attemptId`，只按 `(runId, deviceId, messageId)` 定位；Worker 收件箱存放在 Harness 中立的 `device.sqlite` 中，切换 Harness 不改变收件箱的归属与读取方式。正文摘要随动作接纳记录持久化。接收端分别核对动作关联、正文摘要与本机接受记录，再写入收件箱。回执只接受同一个 `(runId, deviceId, messageId)`。崩溃重放按 `(runId, claimKey)` 幂等，同一键重放返回同一批消息，不重复接纳也不重复投递。跨 Harness 切换时重置 `received` 但尚未回复（`reply IS NULL`）的消息，使新的 Harness 能重新接收它们。`attemptId` 保留用于审计、路由定位和活跃尝试的回复写入栅栏（fencing）：回复必须由目标 Run 的当前活跃尝试写入，旧尝试不能代答。回复正文从同一个收件箱读取。

设备端 HTTP 入口按已验证的 Pod 选择安装设备，核对 Run 与执行尝试、Pod 已接纳的消息动作、正文摘要和 `(runId, deviceId, messageId)` 与本机 device.sqlite 接受记录，再写入原收件箱。服务端只为同一父任务和线程下已接受的 Worker Run 接纳消息。显式分配设备的一次性 Pi Worker 复用设备的授权与接纳路径，并为同一 Task 固定一次执行标识。主脑和受委派 subagent 分别通过 `xpod superagent ask` 和 `xpod superagent reviewer-ask` 发送消息。这些命令属于独立 CLI（`packages/xpod-cli`），根目录 `src/cli` 只保留转发 adapter（`CLAUDE.md`、[模块分发](module-distribution.md)）。Xpod 根据已确认配对和当前注册信息定位设备。Pod 同时保存该消息的正文摘要和一次性中继能力（relay capability）凭证的摘要，从不保存原始正文，也从不保存原始能力密钥。执行端在 device.sqlite 收件箱中记录回执和回复，审计记录仍关联原执行尝试。成功接纳的旧动作可以继续完成，旧主脑的新动作由主脑代次拒绝。

### 复核 subagent 的授权

当前主脑授予一个已提交的复核 Run 对一个已接收的 Worker Run 的权限。两个 Run 必须来自同一父任务和父线程。签名调用凭证确定发起请求的复核 Run。授权记录绑定精确的两个 Run 与当前主脑代次。复核请求可以读取授权 Worker 的执行绑定，或接纳一条给该 Worker 的消息。消息接纳和主脑代次检查在同一次条件更新中完成。主脑再次交接后，原有授权失效，已接纳的消息仍可由原执行端递送。这些消息的回复仍记在原 Worker 的收件箱并关联原消息 ID；原复核 Run 失去授权后不能再读取，新主脑可从同一父任务按 Worker Run 读回全部回复，需要时重新授予复核 Run。

设备上的 Worker 完结后，Pod 只更新匹配固定单次回合、已接收尝试、当前设备与工作区的 Task。收到同一回合的重试时返回原 Run。完工 Evidence 以原 Run ID 派生标识。接管后的主脑用 `xpod superagent worker-result` 读取同一父任务下的原 Run、执行尝试和证据。

### 用真实 DeepSeek Worker 运行功能验收

在已配置本机 Xpod Gateway 和 DeepSeek 连接的机器上执行下面的命令。验收创建隔离的 Pod 和 Git worktree，启动独立的 A、B 和复核进程。两笔 Worker 使用已配对的 Pi 设备。测试只批准隔离 worktree 中指定的两次写入。

```sh
XPOD_LIVE_SUPERAGENT_HANDOFF=1 bun run test:integration:lite tests/integration/LiveSuperAgentHandoff.integration.test.ts
```

成功后可以在 `.test-data/live-superagent-handoff/` 查看原 Run 和执行尝试、主脑代次、两条答复与完工证据、最终复核 ID，以及两个 worktree 文件的 SHA-256。测试使用同一台机器上的独立进程和隔离的设备配对。

这条命令跑的是“正例配置”中的功能验收场景，两个 Worker 由真实 DeepSeek 驱动，分别写 `implementation.txt` 和 `verification.txt`，并断言 worktree 的 HEAD 不变。它不是自举验收；自举验收要求 Worker 在同一 worktree 提交实际开发产物，目前还没有自动化命令。这条命令在本机启动隔离的进程和 Pod，通过不能表述为真实 Xpod 实例通过。真实实例验收另按 [CLI 本地开发测试](cli-dev-testing.md) 的“真实 Xpod 集成验收”证据链执行；Pod 读写、Gateway 认证、`/v1/models` 与 Chat 分项报告。
