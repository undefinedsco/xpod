# RDF 查询引擎的部署分工：本地 RDF-3X + SQLite，服务 QLever + PG

状态：方向已定（2026-12-07 用户决定，见 §10），E1 评估结果出来后补充数据。上位规范是 [`rdf-engine-spec.md`](rdf-engine-spec.md)；本文只定部署分工与改造顺序，不改内核契约。

## 1 目标

- 按存储划分执行器：SQLite 上的 SPARQL 一律由 RDF-3X 内核执行，PostgreSQL 上的 SPARQL 一律由 QLever 执行。
- 本地（桌面、CLI 的 CSS 模块）和服务镜像的 Local / Standalone 模式都用 SQLite，因此都走 RDF-3X 内核，不带原生查询引擎；FTS / VEC 照旧由 SQLite 执行。
- 服务镜像的 Cloud 模式用 PostgreSQL，SPARQL 由 QLever 执行。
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
| 桌面、CLI，以及服务镜像的 Local / Standalone（SQLite） | RDF-3X 内核 | RDF-3X 内核（SQLite FTS5 / sqlite-vec） | Pod 的 prepared-delta 写入路径 |
| 服务镜像的 Cloud（PostgreSQL） | QLever | RDF-3X 内核（PG 全文 / 向量） | 同左 |

两端的 SPARQL 执行器不同，所以对外语义一致只能靠同一套语义一致性用例在两端都通过来保证。

## 4 现状与差距

| # | 现状 | 差距 |
|---|---|---|
| G1 | 可选的 `SparqlEngine` 只有 `QleverSparqlEngine` 和 `RdfQuerySparqlEngine`（Comunica） | 缺一个"SPARQL → `RdfSparqlAdapter` 编译 → `SolidRdfEngine.query()`"的 `SparqlEngine` 实现；`RdfSparqlAdapter` 目前只用于 UPDATE 变更编译 |
| G2 | `config/local.json`、`config/bun.json` 默认 `QleverSparqlEngine` | 本地默认改为 G1 的实现 |
| G3 | `config/cloud.json` 默认 `RdfQuerySparqlEngine`，即 Comunica 在 PG 上求值 | 服务默认改为 QLever + PG；`config/cloud.qlever.json` 目前无人引用，且引用的是 SQLite 引擎，需按 PG 重写 |
| G4 | RDF-3X 内核只支持 SPARQL 子集（上位规范「Query Engine Scope」）：可变长属性路径、复杂布尔 FILTER、复杂聚合等会明确拒绝。原始 RDF-3X 本身也只面向基本图模式加过滤，不是完整 SPARQL 1.1 | 目标是完整 SPARQL 1.1 查询：第三方应用经 SPARQL 端点发来的查询在本地也要能执行；以 W3C 测试集通过率衡量（§6） |
| G5 | CSS 包带 QLever 原生运行时，按平台拆包，只有 darwin-arm64 有生产者 | CSS 改为跨平台单包；QLever 只进服务镜像 |
| G6 | 桌面打包保留并核对 QLever 原件（`stage-runtime.ts`、`cssNativeMaterials`） | 删除 |
| G7 | 服务镜像的 Local / Standalone 模式用 QLever + SQLite | 改用 RDF-3X 内核；镜像里的 QLever 只服务 Cloud（PG） |
| G8 | W3C SPARQL 1.1 查询测试集只有下载脚本（`scripts/fetch-w3c-sparql-query-suite.sh`），没有执行器；性能基准 `benchmark:rdf-models:pg` 只覆盖 PG | 补执行器；基准扩展到 SQLite 并与 QLever 对比 |

## 5 改造步骤

| 步骤 | 内容 | 依赖 |
|---|---|---|
| E1 | 测量（不改产品代码）：补 W3C SPARQL 1.1 查询测试集执行器，分别跑 RDF-3X + SQLite 与 QLever + PG，按用例记录通过 / 失败 / 明确拒绝；把 `benchmark:rdf-models` 扩展到 SQLite，与 QLever 对比同规模耗时 | 无 |
| E2 | 按 E1 的失败与拒绝清单补齐 RDF-3X 内核，目标是完整 SPARQL 1.1 查询 | E1 |
| E3 | 实现 G1 的 `SparqlEngine`，并纳入 CI 的语义一致性与检索一致性用例（SQLite） | E2 |
| E4 | 本地配置默认切到 E3；能力不足时明确报错（上位规范的 `rewrite_query`），不悄悄回退到别的执行器 | E3 |
| E5 | CSS 改为跨平台单包：去掉 `css-native` / `css-build` 的原生件、`build-qlever-macos-runtime.yml`、桌面里的 QLever；模块目录给 CSS 标 `crossPlatform` | E4 |
| E6 | Cloud 配置切到 QLever + PG；服务镜像的 Local / Standalone 切到 E3；RC 的服务验收与已安装镜像一致性相应调整 | 与 E3–E5 一起做 |

