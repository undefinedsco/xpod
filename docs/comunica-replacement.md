# 用轻量引擎替换 drizzle-solid 的 Comunica

状态：隔离工作区实施中；代码、查询与 PATCH 差分及完整集成已有实测，发布与桌面门禁另行记录（2026-12-10）。详见 [实施与验收记录](testing/comunica-replacement.md)。本文给出范围、接口契约、设计、验证与验收；实现前先读完 §2 与 §6。

## 1. 为什么

Xpod 在生产里只通过一处用到 Comunica：drizzle-solid 的客户端 SPARQL 引擎（`src/runtime/configure-drizzle-solid.ts`）。这一处把 `@comunica/query-sparql-solid` 的整个依赖闭包带进每个读写 Pod 的组件：

| 项 | 包数 | 体积 |
|---|---|---|
| `@comunica/query-sparql-solid` 依赖闭包 | 713 | **196.9 MB**（其中 `@comunica/*` 115.0 MB） |
| `sparqljs`（统一前端已在用） | 5 | 2.8 MB |
| `n3`（Turtle 解析） | 11 | 1.5 MB |

测量方式：从仓库 `node_modules` 递归解析 `dependencies` 并累计包目录大小（2026-12-09）。受影响的是所有加载 `configure-drizzle-solid` 的入口：API（`src/api/main.ts`）、CSS（`src/runtime/css-entry.ts`）、`src/runtime/service-entry.ts`、`src/main.ts`、`src/cli/index.ts`，以及规划中的轻量 runner（runner 决定带 drizzle-solid 读写 Pod，见 runner 设计 R4）。

## 2. 现状与边界

### 2.1 生产路径：drizzle-solid 的可替换引擎

drizzle-solid 不直接依赖 Comunica，它通过 `configureSparqlEngine({ createQueryEngine })` 注入引擎（`@undefineds.co/drizzle-solid/dist/core/sparql-engine.d.ts`）。Xpod 当前注入的是 `createBundledQueryEngine()`，它 `import('@comunica/query-sparql-solid')` 并给两个结果观察者 actor 打补丁（`@comunica/actor-query-result-serialize-sparql-json`、`-stats`），让 `observedActors` 总是数组。

**本次替换只换这个注入的引擎，不改 drizzle-solid。** 若发现 drizzle-solid 依赖了 Comunica 专有行为而必须改它，按 `AGENTS.md`「Pod 数据读写原则」先给 drizzle-solid 提 issue，再动手。

### 2.2 非生产路径：服务端 `RdfQuerySparqlEngine`

`src/storage/rdf/RdfQuerySparqlEngine.ts` 与 `XpodComunicaQueryEngine.ts`（Comunica 加 QLever 对齐的 NaN 排序）在任何 `config/` 与生产代码里都没有实例化，只有 9 个测试文件使用。#318 之后 Cloud 走 QLever，Local 走 RDF-3X。它们可以保留为测试参照实现（Comunica 降为 devDependency），也可以在本任务中退役；二选一，不得再进入生产闭包。

### 2.3 打包契约

API 的运行时外部导入在 `packages/xpod-api/scripts/bundle-products.ts` 的 `apiRuntimeImportDeclarations` 中逐项声明（目前含三个 `@comunica/*`），声明决定它们成为安装时依赖。替换完成后删除这三项，并确认 `dependency-form` 推出的依赖中不再出现 `@comunica/*`。不要用非字面量 `import()` 绕开该契约：契约会把无法识别的动态加载记为 `dynamicLoads` 证据，绕开等同规避供应链检查。

## 3. 接口契约（新引擎必须满足）

```ts
interface SPARQLQueryEngine {
  queryBindings(query: string, context: Record<string, unknown>): Promise<{ toArray(): Promise<unknown[]> }>;
  queryBoolean(query: string, context: Record<string, unknown>): Promise<boolean>;
  invalidateHttpCache?: (url?: string) => Promise<void>;
}
```

drizzle-solid 传入的 `context`（`dist/core/sparql-executor.js`）：

- `sources`：字符串 URL 数组，或 `{ type: 'sparql', value }`（显式 SPARQL 端点）。字符串来源由 Comunica 自动识别类型（`auto`）。
- `fetch`：带认证的 fetch，**所有网络访问必须用它**，否则会丢失 Solid 会话。
- `httpTimeout: 30000`、`httpRetryCount: 1`、`httpRetryDelay: 1000`：需遵守或给出等价行为。

