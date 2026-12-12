# RDF 查询引擎的部署分工：本地 RDF-3X + SQLite，服务 QLever + PG

状态：本地默认已切到内嵌 RDF-3X，并通过默认 Local 服务的 HTTP 验收。CSS 已改成单包，桌面与应用镜像已解除对 SQLite QLever 产物的依赖。Cloud 默认配置已切到 QLever + PG。旧 npm 平台包已取消 QLever 原生归档。原生 QLever + PG 已完成隔离实库对照，共享语义与检索场景通过，W3C 差异见 §11.2。staging 的 CSS 四平台安装检查已通过，同一 staging 候选的桌面实包权限、自更新和服务三模式已通过。隔离 PG17 上最新原生查询与附加回归已通过。CSS 首发归档已可从 npm 下载，四个平台的托管作业均用注册表原包完成复装并通过 Bun 与 Node 启动。包含这些修复的 PostgreSQL 候选镜像及 CO/CN 部署验收仍待完成。实测记录见 §6，已定范围见 §10。内核契约见 [`rdf-engine-spec.md`](rdf-engine-spec.md)。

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
| QLever 原生执行 | 本地仅用于同库性能和语义对照 | `PostgresRdfEngine` 的 `nativeSparqlEnabled`（`runPostgresQleverSemanticConformance` 验收） |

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
- 已接通的共用入口是 `analyzeServerOwnedSparql`（`RdfSparqlBoundary.ts`）。QLever 和 RDF-3X 的查询适配器复用其 AST、外部 SERVICE 与 FROM 数据集准入；QLever 扩展 SERVICE 被识别并交给后端能力判断。共用入口识别全文谓词。内嵌执行器将全文与向量选项编译成 `RdfQuery`，QLever 服务适配器保留查询文本并把 `vectorQuery` 和访问范围传给原生执行器。

### 3.2 SPARQL 里的全文与向量检索

FTS / VEC 索引是 Xpod 自己的（SQLite FTS5、sqlite-vec，或 PG 全文与向量），两种执行器都调用同一份索引：

- QLever：Xpod 的补丁把 QLever 的文本检索接到 Xpod 索引（`XpodBackedTextSearch`），SPARQL 里写 `?x ql:contains-word "…"`；向量检索不走 SPARQL 语法，而是请求参数 `vectorQuery`（向量、度量、模型与返回变量）。两者经物理后端接口（`xpod_rdf_physical_backend.h` 的 `text_search`、`vector_search` 请求）调用宿主索引。
- RDF-3X 内核：融合规划器支持图模式、全文、向量的同一逻辑计划。SPARQL 前端已识别 `ql:contains-word`，将默认 BGP 中的字符串全文模式编译为带 Pod 范围约束的 `RdfQuery.textSearch`。`vectorQuery` 已映射为 `RdfQuery.vectorSearch`，以 source key 和 retrieval point key 连接两套索引。SQLite 内嵌执行器与桌面原生 QLever 的九个检索一致性场景结果相同，涵盖向量迟到、来源移动、精确来源范围和拒绝来源。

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
| G3 | 改造前正式 Cloud 入口由 Comunica 在 PG 上求值，RC 单独覆写到 QLever | 现由 `config/cloud.json` 统一 QLever + PG，仍须核对 CO/CN 的现场装配与镜像验收 |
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

### E1 编译基线

