# 退役逐文件源码登记

2026-11-28 用户决定（方案 1）：服务与模块一起退役“已审源码代际逐文件登记”。本文是动手前的删改清单，范围、保留项和验收以此为准。

## 1 为什么

- 实测：只给几个模块构建文件加一行注释、给 CLI/client 的 `package.json` 加一个字段，就有 81 个测试文件变红（10 个 vitest、71 个 Bun），其中约 45 个是服务镜像 QLever SDK 的源码代际登记——服务的“当前规范源码集合”包含模块文件与 CLI/client 清单，两者在根上焊在一起。
- 成本：pi 升级为改依赖做了一轮登记（一个提交 76 个文件）；2026-10-01 以来 staging 约三分之一的提交在改准入目录。

## 2 替代依据

`staging` 受 PR 审查与必需检查保护。一个产物由本仓库指定工作流在 `staging` 的某个提交上产出，就说明该提交的工作流与源码已经过审查。因此来源校验只核对身份事实，不再核对“文件哈希是否在登记清单里”。

## 3 保留

| 项 | 说明 |
|---|---|
| 来源身份校验 | `github-origin.ts` 的 `observeGitHubOrigin`：仓库、工作流路径、事件、`staging` 分支、运行号与尝试号、提交 SHA、产物名与 digest、作业状态 |
| 服务 RC 的真实验收 | QLever 原生一致性、Private17、部署与用户流、三模式验收、桌面构建与验收 |
| 镜像与产物摘要 | RC 接受的镜像 digest、stable tag 绑定已验收的 staging SHA（`docs/RELEASE.md`） |
| 模块发布 v2 | 包检查、安装验收、npm provenance 与回读（`docs/module-publication-v2.md`） |
| 冻结的已发布历史 | 已发布版本的证据不改写；只在确认无读取方后整体删除 |

## 4 修改

| 位置 | 修改 |
|---|---|
| `github-origin.ts` `observeGitHubOrigin` | 去掉三处登记比对：工作流哈希须在 `reviewedWorkflowVersions`；`stagingPushWorkflowSha256(s)`；`sourceBindings` / `sourceBindingGroups` 的逐文件哈希。保留全部身份事实检查。源码组还携带作业契约（作业名、前置作业、SDK 外层执行器授权），所以不删组：已登记的历史树仍按哈希选中自己的组，其余一律用最新（当前）组的契约；登记文件在新提交上不存在时跳过 |
| 来源策略表（`github-origin.ts`、`qlever-sdk-origin-policy.ts`） | 暂保留：数据仍用于给历史运行选组与提供作业契约，不再阻断新改动。整体删除放到旧模块发布路径移除之后 |
| `module-source-phases.ts` | 去掉“完整源码配方须与登记一致”（`controlledApiSourceRecipe`）与 producer 哈希白名单（`reviewedModuleProducerSource`）；保留阶段计划与回执的机械校验。白名单已删除（2026-12-06）：API 生产脚本的哈希只用于选中已登记的历史代际，其余一律按当前的父元数据预览代际处理（`parentMetadataProducer`） |
| `source-rules.ts`、`consumer-observer-policy.ts` | 去掉对登记源码组与 `consumer-execution-current.json` 的比对。#245 漏掉的 `verifyCliInputSet` 已补上（2026-12-02）：不再要求 CLI 生产者、`afs-publication-command.cjs`、`cli-package.yml` 等的哈希在已审查组里，只保留输入集完整性与生成清单一致性；`cli-source-version-groups.tiny.test.ts` 与三个“未审查即拒绝”用例随之删除 |

## 5 删除

| 项 | 说明 |
|---|---|
| 登记数据 | `consumer-execution-current.json`、`consumer-execution-*-snapshot.json`、`*-pre*.json` 等代际快照，及测试夹具中的 `*.original.json` 登记副本。第一轮（本 PR）先删登记测试，数据随后清理 |
| 登记测试 | 第 1 节的 81 个测试文件中只检验“登记/代际/规范集合与实际字节一致”的部分（`*-registration.tiny.test.ts`、`sdk8x-*-binding`、`controller6x/7x`、`refused-caller`、`staging-product-origin` 等）；同时检验行为的测试改写为只测行为 |
| 旧模块发布路径 | 入口已删除（2026-11-29）：`independent-publication.yml`、`-wave`、`independent-archive-consumer.yml`、`independent-registry-consumer.yml`、`ci.yml` 的 `publication-control`/`independent-publication` 作业、`publication-control-input.cjs`。**库代码暂留**：按 import 闭包分析，旧路径用到的 213 个文件里 207 个也被服务准入（QLever SDK 发布、服务 RC）在运行时引用；只属于旧路径的 `run-independent-publication.ts`、`publication.ts`、`publication-executor.ts`、`publication-wave.ts`、`product-consumer-original-inventory.ts` 仍被共享代码以类型或策略表字符串引用。Inngest 构建辅助（`inngest-controlled-*`、`controlled-native-material.ts` 等）同样被服务准入的 `module-source-phases.ts` 等在运行时 import。删除这些需要先把服务准入与模块发布准入拆开，作为单独一步 |

