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

### 3.1 统一前端，两个后端

SPARQL 进入引擎前先经过同一个前端；前端之后才分到执行器：

```text
SPARQL 文本（+ vectorQuery 等请求参数）
  -> 统一前端
       - sparqljs 解析为 AST
       - 数据集范围、ACL 范围检查
       - 扩展识别：检索谓词（ql:contains-word 等）、vectorQuery 参数
       - 能力检查：允许 / 明确拒绝，统一错误码与提示（rewrite_query 等）
  -> 后端
       - RDF-3X 内核：AST -> RdfQuery -> 规划器 -> SQLite / PostgreSQL
       - QLever：已校验的 SPARQL 文本 -> QLever 原生解析、规划、执行
```

- 允许什么、拒绝什么、报什么错，两端只有一份规则；检索扩展的语义也只在前端定义一次。
- 不在 TS 中替 QLever 规划，也不把 AST 翻译成 QLever 的内部计划：QLever 只接收文本，沿用自己的解析器与规划器。QLever 路径因此解析两次（前端一次、QLever 一次），解析成本相对执行可忽略。
- QLever 是自成一套的解析器、规划器与执行器，不接收前端的中间结果（AST 或 `RdfQuery`）。前端在 QLever 路径上只做三件事：
  - 准入：不允许的写法（外部 SERVICE、越界的 FROM / GRAPH 等）在进入 QLever 前拒绝，错误码与 RDF-3X 路径一致；
  - 检索扩展：识别出的检索写法（如 `ql:contains-word`）在 QLever 路径原样放行，只有 RDF-3X 路径需要改写；
  - 参数传递：`vectorQuery`、访问范围等以请求参数交给 QLever，不改写 SPARQL 文本。
- QLever 的"端到端"止于执行器：存储不是它自己的。Xpod 的补丁让它经物理后端接口（`xpod_rdf_physical_backend.h`）读取 Xpod 的事实与全文、向量索引。两个后端读同一份数据与索引，差别只在谁解析、规划和执行。
- 现状是这个结构的雏形：`assertServerOwnedNativeSparqlQuery`（`RdfSparqlBoundary.ts`）在 QLever 与 Comunica 引擎执行前做解析、外部 SERVICE 与数据集范围检查；`RdfSparqlAdapter` 另做一份解析与能力判断并编译为 `RdfQuery`。规则分散两处，需要收拢成一个前端模块。

### 3.2 SPARQL 里的全文与向量检索

FTS / VEC 索引是 Xpod 自己的（SQLite FTS5、sqlite-vec，或 PG 全文与向量），两种执行器都调用同一份索引：

- QLever：Xpod 的补丁把 QLever 的文本检索接到 Xpod 索引（`XpodBackedTextSearch`），SPARQL 里写 `?x ql:contains-word "…"`；向量检索不走 SPARQL 语法，而是请求参数 `vectorQuery`（向量、度量、模型与返回变量）。两者经物理后端接口（`xpod_rdf_physical_backend.h` 的 `text_search`、`vector_search` 请求）调用宿主索引。
- RDF-3X 内核：融合规划器已支持图模式、全文、向量的同一逻辑计划，但目前只能经结构化查询 `RdfQuery`（`textSearch`、`vectorSearch`）使用，SPARQL 入口 `RdfSparqlAdapter` 不认识检索写法。

两端必须提供相同的 SPARQL 检索能力。检索写法由统一前端（§3.1）识别；RDF-3X 内核在编译层改写补齐，不另写规划器：

