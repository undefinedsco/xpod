# RDF 查询引擎的部署分工：本地 RDF-3X + SQLite，服务 QLever + PG

状态：草案（2026-12-07），待评估结果后定稿。上位规范是 [`rdf-engine-spec.md`](rdf-engine-spec.md)；本文只定部署分工与改造顺序，不改内核契约。

## 1 目标

- 本地（桌面、CLI 的 CSS 模块）不带原生查询引擎：SPARQL 由 RDF-3X 内核在 SQLite 上执行，FTS / VEC 照旧由 SQLite 执行。
- 服务（镜像，Linux）用 QLever 执行 SPARQL，事实数据仍在 PostgreSQL。
- 引擎只靠配置切换，切换不改变 CSS 的打包与发布。

## 2 两个维度

存储与执行是两件事，不是"两套引擎二选一"：

| | SQLite（本地） | PostgreSQL（服务） |
|---|---|---|
| RDF-3X 内核：JS 规划、SQL 下推执行 | `SolidRdfEngine` + `Rdf3xIndex` | `PostgresRdfEngine`（RDF-3X stats、`pg-hot-operators`） |
| QLever 原生执行 | 本地配置当前用法（`LocalQleverNativeSparqlClient`） | `PostgresRdfEngine` 的 `nativeSparqlEnabled`（`runPostgresQleverSemanticConformance` 验收） |

- 存储决定事实、FTS、VEC 放在哪里：本地是 SQLite + FTS5 + sqlite-vec，服务是 PostgreSQL 原生全文 + 向量。
- 执行器只决定 SPARQL 文本由谁求值。QLever 读同一份事实，不替代存储。
- Comunica 按上位规范只做兼容层与测试对照，不在主路径上。它把三元组模式逐条交给存储扫描，不能和 FTS / VEC 融合。

## 3 部署分工

| 场景 | SPARQL 执行 | 结构化查询（`RdfQuery`：FTS / VEC 融合检索） | 写入 |
|---|---|---|---|
| 本地 | RDF-3X 内核（SQLite） | RDF-3X 内核（SQLite FTS5 / sqlite-vec） | Pod 的 prepared-delta 写入路径 |
| 服务 | QLever（PG 事实） | RDF-3X 内核（PG 全文 / 向量） | 同左 |

两端的 SPARQL 执行器不同，所以对外语义一致只能靠同一套语义一致性用例在两端都通过来保证。

## 4 现状与差距

| # | 现状 | 差距 |
|---|---|---|
| G1 | 可选的 `SparqlEngine` 只有 `QleverSparqlEngine` 和 `RdfQuerySparqlEngine`（Comunica） | 缺一个"SPARQL → `RdfSparqlAdapter` 编译 → `SolidRdfEngine.query()`"的 `SparqlEngine` 实现；`RdfSparqlAdapter` 目前只用于 UPDATE 变更编译 |
| G2 | `config/local.json`、`config/bun.json` 默认 `QleverSparqlEngine` | 本地默认改为 G1 的实现 |
| G3 | `config/cloud.json` 默认 `RdfQuerySparqlEngine`，即 Comunica 在 PG 上求值 | 服务默认改为 QLever + PG；`config/cloud.qlever.json` 目前无人引用，且引用的是 SQLite 引擎，需按 PG 重写 |
| G4 | RDF-3X 内核只支持 SPARQL 子集（上位规范「Query Engine Scope」）：可变长属性路径、复杂布尔 FILTER、复杂聚合等会明确拒绝 | 需确认本地实际发出的查询都落在子集内（见 §6） |
| G5 | CSS 包带 QLever 原生运行时，按平台拆包，只有 darwin-arm64 有生产者 | CSS 改为跨平台单包；QLever 只进服务镜像 |
| G6 | 桌面打包保留并核对 QLever 原件（`stage-runtime.ts`、`cssNativeMaterials`） | 删除 |

## 5 改造步骤

| 步骤 | 内容 | 依赖 |
|---|---|---|
| E1 | 覆盖面评估（只读）：收集 drizzle-solid、models 与应用实际发出的 SPARQL，用 `RdfSparqlAdapter.compile` 逐条编译，列出被拒绝的查询形态；对能编译的，用语义一致性用例对比 RDF-3X 内核与 QLever 的结果 | 无 |
| E2 | 补 G4 中被 E1 证实为本地需要的形态 | E1 |
| E3 | 实现 G1 的 `SparqlEngine`，并纳入 CI 的语义一致性与检索一致性用例（SQLite） | E2 |
| E4 | 本地配置默认切到 E3；能力不足时明确报错（上位规范的 `rewrite_query`），不悄悄回退到别的执行器 | E3 |
| E5 | CSS 改为跨平台单包：去掉 `css-native` / `css-build` 的原生件、`build-qlever-macos-runtime.yml`、桌面里的 QLever；模块目录给 CSS 标 `crossPlatform` | E4 |
| E6 | 服务配置切到 QLever + PG，RC 的服务验收与已安装镜像一致性改为 PG 上的 QLever | 可与 E3–E5 并行 |

E1 结果出来后再定 E2 的范围；若缺口过大，本文暂停在 E1。

## 6 验证

- 语义：同一份语义一致性用例在三处都通过，即 RDF-3X + SQLite、RDF-3X + PG、QLever + PG。
- 检索：`runLocalSearchFusionAcceptance`、`runPublicSearchFusionAcceptance` 不变并继续通过。
- 性能：用接近真实规模的 Pod（数万到数十万三元组）对比本地常用查询在 QLever 与 RDF-3X 内核下的耗时，结果写入本文。
- 发布：CSS 在四个平台经 `module-release` 安装并启动；桌面 RC 验收通过。

## 7 维护成本变化

| 方面 | 变化 |
|---|---|
| 可删除 | macOS 原生链（`build-qlever-macos-runtime.yml` 与 RC 的 `build_qlever_macos_runtime`）、CSS 按平台拆包与原生材料打包、桌面 QLever 原件保留与验收、本地原生进程的启动 / 租约 / WAL 故障面 |
| 保留 | `qlever/`（约 610 个文件、17.7 万行）、Linux SDK 链（`publish-qlever-runtime-sdk.yml`、`publish-qlever-local-runtime.yml`、`build-qlever-linux-runtime.yml`）、只读路由与已安装镜像一致性验收 |
| 新增 | G1 的引擎实现（接线为主）；两端执行器不同带来的一致性用例维护 |
| 不变 | RDF-3X 内核本来就是本地与服务共用的主路径；FTS / VEC 的两套存储实现 |
| RC 时长 | 影响小：macOS QLever 构建平时命中缓存，近几轮 RC 约 55 分钟，主要耗时在桌面构建（约 39 分钟） |
| 体积与平台 | 桌面去掉 QLever 原生运行时（darwin-arm64 产物约 360 MB）；CSS 从一个平台变为四个平台 |

## 8 风险

- R1：本地实际查询超出 RDF-3X 子集。由 E1 先量化，E4 遇到时明确报错，不静默回退。
- R2：大 Pod 上本地查询变慢。由 §6 的性能对比量化。
- R3：两端执行器在排序、数值类型等细节上不一致。靠共用一致性用例约束。
- R4：服务切换到 QLever + PG 涉及镜像与 RC 验收调整，与本地改造分开推进。

## 9 待定

- QLever 在本地是否保留为可选的按平台模块（显式安装与配置后启用），还是本地完全不再提供。
- E1 的查询样本来源：集成测试、RC 日志，或两者都用。