## 6 步骤

1. 修改来源校验与策略表（第 4 节），跑服务 RC 用到的脚本单测。
2. 删除登记数据与登记测试（第 5 节），全量 `tests/scripts` 通过。
3. 用一次真实的 staging RC 验证：部署、用户流、三模式、桌面全部通过；`release.yml` 中依赖来源校验的步骤（如 `release-gate-evidence`、`package-smoke-install`）正常。
4. 更新文档：`docs/RELEASE.md`、`docs/module-distribution.md` 中关于登记的段落；`CLAUDE.md` 若有相关约定一并更新。

## 7 验收

- 给模块构建文件或 CLI/client 清单做无害修改后，`tests/scripts` 不再因登记变红。
- 一次 staging RC 端到端通过；下一次 stable 发布不需要任何登记。
- 改依赖（`package.json`/`bun.lock`）或升版本不再需要登记提交。

## 8 S6：整体删除旧准入（2026-12-06 起）

RC 恢复绿色（47672037270）后执行。2026-12-06 盘点时，CI 与发布流程里仍在运行时使用 `scripts/lib/independent-admission` 的只有下列几处；其余代码只服务已删除的旧发布路径和登记测试。

| 步骤 | 内容 | 状态 |
|---|---|---|
| 1 | 删除 RC 中只在手动勾选时运行、允许失败、无下游读取的整镜像来源审计（`observe_service_sdk_source` 作业、两个 ABI 诊断步骤），去掉 RC 对 `check-candidate-service-sdk-source.ts` 的最后一处引用 | #297 |
| 2a | 把仍被活跃打包使用的纯函数迁出：许可文本判定（`verifyMitGrantText`、`verifyIscGrantText`、`explicitLicenseConflicts`）、注册表原件解析（`inspectRegistryLegalArchive`、`registryLegalLockEntries`、`REGISTRY_LEGAL_ORIGINAL_LIMITS`）与 `PUBLICATION_DISK_LIMITS`。旧文件改为从新位置导入，不留第二份。新位置：`scripts/lib/legal-grant-text.ts`、`scripts/lib/registry-legal-archive.ts`、`scripts/lib/publication-disk-budget.ts` | #299 |
| 2b | 把 `normal-sdk-gates.json` 移出旧目录（它是 SDK 输入，移动会触发一次 SDK 重建）；新位置 `qlever/normal-sdk-gates.json` | #300 |
| 2c | SDK 证明复用换成独立的小校验：证明与主产物须来自本仓库 `staging` 上 SDK 发布工作流的成功运行，产物摘要与索引一致；不再依赖旧目录（`scripts/lib/qlever-sdk-normal-selection.ts`） | #301 |
| 2d | `exactVersion` 迁到 `scripts/lib/publication-manifest.ts`，API 模块生产脚本不再导入旧目录 | #302 |
| 2e | 旧根包兼容检查（`legacy-root-compat.yml`）的 AFS 供应改为同次运行内取件：Bun 作业用 `actions/download-artifact` 按产物 ID 下载，生产作业输出供应索引的 sha256，`scripts/legacy-root-afs-supply.ts` 核对索引摘要和运行坐标后交给原有的 `verify()`（封闭清单、逐文件摘要）。不再调用 `acquire-independent-product-input.ts` 与 `legacy-root-artifact-context.cjs`；它们的旧入口在第 3 步整体删除 | #303 |
| 2f | CSS、AFS 迁到 `module-release`，取代 `module-installed-consumer.yml` → `prepare-module-consumer-plan.ts` → `project-*-product-input.ts` 这条旧消费链路。它是旧 CSS/AFS 模块产物唯一的验证，删除前必须先有替代 | #304、#305、#307：CSS（darwin-arm64）与 AFS（四平台）的 check 运行已在 staging 上走通；CSS 的 check 待 `@undefineds.co/models` 发布带许可证的 0.2.65 后复跑 |
| 3 | 2f 完成后，删除 `scripts/lib/independent-admission`、只服务它的入口脚本与工作流（`module-installed-consumer.yml` 及其消费链路、`legacy-root-artifact-context.cjs`、`independent-release-prepare.yml`、`pi-durable-module-product.yml`、`check-candidate-service-sdk-source.ts`、`acquire-independent-product-input.ts`、`run-independent-publication.ts`、`scripts/pi-durable` 旧打包链路等）、模块目录中仅为历史记录保留的 `pi-durable` 条目，以及登记测试与夹具；同时去掉 QLever 只读路由里内联的文件哈希钉（或退役该路由），以及 `afs-publication-command.cjs` 中指向 `run-independent-publication.ts` 的放行分支 | 本 PR。用导入图核对可达性后删除；保留仍被现行脚本读取的部分（`collect-api-release-input.ts`、`lib/physical-pack-receipt.ts`、`lib/service-workspace-build-scope.json`）。尚未处理：模块目录的 `pi-durable` 条目（唯一的库种类示例）、QLever 只读路由的内联哈希钉 |
| 4 | 一次 staging RC 端到端通过，再更新 `docs/RELEASE.md`、`docs/module-distribution.md` | 待做 |