结果形态：`toArray()` 返回的每个元素需支持 `forEach((value, key) => …)`，`key` 是变量项（drizzle-solid 用 `extractBindingKeyName` 取名），`value` 是 RDF/JS 项，由 `convertComunicaTerm` 转换。实现时以 drizzle-solid 实际读取的字段为准，先读这两个函数。

## 4. 设计

一个实现 §3 接口的 `PodSparqlEngine`，按来源分两条路：

1. **SPARQL 端点来源**（`{ type: 'sparql' }`，Xpod Pod 的 `/-/sparql`）：用传入的 `fetch` 发查询，解析 `application/sparql-results+json` 为 bindings。服务端求值（Cloud QLever / Local RDF-3X）不受影响。
2. **文档来源**（字符串 URL）：用传入的 `fetch` 取文档（Turtle 优先，按 `content-type` 支持 JSON-LD），`n3` 解析为四元组，装入内存存储，再交给 Xpod 已有的统一 SPARQL 前端（sparqljs，`RdfSparqlAdapter`）与内嵌 RDF-3X 执行器求值。多个来源合并进同一存储，等价于 Comunica 的联合查询。该执行器（`EmbeddedRdfSparqlEngine`）在 W3C SPARQL 1.1 的 247 条查询求值用例中 244 通过、3 条按数据集授权策略拒绝、0 结果不符（`docs/rdf-engine-deployment-split.md`「E1 SQLite 执行基线」）。

要点：

- **来源类型识别**：只支持「显式端点」与「文档」两类；不做 Comunica 的 TPF、链路遍历等自动发现。若 drizzle-solid 依赖自动识别某个端点，先在 §6.1 的查询采集中确认。
- **缓存**：按 URL 缓存已解析文档，实现 `invalidateHttpCache(url?)`。drizzle-solid 在写后会调用它，缓存不失效会读到旧数据。
- **执行器复用**：统一前端与 RDF-3X 内核现在位于 `src/storage/rdf/`。runner 与 CLI 也要用，所以引擎应放进可单独打包的位置（例如 `packages/` 下的共享包），不能把 `src/storage` 的服务端依赖（PG、PGlite）一并带入。
- **注入点不变**：`configure-drizzle-solid.ts` 改为注入新引擎，删除两个观察者 actor 补丁。

## 5. 不做

- 不改 drizzle-solid 的查询生成。
- 不改服务端 SPARQL 端点与 QLever / RDF-3X 求值路径。
- 不在新引擎里实现 SPARQL UPDATE：drizzle-solid 的写入走 LDP / PATCH，不经此接口（实施前用 §6.1 的采集确认）。

## 6. 验证

### 6.1 查询采集（先做）

在当前 Comunica 引擎外包一层记录器，跑以下套件，采集 drizzle-solid 实际发出的全部查询文本、来源形态与结果：

- drizzle-solid 自身测试；
- Xpod 的 `bun run test:integration`（覆盖 Pod 读写、ChatKit、Task、AI 配置）。

产出一份查询语料，作为新引擎的兼容范围与回归基准，并列出用到的 SPARQL 特性（OPTIONAL、FILTER、ORDER BY、LIMIT、GRAPH、聚合等）。

### 6.2 差分测试

对语料中每条查询，在同一批来源上分别用 Comunica 与新引擎求值，比较 bindings 多重集（变量名、项类型、语言标签、数据类型）。ASK 比较布尔值。差异逐条解释或修复，不允许静默忽略。

### 6.3 端到端

- 新引擎下 `bun run test:integration` 全部通过；
- RC 三模式验收与桌面验收通过；
- `module-release` 的 API / CSS 检查通过，且依赖中不再有 `@comunica/*`。

## 7. 验收标准

1. API、CSS 运行时依赖闭包中不再包含 `@comunica/*`，并记录替换前后的安装体积。
2. §6.1 语料 100% 通过 §6.2 差分；无法对齐的查询有书面结论（drizzle-solid issue 或可接受差异）。
3. 集成测试、RC、`module-release` 检查全绿。
4. `RdfQuerySparqlEngine` / `XpodComunicaQueryEngine` 已退役，或已限定为测试专用（devDependency）。
5. `docs/COMPONENTS.md`、`docs/module-distribution.md` 同步更新。

## 8. 风险