使用 [W3C SPARQL 1.1 Query Language](https://w3c.github.io/rdf-tests/sparql/sparql11/index-sparql11-query.html) 的 `manifest-sparql11-query.ttl`，测试集提交为 `5d724d7c47aa213e62d396e914093b80c734fb34`。基于 `bb509f595` 的现有适配器，247 个 QueryEvaluationTest 的结果如下。

| 结果 | 数量 |
|---|---:|
| 可编译 | 77 |
| 适配器明确拒绝形态 | 164 |
| Pod 数据集策略拒绝外部 FROM / FROM NAMED | 4 |
| SPARQL.js 拒绝未分组的投影变量 | 2 |
| 其他编译异常 | 0 |

这组数字衡量编译覆盖，不是 SPARQL 执行通过率。SQL 结果、数据集语义、QLever + PG 对照和性能仍需单独量测。脚本输出每个用例的状态和原因。

```sh
TARGET_DIR=.test-data/rdf-w3c/suite bash scripts/fetch-w3c-sparql-query-suite.sh
bun scripts/rdf-w3c/compile-inventory.ts \
  .test-data/rdf-w3c/suite/sparql/sparql11/manifest-sparql11-query.ttl \
  .test-data/rdf-w3c/compile-inventory.json
```

### E1 SQLite 执行基线

对上述 77 条可编译查询，使用 `RdfQuadIndex` 写入 W3C 数据，构建 `Rdf3xIndex`，再经 `RdfQueryExecutor` 执行并与 W3C 预期结果比较。初版比较器支持 SPARQL XML / JSON 的 SELECT、ASK，以及无空白节点的 Turtle CONSTRUCT 结果。SELECT 比较变量与绑定，保留重复行，无 ORDER BY 时比较多重集合。

| 结果 | 数量 |
|---|---:|
| 对照符合 W3C 预期 | 50 |
| 对照结果不同 | 20 |
| 本轮测试器尚不能正确对照 | 7 |

50 条通过用例中 49 条报告 RDF-3X 计划。7 条未测包含 6 条需要 W3C named-graph 数据集映射的查询，以及 1 条需要比较空白节点图同构的 CONSTRUCT。20 条差异包含空 VALUES 多重集、字符串相关函数和 MINUS，待逐条定位到编译、执行或比较规则。报告按用例输出状态。脚本测的是隔离的查询执行，不是 Pod HTTP 语义门禁。

```sh
bun scripts/rdf-w3c/evaluation.ts \
  .test-data/rdf-w3c/suite/sparql/sparql11/manifest-sparql11-query.ttl \
  .test-data/rdf-w3c/sqlite-evaluation.json
```

同一执行器支持 `--backend=qlever-pg`。先通过环境变量 `XPOD_W3C_POSTGRES_URL` 指向已安装 Xpod 原生 SPARQL 扩展的隔离测试库。每条用例在独立 schema 写入同一批 W3C 夹具，调用原生 QLever 查询入口，并在用例结束时删除该 schema。三个后端共用 SELECT 绑定、ASK 布尔值和 CONSTRUCT 图的比较器，保留 RDF 数据类型和解的重复次数。

```sh
bun scripts/rdf-w3c/evaluation.ts \
  .test-data/rdf-w3c/suite/sparql/sparql11/manifest-sparql11-query.ttl \
  .test-data/rdf-w3c/qlever-pg-evaluation.json --backend=qlever-pg
```

当前固定快照复跑 SQLite，247 条查询求值用例中 **244 通过、3 条因数据集授权策略被拒绝、0 结果不符**。同一份清单的 **106 条正负语法用例全部通过**。其中 `GROUP BY` 后的 `VALUES` 变量不能再被 SELECT 别名赋值，统一前端已明确拒绝。§11 的旧样本由另一套报告器在改造前采集，其统计口径包含其他 manifest 类型。

本次用 `--backend=qlever-sqlite` 实跑现有 macOS QLever 二进制，得到 **146 通过、93 结果不符、3 原生形态拒绝、3 数据集策略拒绝、2 解析器拒绝**。其中 20 条的首个差异是投影变量集合，返回了内部变量。其余差异包括计算结果的 RDF 数据类型和连接行数。该组是同机诊断，服务侧 QLever + PostgreSQL 的独立实跑结果见 §11.2。

### E2 首批查询语义修复

在同一 W3C 快照上复跑，SQLite 执行对照从 50 条通过提升到 70 条通过。20 条新增通过包含零列 VALUES 的空表与重复空元组、独立求值的 MINUS、空组的单个空解、保留语言标签与 Unicode 码点的字符串操作，以及按 SPARQL BASE 解析 IRI 表达式。BASE 仅影响表达式的 IRI 解析，授权范围仍取请求的 Pod 路径。

| 结果 | 数量 |
|---|---:|
| 对照符合 W3C 预期 | 70 |
| 对照结果不同 | 1 |
| 查询形态拒绝 | 163 |
| Pod 数据集策略拒绝 | 4 |
| SPARQL.js 拒绝 | 2 |
| 测试器尚不能对照 | 7 |

仍会产生不同结果的是 `bind/bind10`，外层 BIND 的变量被错误地带入内层组的 FILTER。其余拒绝项、测试器缺口、服务端 QLever + PG 对照和检索扩展仍待处理。

### E2 嵌套查询组和子查询

将带 FILTER 的嵌套 BGP 作为独立关系执行，再与外层绑定连接。`bind/bind10` 已通过。基础 SELECT 子查询独立求值，先按 Pod 访问范围过滤数据，再执行子查询的排序和 LIMIT，仅将投影变量交给外层。查询模式的空白节点作为存在变量处理，SELECT * 不返回其内部绑定。

同一 W3C SQLite 快照复跑为 **77 通过、0 结果不符、153 形态拒绝、4 数据集策略拒绝、2 解析器拒绝、11 未测**。新增未测项来自可编译但需要 named-graph 数据集映射的子查询。这个阶段仍拒绝继承显式 GRAPH 或 FROM 数据集限制的子查询。SQLite 与 PGlite 均有作用域回归，真实 PostgreSQL + QLever 验收待 Docker 恢复后运行。

随后，测试执行器按 manifest 加载物理默认图和具名图，支持本地 N-Triples 与 RDF/XML 输入，并以测试目录作为 Pod 范围。复跑结果为 **86 通过、1 结果不符、154 形态拒绝、3 数据集策略拒绝、2 解析器拒绝、1 未测**。结果不符的是 `graph-minus`，在 `GRAPH ?g` 内执行 `MINUS` 时预期保留一行，实测为零行。剩余未测项是需要空白节点同构比较的 `constructlist`。

形态拒绝中，25 条涉及属性路径，17 条涉及数字聚合缺少 `isNumeric` 约束，9 条涉及 `VALUES` 无法约束每个必需分支，8 条涉及子查询继承显式图或数据集。逐用例原因由执行器写入 JSON。3 条数据集策略拒绝都指向 Pod 范围外的 `http://example.org/g1`。

继续修复后，同一快照 **88 通过、0 结果不符、154 形态拒绝、3 数据集策略拒绝、2 解析器拒绝、0 未测**。对可按外层图划分的 `MINUS`，执行器在每个具名图内比较解映射，`GRAPH ?g` 的隐式图绑定只约束比较范围。右侧显式引用外层图变量或没有绑定外层图的必需模式时，编译器明确拒绝。`CONSTRUCT` 每个解生成各自的模板空白节点，同一个解内复用同名节点。测试执行器使用 RDF 图同构比较验证 `constructlist`。

同库对照中，内嵌执行器与 macOS QLever runtime 在具名图 `MINUS` 的有共同变量及无共同变量样例上返回相同绑定，在模板空白节点样例上返回同构结果。两条解析器拒绝都涉及 `GROUP BY` 后加入的尾部 `VALUES` 变量，SPARQL.js 在允许该变量参与投影前就拒绝了查询。

补齐 SPARQL `MIN` / `MAX` 后，SQLite 对照为 **97 通过、0 结果不符、145 形态拒绝、3 数据集策略拒绝、2 解析器拒绝、0 未测**。新增 9 条通过用例覆盖分组、空输入、`DISTINCT` 和子查询。极值聚合返回原 RDF 项。SQLite 和 PGlite 验证了超出 JavaScript 安全整数范围的整型和十进制型仍能精确排序并保留数据类型。SPARQL 极值从索引读取绑定后比较 RDF 项。原生 RDF 查询接口仍保留已有数值聚合计划。`SUM` / `AVG` 的数值提升和错误处理仍待补齐。

同库 macOS QLever 对照中，普通整数、十进制数及含 `-INF` / `INF` / `NaN` 的样例结果一致。高精度样例存在差异：比较 `9007199254740992.5`（decimal）和 `9007199254740993`（integer）时，内嵌执行器返回后者作为最大值，QLever runtime 返回前者。服务侧 QLever + PG 需独立复验该样例。

变量参数的 `SUM` / `AVG` 按 SPARQL 类型执行后，SQLite 对照为 **104 通过、0 结果不符、138 形态拒绝、3 数据集策略拒绝、2 解析器拒绝、0 未测**。新增用例验证空输入、混合数值类型、`DISTINCT` 和 `HAVING`。整数求和与有限小数求和保留精确值，非终止十进制除法在输入小数位以外保留 24 位精度。非法值使对应聚合项未绑定，组仍保留。形态拒绝清单仍包括在同一个投影表达式中组合多个聚合的 `agg-err-01`。[SPARQL 1.1 聚合代数](https://www.w3.org/TR/sparql11-query/#aggregateAlgebra)

SELECT 对照器规范化同一数值数据类型的等价字面形式，例如 `3.21E4` 和 `32100`，同时检查数据类型、变量、重复行和规定的顺序。SQLite 与 PGlite 验证了高精度小数及错误组。同库 macOS QLever 样例中，非终止 AVG 的输出精度、`float` 与 `decimal` 混算的输出类型、空输入零的类型都存在差异。高精度样例的 SUM 在内嵌执行器为 `18014398509481985.5`，在 macOS QLever 为 `18014398509481984.0`。服务侧精度与类型另行复验。

另外，两个 `OPTIONAL` 结果中若只有一个聚合参数未绑定，两端对 `SUM` 与 `AVG` 都省略结果。若两个参数都未绑定，内嵌执行器按 `COUNT = 0` 的规则返回整数零作为 `AVG`，macOS QLever 省略该结果。

高精度用例可在空测试 Pod 中复验。将下列 Turtle 存入一个具名文档，并在该 Pod 的默认查询数据集中执行同一条 SELECT。

```turtle
<urn:s> <urn:amount> 9007199254740992.5, 9007199254740993 .
```

```sparql
SELECT (MIN(?n) AS ?min) (MAX(?n) AS ?max) (SUM(?n) AS ?sum) (AVG(?n) AS ?avg)
WHERE { <urn:s> <urn:amount> ?n }
```

四个聚合放在同一个查询时，内嵌执行器的 AVG 为 `9007199254740992.75`。macOS QLever 的 MIN 与 MAX 均为 `9007199254740993`，SUM 与 AVG 分别为 `18014398509481984.0` 和 `9007199254740992.0`。这是服务侧需复验的独立查询形态。

补齐 `GROUP_CONCAT`、`SAMPLE` 和 `VALUES` 的执行顺序后，SQLite 对照为 **121 通过、0 结果不符、121 形态拒绝、3 数据集策略拒绝、2 解析器拒绝、0 未测**。新增 17 条通过用例覆盖聚合、自定义分隔符、语言标签、`DISTINCT`、独立 `VALUES`、`OPTIONAL` 分组以及 `CONSTRUCT` 的排序与截取。查询末尾的 `VALUES` 在分组与 `HAVING` 之后进行连接，再应用排序、投影、去重和截取。具名图只有 `VALUES` 的查询仍需具名图枚举，编译器明确拒绝。[SPARQL 1.1 聚合与查询转换](https://www.w3.org/TR/sparql11-query/#sparqlAlgebra)

SQLite、PGlite 和 macOS QLever 都在同一个样例中将去重后的语言标签字符串拼接成 `one:one:two`，并返回合法的原始 RDF 项作为 `SAMPLE`。分组后出现两条匹配的尾部 `VALUES` 记录并用 `LIMIT 1` 时，三端仍得到原分组的计数 2。macOS QLever 将该计数编码为 `xsd:int`，内嵌执行器编码为 `xsd:integer`。

补齐 SELECT / BIND 的二元加法、`DATATYPE`、字符串截取及匹配、`ENCODE_FOR_URI`、MD5 和 SHA 系列后，SQLite 对照为 **150 通过、0 结果不符、92 形态拒绝、3 数据集策略拒绝、2 解析器拒绝、0 未测**。其中两条加法用例用空白节点同构比较解映射，保留行重复、RDF 项类型和规定的行序。BGP 读取前序 BIND 新绑定的查询仍需要有序连接，编译器将其明确拒绝。[SPARQL 1.1 表达式与函数](https://www.w3.org/TR/sparql11-query/#SparqlOps)

SQLite、PGlite 和 macOS QLever 在同一个样例中都保留了匹配字符串的法语标签，拒绝不兼容语言标签，并返回相同的补充平面字符 URI 编码和 UTF-8 SHA-256。对 `9007199254740993 + 0.5`，SQLite 和 PGlite 返回 decimal `9007199254740993.5`。macOS QLever 返回 decimal `9007199254740992.0`，同一结果行的 `DATATYPE` 为 `xsd:double`。服务侧 QLever + PG 待复验。

补齐属性路径后，SQLite 对照为 **175 通过、0 结果不符、67 形态拒绝、3 数据集策略拒绝、2 解析器拒绝、0 未测**。新增 25 条通过用例覆盖 `*`、`+`、`?`、否定谓词集合、逆向路径和组合路径。传递闭包对端点去重并处理环，固定序列和备选路径按解的多重集求值。SQLite、PGlite 通过了拒绝图边、具名图隔离和 `OPTIONAL` 内的路径不匹配回归。复合路径在读取授权范围内的事实后构建邻接索引。[SPARQL 1.1 属性路径求值](https://www.w3.org/TR/sparql11-query/#propertypaths)

同库 macOS QLever 对照中，`<urn:d> ^<urn:p>/<urn:p>? ?end` 的返回一致。查询 `GRAPH ?g { <urn:a> <urn:p>+ ?end }` 时，SQLite 和 PGlite 都返回同一具名图中的三个端点，macOS QLever runtime 返回 `native-qlever-tree-unavailable`。这两条查询均待服务侧 QLever + PG 复验。

固定起点的 `<urn:n0> <urn:p>+ ?end` 在两端均返回 100 个结果。两端读取同一个 SQLite 文件，其中目标谓词为 100 条链式边，余下为无关谓词。每个规模跑四轮并去掉首轮：30,000 quads 时内嵌执行器为 11.52–14.64 ms，macOS QLever 为 25.68–26.18 ms。150,000 quads 时分别为 69.21–69.81 ms 和 138.60–140.77 ms。该样本覆盖固定起点和稀疏路径，稠密图及双端未绑定的遍历仍待测量。

补齐具名图组的枚举与逐图求值后，SQLite 对照为 **185 通过、0 结果不符、57 形态拒绝、3 数据集策略拒绝、2 解析器拒绝、0 未测**。新增 10 条用例包含图内 `VALUES`、对单个具名图返回零计数，以及在每张图内分别应用 `ORDER BY`、`OFFSET` 和 `LIMIT`。其中三条预期结果使用 Turtle 编码的 W3C 结果集，执行器按变量、绑定和索引比较。图目录基于授权范围内持久化的 RDF 事实，当前没有独立空图注册表。[SPARQL 1.1 图组求值](https://www.w3.org/TR/sparql11-query/#sparqlAlgebra)

SQLite 和 PGlite 都通过了空 `OPTIONAL`、未知图、拒绝前缀以及以斜杠结尾的图与其子文档保持隔离的回归。同库 macOS QLever 对图内纯 `VALUES` 和每图 `SELECT ... LIMIT` 样例返回 `native-qlever-tree-unavailable`。图内 `OPTIONAL` 无匹配时，内嵌执行器分别返回两张获准图，macOS QLever 返回一条空解。服务侧 QLever + PG 需独立复验。

在由基本三元组、`VALUES`、`BIND` 和普通 `FILTER` 组成的外层查询组里，`BIND` 与图模式按顺序求值，`FILTER` 作用于整个组。SQLite 和 PGlite 的回归覆盖了后续三元组使用已计算值、连续计算、保留重复解，以及表达式引用之后才出现的变量时保留未绑定结果。W3C SQLite 对照新增 `bind03`，累计 **186 通过、0 结果不符、56 形态拒绝、3 数据集策略拒绝、2 解析器拒绝、0 未测**。

同一份 SQLite 数据上，内嵌执行器和 macOS QLever 对前向引用均保留未绑定结果。两端计算整数加法的词法值一致，内嵌执行器返回 `xsd:integer`，macOS QLever 返回 `xsd:int`。将计算值连接到显式 `xsd:integer` 的三元组时，内嵌执行器返回一条匹配，macOS QLever 返回空结果。该差异待服务侧 QLever + PG 复验。

`GROUP BY` 无聚合投影时每组返回一个解，排序与分页在分组后执行。`HAVING` 可以引用只用于筛选的聚合，结果中仅返回显式投影的变量。SQLite 和 PGlite 均通过分页、未绑定分组键及多个 `HAVING` 条件的回归。同库 macOS QLever 与内嵌执行器在这三个场景的绑定一致。W3C SQLite 对照累计 **189 通过、0 结果不符、53 形态拒绝、3 数据集策略拒绝、2 解析器拒绝、0 未测**。

新增 `REPLACE` 后，四条 W3C 替换用例在内嵌 SQLite 与 macOS QLever 上均通过，覆盖不重叠匹配、捕获组和大小写忽略。SQLite 与 PGlite 还验证了语言标签保留、替换文本转义以及无效表达式保留原解。匹配使用 Unicode ECMAScript 正则，XPath 特有字符类与正则语法仍待补齐。W3C SQLite 对照累计 **193 通过、0 结果不符、49 形态拒绝、3 数据集策略拒绝、2 解析器拒绝、0 未测**。[SPARQL 1.1 REPLACE](https://www.w3.org/TR/sparql11-query/#func-replace)

补齐 `YEAR`、`MONTH`、`DAY`、`HOURS`、`MINUTES`、`SECONDS`、`TIMEZONE` 和 `TZ` 后，W3C SQLite 对照累计 **201 通过、0 结果不符、41 形态拒绝、3 数据集策略拒绝、2 解析器拒绝、0 未测**。SQLite 和 PGlite 均通过年末午夜进位、精确小数秒、半小时时区偏移、无时区和无效闰日的回归。macOS QLever 对照里仅 `SECONDS` 与预期完全一致，五条整数分量的首个差异是 `xsd:int`，`TIMEZONE` 和 `TZ` 样例把 `-08:00` 读成零偏移。服务侧 QLever + PG 仍需复验。[SPARQL 1.1 日期与时间函数](https://www.w3.org/TR/sparql11-query/#func-year)

内嵌执行器接入七种 XSD 构造函数，包含字符串、布尔值、四种数值和日期时间。六条 W3C 转换用例及分组键内的 `xsd:integer` 用例均通过，SQLite 对照累计 **208 通过、0 结果不符、34 形态拒绝、3 数据集策略拒绝、2 解析器拒绝、0 未测**。SQLite 与 PGlite 还验证了大整数向零截断、浮点转十进制、非法输入保留原解及日期偏移。macOS QLever 在这七条用例中均有差异，例如布尔值转数字缺少绑定。服务侧 QLever + PG 仍待复验。[SPARQL 1.1 类型构造函数](https://www.w3.org/TR/sparql11-query/#FunctionMapping)

数值表达式支持加减乘除、一元正负号、`ABS`、`ROUND`、`CEIL` 和 `FLOOR`。整数和十进制运算采用精确整数系数，除法的非终止小数按半偶规则舍入。浮点运算按输入类型提升，保留无穷和负零。SQLite 与 PGlite 验证了大整数乘减、小量除法、负数舍入和除零行为。新增 4 条 W3C 用例通过，SQLite 对照累计 **212 通过、0 结果不符、30 形态拒绝、3 数据集策略拒绝、2 解析器拒绝、0 未测**。macOS QLever 在这四条仍有结果类型差异。[SPARQL 1.1 数值函数](https://www.w3.org/TR/sparql11-query/#func-round)

`IN` 和 `NOT IN` 按 SPARQL 值相等规则比较表达式列表。匹配值优先于列表中的求值错误，且列表为空时返回相应布尔值。投影中的 `=` 和 `!=` 共用同一比较逻辑。SQLite 和 PGlite 覆盖数字类型提升、大整数精确比较、`NaN`、布尔词法及跨时区的同一时刻。W3C SQLite 新增 6 条通过，累计 **218 通过、0 结果不符、24 形态拒绝、3 数据集策略拒绝、2 解析器拒绝、0 未测**。四条 `IN` 和 `NOT IN` 用例在 macOS QLever 对照中也通过。[SPARQL 1.1 IN 与 NOT IN](https://www.w3.org/TR/sparql11-query/#func-in)

`MINUS` 的右侧独立求值，嵌套 `EXISTS` 和 `NOT EXISTS` 分别使用当前组的解。查询组的访问范围递归传递，`FILTER` 的多个备选条件同时成立时，每份输入解仅保留一次。W3C SQLite 新增 6 条通过，累计 **224 通过、0 结果不符、18 形态拒绝、3 数据集策略拒绝、2 解析器拒绝、0 未测**。SQLite 与 PGlite 的回归覆盖已解析图白名单内排除被拒图、嵌套减集和同一解满足两个过滤分支。macOS QLever 对照的四条集合减集用例通过，两条嵌套存在性用例仍有差异。[SPARQL 1.1 否定](https://www.w3.org/TR/sparql11-query/#negation)

默认图的前缀范围扫描现已在存储层执行拒绝前缀，即使图白名单缺省也会排除被拒图。SQLite 和 PGlite 回归覆盖拒绝范围早于分页与聚合、图与来源不同时依然按图过滤，以及嵌套否定继续使用相同访问范围。

聚合输入表达式在分组前求值，聚合结果的投影表达式在分组及查询级 `VALUES` 后求值，排序表达式随后读取投影与 `VALUES` 的绑定。SQLite 与 PGlite 回归覆盖 `AVG(IF(...))`、多个聚合后的算术、错误只影响对应绑定、按投影排序和按尾部 `VALUES` 排序。W3C 新增 4 条通过，含分组 `CONSTRUCT`，SQLite 对照累计 **228 通过、0 结果不符、14 形态拒绝、3 数据集策略拒绝、2 解析器拒绝、0 未测**。[SPARQL 1.1 聚合](https://www.w3.org/TR/sparql11-query/#aggregates)

`NOW()` 在一次查询及其子查询内共享同一个时间值。`BNODE(标签)` 只在同一个解内复用节点，无参数时每次生成新节点。`RAND()`、`UUID()` 和 `STRUUID()` 每次求值重新生成，含这些函数或 `NOW()`、`BNODE()` 的查询跳过 PostgreSQL 结果缓存。SQLite 与 PGlite 的回归覆盖重复输入解、子查询时间和重复执行的 UUID。W3C 新增 7 条通过，SQLite 对照累计 **235 通过、0 结果不符、7 形态拒绝、3 数据集策略拒绝、2 解析器拒绝**。[SPARQL 1.1 内置函数](https://www.w3.org/TR/sparql11-query/#SparqlOps)

`BIND` 和投影表达式在求值时处理未绑定变量。表达式错误只让目标变量保持未绑定，`COALESCE` 可继续尝试后续参数。含绑定的 `UNION` 分支先独立求值，再与外层解连接。`SELECT *` 只包含作用域内的变量，`EXISTS` 和 `NOT EXISTS` 可检查没有共享变量的模式。SQLite 与 PGlite 均通过组合回归。W3C 新增 5 条通过，SQLite 对照累计 **240 通过、0 结果不符、2 形态拒绝、3 数据集策略拒绝、2 解析器拒绝**。[SPARQL 1.1 变量作用域](https://www.w3.org/TR/sparql11-query/#variableScope) · [EXISTS 与 NOT EXISTS](https://www.w3.org/TR/sparql11-query/#func-filter-exists)

`FILTER` 可直接对算术表达式应用比较和有效布尔值，已有可下推的索引条件继续保留。`IF` 只求值选中的分支，条件求值错误时结果保持未绑定。SQLite 和 PGlite 回归覆盖空字符串、数值、IRI、未绑定变量、除零、未选分支和逻辑运算中的错误优先级。W3C 的 `abs01` 与 `if02` 均通过，SQLite 对照累计 **242 通过、0 结果不符、0 执行形态拒绝、3 数据集策略拒绝、2 解析器拒绝**。3 条数据集拒绝仍由 Pod 范围策略约束，2 条解析器拒绝发生在分组查询用查询级 `VALUES` 引入投影变量时。[SPARQL 1.1 有效布尔值](https://www.w3.org/TR/sparql11-query/#ebv) · [IF](https://www.w3.org/TR/sparql11-query/#func-if)

统一前端在解析完整 AST 后校验分组投影，因此查询末尾 `VALUES` 的变量可直接投影，也可参与投影表达式。校验覆盖子查询，其他未分组变量及越界数据集仍被拒绝。W3C 执行器和编译清单共用此解析入口。SQLite 与 PGlite 均通过嵌套查询回归，W3C SQLite 累计 **244 通过、0 结果不符、0 形态拒绝、0 解析器拒绝、3 数据集策略拒绝**。三条拒绝分别为 `graph-from-named-1`、`graph-from-named-2`、`graph-from-named-3`，其 `FROM NAMED` 图在 Pod 范围之外。macOS QLever 原生解析器仍拒绝这两条分组投影，服务侧原生 QLever + PG 的同套语料结果见 §11.2。

### E3 内嵌执行器接线

`EmbeddedRdfSparqlEngine` 已通过 `SparqlEngine` 接口调用统一前端和 RDF-3X 查询执行器。文件型 SQLite 测试验证了 SELECT、ASK、CONSTRUCT、DESCRIBE、图目录、来源过滤和拒绝直接 UPDATE，也验证了派生索引刷新后的 RDF-3X 计划。独立启动的 Pod HTTP 测试通过 6 项，覆盖图授权、精确来源读取、ASK / CONSTRUCT、过滤 UPDATE WHERE 的不可读数据，以及 Turtle 文件写入和新文档创建。UPDATE 仍通过 Pod prepared-delta 写入。

同一份 SQLite 数据在内嵌执行器和 macOS QLever runtime 上对照通过三个默认图模式的样例。`physical` 按来源和 Pod 授权读取物理默认图，仅授权指定具名图时不读取物理默认图。`exactSource` 只读取指定来源。`scopedUnion` 合并授权范围内的物理默认图和具名图，样例验证同一三元组跨两个图出现时保留两份绑定。默认配置切换的 HTTP 验收见 E4。

用 `config/local.json` 的临时副本验证了组件接线。副本将原默认引擎组件 ID 接到 `EmbeddedRdfSparqlEngine`，启用 `rdf3x` 派生索引，并移除本地原生客户端。Components.js 成功实例化，临时 SQLite 写入后 ASK 返回真。此探针验证组件构造和读路径，HTTP 写入由独立集成测试覆盖。

本地 native QLever 与内嵌 SQLite 已通过同一份 SPARQL 搜索融合场景。该轮完整集成命令的本地套件通过 209 项、跳过 18 项，前置环境检查通过 30 项。当时 Docker Desktop 未能启动服务侧测试环境。四平台 CSS 安装和后续候选验收见 E5、E6，隔离的原生 PG 验收见 §11.2。

服务镜像一致性入口的 SQLite 分支已改用 RDF-3X，PG 分支仍用 QLever。以不存在的本地 QLever 路径运行编译后的入口，SQLite 通过共享 public16 的 16 条语义用例和 9 条检索场景。本次补齐了 `xsd:date` 的日历提取、字符串排序、出现在 `UNION` 后的 `OPTIONAL` 和显式授权图集合的默认图合并。W3C SQLite 重跑仍为 **244 通过、3 条按 Pod 数据集策略拒绝、0 结果不符**。实际镜像内的 SQLite 与普通 PostgreSQL 对照见下文 E6，Cloud 默认部署仍需候选验收。

### E4 SQLite 默认执行器

`local.json`、`bun.json` 和 `xpod.json` 共用 `local.rdf.json`。SQLite 事实、全文与向量索引继续使用同一文件，默认 SPARQL 执行器为 `EmbeddedRdfSparqlEngine`。配置不再创建 QLever 子进程。默认 Local 服务在 QLever 路径不存在时通过真实 Pod HTTP 验收，覆盖元数据写后立即读取、替换、删除、分组 `VALUES` 投影和不支持查询的 400 `rewrite_query` 响应。

上游 CSS 的资源 PATCH 与 RDF 内容转换仍有自己的 Comunica 依赖，处理范围见 [Comunica 替换规格 §9](https://github.com/undefinedsco/xpod/blob/0f815213c1ebbd855f273b77f1b5bda41e841ec2/docs/comunica-replacement.md#9-第二部分css-自身的-comunica)。

### E5 CSS 单包及验收进度

CSS 启动入口已移除对包内 QLever 命令的绑定。macOS arm64 预览归档为 63.31 MiB，解包文件共 298.96 MiB，无 `native/qlever` 文件。同一归档通过独立 CLI 的 ModuleStore 安装校验，Bun 启动后的真实 OIDC discovery 返回 200，issuer 与测试地址一致。

正式模块命名统一为 `@undefineds.co/xpod-css`。发布流程在 Linux 构建一次归档，四个平台用 CLI 安装同一归档并在 Node 和 Bun 上启动，发布后再安装注册表中的同一版本才提升标签。CLI 将单包安装记录放在 `css-universal`，避免与旧的按平台 CSS 记录或同版本文件冲突。新 CLI 在本机安装先前的暂存归档后，Bun 和 Node 均通过 OIDC discovery。

物理暂存保留各级 `node_modules` 的解析关系，覆盖近层兄弟包遮蔽高层版本的情况。冻结安装锁将 CSS 所用的同源 AFS 和 Xpod Client 文件绑定为两份随包归档，并按编译记录固定直接运行时依赖的版本。重新生成的暂存归档解包为 315,819,270 字节，通过大小、许可证与文件清单检查。跨平台冻结归档为 9,379,260 字节，在 macOS arm64 通过 CLI 冻结安装，Bun 和 Node 均从该安装目录启动，返回有效 OIDC discovery。同一产品代码的 [Linux 托管预览](https://github.com/undefinedsco/xpod/actions/runs/47937836896) 归档解包为 315,444,093 字节，原件哈希、大小、许可证和文件清单均已复核。在 [四平台隔离预检](https://github.com/undefinedsco/xpod-pro/actions/runs/47944047180) 中，同一份 **9,359,003 字节**冻结归档（SHA-256 `094012be1e5a14304ef45ccfb8999f301767dae7f46155aae88f6bad5c9e5407`）使用提交 `d709f804d` 的 CLI 和 Client，在 Linux x64、Linux arm64、macOS x64、macOS arm64 冻结安装，四个平台的 Bun 和 Node 都通过 OIDC discovery。冻结前解包大小为 315,444,093 字节，大小、许可证和文件清单通过检查。合入 staging 的提交 `fa8c4f1a` 已通过 [CSS 模块正式检查](https://github.com/undefinedsco/xpod/actions/runs/47949832509)，四个平台的安装作业均成功。该次运行采用 `mode=check`，注册表发布和标签提升作业均跳过。

桌面 staging、RC、stable 和启动诊断已移除 QLever 原件输入。桌面打包门禁核对随包 Bun 和 CLI，并拒绝外层 `runtime/qlever`。独立 npm 平台包与桌面复用同一个不带 QLever 的生产器，保留二进制、Source 和许可证。旧单文件入口曾在 macOS 加载嵌套 `yallist` 时失败。将缓存根解析为真实路径后，编译后的符号链接回归和实际平台包启动均通过。

本机 macOS arm64 以临时 RAM 宗卷实编并执行 `npm pack`，归档 **156,820,727 字节**，解包 **211,329,331 字节**，无 QLever 成员。解包后的二进制从符号链接缓存启动，`start --help` 成功，真实 Local 服务的 OIDC discovery 返回 200，issuer 与测试地址一致。[托管桌面启动诊断](https://github.com/undefinedsco/xpod/actions/runs/47943403469) 从 `d709f804d` 编译 macOS arm64 安装包，验证包哈希和版本后实际启动 Electron、Gateway 和 Local 服务，并完成退出清理。签名桌面媒体、真实权限和自更新的后续实测见 E6。注册表复装证据见下文。

[正式 CSS 四平台检查](https://github.com/undefinedsco/xpod/actions/runs/47949832509) 在 `fa8c4f1a` 的 Linux x64、Linux arm64、macOS x64 和 macOS arm64 作业全部通过。[`395a0b73` 的正式 CSS 检查](https://github.com/undefinedsco/xpod/actions/runs/48040633947) 在同样四个平台均通过 CLI 安装及 Bun、Node 启动。复核了四份安装报告和构建报告，冻结之前解包为 **315,444,533 字节**。本轮采用 `mode=check`。以该候选的包版本核对 npm 注册表，CLI `0.1.0-preview.7` 和 Client `0.1.0-preview.6` 可下载，CSS 与 AFS 的 `0.1.0-preview.1` 在核对时均返回 HTTP 404。[AFS 发布作业](https://github.com/undefinedsco/xpod/actions/runs/48022755585) 已通过安装检查并报告上传 `0.1.0-preview.1`。核验作业等待注册表 10 分钟后仍收到 404，停止在标签提升之前。首发审批后该版本公开可读，tarball 的 SHA-1 与原发布作业一致（`3df4b7cbf20637193277b1a0e73c5148f00cc8ee`）。[原工作流第三次尝试](https://github.com/undefinedsco/xpod/actions/runs/48022755585/attempts/3) 的注册表校验及 Linux x64、Linux arm64、macOS x64、macOS arm64 上的 Bun/Node 复装均通过。npm 当时读回 `latest` 与 `next` 均指向 `0.1.0-preview.1`。该次核对时 CSS 尚未公开发布。

[CSS 首发作业](https://github.com/undefinedsco/xpod/actions/runs/48089332717)在提交 `31b9c2de8` 上通过四平台的 CLI 安装及 Bun、Node 启动。随包闭包解包为 **315,438,722 字节**。npm 上 `@undefineds.co/xpod-css@0.1.0-preview.1` 的 tarball 与该作业归档逐字节相同，SHA-256 为 `f0e10ccdd3c9773ae2dc33458595ad76dd321ec8893653b111ca34fc104df7bc`，读回时 `latest` 与 `next` 均指向该版本。首发工作流的通用 npm 复装遇到嵌入 tarball 的 `file:` 依赖失败，[PR #336](https://github.com/undefinedsco/xpod/pull/336) 已把这些模块交给 CLI 安装流程。[公开原包复装](https://github.com/undefinedsco/xpod-pro/actions/runs/48103389379)校验固定哈希后用 CLI 安装。Linux x64、Linux arm64 和 macOS x64 均通过 Bun、Node 的 OIDC discovery。macOS 15 arm64 托管作业因 runner 容量不足被取消，未执行安装。[macOS 26 arm64 补验](https://github.com/undefinedsco/xpod-pro/actions/runs/48107597569)使用同一归档，Bun 和 Node 的 OIDC discovery 均通过。本次托管复装至此覆盖四个平台。本机 APFS 上已用同一归档和同一安装脚本完成复装，Bun 1.4.2 与 Node 24.11.1 的 OIDC discovery 均通过。首轮 RAM 盘上的 HFS+ 环境在 Bun 复制依赖缓存时失败，APFS 复测通过。

候选与 stable 已移除 macOS QLever 作业和归档依赖。`local-embedded-rdf3x` 门禁要求本轮应用镜像通过 16 条 SQLite RDF 用例和 9 条检索场景。正式 Node 与 Bun npm 消费者从安装后的包重跑同一套 SQLite 验收，并核对平台包的 Source。

[CSS preview.2 发布作业](https://github.com/undefinedsco/xpod/actions/runs/48127820173/attempts/2) 的四个平台均通过归档安装及 Bun、Node 启动，构建报告记录解包为 315,438,722 字节。npm `@undefineds.co/xpod-css@0.1.0-preview.2` 已可下载，核对的 SHA-256 为 `d67d3b74a5aef587d140c00dfc91fddd701fbddc2f53ab4f5402a96acba917bd`，与候选安装归档一致。[发布验证第四次尝试](https://github.com/undefinedsco/xpod/actions/runs/48127820173/attempts/4) 已结束，Linux x64、Linux arm64、macOS x64 和 macOS arm64 从 npm 复装后，各通过 8 项检查，包含 Bun、Node 的 OIDC discovery。注册表归档原件为 16200014346。该轮验证后，npm `next` 已指向 `0.1.0-preview.2`，`latest` 当时仍为 `0.1.0-preview.1`。2026-12-10 复核注册表时，两个标签均已指向 `0.1.0-preview.2`，并重新下载归档校验了上述 SHA-256。

### E6 应用镜像与数据库边界

服务 `Dockerfile` 以 Debian slim 为运行基础。构建、公共镜像验收和候选流程无需下载 Linux SQLite QLever 镜像。候选原件继续绑定 Git 源、OCI digest、打包与 `/app` 的运行文件，已安装镜像验收核对应用镜像中没有 SQLite QLever 安装目录或命令配置，并用确切的 PG 镜像验收数据库扩展。Linux SDK 和原生运行时的独立工作流保留。

本机执行 public16 的两条编译后入口，SQLite 分支均通过 16 条语义用例与 9 条检索场景。Docker 恢复后，以 `a2de91dc` 的产品代码和本节记录的候选配置运行 `bun run test:integration`，前置环境检查通过 30 项，本地集成通过 209 项、按条件跳过 18 项，Docker 集群集成通过 68 项。本机集群使用参考 PostgreSQL，发布用 QLever + PG17 镜像的独立验收见下文。

默认 `config/cloud.json` 开启 PostgreSQL 原生 SPARQL，要求数据库报告 ABI 1 和 ready。共享 RC 使用相同入口并绑定独立的原生 PG 镜像。旧 `cloud.qlever.json` 仅导入同一入口，供仍使用旧文件名的部署读取。公共 CI 的普通 PostgreSQL 由测试 runner 显式装配参考执行器，候选验收选用带扩展的 PG 镜像时直接走产品配置。

公开 PostgreSQL 参考验收的查询和 SPARQL 检索已改用与 SQLite 相同的内嵌 RDF-3X 入口。本机用 PGlite 对照通过同一组 16 条语义用例和 9 条检索场景。修正了 PostgreSQL 对 `ORDER BY LANG(...)` 使用带引号 RDF 序列化值进行排序的问题，现与 SQLite 共用字符串值的字典序比较。该结果验证的是内嵌执行器与 PG SQL 适配层，[托管镜像验收](https://github.com/undefinedsco/xpod/actions/runs/47937836285) 已从提交 `622d85b0` 构建应用镜像，在 SQLite 和普通 PostgreSQL 的内嵌执行器上各通过 16 条语义用例和 9 条检索场景，结果一致。同一产品代码的 [第二次托管镜像验收](https://github.com/undefinedsco/xpod/actions/runs/47940139391) 在提交 `1e8aabefc` 重复通过。带 QLever 扩展的 PG17 独立验收见 §11.2。

[首轮 staging 候选](https://github.com/undefinedsco/xpod/actions/runs/47949789464) 在部署前的镜像拉取步骤失败，日志未区分应用镜像和 PG 镜像。后续四轮候选均通过镜像配对预检，[最近一次失败](https://github.com/undefinedsco/xpod/actions/runs/47989373190) 发生在完整集成的 `CloudManagedPodDeletion` 用例。该用例原先自建 PostgreSQL 16 夹具，缺少 Cloud 默认启用的原生扩展。[PR #322](https://github.com/undefinedsco/xpod/pull/322) 已将候选测试切到实际 PG17 镜像并安装扩展，[新一轮候选](https://github.com/undefinedsco/xpod/actions/runs/47996927417) 已为 `408b35ec` 构建镜像。[同镜像 Private17](https://github.com/undefinedsco/xpod-pro/actions/runs/47998835064) 通过 16 条共享和 17 条私有用例，无失败或跳过，验证 PostgreSQL 原生 SPARQL ABI 1、授权范围以及测试资源清理。候选随后通过同一 PG17 镜像上的完整集成、镜像配对预检以及 RC 命名空间中的 PG 镜像拉取。共享 RC 已按应用镜像 digest 部署，身份服务、OIDC discovery、Pod 入口与 API 状态检查均返回 HTTP 200，匿名访问受保护设置路由返回 401。认证 Pod smoke 已通过。RC 用户流程通过了授权 Pod SPARQL、内置模型 Chat、Matrix 协作和浏览器授权四项检查。真实 Gateway 登录、模型列表和 Chat 已通过，候选在设备任务验收的重复 Stop 检查失败：Run 进入取消状态后仍出现新审批绑定。该轮已撤销临时凭据、清理测试环境，三模式和桌面权限作业被跳过。桌面候选 `0.4.38-rc.523` 已从已发布的 `v0.4.37` 完成真实自更新，证据绑定同一 staging SHA，所用进程和临时数据均已清理。桌面连接 RC 的权限与实际操作验收仍待完成。

[同提交第二次验收](https://github.com/undefinedsco/xpod/actions/runs/47996927417/job/147264253202) 已通过镜像配对、PG17 完整集成、Private17 准入、认证 Pod、RC 用户流程与真实 Gateway 验收，重复 Stop 失败未再出现。该次作业使用原候选镜像。[Stop 并发修复](https://github.com/undefinedsco/xpod/pull/324) 已通过四项必需 CI，仍待合入。[桌面连接 RC](https://github.com/undefinedsco/xpod/actions/runs/47996927417/job/147274547810) 已通过真实权限、操作和自更新，产出 artifact 16144430664。[同镜像三模式](https://github.com/undefinedsco/xpod/actions/runs/47996927417/job/147274547360) 在 Cloud 首次健康检查失败，容器仍运行，所有本轮测试容器、卷和网络均已清理。验收仍装配普通 PG16，但 Cloud CSS 启动要求原生 SPARQL ABI。[PR #326](https://github.com/undefinedsco/xpod/pull/326) 将测试改为同候选 PG17 digest，先安装并确认原生扩展再启动 Cloud。[隔离诊断](https://github.com/undefinedsco/xpod/actions/runs/48008756581) 在拉取 GHCR 的 PG 镜像时结束，未进入 Cloud 启动。正式候选改用已验证的 CCR 镜像授权路径，凭据在 runner 的临时目录内仅用于拉取，后续验收读回已拉取的镜像 digest。候选整体失败，尚无服务发布凭证。[私有 runner 隔离诊断](https://github.com/undefinedsco/xpod-pro/actions/runs/48010045119) 随后验证了同一应用、PG 镜像 digest。Cloud 实际启动，PG 17.12 原生 ABI 1 就绪，Cloud、Local、Standalone 各通过续期、空闲和到期三项会话检查。九份会话原件的哈希及清理凭证已读回核对。该诊断走 GHCR 镜像并跳过实时 Chat 和平台推理，正式候选仍需通过 CCR 拉取和完整三模式门禁。

正式上线还需核对两地 RDF 数据库是否提供 QLever 扩展，以及 CO 的挂载 Enterprise 配置、CN 的挂载 Cloud 配置是否采用这两个默认组件。源码侧，[Enterprise 配置模板](https://github.com/undefinedsco/xpod-pro/blob/1c55ec65888599951a416d379293922d3a9b49b5/deploy/sealos/enterprise/cloud.enterprise.json) 导入 Cloud 并显式启用原生 QLever。镜像提升只切换镜像，两地正在运行的挂载配置仍需读回核对。用服务自身连接的 RDF 数据库执行只读 `SELECT xpod_rdf.native_sparql_capabilities();` 核对 `abiVersion=1` 与 `ready=true`，再按同一应用 digest 复验授权 Pod 的 SPARQL 与检索。

[PR #327](https://github.com/undefinedsco/xpod/pull/327) 已合入 staging `395a0b732436323589f67d48004408f8feeacc1a`。候选三模式矩阵从共享 RC PostgreSQL 工作负载解析 CCR 拉取权限，使用固定镜像 `xpod-rdf-postgres@sha256:ba4a58e3533d0bb1ceae0db9ac6f9a946ebb7f0c774c286e7a57b81052737bd5`，并在 PG17 首次启动时安装 `vector`、`xpod_rdf` 和 `xpod_qlever`。这条路径已进入正式候选。服务验收原件 16154887496 的 28 项检查全部通过，包含原生私有准入、Local RDF-3X、登录、Chat 和任务审批。桌面自更新原件 16154579102 验证同一源码的 `0.4.38-rc.526`。[同镜像三模式验收](https://github.com/undefinedsco/xpod/actions/runs/48026134531/job/147366585705) 已通过，绑定应用镜像 `sha256:06efb9edbc997a67e6d57372589314b56c8cab1de0099082b6dd5ac4c45d13d4` 和上述原生 PG 镜像。原件 16156662931 已用候选提交的校验器重验，Cloud、Local、Standalone 的实时用例和各自的续期、空闲、到期会话用例均通过，容器、卷、网络和命令清理检查通过。[桌面实包权限作业](https://github.com/undefinedsco/xpod/actions/runs/48026134531/job/147366585778) 在进入权限测试前失败。加密诊断确认 Electron 自动重载同一个设备服务页面时，Playwright 的导航报告 `ERR_ABORTED`。[同一候选的第二次桌面验收](https://github.com/undefinedsco/xpod/actions/runs/48026134531/attempts/2) 保留原应用镜像和桌面归档，真实权限与操作通过。作业检查首次和重复授权、密钥创建与撤销、同 Pod 复用、跨 Pod 拒绝、真实 Chat 及清理。组合原件 16158136452 绑定同一源码和 `0.4.38-rc.526`。下载原件复核后，权限和自更新记录的桌面 ZIP SHA-256 同为 `96c54c212a238decd21303efeefa565e1f79e5424b04e819da326824bfa2fbbc`，清理通过，组合检查为 `desktop: passed`。候选最终通过，共享 RC 按该轮所有权清理。[桌面验收脚本修复 #330](https://github.com/undefinedsco/xpod/pull/330) 单独处理该重载竞态。隔离 runner 的构建、类型检查与完整集成通过，四项必需检查通过后已合入 staging `4af913e62741bd9c7eb9396ff43e7e494c6825e5`。[新候选](https://github.com/undefinedsco/xpod/actions/runs/48046488150) 进入共享 RC 队列。

本轮通过的 PG 镜像仍是 `ba4a58e…`。§11.2 后续的兼容修复经过原生诊断后，须从合入的源码构建公开 QLever SDK，再用该 SDK 的 digest 构建并核验私有 PG17 镜像。运送到 CCR 后读回目标 digest，将候选的 `NATIVE_PG_IMAGE` 与拟部署的 PG 镜像清单一并核对。新的 staging 候选必须使用这组应用与 PG 镜像重新完成语义、Private17 和三模式验收。生产数据库按独立的[镜像维护流程](operations/postgresql-image-maintenance.md)执行。候选先更新 RC 的 PG digest。生产部署清单应在实际完成 image-only 升级并核对 live 镜像后同步，保留既有 PG/PVC。

[聚合夹具修正 #337](https://github.com/undefinedsco/xpod/pull/337)统一了 SDK 实机检查和夹具契约的 RDF 类型与词法预期。修正后的[原生实机检查](https://github.com/undefinedsco/xpod-pro/actions/runs/48060970765)通过，PR 四项必需 CI 全部通过并合入 staging `a2de91dc`。[正式 SDK 构建](https://github.com/undefinedsco/xpod/actions/runs/48105171110)从该不可变提交完成，原生 adapter 与 runtime 检查均通过。原件 16188822148 与索引 16187599048 已核对源码和脚本哈希，GHCR 回读 digest 为 `sha256:c4277bfbbf43138989daa817cd37c0c6d86db075ba29c46fa130bf3875f1b87e`。[PG17 构建](https://github.com/undefinedsco/xpod-pro/actions/runs/48108821987)绑定该 SDK 和同一个 staging 提交。发布前的私有静态验证发现两项夹具漂移，分别是 RDF 关系比较用的 C++ 测试替身缺少 SDK 接口，以及数值成员检查仍引用旧函数名。该作业在镜像编译前结束，未发布 PG17 镜像。修正只涉及私有测试夹具，两份定向测试共 174 项通过，8 项需要真实依赖的用例按条件跳过。[新 PG17 构建](https://github.com/undefinedsco/xpod-pro/actions/runs/48110379774)使用同一公开源码和 SDK，已通过静态验证及压缩关系崩溃恢复，镜像构建时在 BuildKit 解包 SDK 的阶段耗尽 runner 磁盘。发布流程现于提取静态契约后释放 Docker daemon 中的 SDK 副本，[复验](https://github.com/undefinedsco/xpod-pro/actions/runs/48111624160)使用同一 SDK digest，已通过 PG17 镜像构建、镜像启动检查与 QLever 一致性检查。完整产品集成和 HTTP ACL/ACR 均通过，作业已将验证过的镜像发布到 GHCR。CCR 运送成功，回执 16194655025 验证 GHCR 和 CCR 的 digest 均为 `sha256:08c6d0bd08e97541d7f8459288d01716685b67e490105ffdba024805c103c2f4`。候选的 PG17 镜像输入使用该 CCR digest。[只读检查](https://github.com/undefinedsco/xpod-pro/actions/runs/48120291946) 确认公开 RC 与私有运送使用同一命名空间，现有共享 StatefulSet 运行 `ba4a58e…` 且有 1 个就绪副本。候选从该工作负载选取 CCR 拉取凭据，生产部署清单与数据库保持原状。发布镜像的独立 [W3C 复验](https://github.com/undefinedsco/xpod-pro/actions/runs/48119657212) 从 GHCR 拉取相同 digest，以 `a2de91dc` 的执行器验证 PostgreSQL 17.12 和原生 ABI 1。原件 16195705585 记录 244 项查询通过、3 项按 Pod 数据集策略拒绝、106 项语法通过。夹具维护另见 [xpod-pro #24](https://github.com/undefinedsco/xpod-pro/pull/24)。

[`fcf3bf6b` 的 PG17 候选](https://github.com/undefinedsco/xpod/actions/runs/48127717863) 已通过同镜像的完整集成、Private17 和命名空间镜像拉取。[只读诊断](https://github.com/undefinedsco/xpod-pro/actions/runs/48136260336) 确认专用 PostgreSQL StatefulSet 已就绪，先前创建的初始化 Job 因连接被拒绝退出。候选改为先应用 RC PostgreSQL Service 和 StatefulSet，等新副本通过 TCP 探针及 rollout，再创建本轮初始化 Job。修复后的共享 RC 仍需复验。

[随后使用同一 PG17 digest 的 `83e08f4d` 候选](https://github.com/undefinedsco/xpod/actions/runs/48134465948) 已通过 RC 专用 PostgreSQL 初始化与应用部署。服务原件 16207916071 的 28 项检查全部通过，包含真实 HTTPS 登录、Chat、Private17、Pod SPARQL 和 Local RDF-3X。此证据对应 `83e08f4d` 的应用镜像。同轮[三模式作业](https://github.com/undefinedsco/xpod/actions/runs/48134465948/job/147751809071)使用应用镜像 `sha256:67698408762382568653957641db83e66b9fd6cf9bf8fa2a9ac0ec47ca2c118d`，Cloud 使用同一 PG17 digest。Cloud、Local、Standalone 的真实请求与续期、空闲、过期九组会话全部通过，测试资源已清理。下载原件 16208027968 后，用仓库验证器复核原始记录、源码哈希与运行身份，返回 `runtime-mode-matrix: passed`。ZIP 的 SHA-256 与 GitHub 记录一致，原件对应实际执行的 attempt 1，部署日志中的应用和 PG digest 与三模式原件一致。该轮 macOS 桌面构建和旧入口的 macOS Bun 兼容作业因托管 runner 未分配而取消，最终验收未生成。首轮共享 RC 清理作业成功。[第二轮](https://github.com/undefinedsco/xpod/actions/runs/48134465948/attempts/2)补齐 npm 消费者证据并生成服务验收原件 16217820389，真实桌面自更新也通过。第二轮桌面权限作业在启动阶段失败，尚未进入权限与操作测试。脱敏原件 16217402657 的最后一次健康探测为 HTTP 200。加密诊断 16219831439 的堆栈显示 Local edition 检查已通过，随后导航到设备服务页时未得到符合要求的响应。该轮共享 RC 清理成功。初始化顺序修复已通过 [PR #342 的四项必需 CI](https://github.com/undefinedsco/xpod/actions/runs/48138107399) 并合入 staging。[含修复的 `017cb22c` 候选](https://github.com/undefinedsco/xpod/actions/runs/48143288755) 已构建并推送应用镜像 `sha256:b59264ac5f1a1925cb95cf8acd2e33d220f63323254f626064a5a64e99587136`，使用同一 PG17 digest。[该配对的 Private17 作业](https://github.com/undefinedsco/xpod-pro/actions/runs/48147908453)通过，已用公开候选的校验器复核原件 16208951447，源码、执行器文件哈希、两镜像 digest 和证明文件哈希均一致。16 项公开和 17 项私有用例零失败、零跳过，数据库、语义 schema 和测试资源清理均通过。公开候选已完成 Private17 接收核验与旧入口兼容验收。

[部署作业](https://github.com/undefinedsco/xpod/actions/runs/48143288755/job/147768445825)在同一 PG17 镜像上通过部署前完整集成、运行命名空间镜像拉取及 RC 专用 PostgreSQL 初始化。完成日志确认 PostgreSQL rollout 就绪后才创建本轮 bootstrap Job，随后 Job 完成。按 digest 部署应用、Pod 冒烟、用户流程、真实 Gateway 登录与 Chat 均通过。下载的服务原件 16212276080 显示 28 项检查全部通过。[同镜像三模式](https://github.com/undefinedsco/xpod/actions/runs/48143288755/job/147784517450)也通过。下载原件 16212905848 后，按实际作业与 ZIP 摘要运行仓库校验器，返回 `runtime-mode-matrix: passed`。Cloud 使用同一 PG17 digest，Local 和 Standalone 使用同一应用镜像。

[首轮桌面构建](https://github.com/undefinedsco/xpod/actions/runs/48143288755/job/147763740745)因托管 runner 未分配取消。该作业也负责生成 npm 安装包的消费者证据，[候选汇总](https://github.com/undefinedsco/xpod/actions/runs/48143288755/job/147791907922)因此在下载该原件时失败。首轮共享 RC 清理成功，[自动重试](https://github.com/undefinedsco/xpod/actions/runs/48155353909)已为同一候选请求仅重跑未通过作业，[第二次尝试的桌面作业](https://github.com/undefinedsco/xpod/actions/runs/48143288755/job/147825581586)同样因托管 runner 未分配取消，候选汇总因缺少 npm 消费者原件失败，清理成功。

[桌面导航修复 #344](https://github.com/undefinedsco/xpod/pull/344)已合入 staging。首次导航失败时，在原时限内等桌面恢复到目标页面，并核对最终 URL、文档加载完成和 2xx 状态。改动仅涉及桌面验收夹具及其测试。[新候选 `f91f8207`](https://github.com/undefinedsco/xpod/actions/runs/48167608422)已构建并推送应用镜像 `sha256:ca6dd209c6377ea8a6aba243fd65f5b35e376e386975b718ac18cdbc6cceadc2`，[同 PG17 digest 的 Private17 配对验收](https://github.com/undefinedsco/xpod-pro/actions/runs/48169324292)已通过。用本轮源码与执行器哈希复核原件 16223080196 后，校验器确认 16 项公开和 17 项私有用例全部通过。公开候选完成接收核验。[部署前集成](https://github.com/undefinedsco/xpod/actions/runs/48167608422/job/147844109995)的本地套件通过 208 项、跳过 18 项，1 项失败。完成日志显示 `PasswordRecovery.integration.test.ts` 在 `app.start()` 阶段报 `Server is not running`，该轮未进入共享 RC 初始化。相同源码用正式 lite 集成入口单独复验该测试通过，原启动错误尚未定位。macOS 构建随后通过，npm 消费者原件 16222347118 经仓库校验器确认通过。桌面自更新原件 16223576261 记录从 `0.4.37` 更新至 `0.4.38-rc.542`，所需事件和清理均通过。首轮清理结束后，[第二轮](https://github.com/undefinedsco/xpod/actions/runs/48167608422/attempts/2)已启动，只重跑失败作业，沿用同一个源码、应用与 PG17 镜像及已上传的桌面包。[第二轮部署作业](https://github.com/undefinedsco/xpod/actions/runs/48167608422/job/147855544867)已通过部署前完整集成、命名空间镜像拉取及 RC 专用 PostgreSQL 初始化。完整集成的前置检查通过 30 项，本地套件通过 209 项、按条件跳过 18 项，Docker 集群通过 68 项。密码恢复测试本轮通过。按 digest 部署后，Pod 冒烟、用户流程、真实 Gateway 登录及 Chat 通过，服务原件 16224707321 的 28 项均已核对。[真实桌面权限与操作作业](https://github.com/undefinedsco/xpod/actions/runs/48167608422/job/147869684026)通过。下载原件 16225898291 后，确认权限和自更新报告绑定同一源码与 `0.4.38-rc.542` ZIP，SHA-256 同为 `436dc96c09456477da7b15ddc67252330d137624b3d430c46c118fa8b4a8a381`。同 Pod 复用、跨 Pod 拒绝、Chat HTTP 200 和清理均通过，组合检查为 `desktop: passed`。[同镜像三模式第二轮](https://github.com/undefinedsco/xpod/actions/runs/48167608422/job/147869683909)完成 7 组会话验收，包括 Cloud 的三组及 Local、Standalone 各两组续期和空闲用例。Local 会话过期用例的初始写入返回 HTTP 403，未进入过期恢复验证；Standalone 过期用例未执行。脱敏原件 16225782017 记录首个请求已取得令牌，失败分类为 forbidden。这个分类只确认响应形状，现有证据无法确定由哪个授权层拒绝。测试资源和共享 RC 均已清理，[第三轮](https://github.com/undefinedsco/xpod/actions/runs/48167608422/attempts/3)已排队。[模块推广 #345](https://github.com/undefinedsco/xpod/pull/345)合入后，[新候选 `132ff87a`](https://github.com/undefinedsco/xpod/actions/runs/48174746625)先占用共享队列。该提交未改 PG17 镜像绑定、三模式脚本或会话用例。应用镜像 `sha256:2a89c67a6f2b563483c8a6cc0a3f41bdfca37aa735148f1efee3c21374d7a9ea` 已推送，[本轮配对验收](https://github.com/undefinedsco/xpod-pro/actions/runs/48180409830)通过。用本轮源码和执行器哈希复核原件 16226013377，校验器确认 16 项公开与 17 项私有用例均通过。npm 消费者原件 16226731432 已用本轮源码复核，Node 和 Bun 安装包验收通过。桌面自更新原件 16225049784 已核对，确认从 `0.4.37` 更新至 `0.4.38-rc.543`，所需事件及清理均通过。[部署作业](https://github.com/undefinedsco/xpod/actions/runs/48174746625/job/147882844599)通过同一 PG17 镜像上的完整集成、命名空间镜像拉取及 RC 专用 PostgreSQL 初始化，按 digest 部署应用并通过已认证的 Pod 冒烟检查。用户流程随后在浏览器授权用例失败，完成日志显示预期恰好出现一次授权页，实际观察到零次。该轮未生成服务验收原件，清理成功。随后 `f91f8207` 第三轮取得共享 RC，但[三模式作业](https://github.com/undefinedsco/xpod/actions/runs/48167608422/job/147895361802)在准备平台推理凭据时收到账号登录 HTTP 403，未进入三模式实测。该轮已经结束。当前 staging 的 `132ff87a` [第二轮](https://github.com/undefinedsco/xpod/actions/runs/48174746625/attempts/2)仅重跑失败作业。[部署作业](https://github.com/undefinedsco/xpod/actions/runs/48174746625/job/147897352326)再次通过完整集成、命名空间镜像拉取和 RC 专用 PostgreSQL 初始化，接着用相同应用 digest 部署。浏览器授权复验通过，服务原件 16230800293 的 28 项检查均为通过，包含 Pod SPARQL、内置模型 Chat、Matrix 协作与浏览器授权。[真实桌面权限](https://github.com/undefinedsco/xpod/actions/runs/48174746625/job/147908388615)已通过，同 Pod 复用、跨 Pod 拒绝、Chat HTTP 200 和清理均通过。原件 16232130261 中的权限和自更新记录均绑定同一个 `0.4.38-rc.543` ZIP，SHA-256 为 `a1a02b357784618967c4ad9ab8a8bbd1e00f01c329140dfcc2e2076f395a7562`，组合检查为 `desktop: passed`。[本轮三模式作业](https://github.com/undefinedsco/xpod/actions/runs/48174746625/job/147908388623)通过。使用仓库验证器核对原件 16232176568 的 ZIP 哈希、实际作业和镜像绑定后，Cloud、Local、Standalone 的续期、空闲、过期九组会话均通过，容器、卷、网络和测试命令清理均通过。

[候选汇总](https://github.com/undefinedsco/xpod/actions/runs/48174746625/job/147917226495)与[共享 RC 清理](https://github.com/undefinedsco/xpod/actions/runs/48174746625/job/147917771896)均通过。服务汇总原件 16229943886 绑定上述 staging 源码、应用镜像与 `0.4.38-rc.543`。仓库校验器复核 31 项记录、28 项必需检查、6 路旧入口兼容证据和三模式原件，均通过。桌面验收原件单独绑定同一源码与安装包。

### E6 生产数据库切换与待验项

2026-12-10（北京时间），CO、CN 生产使用同一套 PostgreSQL 17。Identity 和 SPARQL 在每个环境绑定同一个库，CO 使用 `xpod_co`，CN 使用 `xpod_cn`。本次采用 [2A 同主版本换镜像](pg17-production-cutover.md)，使用原 StatefulSet、PVC 与 PGDATA。

- [物理备份](https://github.com/undefinedsco/xpod/actions/runs/48335652150) 通过文件和 WAL 校验。[独立恢复](https://github.com/undefinedsco/xpod/actions/runs/48339332953) 用目标镜像启动恢复库，两侧 ABI 1 通过，逻辑归档摘要已读回。
- [切换作业](https://github.com/undefinedsco/xpod/actions/runs/48342192951) 更换生产 PG 镜像后，五库的目录、扩展、序列摘要和 system identifier 比对通过。首次恢复副本请求被 Kubernetes 拒绝。[恢复作业](https://github.com/undefinedsco/xpod/actions/runs/48343083813) 在重新校验 PG 健康、原 PVC 与双侧 ABI 后恢复四个写入服务，均为 1/1 Ready，维护锁已删除。
- 生产 PG 目标 digest 为 `sha256:08c6d0bd08e97541d7f8459288d01716685b67e490105ffdba024805c103c2f4`。[配置 PR #357](https://github.com/undefinedsco/xpod/pull/357) 已合入，仓库 pin 与生产一致。[pgvector 更新](https://github.com/undefinedsco/xpod/actions/runs/48348037491) 后两库读回 0.8.7；事务提交前验证了向量距离和 ABI 1。
- 切换后 CO、CN 的公开健康、OIDC 发现、Dashboard、设置及未登录鉴权共 16 项直连检查通过。
- 在相同 PG 镜像启动的独立恢复库中，CO、CN 均通过应用使用的 `xpod_rdf.native_sparql_query` 查询、向量距离和 PostgreSQL 文本匹配，事务回滚后读回复原版本。这里验证的是数据库执行入口，生产 Pod 的登录与检索仍待验收。[独立恢复库实测](https://github.com/undefinedsco/xpod/actions/runs/48350598526/job/148469761235)
- `0.4.38-rc.551` 的服务报告绑定源码 `6701f2cc16eccb1fd64915a7a47b96197c153b07` 和应用镜像 `sha256:b3dac651da66a69bdc2bb2bcab33cb029028818b54ed0fc91b4e71c4a232e01c`。同源码的发布校验器确认报告 31 项通过，覆盖全部 28 项稳定发布要求。另用正式发布校验器复核六路旧入口兼容原件，以及 Cloud、Local、Standalone 三模式报告与实际作业、镜像和原件绑定，两项均通过。桌面权限与从 `0.4.37` 自更新的原件绑定同一个 RC 安装包。[候选验收](https://github.com/undefinedsco/xpod/actions/runs/48281467279)

生产 PG 镜像 pin 合入后的 staging `110a26b84e7098f9c29f62cdeb35f151a484e5a5` 使用同一 PG digest。它的共享 RC [服务验收](https://github.com/undefinedsco/xpod/actions/runs/48348431277/job/148472258638) 原件 16308993089 记录 28 项通过。 [三模式报告](https://github.com/undefinedsco/xpod/actions/runs/48348431277/job/148490558520) 原件 16311932511 记录 Cloud、Local、Standalone 的续期、空闲和过期共 9 项通过。首轮共享 RC 已清理。macOS Bun 兼容性和桌面构建因 GitHub 未分配 runner 而取消，[第二轮](https://github.com/undefinedsco/xpod/actions/runs/48348431277/attempts/2) 由工作流自动补跑，整个候选仍待验收。

更新的 `0.4.38-rc.554` 已完成验收并清理共享 RC。正式发布校验器复核汇总原件 16316931566，31 项全部通过，覆盖 28 项必需检查。源码为 `0f815213c1ebbd855f273b77f1b5bda41e841ec2`，应用镜像为 `sha256:bf57d7c01b19bdb02cd1f69b8baf66cb39ed67a0c13c73b16de611e3a462c211`，PG 镜像 digest 与生产相同。桌面权限和自更新报告绑定同一份安装包，三模式的 9 项会话实测全部通过。[RC554 报告](https://github.com/undefinedsco/xpod/actions/runs/48355022783)

应用仍在旧稳定版本。下一步是用现有生产测试 Pod 完成登录、写入、读回和删除，再同步已验收的应用代码树并发布稳定版。应用提升后还要复验生产 SPARQL、全文与向量检索、带认证的模型与 Chat，以及稳定版桌面的 Cloud 登录和 Local 配对。

### E1 同库性能样本

`benchmark:rdf-models` 复用 models benchmark 数据生成器。每个规模使用同一个临时 SQLite 文件，写入带来源的文档，再分别用 RDF-3X 与已安装桌面版的 SQLite QLever runtime 执行同一 SPARQL。记录首次耗时、交替顺序的七轮稳态耗时、RDF-3X 计划和结果对照。QLever 时间含本地进程通信。实测平台为 darwin-arm64，QLever 上游固定为 `c1708167f6e08c16a639f165df580adc464d9b84`，本次二进制 SHA-256 为 `4dd39efaeebfa6b60e7bcf9bce719b303f859f49ad1eccb8301567b932ca89c4`。

| 查询 | 30,444 quads RDF-3X / QLever p95 | 150,441 quads RDF-3X / QLever p95 |
|---|---:|---:|
| 精确图消息分页 | 0.66 / 28.74 ms | 0.89 / 161.77 ms |
| 线程的最新消息 | 17.37 / 65.96 ms | 127.92 / 402.75 ms |
| 消息数及去重线程数 | 88.53 / 80.87 ms | 622.90 / 443.20 ms |

分页和最新消息的 RDF 绑定一致。计数数值相等，但 RDF-3X 返回 `xsd:integer`，QLever 返回 `xsd:int`；性能报告标记为数值一致、RDF term 有差异。这组性能样本仅覆盖表内三种查询。PG 执行和镜像验收另行测量。

```sh
bun run benchmark:rdf-models /path/to/xpod_qlever_local_runtime \
  .test-data/rdf-w3c/benchmark-30000.json 30000
bun run benchmark:rdf-models /path/to/xpod_qlever_local_runtime \
  .test-data/rdf-w3c/benchmark-150000.json 150000
```

排序修复后在同一台 darwin-arm64 机器、同一旧版 QLever SQLite 二进制上复跑。两端读取同一份 RAM 卷上的 SQLite 文件，每项交替执行七轮。下表用于比较本轮两端耗时。上表使用磁盘文件，两个环境的绝对时延需分别解读。

| 查询 | 30,444 quads RDF-3X / QLever p95 | 150,441 quads RDF-3X / QLever p95 |
|---|---:|---:|
| 精确图消息分页 | 0.85 / 30.27 ms | 1.45 / 167.19 ms |
| 线程的最新消息 | 43.24 / 69.45 ms | 350.51 / 384.82 ms |
| 消息数及去重线程数 | 80.75 / 87.70 ms | 673.18 / 438.16 ms |

两个排序查询的 RDF 绑定均一致。计数的数值仍一致，并保留上文记录的 RDF 类型差异。三种查询中，RDF-3X 最慢为 QLever 的 1.54 倍。统计范围为本地 SQLite 样本。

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

### 11.1 改造前的 RDF-3X + SQLite（2026-12-07，本地）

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

[隔离托管运行](https://github.com/undefinedsco/xpod-pro/actions/runs/47942527013) 从 `834dc028859d7aa6bbe786bde93e4b12ac10a638` 检出测试代码，拉取与候选配置相同 digest 的 PG17 镜像 `sha256:ba4a58e3533d0bb1ceae0db9ac6f9a946ebb7f0c774c286e7a57b81052737bd5`，使用 §6 固定的 W3C 语料。数据库读回 PostgreSQL 17.12，`vector`、`xpod_rdf` 和 `xpod_qlever` 均已加载，原生 SPARQL ABI 1 就绪。每条 W3C 用例使用独立 schema 并在结束后关闭连接池。测试结束后删除了临时容器及其数据卷。

| RDF 查询结果 | 数量 |
|---|---:|
| W3C 对照通过 | 146 |
| 对照结果不同 | 93 |
| QLever 明确拒绝查询形态 | 5 |
| Pod 数据集策略拒绝 | 3 |
| 执行异常 | 0 |

统一前端的 106 条语法测试全部通过。93 条结果差异包括 `COUNT` 的 `xsd:int` 与 W3C 预期 `xsd:integer`、`EXISTS` 泄露内部投影变量以及不同的查询绑定。5 条形态拒绝包括 3 条 QLever 分组解析拒绝和 2 条原生执行树不支持。逐条结果保存在该运行的 `qlever-pg-w3c-47942527013` 原件，W3C 命令按这些差异返回失败。

同一隔离 PG 镜像的共享语义门禁 16 条全部通过，无失败和跳过；9 个检索场景全部通过。上述 W3C 和共享用例从已检出的源执行。另一次 [托管镜像配对预检](https://github.com/undefinedsco/xpod-pro/actions/runs/47943697404) 从 `d709f804d` 构建应用镜像 `sha256:a432e311228f06f6c9c0388040ca99d5587983ce2f4498d9118071c943eb337d`，以相同 PG 镜像验收容器内的 Local SQLite 与 Cloud 原生 PG 路径。编译执行器哈希、ABI 1、16 条语义和 9 条检索结果一致均通过，测试资源已验证清除。此证据覆盖 public16。正式候选的镜像配对、Private17、桌面 RC 与 CO/CN 仍按发布流程验收。

[PR #319](https://github.com/undefinedsco/xpod/pull/319) 跟进剩余原生查询差异。隔离 PG17 重建结果如下，5 项查询形态拒绝、3 项 Pod 数据集策略拒绝和 106 项语法通过在这两轮保持一致。

| 原生 PG17 查询验证 | 通过 | 结果差异 |
|---|---:|---:|
| [保留用户可见的 SELECT * 投影](https://github.com/undefinedsco/xpod-pro/actions/runs/47951556190) | 165 | 74 |
| [EXISTS 继承当前图](https://github.com/undefinedsco/xpod-pro/actions/runs/47966830346) | 166 | 73 |

[命名图隔离验证](https://github.com/undefinedsco/xpod-pro/actions/runs/47995308182) 的六条定向用例全部通过，覆盖固定图、图变量、`NOT EXISTS`、显式内层 `GRAPH` 及两种 `FROM NAMED` 排除。共享测试的 16 条语义、9 条检索也通过。完整 W3C 仍是 166 项通过、73 项结果不同，逐项状态与上一轮一致。[整数类型隔离验证](https://github.com/undefinedsco/xpod-pro/actions/runs/47996687017) 把完整 W3C 提升到 203 项通过、36 项结果不同，原有通过项无回归。14 条定向检查中，聚合、显式转换、算术、数值边界和已存 RDF 字面量匹配等 13 条通过。一条将显式 `xsd:int` 转换结果与整数常量比较的过滤用例曾失败，原因是物理过滤器遗漏了本次查询生成的词表项。[后续原生 PG17 复验](https://github.com/undefinedsco/xpod-pro/actions/runs/48000412650) 的 16 条整数定向检查已全部通过，验证了等值、集合成员和 RDF 同一项的边界。[零长度路径隔离验证](https://github.com/undefinedsco/xpod-pro/actions/runs/47998406683) 将完整 W3C 提升到 207 项通过、32 项结果不同，只有四条空默认图常量端点用例的状态改变。额外检查中，非零长度路径、双变量空图及有边路径均返回预期结果。显式 `FROM NAMED` 排除的路径仍返回原生执行树不支持，预期为空结果。[数值分类复验](https://github.com/undefinedsco/xpod-pro/actions/runs/48001319559) 中，`isNumeric` 正确保留数据库中的整数、超出机器整数范围的整数、小数和 `NaN`，并排除无效有界整数和非数值 RDF 项。W3C 为 208 项通过、31 项结果不同，16 条整数定向检查均通过。这些运行使用隔离的原生 PG17，候选部署与生产验收仍按发布流程完成。

[精确 BIND 整数连接](https://github.com/undefinedsco/xpod-pro/actions/runs/48005175573) 通过了标准词法整数匹配、前导零与相同数值的 `xsd:int` 不误匹配的测试。逐项对比只有 `bind03` 改为通过。W3C 累计 **209 通过、30 项结果差异、5 项形态拒绝、3 项策略拒绝**，106 项语法结果不变。独立定向测试仍发现 `FROM NAMED` 排除的路径返回不支持。

[语言标签、时区和尾置表的隔离验证](https://github.com/undefinedsco/xpod-pro/actions/runs/48009895030) 把 W3C 提升到 **217 通过、22 项结果差异、5 项形态拒绝、3 项策略拒绝**。逐项对比新增 8 项通过，原有通过项无回归。五条语言标签测试通过。物理日期读取保留原时区和本地小时，同一时点的 UTC 等值比较仍通过。尾置 `VALUES` 的排序、去重、零行和子查询边界通过。零列重复行仍返回空，已定位到原生 `Values::knownEmptyResult()` 把零列当成零行。条件已修正，待下一轮原生验证。

剩余的尾置 `VALUES` 用例已定位到原生解析与计划的两个阶段。顶层查询先校验分组投影、SELECT 表达式和 CONSTRUCT 模板，再挂载尾置 `VALUES`，因此三个合法查询在进入执行前被拒绝。基线计划在 `ORDER BY` 后才连接这些绑定，另有一条用例行数正确但顺序错误。修复需让分组、聚合和 `HAVING` 先求值，再连接尾置绑定，并在其后计算依赖新绑定的 SELECT 与排序表达式。验收需同时保留已有的分组键连接和 `SELECT *` 行为，并覆盖子查询、重复行及 `UNDEF`。PR #319 已把连接移到结果修饰符之前，并把子查询的尾置表留在子查询内部，包含零列 VALUES 的行数语义。该改动待原生 PG17 验证。同一 PR 也补上了直接投影、依赖尾置绑定的分组 SELECT 与排序表达式。一个表达式同时引用聚合结果和尾置绑定时，先计算聚合，再连接尾置表，最后计算整个表达式。PG17 已通过直接投影、非聚合表达式和零列重复行的定向用例。混合表达式在下一轮验证。问题用例的基准来自 [PG17 原始报告](https://github.com/undefinedsco/xpod-pro/actions/runs/48001319559)。

[这轮 PG17 实跑](https://github.com/undefinedsco/xpod-pro/actions/runs/48012438556) 有 **226 项通过、16 项结果差异、2 项形态拒绝、3 项策略拒绝**，106 项语法用例全部通过。对照上一轮新增 9 项通过，原有通过项无回归。12 条尾置 `VALUES` 和 7 条类型转换定向用例全部通过。零长度路径检查仍有一项差异，命名数据集之外的图返回不支持，预期为空结果。

[PG17 分组与字符串复验](https://github.com/undefinedsco/xpod-pro/actions/runs/48016103306) 有 **228 项通过、14 项结果差异、2 项形态拒绝、3 项策略拒绝**，106 项语法通过。新增通过的是 `agg-groupconcat-06` 和 `agg-count-rows-distinct`，原有通过项无回归。19 条尾置绑定与 `COUNT(DISTINCT *)` 定向用例通过。字符串定向检查中，普通字面量、`xsd:string`、`IN`、语言标签与 IRI 的结果符合预期，包含转义换行的聚合等值过滤仍返回空结果。命名数据集之外的零长度路径仍返回不支持。

`SUM` 和 `AVG` 的五条用例仍有 RDF 数据类型差异。报告显示包含浮点输入的结果被输出为 `xsd:decimal`，预期为 `xsd:double`。锁定版本的 QLever 将有限浮点 ID 统一导出为 `xsd:decimal`。修复需要保留聚合的输入类型与类型提升结果，同时保留十进制输入应产生的十进制结果。[PG17 报告](https://github.com/undefinedsco/xpod-pro/actions/runs/48009895030)

`xsd:float` 和 `xsd:double` 的转换已改为保留各自的 RDF 数据类型。浮点词法按目标精度解析，转换结果也可用于后续算术。仍待用 PG17 复验完整转换语料。

原生 `SUM`／`AVG` 的普通和优化分组路径现共用一个累加器。整数和十进制按十进制位精确累加，浮点按 SPARQL 类型提升输出。循环小数的十进制平均与内嵌执行器采用相同的舍入精度。已用本地 C++ 定向检查验证大整数、微小十进制差值、混合浮点、无穷值与未绑定参数。实际 PG17 的分组、DISTINCT 与 HAVING 仍待复验。

服务侧的 `xsd:string` 转换已单独处理布尔值与数值的规范词法。布尔值的 `0` 转成字符串 `false`，十进制去除无意义的前后零，浮点按原类型精度格式化。物理词表已解码的文本直接送入 QLever，避免将字面反斜杠再次当作转义。完整 `cast-string` 及原生文本回归待 PG17 复验。

[浮点转换与数值聚合的初次 PG17 作业](https://github.com/undefinedsco/xpod-pro/actions/runs/48020833672) 在编译 `ConvertToDtypeConstructor.cpp` 时失败，未执行查询。已将物理运行时标记通过取值器传给一元转换函数，并为浮点和字符串取值器补上类型擦除实例。修正后的原生构建待验证。

原生 SELECT 投影可以包含没有绑定的变量。变量保留在结果表头，每条解中该变量保持未绑定。定向检查覆盖混合列、零列单解与零行结果。这项变更是否能同时解决命名数据集之外的零长度路径，仍待 PG17 对照。

QLever 用内部 IRI 表示带标签的 `BNODE`。Xpod 在序列化本地词表时接入 QLever 自带的空白节点识别，使这些值按 RDF 空白节点输出。仍需在 PG17 验证同一解内复用、解之间隔离与 W3C `bnode01`。

[后续 PG17 构建](https://github.com/undefinedsco/xpod-pro/actions/runs/48023996870) 在编译物理词表适配器时遇到 QLever 两个 `Literal` 类型的名称冲突，未进入查询阶段。已明确使用 RDF 字面量类型，并在本地 C++ 夹具中加入同名解析器类型，防止再次引入歧义。


W3C `pp16` 的真实 PG17 结果已返回预期的 15 行，但 `ORDER BY` 将字符串排在 IRI 前。原生排序现先按 RDF 项类别排序，当前列等值时继续比较下一列。定向测试已通过，真实 PG17 上的 `pp16` 仍待复验。[原生结果报告](https://github.com/undefinedsco/xpod-pro/actions/runs/48016103306)

原生 SELECT 的结果树可以保留未公开的中间列，也允许多个公开变量映射到同一物理列。通用原生结果路径现在按执行器的变量列映射做最终投影，公开变量没有绑定时保留在表头。定向测试覆盖稀疏列、共享列、用户指定顺序与未绑定变量。此修复尚未验证 `FROM NAMED` 排除图时的零长度路径。


新增的命名图路径夹具已在 RDF-3X + SQLite 返回预期结果，覆盖固定图、图变量、图变量的等值及 `sameTerm` 过滤，以及 `FROM NAMED` 限定。PG17 诊断将记录同一组查询的绑定和原生计划。

混合 RDF 项排序的 SQLite 对照还发现两条路径有差异。SPARQL `VALUES` 的绑定排序现把未绑定值和 IRI 排在数字字面量前，并通过 126 项查询执行器测试。完整 W3C 快照复跑仍为 244 项通过、3 项按 Pod 策略拒绝、106 项语法通过。SQLite 单扫描、BGP 连接和分组仍由 RDF-3X 执行，SPARQL 绑定由精确的 RDF 值比较器排序后再应用 `LIMIT` 或 `OFFSET`。实库三条混合 IRI 和数字字面量用例均先取出 IRI，执行计划保留原生扫描、连接或分组，分页位于排序之后。查询执行器回归 129 项全通过。SPARQL 排序与分页性能复测见 §6。


内嵌 RDF-3X + PostgreSQL 也已按同样的 SPARQL 排序语义修复。PGlite 对照中，SQL 仍执行扫描、连接和分组，绑定层完成 RDF 项排序和分页。带隐藏排序变量的 `SELECT DISTINCT` 先排序，再投影、去重并应用 `OFFSET`。四种查询形态均已验证。PGlite 的结果缓存分别命中 SPARQL 项排序与直接 `RdfQuery` 排序的结果。给两种查询配置同一个物化结果键交替执行时，也各自返回正确结果。服务端原生 QLever + PG17 另由原生候选验收。


[隔离 PG17 原生复验 #48026262191](https://github.com/undefinedsco/xpod-pro/actions/runs/48026262191) 对源 `ebeffce1614125568a45df8ff73d41e549cafcda` 完成编译和查询。W3C 为 **237 项通过、7 项结果差异、3 项策略拒绝、106 项语法通过**。对照上一轮，5 项 `SUM`／`AVG`、3 项类型转换和 `bnode01` 由失败转为通过。两项原本拒绝的具名图用例现在返回结果，行数或绑定仍有差异。此前通过项无回归，共享语义和检索门禁通过。定向复验通过 6 项数值聚合、13 项类型转换、6 项字符串转换以及空白节点作用域。

剩余七项为具名图内的空聚合、两项具名图 `VALUES`、两项属性路径和两项逐图子查询分页。额外用例中，被 `FROM NAMED` 排除的零长度路径仍返回不支持。原生计划跟踪显示，拒绝发生在 `TransitivePath` 的输出列检查阶段。工作树已有通用原生 SELECT 列映射修复，这轮运行使用的源早于该修复。


只含 `VALUES` 的 `GRAPH ?g` 当前在工作树中增加具名图目录连接。图名通过物理后端的去重扫描取得，沿用请求图范围、数据集过滤、访问范围和快照。原生连接负责展开未绑定的 `?g`，并筛掉与当前图不匹配的绑定。本地 C++ 夹具验证了过滤条件传入后端、显式空图集合以及返回的图名。需用 PG17 复验 `graph` 与 `graph-no-var`。


含直接子查询的 `GRAPH ?g` 在工作树中改为针对每个授权图分别计划子查询。组内先完成聚合、排序和分页，再绑定图名并合并结果。空聚合在各图内计算，合并树按层配对以避免线性增长的树深。新增三条 PG17 定向夹具，分别覆盖 `VALUES` 分页、三元组分页和某个图内计数为零。该组预期绑定已在 RDF-3X + SQLite 实际验证，QLever 原生编译与复验待下一轮执行。


原生过滤器夹具复现了本地词表 IRI 与物理词表常量比较的缺口。等值和成员检查现在可以按 IRI 内容匹配本地词表值，未绑定值在正向和负向过滤中均被排除。14 项定向测试通过。PG17 增加了普通图边、非零长度路径和零长度路径的同一图变量等值过滤对照，`pp35` 仍以原生运行结果为准。


[排序与投影的原生复验 #48031610794](https://github.com/undefinedsco/xpod-pro/actions/runs/48031610794) 使用源码树 `3d0d80e2f84ad46d80e9bb63099599b44c3ab48b`，完整集成通过。原生查询为 **238 项通过、6 项结果差异、3 项策略拒绝、106 项语法通过**。`pp16` 已通过，两条排序定向用例也通过。显式 `FROM NAMED` 排除的零长度路径现正确返回空结果。属性路径按图枚举和 `sameTerm` 过滤均通过，图变量使用 `=` 时仍返回零行。

[具名图目录与逐图子查询复验 #48034729666](https://github.com/undefinedsco/xpod-pro/actions/runs/48034729666) 使用源码树 `965302e06164347a2b79c23b7d74908333f92c1e`。完整集成通过。W3C 为 **243 项通过、1 项结果差异、3 项策略拒绝、106 项语法通过**。空分组、两条具名图绑定与两条逐图子查询分页均转为通过。原生共享语义与检索检查通过。唯一的 W3C 差异 `pp35` 期望 3 行，实际为 0 行。附加实库用例中，直接边、非零路径与零长度路径在图变量等值过滤下都返回空结果，具名图内逐图聚合的空图计数也仍出现 1，预期为 0。过滤快路径取的是 QLever 保存的原始表达式文本，直接查词表会跳过 `BASE` 解析。相对 IRI 和相对数据类型 IRI 已交回 QLever 已解析的表达式求值。C++ 定向夹具确认相对 IRI 退出快路径，绝对 IRI、成员和数字比较用例继续通过。[相对 IRI 复验 #48040396089](https://github.com/undefinedsco/xpod-pro/actions/runs/48040396089) 使用源码树 `68dbcc1b466f8d8d0995be9f6b40c7d9ee1cdfaf`。W3C 为 **244 项通过、3 项策略拒绝、106 项语法通过**。图变量相等过滤与逐图空计数的附加用例也都通过。完整集成、原生共享语义及检索通过。单独的转义字符串相等用例仍返回零行，附加回归因此失败。其原因是有界过滤放弃原始转义文本后，字符串谓词快路径再次解析同一个描述文本，直接比较了未解码的反斜杠。两条路径现共用字面量快路径检查，含转义的值交回已解析的原生表达式。

[转义字符串复验 #48045156228](https://github.com/undefinedsco/xpod-pro/actions/runs/48045156228) 使用源码树 `daf405ed46faa1d8220687ef198628d9bbd2bc16`，归档 16162646983。W3C **244 项通过、3 项策略拒绝、106 项语法通过**。共享 16 项语义、9 项检索及附加具名图和字符串用例均通过。转义换行相等过滤返回一行，字面量包含实际换行。该源码快照的构建与完整集成通过。
