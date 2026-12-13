# RDF 引擎部署分工 E1：首轮编译盘点

基线为 `origin/staging` 的 `0b59ab064`，部署草案为 `2f87ab307`。本轮直接调用基线的 `RdfSparqlAdapter`，使用锁文件指定的 SPARQL.js 3.7.4。结果反映编译覆盖面，执行语义和性能仍待验证。

## 已验证的编译结果

| 样本 | 编译结果 |
|---|---|
| QLever 共用语义 fixture 的 16 条查询 | 9 条编译成功，7 条被拒绝 |
| 同一套 fixture 里的 2 条 UPDATE | 均成功编译为 delta |
| ChatKit 查询 AI 设置和凭据的实际 SELECT 模板 | 编译成功，覆盖谓词备选路径和多组 OPTIONAL；未访问真实凭据 |

七个被拒绝的用例见 [共用语义 fixture](../qlever/tests/fixtures/qlever-semantic-conformance.cjs)。

| 用例 | 首个拒绝原因 |
|---|---|
| `term/same-term-vs-value-equality` | `BIND sameterm` |
| `term/numeric-promotion` | 比较式要求由一个变量和一个 RDF term 组成 |
| `term/boolean-ebv` | 布尔 FILTER 超出现有子集 |
| `term/date-extraction` | SELECT 投影中的 `YEAR()` |
| `term/language-literal` | `ORDER BY LANG()` |
| `term/unbound-expression-error` | `BIND` 内的加法 |
| `algebra/aggregation-order-pagination-bag` | 数值聚合要求显式 `FILTER(isNumeric(...))` |

拒绝原因只记录每条查询遇到的第一处限制。现有 [编译器](../src/storage/rdf/RdfSparqlAdapter.ts) 已有读取编译入口。缺的是把这个入口接到本地 SPARQL 执行器，并验证结果类型、访问范围和错误行为。

## 服务配置核对

E1 基线中，共享 RC 通过 `cloud.qlever.json` 在 PostgreSQL 上启用原生 SPARQL，默认 Cloud 则选用 Comunica。这是改造前的配置记录。当前配置及验收进度见 [部署分工规格](rdf-engine-deployment-split.md#e6-应用镜像与数据库边界)。

## E1 剩余验证

1. 用当前锁定的 drizzle-solid 和 models 生成本地业务查询，补齐精确读、分页、筛选、关联、权限与 prepared-delta 写入。结合集成夹具确认每类样本的调用来源。
2. 对能编译的样本，在同一份隔离 SQLite facts 上对照 RDF-3X 和 QLever 的实际行、排序、图边界及写后读取。重点覆盖默认图与 scoped union、ACL/ACP 拒绝和 UPDATE 后的重启恢复。
3. 把业务查询缺口与通用一致性缺口分别对应到需要通过的门禁。通过差分和大 Pod 性能验证后才切本地默认执行器。超出支持范围时返回 `rewrite_query`。