- 全文：`RdfSparqlAdapter` 识别 Xpod 的 QLever 改造实际支持、且验收用例覆盖的检索谓词（`ql:contains-word` 及其相关项），改写为 `RdfQuery.textSearch`，绑定到对应变量，其余图模式照常编译。
- 向量：接受同一个 `vectorQuery` 请求参数，映射到 `RdfQuery.vectorSearch`。
- 范围由现有验收用例决定，不追求复刻 QLever 全部文本检索语法。
- 产品代码目前不依赖 SPARQL 层的检索（任务取上下文、向量接口都走 `RdfQuery`），只有验收用例在用；这一项是为了两端对外能力一致，不阻塞产品功能。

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
| G9 | `RdfSparqlAdapter` 不认识 QLever 的检索写法与 `vectorQuery` 参数，本地 SPARQL 做不了全文和向量检索 | 按 §3.2 补齐 |
| G10 | 解析、范围检查与能力判断分散在 `RdfSparqlBoundary` 与 `RdfSparqlAdapter` 两处 | 收拢为统一前端（§3.1） |
| G8 | W3C SPARQL 1.1 查询测试集只有下载脚本（`scripts/fetch-w3c-sparql-query-suite.sh`），没有执行器；性能基准 `benchmark:rdf-models:pg` 只覆盖 PG | 补执行器；基准扩展到 SQLite 并与 QLever 对比 |

## 5 改造步骤

| 步骤 | 内容 | 依赖 |
|---|---|---|
| E1 | 测量（不改产品代码）：补 W3C SPARQL 1.1 查询测试集执行器，分别跑 RDF-3X + SQLite 与 QLever + PG，按用例记录通过 / 失败 / 明确拒绝；把 `benchmark:rdf-models` 扩展到 SQLite，与 QLever 对比同规模耗时 | 无 |
| E2 | 按 E1 的失败与拒绝清单补齐 RDF-3X 内核，目标是完整 SPARQL 1.1 查询 | E1 |
| E2f | 统一前端（§3.1）：把 `RdfSparqlBoundary` 的检查与 `RdfSparqlAdapter` 的解析、能力判断收拢为一个前端模块，输出 AST 与统一的拒绝结果；QLever 与 RDF-3X 两个后端都从它进入。现有边界与语义一致性用例不变并继续通过 | 无 |
| E2s | 按 §3.2 补齐 SPARQL 检索：`ql:contains-word` 等检索谓词改写为 `RdfQuery.textSearch`，`vectorQuery` 映射为 `RdfQuery.vectorSearch`。验收：`QleverSearchConformance` 中 SPARQL 层的全文与向量用例在 RDF-3X 内核上同样通过 | E2f；可与 E1、E2 并行 |
| E3 | 实现 G1 的 `SparqlEngine`（统一前端 + RDF-3X 后端），并纳入 CI 的语义一致性与检索一致性用例（SQLite） | E2、E2f、E2s |
| E4 | 本地配置默认切到 E3；能力不足时明确报错（上位规范的 `rewrite_query`），不悄悄回退到别的执行器 | E3 |
| E5 | CSS 改为跨平台单包：去掉 `css-native` / `css-build` 的原生件、`build-qlever-macos-runtime.yml`、桌面里的 QLever；模块目录给 CSS 标 `crossPlatform` | E4 |
| E6 | Cloud 配置切到 QLever + PG；服务镜像的 Local / Standalone 切到 E3；RC 的服务验收与已安装镜像一致性相应调整 | 与 E3–E5 一起做 |

E2 的工作量由 E1 的通过率决定。

## 6 验证

- 正确性：W3C SPARQL 1.1 查询测试集。RDF-3X + SQLite 与 QLever + PG 的通过率都记录在本文；本地切换（E4）的前提是 RDF-3X 内核的失败与拒绝都已在 E2 处理或逐条说明理由。
- 语义一致：现有语义一致性用例在 RDF-3X + SQLite、RDF-3X + PG、QLever + PG 三处都通过。
- 检索：`runLocalSearchFusionAcceptance`、`runPublicSearchFusionAcceptance` 不变并继续通过；`QleverSearchConformance` 的 SPARQL 层全文、向量用例在 QLever 与 RDF-3X 内核上都通过。两端相关度分数的算法可能不同：用例须写明哪些结果要求集合与顺序都相同、哪些只要求集合相同。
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
- R5：两端检索打分方式不同，导致排序有差异。按 §6 在用例里分别约定"集合与顺序都相同"和"只要求集合相同"。
- R4：服务切换到 QLever + PG 涉及镜像与 RC 验收调整，与本地改造分开推进。