| 风险 | 应对 |
|---|---|
| drizzle-solid 依赖 Comunica 的来源自动识别或链路遍历 | §6.1 采集确认；确有依赖则提 drizzle-solid issue，让其显式声明来源类型 |
| 结果项细节不同（空白节点标签、数值字面量的规范形式） | §6.2 差分逐项比较；以 drizzle-solid 的 `convertComunicaTerm` 实际读取的字段为准 |
| 文档很大或来源很多时的内存与时延 | 采集时记录来源大小；必要时只对端点来源下推查询，文档来源设上限并报错 |
| 执行器带入服务端依赖 | 引擎所在包的依赖由打包闭包检查确认，只允许 sparqljs、n3 与内嵌执行器所需的 SQLite 运行时 |

## 9. 第二部分：CSS 自身的 Comunica

上游 `@solid/community-server`（8.0.0-alpha.1）自己依赖 Comunica，与 §2 的 drizzle-solid 路径无关。runner、API、CLI 不装 CSS，不受影响；受影响的是 CSS 模块、服务镜像与桌面（本机托管 Pod）。

### 9.1 用到 Comunica 的地方

| CSS 依赖 | 用处 |
|---|---|
| `@comunica/query-sparql` | `storage/patch/SparqlUpdatePatcher`：把资源读进内存 N3 Store，用 `queryVoid` 执行 `application/sparql-update` 的 PATCH |
| `@comunica/context-entries` | `RdfToQuadConverter`、`BaseChannelType` 只取一个常量键名（`KeysRdfParseJsonLd.documentLoader.name`） |
| `rdf-parse` / `rdf-serialize` / `rdf-dereference` | 内容协商的解析与序列化（`RdfToQuadConverter`、`QuadToRdfConverter`），基于 Comunica actor 总线 |

### 9.2 各层可省的依赖（CSS 依赖闭包，2026-12-09 实测）

| 去掉 | 包数 | 体积 |
|---|---|---|
| 现状 | 986 | 273.8 MB（`@comunica/*` 115.0 MB） |
| `@comunica/query-sparql` | 517 | 159.5 MB（−469 包，−114 MB） |
| 再加 `@comunica/context-entries` | 513 | 157.2 MB |
| 再加 `rdf-parse` / `rdf-serialize` / `rdf-dereference` | 408 | 124.8 MB（Comunica 归零） |

### 9.3 第一层：替换 SPARQL UPDATE patcher（做）

- CSS 的 patcher 只支持 DELETE/INSERT DATA 与 WHERE 为单个 BGP 的 DELETE/INSERT，且只在默认图（`validateDeleteInsert`），其余报 `NotImplementedHttpError`。
- 按「等位替换」写 Xpod patcher，实现同一 `RepresentationPatcher` 接口：用 CSS 已依赖的 `sparqlalgebrajs` 解析，在 N3 Store 上做 BGP 匹配与增删，错误类型与 CSS 一致；在 `config/` 中替换原 patcher，并更新 `docs/COMPONENTS.md` 的等位替换表。
- Xpod 的 `SparqlUpdateResourceStore` 会直接执行一部分 PATCH，CSS patcher 是其余情况的兜底；新 patcher 必须覆盖全部兜底情况。用 CSS 自身的 patcher 测试与 Xpod 的 PATCH 集成测试做差分（同一组 PATCH，比较结果资源的四元组集合与错误）。
- CSS 的入口在加载时就 `require("@comunica/query-sparql")`，所以替换 patcher 后包仍会被安装。用仓库 `resolutions` 把 `@comunica/query-sparql` 指向一个只导出 `QueryEngine`（构造即可、调用即抛错）的 stub，以 `file:./vendor/*.tgz` 形式随 CSS 包分发（与 CSS 现在内嵌 client/afs 的方式相同，见 `scripts/module-release/dependency-form.ts`）。stub 被实际调用即说明有遗漏的兜底路径，测试中应断言从不调用。
- `@comunica/context-entries` 可同法以 stub 只导出该常量键名，键名字符串须与原包完全一致（JSON-LD 解析依赖它）。

### 9.4 第二层：rdf-parse / rdf-serialize / rdf-dereference（暂不做）

只再省约 32 MB，但它们承担 CSS 全部格式（Turtle、JSON-LD、RDFa、microdata 等）的内容协商，替换的兼容风险高。若以后要做，优先向 CSS 上游提议可注入的解析/序列化实现，而不是在 Xpod 里重写。

### 9.5 验收

- CSS 模块的 `module-release` 检查通过，依赖闭包中不再有 `@comunica/query-sparql`，记录前后体积；
- PATCH 差分全部一致，stub 在全部测试中从未被调用；
- `bun run test:integration`、RC 三模式与桌面验收通过。
