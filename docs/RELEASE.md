# 发布流程

本文的 RC、stable tag 和容器 digest 规则约束 Xpod 服务/桌面发行。`xpod` CLI 独立版本、独立构建与按需模块分发遵守 [模块分发规范](module-distribution.md)，不通过发布 CLI 占用共享服务 RC 或触发生产部署。CLI package workflow 分别交付隔离消费者测试归档和正常 workspace pack 的 publication-preparation 原件；两者都不执行公开 npm 发布。公开发布仍需完成既有分发审核，不把构建 artifact 视为已发布模块。

Xpod 发布必须先经过 Release Candidate，再由 stable tag 提升同一个 commit
和同一个容器 digest。不要用 stable tag 调试发布问题；修复必须继续提交到
开发分支，通过 PR 普通 merge 合入 `staging` 后，由新的 RC 重新验收。

## 完整旧包兼容门禁

旧包 producer 的 GitHub job 状态可能在依赖作业完成后仍返回 `in_progress`。获取器仅对同一 run、attempt、head 和唯一 job 身份的非终态元数据做有界重取：最多 6 次、间隔 500 ms，共用 30 秒截止时间与 1 MiB 响应预算，响应体读取及取消清理也受同一期限约束。最终须通过下述显式终态或步骤闭包判定，以及原有 artifact 时间和摘要校验，只保存最后成功响应的原始字节；终态失败与身份变化立即拒绝。步骤闭包不能代替实际 18 条兼容通道通过。

发布相关作业在 checkout 后执行 `scripts/install-gh-retry.sh`，把 `scripts/gh-retry-shim.sh` 放在真实 `gh` 之前：只读调用（`gh api` 的 GET、`run list/view/download`、`release list/view/download`）遇到 5xx、连接重置或超时最多试 5 次、退避 5→80 秒，失败尝试的输出丢弃；写操作原样直通。此前单次 `HTTP 502` 就会让候选汇总或发布校验整轮失败。

`legacy-root-compat.yml` 独立承担完整旧服务包的 6 条兼容通道：Node/Bun 消费者 × Linux/macOS/Windows × Node 24。Node 只维护一个版本、滚动跟随 LTS：换代时整体切到新的 Active LTS，不再并行测多个大版本。每条通道执行原七阶段：frozen install、平台包版本检查、完整 build、pack、包校验、消费者安装、消费者 smoke。独立 CLI 与模块 producer 的成功不能代替这些检查，也不能把失败降为可选项。

PR 和 `main` push 直接触发该工作流（PR 只跑 Linux 通道、不生成完整通道回执，避免占用组织仅有的 5 个 macOS 并发名额；`main` push 与候选仍跑全部通道）；`staging` push 由 `candidate.yml` 调用同一完整矩阵，避免同时再运行一份独立矩阵。RC 仍须保留同次 run 的全部通道及原始证据。

producer job 的终态判定以**保留的原始 job 记录**为准，而不是只看可能滞后的 API 头。两条路径都保留完整身份与工件校验：头为 `completed`/`success` 时保留原有成功路径；仅当头处于受支持的非终态，且 `conclusion` 与 `completed_at` 均为 null 时，才启用显式闭包证据——必须存在唯一且位于末尾的 `Complete job` 步骤（`success` 且闭合时间有效）、步骤号严格递增的唯一安全整数、所有步骤 `completed` 且结论仅为 `success`/`skipped`、normal producer 的 produce 步骤与工件上传步骤均 `success` 且按 produce -> upload -> closure 因果排序、且所有步骤窗口落在真实 start 与闭合时间之内。任何 `failure`/`cancelled`/`timed_out` 等显式终态失败即使步骤全绿也一律拒绝；部分信息保留原有有界重试，未知状态、重复闭合或跳过关键步骤不得用于闭包判定。闭包来源与闭合时间作为**显式证据**写入 receipt（`producerClosure`），fetched job 本身绝不被改写，原始 metadata 仍逐字节保留 `in_progress` 头；acquirer 与下游 custody 复用同一个共享验证器，不允许以"步骤看起来成功"替代头状态的静默 fallback。

Windows 保留平台默认 shell/PATH。完整 build 产生的 UI 变化由 Vite 与验收器共用 `ui/build-targets.json` 声明输出边界：旧的 tracked 输出删除记录与本次 Rollup/publicDir 产物清单分别验证，保留完整 Git 状态；源码、锁文件和未知静态文件漂移继续阻断。不能通过忽略整个 `static/` 绕过源码检查。

`candidate.yml` 通过 reusable workflow 让完整矩阵与只读 RC 前置检查并行运行；SDK 解析/构建和共享 RC 的 `deploy_and_accept` 都不等待矩阵结果（部署不读取矩阵的任何输出；macOS 托管 runner 排队曾让部署多等一个多小时），矩阵成功由 `finalize_acceptance` 强制要求。finalize 再校验 exact SHA、同次 RC run 的全部通道及原始日志/pack 摘要，并将 `compat.receipt.json` 和原件一并放入 `release-acceptance-${GITHUB_SHA}` 的 `compat/`。`release.yml` 从同一个 accepted artifact 重验 `legacy-root-compat`，不接受另一轮矩阵或手填通过标记。部分重跑按每条通道的最新实际 attempt 判定，不能退回旧的成功 attempt。