## 9 待定

- 是否引入 BSBM 等第三方性能基准，视 E1 后第三方查询形态的需要再定。

## 10 已定（2026-12-07 用户决定）

| 问题 | 决定 |
|---|---|
| 服务镜像的 Local / Standalone 用哪个执行器 | 按存储划分：SQLite 一律 RDF-3X 内核，PG 一律 QLever |
| 本地遇到不支持的查询 | 目标是完整 SPARQL 1.1 查询；缺口由 E2 补齐，未补齐前明确报错 |
| SPARQL 里的全文与向量检索 | 两端都提供；RDF-3X 内核以编译层改写补齐（§3.2、E2s），不另写规划器 |
| 前后端划分 | 统一前端（解析、范围、扩展识别、能力检查）+ 两个后端；QLever 只接收文本，不在 TS 中替它规划（§3.1、E2f） |
| 性能门槛 | RDF-3X + SQLite 与 QLever 同一数量级 |
| Cloud 切到 QLever + PG 的时机 | 与本地改造一起做 |
| 本地是否保留可选的 QLever 模块 | 不提供 |
| 评估样本 | 正确性用 W3C SPARQL 1.1 查询测试集，性能用 `benchmark:rdf-models` 扩展到 SQLite |

## 11 E1 测量结果

### 11.1 RDF-3X + SQLite（2026-12-07，本地）

W3C SPARQL 1.1 查询测试集共 356 项：通过 160（45%），明确拒绝 167，失败 29。执行器：`scripts/w3c-sparql/run-query-suite.ts` + `scripts/w3c-sparql/rdf3x-sqlite-engine.ts`。

| 目录 | 通过 / 总数 | 明确拒绝 | 失败 |
|---|---|---|---|
| subquery | 0 / 16 | 16 | 0 |
| property-path | 8 / 33 | 24 | 1 |
| aggregates | 16 / 47 | 30 | 1 |
| functions | 16 / 76 | 48 | 12 |
| project-expression | 0 / 7 | 7 | 0 |
| cast | 0 / 6 | 6 | 0 |
| bind | 1 / 10 | 8 | 1 |
| bindings | 11 / 30 | 15 | 4 |
| grouping | 2 / 6 | 4 | 0 |
| negation | 5 / 12 | 5 | 2 |
| exists | 2 / 6 | 3 | 1 |
| construct | 5 / 7 | 1 | 1 |
| syntax-query | 94 / 97 | 0 | 3 |

拒绝最多的原因（E2 的主要工作）：

| 原因 | 测试数 |
|---|---|
| UnsupportedSparqlQueryError: Subqueries | 28 |
| UnsupportedSparqlQueryError: Property paths | 24 |
| UnsupportedSparqlQueryError: Numeric aggregate requires FILTER(isNumeric(?var)) locally | 15 |
| UnsupportedSparqlQueryError: VALUES must constrain a variable from every required embedded query branch | 9 |
| UnsupportedSparqlQueryError: BIND + | 7 |
| UnsupportedSparqlQueryError: Only variable expressions are supported in this query position | 5 |
| UnsupportedSparqlQueryError: SELECT projection + | 5 |
| UnsupportedSparqlQueryError: SELECT projection replace | 4 |

说明：
- 语法测试只测解析器（统一前端的 sparqljs），94/97；剩余 3 项是 sparqljs 对新增用例的解析缺口。
- 3 项 `FROM NAMED outside the server-owned Pod` 拒绝来自执行器的数据集映射（这些图 IRI 不在测试目录下），不是内核能力缺口。
- 失败项主要是 `Invalid query evaluation`（结果与期望不符），需逐项排查是内核语义差异还是执行器映射问题。

### 11.2 QLever + PG

待补：需要 PostgreSQL 与 QLever 原生运行时，在 CI 中执行。
