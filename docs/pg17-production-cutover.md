# PG17 + QLever 生产切换清单

把 RC 已验收的 PG17 + QLever 组合换到生产 CO/CN。每一步要么只读，要么可回滚；标 **[授权]** 的步骤要先取得发布负责人明确同意。发布与回滚的通用规则以 [`RELEASE.md`](RELEASE.md)「生产提升和回滚」为准；引擎拆分的背景见 [`rdf-engine-deployment-split.md`](rdf-engine-deployment-split.md)。

## 0. 已知事实（2026-12-09）

| 项 | 值 | 来源 |
|---|---|---|
| 已验收 staging | `132ff87aa`，RC [48174746625](https://github.com/undefinedsco/xpod/actions/runs/48174746625) 全绿（private17 准入、部署、三模式、桌面） | candidate.yml |
| 已验收 PG 镜像 | `ccr.ccs.tencentyun.com/undefineds/xpod-rdf-postgres@sha256:08c6d0bd…c2f4`（#339） | `NATIVE_PG_IMAGE` |
| 生产 PG 工作负载 | `statefulset/xpod-rdf-postgres`（GZ，命名空间 `ns-iknkxtc8`，20 GiB PVC，`PGDATA=/var/lib/postgresql/data/pgdata`），镜像 `@sha256:ba4a58e3…`（11-15 起） | `deploy/sealos/cloud/xpod-rdf-postgres.yaml`、`PG_REGISTRY_AUTHORITY_IMAGE` |
| 生产服务 | `deployment/xpod-co`、`deployment/xpod-cn`，同在 `ns-iknkxtc8`，镜像 `ghcr.io/undefinedsco/xpod@sha256:ff86d0ef…`（早于 #318） | `diagnose-production.yml` cn，2026-12-08 |
| 新镜像的 Cloud 配置 | `config/cloud.json` 固定 `options_nativeSparqlEnabled: true`：Cloud 启动即探测 `xpod_rdf.native_sparql_capabilities()`，缺扩展直接失败 | #318 |
| stable 发布的范围 | 只对服务容器 `set image`，**不**应用 ConfigMap、Secret、数据库或 Cloud manifests | `RELEASE.md` |

由最后两行推出本清单的核心顺序：**先让生产数据库具备 PG17 + `vector`/`xpod_rdf`/`xpod_qlever`，再提升服务镜像。** 反过来，生产 Cloud 会和修复前的三模式验收一样报 `schema "xpod_rdf" does not exist`。

## 1. 摸底（只读，必须先完成）

用 Sealos 控制台下载的 kubeconfig（`ns-iknkxtc8`），或给 `diagnose-production.yml` 补只读查询。

- [ ] **生产实际连的是哪个库**：读 `xpod-co`、`xpod-cn` 运行 Secret 中 `CSS_IDENTITY_DB_URL`、`CSS_SPARQL_ENDPOINT` 的主机名，只记录主机和库名，不外传凭据。确认是 `xpod-rdf-postgres` Service，还是 Sealos 托管库或其他实例。
- [ ] **该库的版本与扩展**：`SELECT current_setting('server_version_num');`、`SELECT extname, extversion FROM pg_extension;`，确认是否已有 `vector`、`xpod_rdf`、`xpod_qlever`。
- [ ] **`ba4a58e3` 镜像的 PG 主版本**：`kubectl -n ns-iknkxtc8 exec xpod-rdf-postgres-0 -- postgres --version`。
- [ ] **数据量**：`SELECT pg_size_pretty(pg_database_size(current_database()));`，以及 PVC 剩余空间，用于估算备份时间和停写窗口。
- [ ] **两边额外挂载的配置**：`configmap.co.yaml` 等现场 ConfigMap、`.co`/`.cn` 覆写，有没有与 `config/cloud.json` 冲突的 SPARQL/引擎项（#318 待验收项）。

结果决定走 2A 还是 2B，填回本节后再继续。

## 2A. 生产已在 PG17 的 `xpod-rdf-postgres` 上（只换镜像）

- [ ] **备份**：`pg_dump -Fc` 全库 + `pg_dumpall --globals-only`，归档摘要另存集群外；PVC 能打快照就再打一份。
- [ ] **[授权] 换 PG 镜像**：StatefulSet 镜像 `ba4a58e3` → `08c6d0bd`（manifest 与 `deploy/sealos/cloud/xpod-rdf-postgres.yaml` 同步修改并走 PR），单副本滚动，等 `pg_isready`。
- [ ] **扩展升级**：`CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS xpod_rdf; CREATE EXTENSION IF NOT EXISTS xpod_qlever;`，已存在的执行 `ALTER EXTENSION … UPDATE;`。
- [ ] **ABI 检查**：`SELECT xpod_rdf.native_sparql_capabilities();` 返回 ABI 1。
- [ ] **旧服务仍正常**：`ff86d0ef` 的服务在新库上读写正常（公开健康、登录、Pod 读写），再进入第 3 步。

## 2B. 生产在 PG16 或其他库上（大版本迁移）

- [ ] **先合入 #44**：PG16 受保护备份导出，在独立的空 PG17 上恢复并逐项对比（数据、目录、角色、属主、ACL、序列、大对象）。
- [ ] **演练**：用生产备份在隔离的 PG17（`08c6d0bd`）上跑一遍 #44 的完整导出 → 恢复 → 对比，并记下耗时。
- [ ] **[授权] 维护窗口**：公告停写。`xpod-co`、`xpod-cn` 缩到 0 或进入只读，保证导出后不再有写入。
- [ ] **正式迁移**：导出 → 恢复到 `xpod-rdf-postgres`（`08c6d0bd`）→ 对比全部通过 → 安装三个扩展 → ABI 检查。
- [ ] **[授权] 切连接**：更新两个服务的运行 Secret（`CSS_IDENTITY_DB_URL`、`CSS_SPARQL_ENDPOINT`）指向 PG17，由环境部署流程单独应用；旧 PG16 保持只读、不删除。

## 3. [授权] 服务发布

- [ ] staging 已验收 SHA（`132ff87aa` 或更新的全绿 RC）按 `RELEASE.md` squash 同步到 `main`。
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
- 本清单只依据仓库与只读诊断写成；第 1 节的结果出来前，2A/2B 不能确定。