2026-10-15 的 [run 38750639516](https://github.com/undefinedsco/xpod/actions/runs/38750639516) 实际 checkout 为 `0b5aad17fdc2bd17b017d3d2a3119c062689ed90`，事件 head 为 `1ac0526d676e59a240a1bd3f665ea54b275d2fa3`。Node 9/9 成功（包含 Windows 22/24/25），Bun 9/9 失败，verify 阻断。Windows tar listing 和正常 UI 输出误判未再现；原 Bun registry 安装兼容阻塞仍未解决，不能将 wrapper 修复或矩阵拆分视为整体兼容/发布资格通过。具体 GNU tar/PATH 根因仍未由旧失败日志证明。

兼容通道另外保留受限的 `pack.manifests.json` / `install.manifests.json`：从当次 tgz 读取根 manifest 和根包实际声明的 bundle manifests，记录原成员 SHA/字节及 name/version/依赖/bundle 字段；未知 URL 型依赖值只记哈希，不复制凭据。单 manifest 上限 128 KiB，合计及输出上限 1 MiB，采集先有界读取同一 fd 的字节快照，gzip 和平台 tar 均只读该快照（tar 经 stdin，不重新打开路径），防止路径替换/ABA 混绑；再复用平台 tar 的 exact member 模式，兼容其他成员的 GNU/PAX 长名元记录；不抽盘或跟随其他符号链接。压缩输入总计 64 MiB、gzip 展开总计 128 MiB，单次 tar 读 10 秒、每份原件读 30 秒，均仅为诊断预算，不替代 48 MiB 产品门禁。采集失败只记 unavailable 和固定 reason 码，不输出异常正文、不替代原命令退出状态。Bun registry 安装消费原 tgz；npm local smoke 才沿既有规则删除 optionalDependencies，证据分别绑定原包与实际 smoke 包 SHA/字节及 manifest。证据不含完整 tarball，也不证明 resolver 请求来源或提供发布资格。

## 先合入，再发 RC

`staging` 是唯一集成与 RC 来源分支。开发工作树的 Docker/Compose 验证使用
各自独立的项目名、端口和数据目录；它们不占用共享 RC，也不能代替 RC 验收。
完成分支验证和代码审查后先普通 merge 合入 `staging`，保留全部祖先，再验证合入后的 exact SHA，不把多个
未合入分支临时拼装部署到共享 RC。版本号来自该提交的根 `package.json`。

所有参与者遵循同一顺序：隔离验证 → PR 审查 → 普通 merge 合入 `staging` → 固定候选 SHA
与镜像 digest → 独占 RC 部署、验收、取证和清理 → stable promotion。
修复同样先合入，生成新候选；禁止在 RC 上热改、换镜像或借旧通过记录晋级。
公有服务、私有 PG/SDK 分别保留源码归属；跨仓库组合必须记录各自不可变 SHA/digest，
不能把私有实现或凭据搬进公有仓库，也不能用临时组合代替已合入候选。

`candidate.yml` 只接受 `staging` 的 push/手动执行。
固定 workflow concurrency group 串行运行，`cancel-in-progress=false`，新提交
不得自动中断正在占用 RC 的候选；部署 job 继续使用共享服务锁。GitHub concurrency
不是 FIFO 队列，等待中的旧候选可能被较新候选替换，未执行的 SHA 不得标记通过。
需要指定某个合入 SHA 时，先确认该 run 的 source SHA，再等待其完整结果。

锁的范围是本仓库 GitHub workflow，不覆盖 CNB、其他仓库或手工 kubectl。
共享 RC 同一时刻只能有一个发布负责人；这些外部入口必须先协调占用并等待整轮
结束，不能与 workflow 并行改同一环境。独立资源前缀的隔离诊断不属于共享 RC
发布。环境缩到 0 是回收状态，不是其他分支可以绕过队列接管的信号。

验收通过后将该候选的变更通过 PR squash 同步到 `main`，保留一条概括性提交，
而不是将开发过程的所有提交搬进主线。squash 后的 main SHA 与已验收 staging SHA
不同：stable tag 必须仍打在已验收的 staging exact SHA，发布复用对应 acceptance 和
镜像 digest。main 的新 SHA 不得继承或重标该凭证；若要发布 main SHA，必须先
作为新的 staging 候选重新验收。后续开发基于最新 staging，禁止 force-push/reset 改写 staging
历史或仅因已 squash 到 main 就删除长期 staging 分支。开发分支持续沿 staging 开发，
不从 main 的 squash 提交重建，也不将 main 反向合回 staging。main 不接独立功能或
热修复：修复先进入 staging 并验收，再同步 main。

每轮只同步已验收的 exact staging SHA，不能在等待同步时改用 staging 的最新 tip。
提交 main 前核对 squash 结果与 accepted SHA 的代码树一致（`git diff
<accepted-staging-sha> <main-squash-sha>` 应为空），并在提交/PR 中记录 staging SHA、
验收 run URL、accepted digest 和上一轮同步点。普通 squash 不记录合并祖先，
所以后续 PR 可能显示累计提交；这不表示要把 main 合回 staging。若出现冲突或树不一致，
停止同步并定位 main 的独立改动，不以“每次一定无冲突”作为流程前提。

本次流程变更先合入 `main`，作为启用长期 `staging` 的引导基线；后续功能与修复遵循上述流程。
候选规则随本次变更进入 `staging` 后生效；不追认历史分支候选，也不自动部署当前
开发分支。仓库维护者应将 GitHub `rc` Environment 的 deployment branch policy
限制为 `staging`，并对 `staging`/`main` 启用 PR 审查与必需检查；这些服务端设置需另行核对，
不能仅凭本文或 workflow 文件宣称已配置。

`release-desktop.yml` 的 `build_desktop_macos` 仍在 `rc` Environment 中运行，
因此仅允许 `staging` 的策略会阻止 stable tag 的桌面 job。桌面推理验收使用
正常账号凭据访问平台模型，不再读取第三方 Provider Key。
准备提升时，先核对 exact accepted staging SHA、版本和 acceptance，再为这一个
确定的 stable tag 添加精确 tag policy；保留 staging branch policy，不开放通配符
或其他开发分支。必须在触发 stable workflow 前完成并读取服务端策略确认，避免
npm/生产提升已执行后才发现桌面 job 无权进入环境。该发布及其必要重跑结束后，
核实没有关联活动 job，再删除本次 tag policy 并读取确认。policy 控制 GitHub job
的环境进入许可，不代表取得共享 RC 所有权；删除 policy 也不是取消任务或回收
部署的操作，不应假定它对已排队 job 的行为。

首次启用时，由发布负责人选定并审查集成基线，一次性创建长期 `staging` 分支，再通过
普通 merge 纳入本变更；不要直接将任意开发分支重命名为 staging。2026-10-07 的
只读核对未发现远端 staging 分支，且 GitHub rc Environment 的 deployment branch
policy 为空。上线前必须补齐分支与环境策略；创建/推送 staging 可能触发候选部署，
应在共享 RC 占用协调完成后执行，本地文档修改不自动执行这些操作。

## 生命周期总览

1. 在开发分支完成隔离验证和审查，先普通 merge 合入 `staging`；不再为各版本创建 RC 来源分支。
2. 每个推送到 `staging` 的 commit 都触发
   `.github/workflows/candidate.yml`，生成一个新的 RC。
3. CI 的 metadata job 从 source SHA、run number 和该 job 的 run attempt 派生候选版本，镜像和桌面构建都使用这份 metadata。首次运行格式为 `0.4.0-rc.<run-number>`；重跑整个 workflow 时 metadata 重新执行，版本为 `0.4.0-rc.<run-number>.<run-attempt>`，例如 `0.4.0-rc.41.2`。只重跑失败 job 时，成功的 metadata 与构建产物被保留，版本也必须沿用（例如 `0.4.0-rc.41`），不能按下游 job 当前的 attempt 重新计算版本。
4. 同一次 RC workflow 构建一个 GHCR 镜像，打 `sha-<full-sha>` 和 RC
   版本 tag，并记录 canonical digest，例如
   `ghcr.io/undefinedsco/xpod@sha256:<64-hex>`。
5. RC workflow 将该 digest 部署到 `https://id-rc.undefineds.cn` 并运行公开
   和认证验收。
6. 同一个 workflow 在 macOS ARM64 构建并实测原生 QLever runtime，运行真实
   RDF、FTS、VEC Local conformance，但 RC 不向 npm 发布任何包。
7. 同一个 workflow 构建带 ad-hoc 签名、未 notarize 的 macOS ARM64 桌面产物，并验证版本、
   QLever runtime、manifest、真实自更新及同包真实权限操作。**各端独立验收**：服务（容器 + npm）
   与桌面各自产出凭证，桌面失败不阻塞服务提升。
8. 服务验收成功后上传 acceptance artifact：artifact name 是 `release-acceptance-${GITHUB_SHA}`，artifact 内文件是 `release-acceptance.json`，它是服务
   stable promotion 的唯一凭证；桌面验收成功后另行上传 `desktop-acceptance-${GITHUB_SHA}`
   （内含 `desktop-check.json` 与两份桌面证据），它是桌面发布的唯一凭证。
9. 只在接受的 exact commit 上创建 stable tag，例如 `v0.4.0`。
10. `.github/workflows/release.yml` 下载 exact commit 对应的 acceptance
   artifact，校验 stable tag、staging 来源、required
   checks 和 accepted digest 后，才首次发布该版本的 npm 包：先发布到临时
   `stable-staging` tag，并由 Node/Bun 重新安装验证；然后才移动 npm `latest`、把 accepted digest
   重新标记为 stable/latest 容器 tag，并调用生产部署。`stable-staging` 是公开包的 dist-tag，不是私有或不可获取的发布。
11. 生产部署后，只有该候选同时持有 `desktop-acceptance-${GITHUB_SHA}` 时，`release.yml` 才调用
   `release-desktop.yml` 构建并复验 stable 桌面、创建 GitHub Release 并上传桌面资产（含
   `latest-mac.yml` 更新源）。没有桌面凭证时只发布服务，不创建 GitHub Release，已安装的桌面
   继续停在上一个版本，不会读到缺少更新清单的 Release。

### 各端独立验收与发布

| 端 | 验收（candidate.yml） | 凭证 | 发布 |
| --- | --- | --- | --- |
| 服务：容器、npm、Local runtime | `deploy_and_accept`、`runtime_mode_matrix`、`legacy_root_compat`、QLever 与 npm 包消费者验收 → `finalize_acceptance` | `release-acceptance-<sha>` | `release.yml`：npm → 容器 tag → 生产部署 |
| macOS 桌面 | `build_desktop_rc`（构建、单测、自更新）→ `accept_desktop_rc`（对 RC 的权限与操作） | `desktop-acceptance-<sha>` | `release-desktop.yml`：stable 复验 → GitHub Release |

- 服务验收只依据它自己的证据：`finalize_acceptance` 不等待桌面验收；`build_desktop_rc` 只为
  其中先行上传的 npm 包消费者证据而被引用，桌面单测和自更新排在该证据上传之后。
- 候选 run 因桌面失败显示为失败时，服务仍可按 `release-acceptance-<sha>` 提升。
- 桌面晚于服务通过（例如对同一候选 "Re-run failed jobs" 后产生了 `desktop-acceptance-<sha>`）时，在
  stable tag 上手动触发：`gh workflow run release-desktop.yml --ref vX.Y.Z -f tag=vX.Y.Z -f candidate_run_id=<run-id>`。
  `scripts/desktop-release-guard.cjs` 要求 tag、候选 run、服务验收、桌面验收一致，且该 tag 的生产
  部署已成功，桌面永远不会先于它依赖的服务到达用户。
- 桌面不预置 API（`docs/module-publication-v2.md` §7 S5），首次使用时安装种子钉住的 `@undefineds.co/xpod-api` 版本。RC 用本次源码构建的 API 验收桌面；stable 桌面构建前 `release-desktop.yml` 确认该版本已在 npm 上，所以改了 API 的版本须先经 `module-release` 发布 API，再发布桌面。
- **产物源码恒为 stable tag。** workflow 的 runner ref 只是 CI 入口，可以指向包含工作流修复的
  reviewed ref（例如临时 repair 分支），但 packaged 源码只取输入 `tag` 解析出的
  `refs/tags/<tag>^{commit}`：guard job 用 workflow ref 的 checkout 运行修正后的脚本，自行解析该
  tag commit，并在 tag 严格为 `vX.Y.Z` 时把它作为 `source_sha` 输出。构建、QLever 原件重取
  （`QLEVER_SOURCE_SHA`）、验收证据、artifact 名称与 `XPOD_ACCEPTED_SHA` 全部绑定这个已核验的
  `source_sha`，不是 `github.sha`。因此 CI 修复可以直接对已打 tag 运行，不需要移动/重建 tag，
  也不会把 runner ref 的代码打包进桌面产物。不要为此新增第二套发布 workflow；若临时 repair ref
  需要进入 `rc` Environment，用完成后即删除的精确 ref policy，并在发布结束后核对清理。
- 桌面修复需要改产品代码时，随下一个候选与版本发布；被跳过的版本不补发桌面。

### 版本号管理

服务与桌面共用**一条版本线**：根 `package.json` 的 `version` 是唯一来源，桌面构建时写入同一版本。
版本号表示一次源码快照，不表示某一端；各端只发布自己验收通过的版本，允许跳号。

- 桌面内置同版本的服务端代码（本地 CSS/API 与 QLever runtime），也只与同版本服务一起验收过，所以
  "桌面 X.Y.Z" 只在生产服务已是 X.Y.Z 后发布（`desktop-release-guard.cjs` 强制）。
- 两端都通过：同一版本一起发布。只有服务通过：只发服务，桌面停在上一版（如 0.4.31）。
- 只需修桌面时同样升版本，让服务与桌面在同一候选中验收后一起发布；服务端源码未变时只是复用已验收
  镜像重新部署。
- 已打出的 stable tag 不可复用。`candidate.yml` 的 metadata 步骤在版本已从**其他提交**发布时立即失败，
  提示先升根 `package.json`；重新验收已打 tag 的同一提交（例如补做其桌面验收）仍然允许。
  因此每次 stable 发布后，下一个合入 staging 的改动应带上版本号提升。
- 独立版本线只用于本身独立分发的产物：workspace 共享包（`packages/*`，内容不变则复用已发布版本，
  见"共享包版本复用与 provenance"）和 `xpod` CLI（见[模块分发规范](module-distribution.md)）。

macOS QLever 以原生输入、构建 workflow、验收脚本和 Clang 身份缓存已验证的完整 runtime，
不以 Xpod 提交 SHA 作为缓存键。精确命中后跳过 C++ 编译和构建工具安装，先校验旧产物的
归档/manifest/二进制摘要，再重新执行 ready、ABI、RDF、FTS、VEC 和 shutdown smoke，
最后为本轮候选 SHA 生成新证据。缓存首次建立、过期或原生输入变化时才重新构建；
复用不继承上一轮候选的整体通过状态。ccache 只作为需要编译时的第二层加速。

## 一次性 RC 环境

GitHub 需要配置独立的 GitHub Environment `rc`：

| 类型 | 名称 | 说明 |
| --- | --- | --- |
| Secret | `KUBE_CONFIG_DATA` | base64 编码的 GZ Sealos kubeconfig，server 必须为 `https://gzg.sealos.run:6443` |
| Secret | `APP_ENV_FILE` | RC runtime env 文件内容 |
| Secret | `XPOD_RC_SEED_CONFIG` | 固定 RC seed JSON，必须包含 Alice 和 Bob 账号及 Pod 名称 |
| Secret | `XPOD_LIVE_PROVIDER_API_KEY_CONFIG` | 可选的第三方上游监测/手动诊断输入，格式同 `scripts/live-provider-api-key.example`；不是 RC 或 stable 发布必填项 |
| Secret | `XPOD_AI_PROXY_URL` | 可选，仅供显式第三方手动诊断使用，不是发布推理链路配置 |
| Variable | `SEALOS_NAMESPACE` | 必须为 GZ 固定 namespace `ns-iknkxtc8` |
| Variable | `XPOD_RUNTIME_SECRET_NAME` | 必填变量，推荐值 `xpod-rc-secret` |
| Variable | `XPOD_INSTALL_REGISTRY` | 可选，安装烟测 registry 覆盖 |

RC 公开入口为 `https://id-rc.undefineds.cn`、`https://pods-rc.undefineds.cn`
和 `https://api-rc.undefineds.cn`。RC 的 `.cn` DNS-only CNAME 统一指向
Sealos ingress，三个 Ingress 经统一 Nginx Gateway 路由到 RC 服务；TLS Secret
由 Sealos certificate controller 在 Ingress 创建后签发。overlay 的 kustomization 不包含
physical PostgreSQL 资源（专用 PG 模板独立渲染，保证 app 只做一次最终 apply），也不创建
Redis、object storage 或独立 Kubernetes cluster；它复用现有 Redis/R2/Ingress 基础设施，
但使用独立 nonzero Redis DB、独立 object bucket 和独立 PostgreSQL workload。
RC 拥有专用 PostgreSQL 17：`statefulset/xpod-rc-rdf-postgres`、同名 Service 和独立 8 GiB PVC，
由与 pre-K8s 17+6 conformance、exact-image pull 相同的 `NATIVE_PG_IMAGE`（`6a5731d7…`）渲染。
共享生产实例 `statefulset/xpod-rdf-postgres` 及其 `xpod_cn`/`xpod_co` 数据不由 RC 读取、重置、
升级或缩容；RC 每轮只 DROP/CREATE 专用实例上的逻辑库 `xpod_rc`。
`APP_ENV_FILE` 的 `CSS_IDENTITY_DB_URL` 与 `CSS_SPARQL_ENDPOINT` 由集中式 materializer 从当前
凭据派生专用 `xpod-rc-rdf-postgres` 主机名，保留 role/database/密码与所有其它字段；不需要手工
改 GitHub secret，也没有新的配置别名或回退。直接调用严格校验器时，共享生产主机和
production role/database 仍被拒绝。

推荐的 RC Kubernetes 资源拓扑：

- runtime Secret：`xpod-rc-secret`
- RC-only PostgreSQL StatefulSet：`xpod-rc-rdf-postgres`（含 Service 与独立 PVC）
- bootstrap Job：`xpod-rc-postgres-bootstrap-<run>-<attempt>`（每轮唯一、按 nonce+UID 回收）
- administrator Secret：`xpod-rc-postgres-bootstrap`（与 PVC 绑定、保留，见 admin 文档）
- Xpod Deployment：`xpod-rc`
- shared Inngest Deployment：`xpod-inngest`（只复用，不由 RC overlay 创建或缩容）
- RC-only Inngest Deployment：`xpod-rc-inngest`（若存在，仅在确认本轮 RC 所有权后回收）
- ConfigMap：`xpod-rc-config`
- seed Secret：以 `xpod-rc-seed` 为前缀、按 workflow run 唯一命名

`XPOD_RC_SEED_CONFIG` 使用与 `CSS_SEED_CONFIG` 相同的 seed account JSON
数组格式，至少包含可密码登录的 Alice 和 Bob 账号，并分别声明 Alice/Bob 的
Pod 名称。candidate workflow 会把该 secret 写入以 `xpod-rc-seed` 为前缀的
本次运行专属 Kubernetes Secret，并把最终 image digest、Secret 名称以及 Xpod
容器的 `CSS_SEED_CONFIG=/app/config/seeds/rc.json` 一次性渲染到只读挂载文件
和最终 Deployment。部署只能对该最终 manifest 执行一次 apply，不得再分步
patch Deployment、set image 或 rollout restart；否则多个 ReplicaSet 会在 CSS
seed initializer 创建账号和 Pod 的过程中打断进程，留下不完整的 Profile/ACR。
RC 启动后由 CSS seed initializer 创建账号和 Pod。
认证验收使用测试专用的外部 RP，通过已部署 RC 的真实 IdP 为 seed Alice/Bob 分别执行
浏览器 OIDC、PKCE 和 DPoP token exchange；不会启动第二套 Xpod、模拟 issuer，或向
Chromium 注入桌面 bridge。两份私有 Playwright storage state 保存原生 Account Cookie
和浏览器存储，旁边的 identity JSON 只记录无密钥的 Account ID、WebID 和 storage URL；
RP token 与 DPoP 私钥仅在进程内使用，不写入该旁档或公开 artifact。

后续测试以独立浏览器上下文加载两份 state，向同一 RC 发起新的真实 OIDC 事务，要求不再
提交密码，并交叉核验 token WebID、Cookie 恢复的 Account controls/bindings 与公开 Profile
的规范 HTTPS storage 地址。每个用户都必须以真实 SDK authenticated fetch 完成私有文件
PUT/GET 精确内容校验；另一用户和匿名请求的 GET/PUT 必须被拒绝，拒绝写入后内容必须
保持原样，最终删除本次创建的文件。不同的 Pod URL 或公开 Profile 可读不能代替私有隔离。

部署浏览器的宽屏与窄屏 smoke 验证轻量账号页面和桌面入口，且不出现 AI Connections、
Pod、Network、Status 重管理工作区。Web 永远轻量，重管理只属于桌面 Xpod。这里的三个
Playwright 用例和 `solid-pod-isolation`、`browser-visual` 必过项保持不变，不得以 skip、
假 bridge 或 fixture 数据替代部署证据。

轻量账号页面是客户端渲染：文档本身立刻返回 200，`账号总览` 只在 SPA 解析出 Account
index 并取到 Cookie 认证的 controls 之后才绘制。因此验证按固定预算等待**已绘制**的页面，
而不是 `domcontentloaded` 之后的一帧；预算内只有 dashboard 形态算通过，其余形态
（bootstrap 加载/错误、login、consent 跳转、无法识别）在失败时以固定 token 报出，预算到期
不算通过。绘制文案、URL 凭据与原始浏览器错误都不进入该 token，失败信息只表达观察到的形态。
同一预算也约束每一次文档读取：渲染进程在剩余预算内没有应答时按原样上报，既不越过预算继续
等待，也不被当成通过。

完整 provider 写入、Pod 读写、Gateway Key、Models、真实 Chat 和 Tasks 审批由紧随其后的
一次性 Local runtime 对同一 RC Cloud 执行。本地 hermetic/部署模式矩阵只证明隔离栈，
不冒充已部署 RC 或真实桌面。0.4.25 的 macOS `desktop` 门禁证明旧包到新包的真实自更新，
未覆盖重管理权限操作。0.4.26 起该必需项同时要求 exact zip 的权限操作证据：真实
Electron/preload 与自带 Local runtime，Cloud card 身份、两份权威 Local Pod 绑定和无公网
路由，实际 Consent 绑定证明（显式选择，或观察到的 singleton/no-chooser 呈现形态加已认证且与
目标完全一致的 exact 运行态 binding；两条路径都必须另有实际批准提交与 callback/PKCE 证据）
与回调、两轮完整资源授权、Account Key/配置、collection 写入确认、
Models/Quota 能力响应/单发 Chat、跨 Pod 拒绝与清理。通用接口明确返回 `unsupported`
属于额度能力响应，不等于已验证上游余额；观察到的额度状态保存在私有操作证据。
鉴权失败、接口错误和不支持的其它状态仍然失败。缺任一产品证据不得写入 `desktop:passed`。
详见[桌面权限验收契约](testing/desktop-permission-acceptance.md)。这项并不声明 Pod、Network、
Status 所有管理操作、所有订阅 provider 或原安装 App 已验；不得用普通 Chromium 截图补足。
失败时的公开归因现在同时覆盖浏览器批准阶段（`oidc-approval` + 操作 token）与 mounted 权限
阶段（`pod-permission` + mounted 边界 token），并对 `AggregateError` 按 primary/cleanup 顺序取第一个受审失败；
stage 时长**不能**证明是哪个内部操作失败——RC `37580705243` 的 `pod-a` 内部操作仍然是
UNPROVEN，直到下一轮 RC 以该归因复现。
RC.300 的 `operations-a/task-isolation` 也只证明 Task 验收失败，不证明具体根因。
桌面失败凭证的 `task` 字段保留受限阶段、HTTP 状态、固定错误分类和清理结果，
包括尚未创建 case 的 grant 失败；原始错误、资源地址、凭据和响应正文继续只存私有证据。
RC.301 已定位为 `approved:checkpoint/assertion`，清理成功，但具体断言仍未证明。
公开摘要进一步保留白名单子步骤和 producer 状态/错误类，不发布 provider 文本或资源标识。
RC.302 将失败收敛为 `checkpoint-match` 时 producer 已失败；同源码本机安装包复现得到
`Cannot find package '@mariozechner/pi-coding-agent'`。其原生动态导入不在 Components.js 依赖闭包内，
单文件构建必须额外收录 ESM SDK 和原生资源依赖。快速回归在禁止借用源码仓库依赖的目录中
创建真实 Agent 会话；该回归不能替代同包 Task 审批、Stop 和跨 Pod 的桌面验收。
SDK 的 Windows 终端输入依赖 Koffi 不属于 macOS/Linux 原生产物，不能整包收录其多平台二进制。
补齐 SDK 后，本机同提交安装包仍复现 compiled Bun 裸包名解析失败，文件已实际嵌入。
Task adapter 使用已验证 runtime 根目录下的 ESM 文件 URL 加载，普通 JS 安装保留 hoisted
依赖解析；回归必须同时覆盖 Node 隔离会话和真实 Bun 编译后二进制，不能只测源码运行时。
修复后的安装版已完成 Task 批准、拒绝和 Stop 三个用例；后续切换阶段暴露验收脚本仍查找
旧文案“切换账号”，实际个人卡片操作为“切换 WebID”。选择器必须对应实际产品操作，
不能因 Task 用例通过就跳过第二个 Pod 与跨 Pod 拒绝验收。
切换 WebID 必须清理旧会话、Pod 绑定和关联凭据，同时将切换导航意图保留到新登录事务创建前；
账号预检期间重新挂载不得退化成普通登录并复用旧身份，取消切换则必须消费该意图。

### 平台推理与第三方上游监测

发布必须实测平台 `linx`、`linx-lite` 的模型列表及真实推理。Cloud 的内置列表是部署声明，
不依赖腾讯或其它第三方的 `/models`，也不依赖用户 Pod 或个人 Key；实际 Chat 仍必须取得
并校验真实响应，平台推理不可用继续阻断发布。SPARQL、Matrix、认证、Pod 读写、权限隔离、
Tasks 审批和桌面完整操作继续作为硬门禁，不因第三方欠费而整段跳过。

`prepare-rc-platform-provider.ts` 使用本轮 Alice seed 的正常 Account 接口签发临时
client credential，实际确认平台模型列表后写入私密接口配置；各验收 job 结束时正常撤销。
Local 和 Standalone 通过现有 `custom/openai-compatible` 流程写入凭据、真实发现模型、
保存选择并调用同一 RC 的平台推理。OpenAI 专用适配器的官方端点限制保持不变。
三模式矩阵在当前 RC 就绪后运行；隔离 Cloud 使用自己的部署内置连接访问同一 RC，
并验证只读内置 Provider 配置、真实 Models/Chat，不能将它记成用户 Provider 写入证明。
所有模式仍须通过原有运行、身份、Pod、Gateway 和推理检查。

桌面使用它本来创建的验收账号及权威 WebID 签发临时平台凭据，在 `finally` 中撤销。
RC 桌面访问 RC；stable 桌面在生产 co 部署后访问生产 co，不依赖已经回收的 RC。
Provider 配置、鉴权、路由和错误处理的确定性回归继续执行。

第三方 `/models`、限流和账户额度由独立的 `provider-availability.yml` 监测：相关适配代码
合入 staging 时运行，也可在 staging 上手动触发。监测真实发现模型并调用一次 Chat，失败
保留 HTTP 状态和脱敏报告，使监测自己的 run 失败；candidate/release 不依赖该 run。
凭据缺失只报告未配置，不得声称上游通过。该工作流不操作共享 RC，也不提供产品验收凭证。

这些值必须由 RC seed 自动生成，不能作为 GitHub secret/variable 手工维护：

- 不要配置 `XPOD_SETTINGS_E2E_ALICE_STATE`
- 不要配置 `XPOD_SETTINGS_E2E_BOB_STATE`

Do not reuse the production `APP_ENV_FILE`。RC `APP_ENV_FILE` 必须提供
独立值，至少包括：

- `CSS_SPARQL_ENDPOINT`
- `CSS_IDENTITY_DB_URL`
- `CSS_REDIS_CLIENT`
- `XPOD_INNGEST_EVENT_KEY`
- `XPOD_INNGEST_SIGNING_KEY`

候选 workflow 在任何集群请求前校验 GZ server/namespace。当前 `APP_ENV_FILE`
可以是旧的共享 host 凭据；集中式 materializer 只在内存/临时文件中把两个 DSN 的主机名
改写到专用 `xpod-rc-rdf-postgres`，保留 `xpod_rc` 角色/同名数据库、scheme、端口和
percent-encoded 密码，其它字段逐字节不变，随后才跑严格校验器。禁止 URL query/fragment、
冲突的数据库覆盖或生产 role/database。每轮在专用实例上重建逻辑库并安装
`vector → xpod_rdf → xpod_qlever`；共享实例和 `xpod_cn`/`xpod_co` 既不重建也不触碰。
此操作只销毁上一轮 RC 数据；重置前必须通过 fail-closed quiescence（`deployment/xpod-rc`
`spec.replicas=0`、observed replicas 全 0、无 running/pending/unknown/terminating pod），
candidate 绝不主动缩容活动候选，跨轮独占权由 ROOT 协调。
`CSS_REDIS_CLIENT` 必须显式指向
独立 Redis DB，格式上应类似 `CSS_REDIS_CLIENT=.../<nonzero>`；候选 workflow
会拒绝缺少 DB index、使用 Redis DB 0 或包含 production marker 的 Redis URL。
不要通过 `XPOD_REDIS_PREFIX` 或 `XPOD_OBJECT_PREFIX` 试图隔离 RC；当前代码
不读取这些变量。RC 对象存储使用独立 R2 bucket/credential，并在部署前执行真实
读写/删除 preflight；不得创建 overlay 内 MinIO 或复用生产 bucket。隔离由 nonzero
Redis DB index、数据库/schema principal 和独立对象存储共同完成。

## 原生 Local 与桌面发布边界

0.4.0 的 npm/桌面原生 Local 正式支持平台是 macOS ARM64。根包通过可选依赖安装
`@undefineds.co/xpod-darwin-arm64`；该包同时包含 Xpod Bun binary、QLever runtime、
所需 dylib 和带 SHA-256 的 manifest。不得发布没有真实 runtime 的占位平台包。

Linux Local、Cloud 与 Standalone 由同一个 public immutable container image 验收和
交付。Linux 原生 npm 包不是 0.4.0 的发布承诺；增加平台时必须先有对应原生构建、
安装后 conformance 与平台消费者门禁，不能只追加 optional dependency 名称。

候选 artifact 的 QLever runtime 必须由 exact source SHA 的 reusable workflow 构建，
先通过 runtime 自身 RDF/FTS/VEC smoke，再进入桌面验收。桌面必须复用同一个已验
runtime artifact，并验证版本、nested runtime 可执行文件和 manifest。
0.4.0 不承诺 Developer ID 签名或 notarization；该桌面 artifact 用于验收和直接分发，
macOS 可能显示未识别开发者提示。未来启用 Apple Developer Program 时，应直接恢复
签名与 notarization 作为新版本门禁，不在本次流程中保留双路径或 fallback。

### 平台包发布体积门禁

根 JavaScript 包与原生平台包分别验收。平台构建会测量实际 `npm pack --dry-run --json`
结果，保存 `*-pack.json`，再验证项目预算：gzip tarball ≤ 180 MiB、base64 attachment
加 64 KiB metadata 余量后的发布请求体 ≤ 240 MiB。这是 Xpod 的项目预算，**不是 npm
官方服务器大小保证**。RC 上传 `candidate-native-package-budget-<SHA>`，stable 上传
`stable-native-package-budget-<SHA>`；真实 tarball/请求体核对与公开 npm 发布仍独立验收。
预算失败不能通过删除对应源码、QLever/ICU 等必需文件来绕过。

单文件运行归档使用内置 Brotli quality 9 并验证压缩字节摘要；解压后保留相同文件内容、
权限和启动参数。外置 `SOURCE/` 的固定归档和 pin 不变。冷/热缓存与 archive checksum
漂移回归不表示每个已缓存文件新增了防篡改检查。

`v0.4.23` 已签名后因原生 npm 包 `E413` 失败，标签及源码保持不可变；恢复发行使用
未占用 patch 的新源码、新 RC 和签名标签（本轮为 `0.4.25`），不提升失败发行。经过与原因见
[平台包发布体积问题](issues/2026-10-04-native-npm-publication-budget.md)。

### 嵌入式原生 CLI 的 Corresponding Source 与 NOTICE

平台包 `@undefineds.co/xpod-darwin-arm64` 内嵌 `inngest-cli@1.40.0`（SSPL-1.0，附
Apache-2.0 future 许可，生效日 2029-07-30）。发行必须随包附上**实际对应源码与 NOTICE**，
不能只留 private review 包或一个 URL/metadata：

- 平台包额外包含 `SOURCE/`：`SOURCE-MANIFEST.json`、`NOTICE`、`inngest-cli` 许可原文、
  上游源码归档（pin 到 commit `0d75b0b3…`，sha256 `dd6c84ec…`），以及被
  `internal/embeddocs/docs.go` 的 `//go:embed website/pages/docs/*` 编译进二进制的
  `inngest/website@159c0ac6…` 174 个 docs 输入。
- 版本/来源为单一 pin，位于 `scripts/lib/embedded-native-source.cjs`：绑定已安装包版本、
  二进制 sha256 与真实 Mach-O/ELF target、许可 sha、源码归档 sha/大小/成员数、embed docs
  子模块 commit/文件数/聚合 sha。任一漂移显式失败，不允许静默降级。
- 构建期从 public pinned URL 下载或复用固定缓存，并校验同一 hash；源码不嵌入 Bun 二进制。
- 安装验证：`scripts/package-consumer-smoke.cjs` 在隔离消费者中校验所选平台包的
  `xpodEmbeddedSource` 路径（必须留在包根内）与存在性，重算 manifest 摘要，并把 archive、
  license、embed docs、docs sha 清单与 NOTICE 逐项对 pin/manifest 契约复核；不信任自报摘要。
- 桌面 `desktop/package.json` 的 `extraResources: runtime` 直接携带平台包的 `SOURCE/`。
- 桌面使用随包的 Bun + CLI 启动默认 CSS/API 能力，构建时必须封入两者的完整模块清单；首次启动不依赖 npm 下载。安装包中的模块只作只读 seed，导入 `userData` 下按 manifest 内容标识隔离的目录后，继续走同一套 ModuleStore 校验和生命周期锁。API 能力在候选版本改写前从干净源码生产，之后仅校验并消费其绑定产物；CSS 复用已验收的 QLever 原始 ZIP、tar、验收记录及真实 source SHA。两种模块的独立版本均以各自产物为准。
- pin 是程序侧构建声明，不引入用户配置；升级 `inngest-cli` 时必须同步 pin 并重新验证。

**§13 网络服务注意**：`EmbeddedInngestService` 默认以 `127.0.0.1` spawn Inngest dev/server，
但真实拓扑中 Xpod 可能位于反向代理/网关之后，cloud 部署使用集群内 Inngest service。不能因
默认监听 loopback 就一概判定 SSPL §13 不适用；任何让第三方直接或经代理/间接与 Inngest
功能交互的部署都需评估提供 Service Source Code。此处只记录事实，不替代当地法律判断。

无证书前提下的**自助更新**由桌面自行实现，不使用 Electron 内置更新器：Squirrel 要求
新 bundle 满足当前构建的 designated requirement，而 ad-hoc 签名的 requirement 就是
一条 `cdhash`，任何其它版本都无法满足。因此发布产物必须经
`desktop/scripts/after-pack-adhoc-sign.cjs` 封成合法 ad-hoc 签名，并用
`desktop/scripts/packaged-update-acceptance.mjs` 跑通“旧包 → 新包自动安装并重启”。
链路、配置与验收证据见 [`docs/desktop-self-update.md`](desktop-self-update.md)。

Linux QLever SDK/runtime 镜像先加载到 CI runner 执行真实冒烟，再由同一个
BuildKit builder 复用热缓存直接推 registry；不要再用 `docker push` 转发 daemon
本地镜像。上传后必须从 immutable registry digest 解析实际 `linux/amd64` manifest，
核对其 config digest 与已测镜像 ID 一致（不能拿 attestation index digest 比较），
才能把 registry digest 交给
后续作业。该检查失败时，已上传的 SHA tag 不构成验收或发布凭证。

## Cloud-managed Local 与 AI Connections 发布契约

服务镜像内容与三种模式的共用规则见 [Xpod 镜像边界](docker-image-boundaries.md)。Cloud / Local / Standalone 的配置差异不产生三套 Xpod 发布镜像。

Account UI、Cloud provisioning、Local SP managed route 和 AI Connections
Gateway Key 不是可以各自热替换的四个独立版本。候选镜像必须从同一个 commit
完整构建，并在同一个镜像中同时包含后端 `dist` 与 `static/app`、
`static/settings` 等前端产物；不得只替换静态文件，也不得只更新 Cloud 后端。

发布前必须检查：

- Cloud 与 managed Local 的身份 card 始终托管在 Cloud，Local 仅保存用户数据。新 card 不产生 Cloud 用户存储 Pod，也不能向身份命名空间上传任意文件；需额外验收一种真实部署条件：Local 从启动时就未配置可达的公网数据路由，但仍有本机私有入口；在此条件下证明 Cloud card 可匿名读取、身份与存储绑定一致、本机私有读写成功。该验收条件不表示禁用 Local 的公网访问能力。旧 node-origin 身份不能静默迁移；此前错误 Local-profile 拓扑的通过记录不得用作发布凭证。

- Account bundle 不再包含原始 `alert(` 错误路径；`fetch failed`、
  `provision_refresh_failed` 等错误只能进入页面内的可恢复状态。
- Cloud `/provision/nodes` 生成的 managed provision code 同时包含
  `signalApiUrl`、`routeAccessToken`、`routeAccessTokenExp`、`nodeId` 和
  canonical `spDomain`。Local `/provision/status` 必须拒绝缺少这些字段的旧
  managed provision code，不能把不可用状态报告为成功。
- 生产数据库已具备当前 managed route schema，至少包括
  `cluster_node.pod_base_urls`、`cluster_node.connectivity_status`、
  `cluster_node.last_connectivity_check`、`cluster_node.capabilities`、
  `cluster_node.metadata` 和 `cluster_service_token`。`CREATE TABLE IF NOT EXISTS`
  不会为旧表自动补列，缺失时必须先运行显式迁移。
- Cloud/RC 的 CSS `AccountStorage` 必须等位替换为
  `LoginMethodGuardStorage(DrizzleIndexedStorage(identityDbUrl))`，保留最后一种登录方法的保护。发布门禁必须确认 `identity_store`
  已创建，并且种子账号、WebID 与 Pod 绑定均写入该表；仅看到
  `BaseLoginAccountStorage`/`internal_kv` 日志不能视为身份数据就绪。依赖
  `identity_store` 的查询不得在存储实现未启用时以重试或“同步中”掩盖配置错误。
- Cloud 注册 managed SP 必须在所选访问路径就绪后才报告成功。存在 managed signal
  route 时不得把首启强制绑定到可选的 Cloudflare Tunnel；仅当实际选择的信令、路由、
  DNS 或 tunnel 配置失败时才阻断注册。不得先持久化“已注册”状态再让 Account 页面在
  创建 Pod 时暴露 `fetch failed`；RC 日志中出现所选路径的注册失败必须直接阻断候选版本。
- 本版本已移除 Gateway API Key（`xpod_gw_v1_*`）与为它服务的 locator 密钥
  `XPOD_GATEWAY_LOCATOR_SECRET`：不再有代码签发这类 Key，也不再从 Key 反解 owner 去
  Pod 里校验。任何环境都不需要、也不应再配置该变量；发布门禁不得把它列为必需项，
  配置里残留它不会启用任何功能。存量 `xpod_gw_v1_*` Key 立即全部失效（401），
  只能改用调用者自己的凭据。AI-Connections 的 invocation token
  （`xpod_inv_v1.*`）不在此次移除范围内，短期推理授权行为保持不变。

RC 验收顺序固定为：验证静态 bundle 与 deployed digest → 用同一个 accepted image
启动一次性 Local edition 并注册到 RC Cloud（不得把 Cloud deployment 的端口转发冒充
Local）→ 注册 Cloud 身份并通过 Account profile control 准备独立 Cloud card → 将同一 Cloud WebID 传入 Local prepare，Cloud 核验回执并 finalize Account/storage 绑定 → 从 canonical Pod URL 命中本地最优路径完成
读写 → 用调用者自己的 Solid 凭据换取 AI-Connections invocation token 调用
`/v1/models` → 发出真实 `/v1/chat/completions` 并校验有效内容 → 撤销该调用者凭据并删除 Pod 记录，
验证同一个 invocation token、以及缺失凭据的请求均被拒绝（401）。任一层失败都不得
用下一层或隔离测试的结果替代。

## 操作命令

通过 PR 将已验证的开发分支普通 merge 合入 `staging`（示例）：

```bash
gh pr create --base staging
gh pr merge <pr-number> --merge
```

正常修复继续经过 PR 普通 merge 合入 staging。每个执行的候选会产生新的 immutable 服务镜像、原生
runtime 和桌面候选；失败候选保留为失败证据，不覆盖既有版本。RC 不发布 npm 包，
npm 只在 accepted commit 的 stable tag workflow 中发布。

接受某个 RC 后，在 exact commit 上打 stable tag：

```bash
git tag -s v0.4.0 <accepted-sha>
git push origin v0.4.0
```

不要在未通过 RC 的 commit 上打 tag。不要手动输入 digest 给 release
workflow；stable promotion 只能使用 acceptance artifact 里的 accepted
digest。

## RC 验收凭证

RC 成功后必须存在 artifact name `release-acceptance-${GITHUB_SHA}`，
且其中必须包含 artifact 内文件 `release-acceptance.json`。
stable promotion 校验以下内容：

- stable tag 是 `vX.Y.Z`，且 tag commit 是 workflow source SHA；
- tag commit 属于 `staging`，acceptance 的 source branch 必须为 `staging`；
- tag commit 的 `package.json` version 等于 stable version；
- artifact 的 source SHA、source branch、target version、candidate version
  和 endpoint 与当前 tag 匹配；
- image digest 是 `sha256:<64-lowercase-hex>`；
- required checks 全部 28 项通过：`image`、`service-status`、`oidc`、
  `dashboard`、`protected-route`、`deployed-digest`、`direct-pod`、
  `public-service`、`secret-isolation`、`authenticated-pod`、`pod-read-write`、
  `gateway-key`、`ai-connections`、`models`、`chat`、`rc-pod-sparql`、
  `rc-builtin-models-chat`、`rc-matrix-collaboration`、`rc-browser-consent`、`task-approval`、
  `native-sparql`、`native-public16`、`native-private17`、
  `native-namespace-pull`、`qlever-local`、`package-consumers`、
  `legacy-root-compat` 和 `runtime-mode-matrix`。`desktop` 不在服务凭证中，见"各端独立验收与发布"。

`deployed-digest` 证明 RC Deployment 运行的是 accepted digest，
`direct-pod` 证明 ready Pod 的 imageID 包含同一个 digest。stable tag 只做
exact digest promotion，不重建镜像。

## 失败诊断和恢复

RC 失败时，先看 workflow 的 `Dump diagnostics` 输出。它会收集
deployment、replicaset、pod、service、describe 和当前/previous logs，不会
读取 Secret 内容。

常见硬 blocker：

- GitHub Environment `rc` 不存在或 secret/var 缺失；
- `id-rc`、`pods-rc` 或 `api-rc.undefineds.cn` DNS/Ingress 未指向统一 Gateway；
- RC `APP_ENV_FILE` 复用了生产 domain、database、bucket、Redis DB 0 或凭据；
- logical database or schema、nonzero Redis DB index、object bucket 权限未创建；
- `XPOD_RC_SEED_CONFIG` 缺失、不是 seed account 数组，或没有 Alice/Bob 账号；
- seed Alice/Bob 无法完成浏览器 OIDC 登录，或平台推理及真实产品 canary 验收失败。

修复方式是将修复普通 merge 到 staging，让 candidate workflow 产生新的
RC。不要删除 stable tag 重新试，也不要把失败 digest 手工推进生产。

candidate workflow 的 `cleanup_rc` 在服务、桌面和最终验收全部结束后执行 cleanup，确认本轮 RC 所有权并核对本轮
seed Secret 的部署绑定。全部通过时将 `deployment/xpod-rc` 和存在的 `xpod-rc-inngest`
scale-to-zero 并删除本轮 seed Secret；共享 `statefulset/xpod-rdf-postgres`、`deployment/xpod-inngest` 以及 RC 自己的
`statefulset/xpod-rc-rdf-postgres`/PVC/administrator Secret 都保持运行。本轮 bootstrap Job
只在本轮 nonce 注解与 live UID 都匹配时以 `DeleteOptions.preconditions.uid` 删除，foreign 或
被替换的同名 Job 一律保留，观察/删除/wait 失败不被吞掉。下一次 RC workflow 会重新 apply
overlay、写入 Secret、派生专用 DB host、设置 digest 并等待 rollout。

### 失败排查：先拿到真实错误，再改代码

一次 RC 要一个多小时，**不允许靠"合入—等 RC—看一个失败码"来猜原因**。合入修复前必须已经
看到失败的真实错误（消息、堆栈、HTTP 状态或运行日志），并在本地或保留的 RC 上复现过。

1. **RC 失败时保留现场。** 部署成功但任一验收失败时，`cleanup_rc` 不缩容，只给 `deployment/xpod-rc`
   打上 `xpod.undefineds.co/retained-for-diagnosis=<seed>` 注解，RC 继续对外服务，直到下一个候选部署。
   下一个候选的部署步骤只会回收"注解与自身挂载 seed 一致"的保留 RC（缩容、删除该 seed Secret、
   等待 Pod 消失），然后照常证明 quiescence；其他状态仍一律 fail closed。
2. **读取加密诊断。** 仓库公开，公开日志只给封闭失败码（如 `pod-permission / target-read`）。
   桌面验收失败时，私有目录（`failure-private.json` 里的消息与堆栈、`app-output.private.log`
   里 App 与 runtime 的真实输出）由 `scripts/sealed-diagnostics.cjs` 用仓库变量
   `XPOD_DIAGNOSTICS_PUBLIC_KEY`（RSA 公钥）加密后上传为 `desktop-permission-sealed-<sha>-<attempt>`。
   维护者用私钥解开：

   ```bash
   gh run download <run-id> -n desktop-permission-sealed-<sha>-<attempt> -D /tmp/diag
   node scripts/sealed-diagnostics.cjs open --key ~/.xpod/diagnostics.pem \
     --in /tmp/diag/diagnostics.sealed --out /tmp/diag/open
   ```

   密钥对由 `node scripts/sealed-diagnostics.cjs keygen --private ~/.xpod/diagnostics.pem --public diagnostics.pub`
   生成；私钥只留在维护者本机，公钥写入仓库变量。未配置公钥时该步骤只给 warning，不影响真实失败结论。
3. **在 Mac 上对保留的 RC 本地复现桌面验收**（分钟级，无需任何 Secret；验收会自行在 RC 上注册测试账号）：

   ```bash
   git checkout <source-sha>
   bun install && bun run build:packages
   node scripts/release-candidate.cjs --branch staging --run-number <run-number> \
     --run-attempt <attempt> --sha <source-sha> --apply-root-version
   gh run download <run-id> -n xpod-desktop-macos-<candidate-version> -D desktop/release
   bun scripts/accept-packaged-desktop-permissions.ts \
     --archive "$(ls desktop/release/*-mac.zip)" --version <candidate-version> \
     --source-sha <source-sha> --issuer https://id-rc.undefineds.cn/ \
     --private-directory .test-data/desktop-permission-private \
     --evidence .test-data/desktop-permission-evidence.json
   ```

   真实错误在 `.test-data/desktop-permission-private/`。复现前确认没有其他候选正在占用 RC。
4. **修好后只重跑失败的 job。** 修复只涉及测试/验收脚本时，可以在 GitHub 上对原 run 使用
   "Re-run failed jobs"：保留的 RC、镜像 digest 和桌面产物都不变，重跑 attempt 会按 run id
   认领本 run 部署的 RC，通过后照常缩容。修复涉及产品代码时，仍按"先合入 staging，再出新候选"执行。

桌面构建（`build_desktop_rc`）不依赖已部署的 RC，与服务部署并行；只有 `accept_desktop_rc`
在部署完成后对 RC 执行权限与操作验收，因此桌面验收失败不必等待重新构建。

### 门禁冻结

RC 未恢复为绿色之前，不新增验收步骤、证据类型、预算检查或文件哈希绑定；只允许修复导致失败的
产品缺陷，或修复让失败可诊断的手段。新增门禁必须在 RC 已经稳定通过时单独提出，并说明它能拦住的
真实缺陷。禁止把 workflow 或脚本的字节哈希写进其他源码或测试（这会让任何正常修改都要连锁改哈希）；
现存的 `candidate.yml` 哈希绑定（`qlever-sdk-origin-policy.ts` 及其下游）属于待清理的历史欠账。

手动恢复 RC 时可在同一 namespace 将 Xpod Deployment scale 到 1，然后重新
运行 candidate workflow 做完整验收。

## 生产提升和回滚

stable release workflow 在 promotion guard 通过后执行三件事：

仓库 secret `NPM_TOKEN` 只供 stable release workflow 使用，必须对
`@undefineds.co` scope 具有 read/write 权限，且能首次创建版本所需的平台包。

1. 从 accepted RC run 下载同一个 QLever runtime artifact，将 exact stable
   根包和原生包发布到 `stable-staging`；Node/Bun 公网安装和真实 Local conformance
   全部通过后，才把两个包的 npm `latest` 指向目标版本。
2. 使用 `docker buildx imagetools create` 将 accepted digest 标记为
   `ghcr.io/undefinedsco/xpod:<version>` 和 `ghcr.io/undefinedsco/xpod:latest`，
   不重新构建镜像。
3. 调用 `.github/workflows/deploy.yml`，以
   `ghcr.io/undefinedsco/xpod@sha256:<64-hex>` 的 digest 形式部署生产。

生产 deploy workflow 要求输入 stable SemVer、immutable image digest 和
目标 environment。`cn` 对应 `deployment/xpod-cn`，`co` 对应 `deployment/xpod-co`；
两者部署资源位于 GZ，生产公开域名仍分别为 `.cn`/`.co`。
它会读取目标环境的实际 `Deployment` manifest，按目标
镜像 repository 选出唯一的 service container（`.co` 为 `xpod-co`，`.cn`
为 `xpod`），先捕获该容器的 previous image，再仅对该容器执行 `set image`
提升到请求 digest。service container 由已部署 manifest 推导，不硬编码、
不改名；缺失、歧义或 malformed 时显式失败，普通 sidecar 不受影响。正式
发布不 apply runtime Secret、ConfigMap 或通用 Cloud manifests；现有启动
参数、环境变量、initContainers 和挂载属于环境部署流程，不由镜像提升覆盖。
这也保证 QLever 等已安装的运行配置在 stable 发布后保持不变。
首次部署或配置变更必须由该环境的部署流程单独应用并验收，再进行镜像提升；
此 workflow 要求生产 Deployment 已存在，不承担集群初始化。
公开健康、OIDC、dashboard、settings 401、Kubernetes Deployment image、
ready Pod imageID 和 direct pod health 全部通过后才算部署成功。

如果生产 rollout 或健康门禁失败，workflow 会 rollback 到捕获的 previous
image 并等待 readiness，然后输出 diagnostics。回滚不是新发布；需要修复时
修复先通过 PR 普通 merge 合入 `staging`，重新走 RC 和 stable tag。

## 共享包版本复用与 provenance

同一共享包版本（例如 `@undefineds.co/solid-sdk@0.1.4`）一旦发布即不可变，
stable promotion 不得覆写它。`scripts/publish-workspace-packages.cjs` 对已存在的
版本执行只读复用校验：从 registry 下载该版本的精确 tarball，先按
`dist.integrity` 校验原始字节，再逐项比较完整载荷——成员文件名、类型、权限位、
内容以及 manifest 语义字段。只允许两类构建来源差异：manifest 的 `gitHead`，以及
材料收集器生成的 `dist/materials/{build-provenance,source-inventory,index}.json`
中的 `sourceAuthority.sourceCommit` 和由其变化产生的两个子文件索引摘要。
其余载荷一致时，直接复用已验证的已发布 tarball，不再重新发布或改写其来源记录。

必须区分两个 SHA：

- **accepted root SHA**：本轮 candidate 验收的 exact commit（`github.sha`），
  也是 `npm pack` 注入到 `gitHead` 的值；
- **shared artifact original gitHead**：该共享包版本最初发布时的 commit。

用一个新的 accepted root SHA 重跑时，`gitHead` 和材料中的 `sourceCommit` 会变化，
因此重新打包的 tarball 不要求与已发布版本逐字节相同。比较器须先分别核对两份材料的
原始索引大小和摘要，包括 `build-provenance.json`、`source-inventory.json` 的真实摘要；
再确认三份材料的提交一致、格式符合收集器输出、源文件清单与实际字节对应，才能在
比较时排除上述来源差异。缺失材料走原有逐字节比较，不得获得来源差异豁免。

运行时、类型、CSS、源内容快照、编译器与目标平台、文件集合、权限位以及其他材料
和 manifest 语义字段仍须一致。复用保留发布原件的来源提交，不把它改标为本轮
accepted root SHA。若除上述来源差异外任何内容、成员集合、
权限或 manifest 语义字段（`name`、`version`、`types`、`exports`、`dependencies`、
`peerDependencies`、`optionalDependencies`、`devDependencies` 等）发生变化，或
tarball 损坏、integrity 不匹配、出现重复成员、路径穿越、链接或不受支持的条目
类型，复用校验会 fail closed 并提示提升共享包版本，绝不覆写既有版本。新版本仍
发布 packed tarball，并把发布后的 `dist.integrity` 绑定回 packed 文件的 sha512。

`rc_prerequisites` 在 `bun install --frozen-lockfile` 与 `bun run build:packages`
之后、任何 artifact job 之前运行只读 preflight
`node scripts/publish-workspace-packages.cjs --verify-only`（`XPOD_ACCEPTED_SHA`
为 `github.sha`）：它执行复用、原始完整性与载荷校验，并对精确的混合 tarball
（已存在版本用已验证的已发布字节，新版本用打包字节）运行 clean consumer 检查，
但不发布、不移动 `latest`。没有新版本时该 preflight 不产生任何 registry 副作用。

## 构建耗时与缓存

RC 里最重的一环是 `build_qlever_macos_runtime`（macOS ARM64 原生运行时）。
它现在优先精确复用完整 runtime，命中时不进入编译；原生输入和工具链身份变化或缓存失效
才回到构建路径。每次复用都重新校验摘要并运行原生 smoke，不能复用旧候选的整体验收结论。
此前仅用 ccache 做增量时，构建步曾实测 **23.1 分钟（冷）→ 1.5 分钟（暖）**，暖启动
631 次编译命中 630 次（99.8%，只有 1 次新增未命中），签名的 smoke 验收照常通过。
缓存体积只有约 0.1 GiB，恢复代价可忽略。

**GitHub 的缓存在分支间是隔离的**：一个 run 只能恢复自己分支的缓存和默认分支
（main）的缓存，永远读不到别的分支的。以下为迁移到单一 staging 分支前的历史缓存分析：只在 `release/*` 上跑这个 workflow
时，每条新的 release 分支第一次都是全量冷编译。workflow 已经在 main 上按
`qlever/**` 路径触发来"预热"默认分支缓存，新 release 分支才会一上来就是暖的。
改 QLever 版本或构建脚本会让缓存键轮换，这是有意的：键只决定恢复哪个压缩包，
能不能用由 ccache 自己重新哈希编译器和源码决定，恢复错了最多是一次 miss，
不会产出错误二进制。

`publish_qlever_runtime_sdk` 与 `publish_qlever_local_runtime` 另有 BuildKit
GHA 缓存（scope `qlever-runtime-sdk`）和"复用已有 SDK 镜像"两条增量路径。缓存
暖态下整个 job 约 4 分钟；但**缓存是分支隔离的**，而这条 workflow 只在
`release/*`（或 `workflow_dispatch`）上跑，所以新建 release 分支的第一次仍然是
冷编译（实测 37.5 分钟）。

因此 SDK 侧靠的是**按完整构建输入复用**，而不是预热缓存或裸 tag：

- 普通 SDK 构建走 `normal-build-v1`：完整 canonical 输入身份是 64 hex
  `qlever-inputs-<hash64>`，覆盖 profile/target、`qlever/` 与
  `docker/qlever-runtime-sdk/` 树、`Dockerfile.normal`、`.dockerignore`、
  `scripts/lib/module-artifact-limits.json`、local-runtime Dockerfile、锁文件、
  patch/dependency 与编译器/构建 recipe 字节；12-hex 别名不再是复用权威；
- 复用必须同时命中**保留的 GitHub proof artifact** 中的同一 64-hex 输入身份、
  不可变 OCI digest/manifest/config、SDK 自身 source/run head/run 坐标，以及实际
  linked adapter/runtime 与 smoke gate 收据。proof artifact 与 main artifact 必须
  来自同一受信 candidate workflow run 的实际 producer job；复用前会选择一次并下载
  main artifact，逐字节核对 `materials.json`/`normal-build-proof.json` 成员、index
  的 image/source/input/master tuple 与保留 OCI manifest/config。自洽 index 或同名
  文件本身不是权威；只有 tag、只有 digest 或来源不明的 artifact 都不构成复用证据。
  **没有候选**（`found=false`）才进入普通冷构建；候选存在但 malformed、摘要/OCI/
  source/proof 校验失败或选择器认证失败时，在构建前显式 fail closed，绝不消费该
  候选或静默回退重建；
- 输入变化（源码、patch、依赖、工具链、Dockerfile、context 文件）会使 64-hex
  身份变化并强制重建；显式 `prior_runtime_sdk_digest` 走真实的
  `Dockerfile.normal.incremental`，prior digest、实际 recipe 文件与全部 COPY/
  build-control 输入都进入同一身份，增量构建后重新生成 linked adapter/runtime
  收据；`reuse_identical_inputs=false` 仍可强制重建；
- 显式 `runtime_sdk_tag` 不能只凭 tag 存在复用：service-trixie 必须同时提供同一
  64-hex 输入身份、同一 SDK source 与同一 OCI digest 的 verified normal
  selection/main artifact tuple；缺失或不匹配会在构建前 fail closed（module
  既有 profile 契约不变）；
- SDK 的 build source SHA 与当前 app consumer SHA 分开绑定：复用旧 SDK 不要求
  旧 SDK revision 等于仅 app 变化的新提交，app master 记录 SDK 自己的
  source/run/head 与当前 app 关系；当前候选的兼容通道与 28 项检查与 SDK 解析
  **并行**，其中兼容通道由 `finalize_acceptance` 强制要求（不再挡共享 RC 部署）、28 项检查在部署验收阶段运行，
  不能反过来作为 SDK 解析/构建前置。

**`normal-build-v1` 明确保留与移除的证明**：保留精确 source SHA、profile/target、
完整 64-hex 输入身份、patch/dependency/toolchain recipe 字节、不可变 OCI
digest/manifest/config、GitHub artifact/run origin、app/SDK artifact/master/image
cross-seal、linked adapter/runtime 与既有功能门禁。移除（且明确不声称）逐 syscall
source-read 清单、generated-input causality、toolchain execution trace/lifetime
lease、kernel-enforced read-only 证明。该模型不能证明旧 readonly observer 的
syscall/generation/lifetime 属性，也不把普通构建功能性通过表述为这些属性通过。
`SDK1..92` 与 `observer1..64` 历史 tuple 保持字节冻结；observer 仅保留为显式
`workflow_dispatch` 诊断路径，不再是普通 candidate SDK 发布的前置。

普通 SDK 的 local runtime 验收使用 `normal-runtime-v1`，不再调用要求旧
`profile/inputs.json`、ptrace 或 lifetime lease 的收集器。验收保留同一
source/run/target、SDK 输入身份与不可变镜像、runtime 镜像/config、完整运行文件
清单，以及真实执行并等待结束的功能测试原始输出；SOURCE、ABI、LEGAL 和候选
产品检查仍须分别通过。该模型只提供声明的构建输入范围，不声称逐输出的 syscall
读取或生成因果。异步 runtime 的测试必须逐条等待查询结果，全部返回后才能发送
shutdown；提前关闭会取消仍在排队的查询。失败时保留独立诊断附件，并撤销未完成的
master，诊断附件不能作为发布通过的证据。

服务镜像的逐文件 SOURCE/LEGAL/ABI 推导审计与上述 SDK/原生验证分开：仅在手动运行 candidate 时显式勾选 `service_source_diagnostics` 执行，结果作为独立诊断保留，不再作为共享 RC 部署或最终验收的前置。诊断失败仍记录失败，不授予 `wholeServiceSourceVerified`、`serviceAbiVerified` 或 `legalCoverageVerified`。最终验收单独披露这一范围；既有 SDK/原生验证、18 路兼容、不可变源码和镜像绑定，以及全部 28 项服务检查仍须通过（桌面另有独立凭证）。原生兼容测试不等价于完整镜像 ABI 推导审计。

强制取证步骤独立生成 source/manifest/registry/pack/runtime 原件与规范 master。可选 ABI 诊断复用同一组不可变绑定参数，另取独立的 120 秒窗口和临时目录；只在该采集进程中设置 `RUNNER_TEMP`，满足原件采集器的目录归属约束。诊断采集和附件上传都设为 `continue-on-error`，不改变强制取证的输出或状态。诊断原件单独上传为 `candidate-service-abi-diagnostic-*`；可选观察 job 不传 `--require-qualification`，未完成的整镜像推导如实输出未验证状态及 pending 原因。

**并行度按机器实测决定，不再手写**：

| 作业 | runner | 实测 | 并行度 |
|---|---|---|---|
| `build_qlever_macos_runtime` | `macos-15-arm64` | `cpus=3`、内存 7 GiB | 推导为 3（= 每 2 GiB 一个作业的上限，也是核数）；值由 `Resolve build parallelism` 步骤算出并打进日志 |
| `publish_qlever_runtime_sdk` | `ubuntu-24.04` | BuildKit 日志 `CPUs: 4` | 4（与 Dockerfile 默认值一致；此前 workflow 把它覆盖成 2，只用了一半机器） |

macOS 那条原先硬编码 3——实测证明这台机器**本来就没有欠并行**，改成推导是为了
让更大的 runner 不被静默浪费，并把依据写进日志。SDK 那条则是真的只用了一半。

SDK 冷编译（BuildKit 无缓存）的实测对比——同一镜像、同一 runner，只差并行度：

| 运行 | 并行度 | persist 步 | Job 合计 |
|---|---|---|---|
| `35493311659`（0.4.12 首个 RC） | 2 | 36.7 min | 39.3 min |
| `35508765168` | 4 | 33.7 min | 36.4 min |

即约 **8%**，不是翻倍：那一步里 apt 安装、取源、cmake configure 也占时间，编译并非
唯一瓶颈；稳态成本看暖缓存（同分支重跑 persist 步 0～0.1 min、整个 job 3～4 min）。
**身份不受影响**：`-j4` 构建出的镜像与 `-j2` 版（RC）的 `.xpod-build-identity` 与
`.xpod-build-contract.json` **逐字节相同**（contract 只记录基础镜像、cmake 开关与
工具链版本，本来就不含并行度）。

## 本地验证

发布相关改动提交前至少运行：

Node 发布与工具测试使用独立的 `node:test` runner，不包含在 Vitest 单元测试中。
普通 PR CI 会在单元测试前运行全部 `tests/scripts/*.node-test.cjs` 和
`tests/scripts/*.node-test.mjs`，避免 workflow 契约漂移直到 RC 才暴露。

```bash
node --test tests/scripts/*.node-test.cjs tests/scripts/*.node-test.mjs
bun run test -- \
  tests/scripts/release-candidate.test.ts \
  tests/scripts/release-acceptance-manifest.test.ts \
  tests/scripts/render-rc-manifests.test.ts \
  tests/scripts/rc-deployment-manifest.test.ts \
  tests/scripts/candidate-workflow.test.ts \
  tests/scripts/release-promotion-workflow.test.ts \
  tests/scripts/deploy-workflow-health-gate.test.ts \
  tests/scripts/production-diagnostics-workflow.test.ts \
  tests/scripts/release-docs.test.ts \
  tests/scripts/prepare-rc-authenticated-smoke.test.ts
bunx github-actionlint .github/workflows/build-qlever-macos-runtime.yml .github/workflows/candidate.yml .github/workflows/release.yml .github/workflows/deploy.yml
bun run build:ts
bun run test:integration
```

`bun run test:integration` 会运行 lite 和 full 集成链路。若 Docker、数据库或
本机网络权限缺失，记录真实失败输出；不要把未运行的集成测试写成通过。

### 本地安装包前置门禁

桌面版本发布前，必须先构建候选 DMG/ZIP，实际安装 DMG，使用安装后的应用完成本地 full 验收；通过后才继续发布。开发启动、仅解压 ZIP、单元或隔离集成测试不能替代安装后的完整登录、Consent、会话复用与业务链路验收。安装隔离、产物一致性和清理规则见 [桌面权限验收](testing/desktop-permission-acceptance.md)。

## RC 专用 PostgreSQL 与受保护边界

RC 使用专用 `statefulset/xpod-rc-rdf-postgres`（独立 PVC、Service 与 administrator Secret），
共享生产 `xpod-rdf-postgres` 及其数据永不重置、升级或删除。任何 RC 变更前必须先通过
17 semantic + 6 wire 的 installed-image conformance、同 PG17 full integration、Private17
admission（由候选自己的 `private17_admission` 作业在镜像构建后自动触发 xpod-pro 私有生产器并取回，
不再人工设置仓库变量，需要仓库密钥 `XPOD_PRO_ACTIONS_TOKEN`，见 `docs/testing/joint-installed-admission.md`）
和 namespace pull preflight；然后 fail-closed quiescence 通过才允许 bootstrap Job
DROP/CREATE 专用实例上的逻辑库 `xpod_rc`。bootstrap Job 名为
`xpod-rc-postgres-bootstrap-<run>-<attempt>`，只在 ownership 注解与 live UID 同时匹配时用
`DeleteOptions.preconditions.uid` 删除；清理同样保留 RC StatefulSet、PVC 和 administrator Secret。
bootstrap 创建非超级用户 `xpod_rc`（`NOSUPERUSER NOCREATEROLE NOCREATEDB`）并在每轮
`ALTER ROLE` 后用该密码真实认证。两个扩展不提供任何 GRANT，故 bootstrap 在安装扩展后只对
schema `xpod_rdf` 授予应用所需的最小 `USAGE`/表 DML/sequence 权限及同 schema 的 default
privileges，grantee 仅 `xpod_rc`：没有 `PUBLIC`、`GRANT ALL`、superuser/createrole/createdb、
ownership 转移或 `REASSIGN OWNED`。controller 的 parser 错误只报配置键，不携带原始 URL、
密码、`error.input`/`cause` 或 decoder 文本；合法 percent-encoded 凭据逐字节保留。
administrator 凭据与 PVC 一起保留，撤销必须按 `deploy/sealos/rc/RC-POSTGRES-ADMIN.md`
同时删除 StatefulSet、PVC 和两个 Secret；部分撤销不能收回旧密码。既有 production
backup/full-restore 证明不等于 RC 产品验收，工具或夹具通过也不能替代真实部署回执。详见
[受保护部署边界](testing/protected-rc-deployment.md)。


兼容 Bun 通道另存受限 `registry.metadata.json`：从 `createRegistry.publishedMetadata()` 读取真实 PUT 后已经解析、移除 `_attachments` 的记录，保留 exact version 的 name/version/运行依赖/bundle 字段及 dist integrity/shasum，URL 只保哈希。记录哈希来自该解析对象的 JSON 序列化，**不是原始 HTTP body 哈希**；原 wire bytes 未保留。它与原 tgz SHA/字节、`install.manifests.json` 的原件及 selectedInput 绑定，比较字段缺失或变化但不修补 registry 供给。安装失败仍保留这份诊断，未成功发布记录、绑定不符或超过 1 MiB 时记固定 unavailable；不提供安装成功、resolver 父边或发布资格证明。
