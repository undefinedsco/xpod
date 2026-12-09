# PG17 + QLever 生产切换清单

把 RC 已验收的 PG17 + QLever 组合换到生产 CO/CN。每一步要么只读，要么可回滚；标 **[授权]** 的步骤要先取得发布负责人明确同意。发布与回滚的通用规则以 [`RELEASE.md`](RELEASE.md)「生产提升和回滚」为准；引擎拆分的背景见 [`rdf-engine-deployment-split.md`](rdf-engine-deployment-split.md)。

## 0. 已知事实（2026-12-10，北京时间）

| 项 | 值 | 来源 |
|---|---|---|
| 已验收 staging | `6701f2cc16eccb1fd64915a7a47b96197c153b07`，RC [48281467279](https://github.com/undefinedsco/xpod/actions/runs/48281467279) 全绿（Private17 准入、部署、三模式、桌面） | candidate.yml |
| 已验收 PG 镜像 | `ccr.ccs.tencentyun.com/undefineds/xpod-rdf-postgres@sha256:08c6d0bd…c2f4`（#339） | `NATIVE_PG_IMAGE` |
| 生产 PG 工作负载 | `statefulset/xpod-rdf-postgres`（GZ，命名空间 `ns-iknkxtc8`，20 GiB PVC，`PGDATA=/var/lib/postgresql/data/pgdata`），镜像已从 `@sha256:ba4a58e3…` 切到 `@sha256:08c6d0bd…c2f4` | [切换后读回](https://github.com/undefinedsco/xpod/actions/runs/48343083813)、[声明式 pin #357](https://github.com/undefinedsco/xpod/pull/357) |
| 生产服务 | `deployment/xpod-co`、`deployment/xpod-cn`，同在 `ns-iknkxtc8`，镜像 `ghcr.io/undefinedsco/xpod@sha256:ff86d0ef…`（早于 #318） | `diagnose-production.yml` cn，2026-12-08 |
| 新镜像的 Cloud 配置 | `config/cloud.json` 固定 `options_nativeSparqlEnabled: true`：Cloud 启动即探测 `xpod_rdf.native_sparql_capabilities()`，缺扩展直接失败 | #318 |
| stable 发布的范围 | 只对服务容器 `set image`，**不**应用 ConfigMap、Secret、数据库或 Cloud manifests | `RELEASE.md` |

由最后两行推出本清单的核心顺序：**先让生产数据库具备 PG17 + `vector`/`xpod_rdf`/`xpod_qlever`，再提升服务镜像。** 反过来，生产 Cloud 会和修复前的三模式验收一样报 `schema "xpod_rdf" does not exist`。

## 1. 摸底（只读，必须先完成）

用 Sealos 控制台下载的 kubeconfig（`ns-iknkxtc8`），或给 `diagnose-production.yml` 补只读查询。

- [x] **生产实际连的是哪个库**：读 `xpod-co`、`xpod-cn` 运行 Secret 中 `CSS_IDENTITY_DB_URL`、`CSS_SPARQL_ENDPOINT` 的主机名，只记录主机和库名，不外传凭据。确认是 `xpod-rdf-postgres` Service，还是 Sealos 托管库或其他实例。
- [x] **该库的版本与扩展**：`SELECT current_setting('server_version_num');`、`SELECT extname, extversion FROM pg_extension;`，确认是否已有 `vector`、`xpod_rdf`、`xpod_qlever`。
- [x] **`ba4a58e3` 镜像的 PG 主版本**：`kubectl -n ns-iknkxtc8 exec xpod-rdf-postgres-0 -- postgres --version`。
- [x] **数据量**：`SELECT pg_size_pretty(pg_database_size(current_database()));`，以及 PVC 剩余空间，用于估算备份时间和停写窗口。
- [x] **两边额外挂载的配置**：`configmap.co.yaml` 等现场 ConfigMap、`.co`/`.cn` 覆写，有没有与 `config/cloud.json` 冲突的 SPARQL/引擎项（#318 待验收项）。

盘点确认本次走 **2A**。CO 与 CN 的 Identity 和 SPARQL 分别连接同一 StatefulSet 的 `xpod_co`、`xpod_cn`。切换前实测 PostgreSQL 17.12，两库均安装 `vector 0.8.6`、`xpod_rdf 0.2.0`、`xpod_qlever 0.4.0`。CO 数据库 20,543,155 字节，CN 数据库 13,626,586,803 字节，20 GiB 源 PVC 当时余 6,962,480 KiB。两个环境均挂载启用原生 SPARQL 的企业配置，CN 还挂载 Cloud runtime 配置。 [CO 连接与扩展](https://github.com/undefinedsco/xpod/actions/runs/48243889407) · [CN 连接与扩展](https://github.com/undefinedsco/xpod/actions/runs/48243889573) · [CO 配置](https://github.com/undefinedsco/xpod/actions/runs/48244336839) · [CN 配置](https://github.com/undefinedsco/xpod/actions/runs/48244334304) · [生产资源读回](https://github.com/undefinedsco/xpod/actions/runs/48244099578)

## 2A. 生产已在 PG17 的 `xpod-rdf-postgres` 上（只换镜像）

- [x] **备份与独立恢复**：本轮物理备份通过文件和 WAL 校验。目标镜像在独立 PVC 启动成功，并生成全库逻辑归档和 globals，归档保留在恢复卷。逻辑归档摘要 SHA-256 为 `7dd15528b2c84dbde732629f4f451c8422315e92b578f6686d3a8f35b98e6df8`。 [物理备份](https://github.com/undefinedsco/xpod/actions/runs/48335652150) · [独立恢复](https://github.com/undefinedsco/xpod/actions/runs/48339332953)
- [x] **[授权] 换 PG 镜像**：停写后在原 StatefulSet、PVC 和 PGDATA 上从 `ba4a58e3` 切到 `08c6d0bd`，比对五库目录、序列、扩展和 system identifier。首次恢复副本请求被 Kubernetes 拒绝。复核生产 PG 后恢复 CO、CN、AI Gateway 和 Inngest，均 1/1 Ready，维护锁已释放。 [切换](https://github.com/undefinedsco/xpod/actions/runs/48342192951) · [恢复写入](https://github.com/undefinedsco/xpod/actions/runs/48343083813) · [配置 #357](https://github.com/undefinedsco/xpod/pull/357)
- [x] **扩展升级**：两个库的 `vector` 已更新至 0.8.7。现有 `xpod_rdf` 和 `xpod_qlever` 满足目标 ABI。 [扩展更新及读回](https://github.com/undefinedsco/xpod/actions/runs/48348037491)
- [x] **ABI 检查**：新镜像上两库均返回 ABI 1、ready。独立恢复库另外通过了应用使用的 SPARQL SQL 入口、向量距离与 PostgreSQL 文本匹配。 [生产 ABI](https://github.com/undefinedsco/xpod/actions/runs/48343083813) · [独立恢复库查询](https://github.com/undefinedsco/xpod/actions/runs/48350598526/job/148469761235)
- [ ] **旧服务仍正常**：`ff86d0ef` 的 CO/CN 公开健康与 OIDC 等 16 项直连检查已通过。生产专用测试账号的登录、Pod 写入、读回和删除仍待完成。

## 2B. 生产在 PG16 或其他库上（本轮不适用）

- [ ] **先合入 #44**：PG16 受保护备份导出，在独立的空 PG17 上恢复并逐项对比（数据、目录、角色、属主、ACL、序列、大对象）。
- [ ] **演练**：用生产备份在隔离的 PG17（`08c6d0bd`）上跑一遍 #44 的完整导出 → 恢复 → 对比，并记下耗时。
- [ ] **[授权] 维护窗口**：公告停写。`xpod-co`、`xpod-cn` 缩到 0 或进入只读，保证导出后不再有写入。
- [ ] **正式迁移**：导出 → 恢复到 `xpod-rdf-postgres`（`08c6d0bd`）→ 对比全部通过 → 安装三个扩展 → ABI 检查。
- [ ] **[授权] 切连接**：更新两个服务的运行 Secret（`CSS_IDENTITY_DB_URL`、`CSS_SPARQL_ENDPOINT`）指向 PG17，由环境部署流程单独应用；旧 PG16 保持只读、不删除。

## 3. [授权] 服务发布

- [ ] staging 已验收 SHA（见 §0）按 `RELEASE.md` squash 同步到 `main`。
- [ ] 在已验收 SHA 上打 stable tag `vX.Y.Z`。`release.yml` 复用同一镜像 digest，经 `deploy.yml` 对 `co`、`cn` 分别 `set image`，失败自动回滚到 `ff86d0ef`。
- [ ] 先 `co` 后 `cn`，或按发布负责人指定的顺序，一次一个环境。

## 4. 验收

- [ ] `diagnose-production.yml`（`co`、`cn`）：新镜像 digest、Pod Ready、重启 0、日志无 `Native SPARQL requires ABI version 1`。
- [ ] 公开健康、OIDC discovery、登录、Pod 资源读写、SPARQL 查询。
- [ ] 全文与向量检索各跑一个真实查询。
- [ ] AI 链路按 `CLAUDE.md` 的四层分别验收：Pod 读写、Gateway 客户端认证、`/v1/models`、`/v1/chat/completions`。
- [ ] 桌面：已发布的稳定版桌面能登录 Cloud，Local 配对正常。

## 5. 回滚

| 出错位置 | 回滚 |
|---|---|
| 服务发布 | `deploy.yml` 自动回滚到 `ff86d0ef`；手动：`kubectl -n ns-iknkxtc8 set image` 回 previous image。旧镜像不依赖 `xpod_rdf`，PG17 新库上也能跑 |
| 2A 换 PG 镜像 | StatefulSet 镜像改回 `ba4a58e3`；扩展降级不可行时用第 2A 步备份恢复 |
| 2B 迁移 | Secret 指回保持只读的 PG16，解除只读；切换后写入 PG17 的数据需另行导回，所以 2B 的验收要在恢复写入前完成 |

## 6. 归属

- 数据库、扩展与 QLever：RDF 引擎线（#318、#339、#342）。
- 服务发布与 tag：发布负责人。**[授权]** 步骤需其明确同意。
- 第 1 节的现场读回确定本次走 2A。应用发布及生产验收以第 3、4 节逐项读回为准。