E2 的工作量由 E1 的通过率决定。

## 6 验证

- 正确性：W3C SPARQL 1.1 查询测试集。RDF-3X + SQLite 与 QLever + PG 的通过率都记录在本文；本地切换（E4）的前提是 RDF-3X 内核的失败与拒绝都已在 E2 处理或逐条说明理由。
- 语义一致：现有语义一致性用例在 RDF-3X + SQLite、RDF-3X + PG、QLever + PG 三处都通过。
- 检索：`runLocalSearchFusionAcceptance`、`runPublicSearchFusionAcceptance` 不变并继续通过。
- 性能：`benchmark:rdf-models` 在同一规模下，RDF-3X + SQLite 与 QLever 的耗时在同一数量级（2026-12-07 用户决定）；规模至少覆盖数万到数十万三元组，结果写入本文。第三方查询形态需要时再加 BSBM。
- 发布：CSS 在四个平台经 `module-release` 安装并启动；桌面 RC 验收通过。

## 7 维护成本变化

| 方面 | 变化 |
|---|---|
| 可删除 | macOS 原生链（`build-qlever-macos-runtime.yml` 与 RC 的 `build_qlever_macos_runtime`）、CSS 按平台拆包与原生材料打包、桌面 QLever 原件保留与验收、QLever 的 SQLite 接法（`LocalQleverNativeSparqlClient`、`qlever/rdf_sqlite_backend`）、本地原生进程的启动 / 租约 / WAL 故障面 |
| 保留 | `qlever/`（约 610 个文件、17.7 万行）、Linux SDK 链（`publish-qlever-runtime-sdk.yml`、`publish-qlever-local-runtime.yml`、`build-qlever-linux-runtime.yml`）、只读路由与已安装镜像一致性验收 |
| 新增 | G1 的引擎实现（接线为主）；E2 补齐完整 SPARQL 1.1 的内核能力；W3C 测试集执行器；两端执行器不同带来的一致性用例维护 |
| 不变 | RDF-3X 内核本来就是本地与服务共用的主路径；FTS / VEC 的两套存储实现 |
| RC 时长 | 影响小：macOS QLever 构建平时命中缓存，近几轮 RC 约 55 分钟，主要耗时在桌面构建（约 39 分钟） |
| 体积与平台 | 桌面去掉 QLever 原生运行时（darwin-arm64 产物约 360 MB）；CSS 从一个平台变为四个平台 |

## 8 风险

- R1：RDF-3X 内核补齐完整 SPARQL 1.1 的工作量。由 E1 的 W3C 通过率量化；E4 之前仍未支持的形态明确报错，不静默回退。
- R2：大 Pod 上本地查询变慢。由 §6 的性能对比量化。
- R3：两端执行器在排序、数值类型等细节上不一致。靠共用一致性用例约束。
- R4：服务切换到 QLever + PG 涉及镜像与 RC 验收调整，与本地改造分开推进。

## 9 待定

- 是否引入 BSBM 等第三方性能基准，视 E1 后第三方查询形态的需要再定。

## 10 已定（2026-12-07 用户决定）

| 问题 | 决定 |
|---|---|
| 服务镜像的 Local / Standalone 用哪个执行器 | 按存储划分：SQLite 一律 RDF-3X 内核，PG 一律 QLever |
| 本地遇到不支持的查询 | 目标是完整 SPARQL 1.1 查询；缺口由 E2 补齐，未补齐前明确报错 |
| 性能门槛 | RDF-3X + SQLite 与 QLever 同一数量级 |
| Cloud 切到 QLever + PG 的时机 | 与本地改造一起做 |
| 本地是否保留可选的 QLever 模块 | 不提供 |
| 评估样本 | 正确性用 W3C SPARQL 1.1 查询测试集，性能用 `benchmark:rdf-models` 扩展到 SQLite |
