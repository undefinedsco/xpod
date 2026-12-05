# `drizzle-solid@0.3.25`：`findById` 截断 `.array()` 列、IdP-SP 分离未解析 `pim:storage`、冗余 Comunica 崩溃、URI 数组退化字面量与多进程缓存失步

- **日期**：2026-12-02
- **状态**：待上游 `@undefineds.co/drizzle-solid` 修复（已整理根因、真机复现与 Xpod 影响面，暂未修改业务代码或 patch）
- **影响版本**：`@undefineds.co/drizzle-solid@0.3.25`（且本地缓存 `0.3.27` 实测仍复现 F-01/F-02/F-03）、`@undefineds.co/models@0.2.60`、Bun `1.4.2`
- **发现来源**：外部孵化器真机验证（`xpod-poa-lab/FINDINGS.md` F-01 / F-02 / F-03 / F-09 / F-13，目标节点本地 Managed Xpod `http://127.0.0.1:3000/`，`oidcIssuer: https://id.undefineds.cn/`）与 Xpod AI Connections 实测对账（[`docs/drizzle-solid-link-array-update-todo.md`](../drizzle-solid-link-array-update-todo.md)）

---

## 1. 问题摘要

| 编号 | 严重度 | 现象摘要 | Xpod 现有 patch 状态 |
|---|---|---|---|
| **F-01** | High（读回静默丢数据） | `db.findById(table, id)` / `db.findByIri(table, iri)` 读取**同时含 `.array()` 列与内联 `object()` 列**的资源时（如 `reportResource.evidence[]`、`chatResource.participants[]`），多值数组被静默截断为 1 个元素；`db.select().from(table).execute()` 则完整返回。 | **未修复**（仅移除了 `json()` 的内联回退，未处理 `object()`，也未修复 `LIMIT` 下推截断） |
| **F-02** | High（IdP-SP 读优先必现 403） | IdP-SP 分离且未显式传 `podUrl` 时，仅调用 `await db.init(table)` 后直接 `await db.findById(table, id)`（未先 `db.connect()` 或 `insert`/`select`），请求发往 IdP 域名而非 `pim:storage`，返回 HTTP `403`。 | **未修复**（patch 仅修复显式 `podUrl` 不被覆盖，未让 `init`/`findById` 触发 `ensureConnected()`） |
| **F-03** | High（Bun 外部消费方开箱崩溃） | 新建 Bun `1.4.2` 项目安装 `@undefineds.co/drizzle-solid@0.3.25` + `@comunica/query-sparql-solid@4.0.2` 后，即便表已声明 `sparqlEndpoint`（如 `taskResource`、`reportResource`），`db.findById()` 仍加载本地 Comunica 引擎，因传递依赖 `componentsjs@6.5.0 -> rdf-parse@5 -> @comunica/actor-http-fetch@5.5.1` 调用 `new undici.cacheStores.MemoryCacheStore` 而崩溃。 | **未修复**（Xpod 仅因 `package.json` 的 `resolutions.componentsjs: ^6.4.0` 与 `bun.lock` 锁在 `6.4.0` 才未暴露） |
| **F-09** | High（URI 数组写入退化为字面量） | 通过标准 `drizzle-solid` `insert()` / `updateById()` 写入 URI 数组列（如 `aiProviderResource.hasModel`、`aiModelResource.rdfType`、`aiModelResource.capabilities`）时，生成的 SPARQL 将数组折叠成转义字符串字面量而非多条 `<iri>` NamedNode 三元组，且 `UpdateQueryBuilder` 用 `arrayOverrides` 掩盖返回结果。 | **未修复**（Xpod 仅在 `XpodAiConnectionsPodStore.ts` 通过 `toIR()` 剔除数组列 + 窄范围 `application/sparql-update` PATCH 临时绕过） |
| **F-13** | High（多进程长驻读回静默丢 inline `object()`） | 多进程长驻场景下（例如独立 OS 进程的 SuperAgent / Worker / Verifier 由 `WebSocketChannel2023` 通知唤醒），`SelectQueryBuilder.hydrateInlineColumns()` 经 Comunica 进程内 HTTP 缓存拉取 `.ttl` 文档，外部进程写入后缓存不失效，导致读回时 `metadata`、`metricFacts` 等内联 `object()` 字段静默丢失或返回陈旧值。 | **未修复**（外部 daemon 需每次 WS 唤醒前通过私有路径 `(db as any).getDialect().getSPARQLExecutor().invalidateHttpCache()` 强清缓存） |

---

## 2. 精确复现步骤与实测证据

### 2.1 真机复现（`xpod-poa-lab`）

1. **F-01**：
   - 使用 `@undefineds.co/models@0.2.60` 的 `reportResource` 插入包含 `evidence: [ev1Iri, ev2Iri]` 与 `metadata: { ... }` / `metricFacts: { ... }` 的记录。
   - 检查 Pod 原始 Turtle，确认两条 `<https://undefineds.co/ns#evidence>` 三元组均已写入。
   - 执行 `await db.findById(reportResource, closureRepId)`：返回 `evidence.length === 1`（仅保留 1 条）。
   - 执行 `await db.select().from(reportResource).execute()`：返回 `evidence.length === 2`（完整）。
2. **F-02**：
   - WebID 为 `https://id.undefineds.cn/poa-lab-jy5vd/profile/card#me`，其 `pim:storage` 指向 `https://fdcbcc31a2829360d270ca524cb16dcc.nodes.undefineds.cn/poa-lab-jy5vd/`。
   - 创建 `drizzle(session, { schema })`（不传显式 `podUrl`），依次调用 `await db.init(reportResource)`、`await db.findById(reportResource, id)`（之前未调用 `db.connect()` 或 `insert`/`select`）。
   - `drizzle-solid` 直接请求 `https://id.undefineds.cn/poa-lab-jy5vd/.data/reports/...` 并报错 `403 ForbiddenHttpError`。
   - 若先调用 `await db.connect()`，再执行 `db.findById(...)`，即可正确解析 `pim:storage`。
3. **F-03**：
   - 在全新 Bun `1.4.2` 项目执行 `bun add @undefineds.co/drizzle-solid@0.3.25 @undefineds.co/models@0.2.60 @comunica/query-sparql-solid@4.0.2`。
   - 调用 `await db.findById(taskResource, taskId)`（`taskResource` 已声明 `sparqlEndpoint: '/.data/task/-/sparql'`，且含 `metadata: object(...)`）。
   - 崩溃堆栈：`TypeError: undefined is not an object (evaluating 'new cacheStores.MemoryCacheStore')` 于 `rdf-parse/node_modules/@comunica/actor-http-fetch@5.5.1/lib/FetchInitPreprocessor.js:40`。
4. **F-09**：
   - 在 `xpod-poa-lab` Stage 2 无头接入 `custom` OpenAI-compatible Provider（`scripts/setup-opencode-connection.ts`）以及 Xpod 仓库 `scripts/migrate-ai-offering-storage.ts` / `ui/src/extensions/XpodAiConnectionsPodStore.ts` 中，使用 `aiProviderResource` 写入 `hasModel: [modelIri1, modelIri2, ...]` 或使用 `aiModelResource` 写入 `rdfType: [AIModel, ChatModel]`、`capabilities: [VisionCapability]`。
   - 通过 `db.session.insert(...)` / `db.session.update(...).set({ hasModel })` 编译生成的 SPARQL 为：
     ```sparql
     DELETE { GRAPH <.../openai.ttl> { <.../openai.ttl> <https://undefineds.co/ns#hasModel> ?old_hasModel_0. } }
     WHERE { GRAPH <.../openai.ttl> { <.../openai.ttl> <https://undefineds.co/ns#hasModel> ?old_hasModel_0. } };
     INSERT DATA { GRAPH <.../openai.ttl> { <.../openai.ttl> <https://undefineds.co/ns#hasModel> "\"https://pod.example/alice/settings/providers/openai.ttl#gpt-5.6-sol\",\"https://pod.example/alice/settings/providers/openai.ttl#gpt-5.6-terra\"". } }
     ```
   - 实际落入 Pod 的是一条逗号拼接、反斜杠转义后的 RDF 字符串字面量，而非逐元素的 `<iri>` NamedNode 三元组；导致 `ModelRouter` 与模型发现读取时无法按 IRI 关联模型或识别 `rdfType`/`capabilities`。
   - 即使在 `insert` 中省略 `rdfType`，默认列填充（`AIModel` 数组）仍会进入同一编译路径，同样退化为字面量。
5. **F-13**：
   - 在 `xpod-poa-lab` 3 独立 OS 进程 POA E2E（`bun run e2e:3proc`：SuperAgent、Worker、Verifier 分别作为长驻独立进程运行，共享同一个本地 Managed Xpod Pod，通过 `WebSocketChannel2023` 通知唤醒）：
   - 进程 A 先执行过一次 `db.select().from(taskResource)` 或 `db.select().from(reportResource)`，Comunica 将对应 `.ttl` 文档（如 `/.data/task/index.ttl`、每日 `reports.ttl`）写入进程内 HTTP 缓存。
   - 随后进程 B 写入带有内联 `object()` 字段（如 `metadata`、`metricFacts`）的新记录或更新记录，Pod 推送 `WebSocketChannel2023` `Update` 通知唤醒进程 A。
   - 进程 A 立即调用 `db.select().from(reportResource)`：主查询命中服务端 `sparqlEndpoint` 拿到了新行，但随后的 `hydrateInlineColumns()` 命中了 Comunica 进程内陈旧 HTTP 缓存，导致新记录的 `metadata` / `metricFacts` **静默丢失（为 `undefined`/空对象）**或返回旧值。
   - 在 `src/daemons/common.ts` 每次 WebSocket 触发扫描前调用 `await (db as any).getDialect().getSPARQLExecutor().invalidateHttpCache()` 后，3 独立 OS 进程 POA E2E 立即稳定通过全部 `13/13` 断言（16/16 Pi 工具调用、2 轮 Steer、`round2UsedIfMatch=true`）。

### 2.2 离线确定性验证结果（针对 `@undefineds.co/drizzle-solid@0.3.25` 实际产物）

使用内存 mock `fetch` + 计数型 `sparql.createQueryEngine` 对 `reportResource`（两条 `evidence` + 内联 `metadata`）和 IdP-SP 未连接场景执行后，实测完整事件流如下：

```json
{
  "findByIdEvidence": [
    "https://pod.example/alice/.data/evidence/2026/12/02.ttl#ev1"
  ],
  "selectEvidence": [
    "https://pod.example/alice/.data/evidence/2026/12/02.ttl#ev1",
    "https://pod.example/alice/.data/evidence/2026/12/02.ttl#ev2"
  ],
  "events": [
    { "phase": "findById", "kind": "fetch", "method": "GET", "url": "https://pod.example/alice/.data/reports/2026/12/02/reports.ttl" },
    { "phase": "findById", "kind": "comunica.createQueryEngine" },
    { "phase": "findById", "kind": "comunica.queryBindings", "sources": ["https://pod.example/alice/.data/reports/2026/12/02/reports.ttl"], "firstLine": "SELECT ?p ?o WHERE { <...#rep_1> ?p ?o . }" },
    { "phase": "findById", "kind": "fetch", "method": "GET", "url": "https://pod.example/alice/.data/-/sparql" },
    { "phase": "findById", "kind": "sparqlEndpoint", "hasLimit1": true },
    { "phase": "findById", "kind": "comunica.queryBindings", "sources": ["https://pod.example/alice/.data/reports/2026/12/02/reports.ttl"], "firstLine": "SELECT ?parent ?linkPred ?child ?pred ?obj WHERE {" }
  ]
}
```

IdP-SP 未连接场景（`db.init(reportResource)` 后直接 `db.findById(reportResource, repId)`）：
- 首个发出的 HTTP 请求为 `https://id.example/alice/.data/reports/2026/12/02/reports.ttl`（完全未请求 `https://id.example/alice/profile/card` 解析 `pim:storage`）。

Bun `1.4.2` 内置 `undici` shim 实测：`require('undici').cacheStores === undefined`（即便 `node_modules` 中已安装 `undici@7.29.0`，Bun 仍优先返回内置 shim）。

---

## 3. 源码级根因分析

> 下文行号同时标出 `@undefineds.co/drizzle-solid@0.3.25` npm 包的 CJS (`dist/`)、ESM (`dist/esm/`) 与上游源码仓库 (`src/`)。

### 3.1 F-01：`findByIri` 回退下推 `LIMIT 1` 到 SPARQL，在 `mergeRowsBySubject` 前截断多值 `.array()` 列

完整因果链由 3 段代码共同触发：

1. **内联 `object()` 列迫使 `findByIriViaExactResource` 放弃快速路径**：
   - `PodDatabase.findByIri()`（CJS `dist/core/pod-database.js:696-712` / ESM `dist/esm/core/pod-database.js:660-676` / TS `src/core/pod-database.ts:1070-1092`）先调用 `findByIriViaExactResource(resource, iri)`。
   - `readPredicateObjectRowsFromDocument()`（CJS `L757-811`）通过 `GET` 拉取 Turtle 并用 `n3.Parser` 解析，此时多条 `evidence` 三元组都在 `directRows` 里。
   - `mapPredicateObjectRows()`（CJS `L856-916` / ESM `L820-880` / TS `L1258-1334`）在 `L893-897` 本已能正确聚合同名 `.array()` 列，但在 `L901-905`（TS `L1318-1322`）检测到内联对象列（`column.dataType === 'object'`，未打补丁版本还含 `'json'`）的值是绝对 IRI 时，置 `hasUnhydratedInlineObject = true`，并在 `L912-914`（TS `L1330-1332`）返回 `undefined`。
   - 于是 `findByIriViaExactResource()` 最终返回 `undefined`。
   - *(附带发现：`readPredicateObjectRowsFromDocument()` 在 CJS `L784-789` 放行了 `application/ld+json`，但 `L796-799` 却传 `format: 'text/turtle'` 给 `n3.Parser`，若服务端返回 JSON-LD 也会抛错返回 `undefined` 并触发同一回退路径。)*

2. **`findByIri()` 回退到 `SelectQueryBuilder` 并附加多余的 `.limit(1)`**：
   - `PodDatabase.findByIri()`（CJS `L706-711` / ESM `L670-675` / TS `L1085-1091`）：
     ```ts
     const rows = await this.session
       .select()
       .from(resource)
       .whereByIri(iri)
       .limit(1);
     return rows[0] ?? null;
     ```
   - `.whereByIri(iri)` 已经把 `?subject` 锁定为单一 IRI，`.limit(1)` 对 subject 基数毫无作用，却改变了 SPARQL binding 行数上限。

3. **`SelectQueryBuilder` 未对含 `.array()` 列的查询延迟 `LIMIT`/`OFFSET`，直接下推到 SPARQL**：
   - `SelectQueryBuilder.execute()`（CJS `dist/core/query-builders/select-query-builder.js:461-487` / ESM `L458-484` / TS `src/core/query-builders/select-query-builder.ts:623-651`）：
     ```ts
     const shouldDeferQueryModifiers = hasJoins || useAggregateFallback;
     ```
     **未检查 `this.selectedTable` 是否包含 `.array()`（多值谓词）列！**
   - `SelectBuilder.convertSelect()`（CJS `dist/core/sparql/builder/select-builder.js:74-76` / ESM `L38-40` / TS `src/core/sparql/builder/select-builder.ts:54-56`）直接输出 `LIMIT 1` 到 SPARQL：
     ```sparql
     OPTIONAL { ?subject <https://undefineds.co/ns#evidence> ?evidence. }
     ...
     LIMIT 1
     ```
   - 在 SPARQL 语义中，1 个 subject 的 `k` 条多值谓词三元组会展开为 `k` 行 binding（多列数组时为笛卡尔积）；`LIMIT 1` 在服务端（或 Comunica）就把结果流截断成 1 行，`SelectQueryBuilder.mergeRowsBySubject()`（CJS `L531, 1210-1296` / TS `L700, 1509-1595`）只收到第 1 个元素，静默丢失其余元素。

> **波及范围放大**：该根因不仅影响 `findById()` / `findByIri()`，还同时影响：
> - `db.findFirst(table, where)`（CJS `pod-database.js:414-421` / TS `L594-604`，始终加 `.limit(1)`）
> - `db.query.<table>.findFirst(...)`（CJS `pod-database.js:1713-1716`，始终加 `limit: 1`）
> - 所有对含 `.array()` 列的表调用 `.select().from(table).limit(N)` / `.offset(M)` 的分页查询（按 binding 行数截断而非按 subject 实体数截断，既丢数组元素又少返回实体）。

---

### 3.2 F-02：`init()` 与 `findById()` 等精确操作未调用 `ensureConnected()`，导致 IdP-SP 分离下未解析 `pim:storage`

1. **构造阶段同步推导的是 IdP 域名**：
   - `PodDialect` 构造器（CJS `dist/core/pod-dialect.js:45-52`）实例化 `PodRuntime`（CJS `dist/core/runtime/pod-runtime.js:24`），在未传显式 `podUrl` 时，同步调用 `resolvePodBase({ webId, podUrl: undefined })`，把 `this.podUrl` 初始化为从 WebID 推导出的 IdP 路径（如 `https://id.undefineds.cn/<user>/`），此时 `connected = false`、`storageUrl = null`。
   - `PodServices` 下辖的 `uriResolver`、`resolverFactory`、`strategyFactory`、`ldpExecutor` 全部初始化为该 IdP `podUrl`。

2. **`insert`/`select`/`update`/`delete` 为什么正常**：
   - 这些操作统一走 `PodDialect.query()` -> `PodExecutor.query()`（CJS `dist/core/execution/pod-executor.js:8-9` / ESM `L5-6` / TS `src/core/execution/pod-executor.ts:53-54`），首行即执行：
     ```ts
     await this.deps.ensureConnected();
     ```
   - `ensureConnected()`（CJS `pod-dialect.js:71-75`）触发 `PodDialect.connect()`（CJS `L240-243` / TS `L392-395`）-> `PodRuntime.connect()`（CJS `pod-runtime.js:148-177` / TS `L172-205`），通过 `webIdResolver.resolveStorage(this.webId, this.wrappedFetch)` 读取 WebID Profile 中的 `pim:storage`，再经 `PodDialect.refreshBaseUrlFromRuntime()`（CJS `L208-230`）把 SP 根地址刷新到所有子组件。

3. **`init()` 与 `findById()` 等为什么失败**：
   - **`db.init(...tables)`**（CJS `pod-database.js:1546-1612` / ESM `L1510-1576` / TS `L2153+`）调用 `table.init(this.dialect)`（CJS `dist/core/schema/pod-table.js:181-183` / TS `L304-306`）-> `PodDialect.registerTable(table)`（CJS `pod-dialect.js:1080-1141` / ESM `L1077-1138` / TS `L1469-1534`）。**整个链路从未调用 `connect()` / `ensureConnected()`**。
     - **次生隐患**：对于 LDP 模式表（无 `sparqlEndpoint`），`registerTable()` 在 CJS `L1101` / `L1120` 会执行 `table.setBase?.(descriptor.resourceUrl)`，把未解析 `pim:storage` 前的 **IdP 绝对 URL 永久写回共享的 `PodTable` 单例**，甚至会污染后续已 `connect()` 的调用！
   - **`db.findById()`**（CJS `pod-database.js:677-683` / ESM `L641-647` / TS `L992-1001`）——以及 `findByResource()`（CJS `L689`）、`findByLocator()`（CJS `L684`）、`updateById()`（CJS `L1053`）、`deleteById()`（CJS `L1104`）、`lookupSubjectIriByShortId()`（CJS `L636`）——均直接调用 `resolveIdSubjectForExactOperation()` / `dialect.getResolver(resource).resolveSubject(...)`（CJS `L498-512`），**完全绕过 `PodExecutor.query()` 且未检查 `this.dialect.isConnected()`**。
   - 于是 `iri` 被拼成 `https://<IdP>/<user>/.data/...`，随即 `findByIriViaExactResource()` 对 IdP 发起 GET -> 返回 `403`；即便回退到 `session.select().whereByIri(iri)` 触发了 `ensureConnected()`，参数 `iri` 也已经被 IdP 域名永久污染。

---

### 3.3 F-03：声明了 `sparqlEndpoint` 仍两次触发本地 Comunica + Bun 下 `undici.cacheStores` 崩溃

#### A. 依赖传递链与 Bun 运行时崩溃根因

1. 新建 Bun `1.4.2` 项目安装 `@comunica/query-sparql-solid@4.0.2` 时，依赖解析链为：
   ```
   @comunica/query-sparql-solid@4.0.2
     -> @comunica/runner@4.5.0 ("componentsjs": "^6.2.0")
       -> componentsjs@6.5.0 ("rdf-parse": "^5.0.0")
         -> rdf-parse@5.x ("@comunica/actor-http-fetch": "^5.x")
           -> @comunica/actor-http-fetch@5.5.1
   ```
2. `@comunica/actor-http-fetch@5.5.1/lib/FetchInitPreprocessor.js:40` 调用 `new cacheStores.MemoryCacheStore(...)`（取自 `require('undici')`）。
3. Bun `1.4.2` 拦截 `require('undici')` 并提供内置 shim，该 shim 仅导出 `caches` 等字段，**`cacheStores` 为 `undefined`**（即使用户显式安装 `undici@7.29.0` 亦无效），实例化即抛 `TypeError: undefined is not an object`。
4. **为什么 Xpod 仓库自身没有崩溃**：Xpod 根目录 `package.json` 的 `resolutions` 存在 `"componentsjs": "^6.4.0"`，`bun.lock` 将 `componentsjs` 锁在 `6.4.0`，其依赖为 `"rdf-parse": "^4.0.0"` -> `@comunica/actor-http-fetch@4.5.0`（尚未引入 `undici.cacheStores.MemoryCacheStore`）。

#### B. 为什么已配置 `sparqlEndpoint` 的 `taskResource` / `reportResource` 仍触发本地 Comunica

`ComunicaSPARQLExecutor.executeQueryWithSource()`（CJS `dist/core/sparql-executor.js:568-574`）只有在 `sourceType === 'sparql'` 时才走轻量 HTTP 直查 `executeDirectSparqlQuery()`；一旦 `sourceType` 省略（默认 `'auto'`），就会调用 `this.initEngine()`（`L137-142`）-> `loadDefaultComunicaModule()`（`dist/core/sparql-engine.js:90-115`），强制加载本地 `@comunica/query-sparql-solid`。

在 `db.findById(taskResource, taskId)`（以及所有含 `object()` 列的表）路径上，存在**两处本不该触发本地 Comunica 的源码位置**：

1. **触发点 1（100% 冗余）：`PodDatabase.findByIriViaExactResource()`**（CJS `dist/core/pod-database.js:721-755` / ESM `L685-719` / TS `src/core/pod-database.ts:1107-1142`）
   - `readPredicateObjectRowsFromDocument()` 已成功 `GET` 文档并用 `n3.Parser` 解析出 `directRows`。
   - `mapPredicateObjectRows()` 因检测到 `object()` 列（`metadata`）设 `hasUnhydratedInlineObject = true` 返回 `undefined`。
   - **代码没有区分“文档解析失败”与“需要内联水合”**，继续执行 `L734-743`：
     ```ts
     rows = await this.dialect.executeOnResource(documentUrl, query); // 故意不传 descriptor！
     ```
   - `PodDialect.executeOnResource()`（CJS `dist/core/pod-dialect.js:535-543` / TS `L751-760`）见 `descriptor` 为空，走 LDP 分支调 `this.sparqlExecutor.queryContainer(documentUrl, query)` -> `executeQueryWithSource(query, documentUrl, 'auto')` -> **触发本地 Comunica 初始化**！
   - 更荒谬的是，这次 Comunica 查询依然只查 `SELECT ?p ?o WHERE { <iri> ?p ?o . }`，传进 `mapPredicateObjectRows()` 后**必然再次因 `hasUnhydratedInlineObject` 返回 `undefined`**，纯属白跑一次且直接引爆 F-03。

2. **触发点 2：`SelectQueryBuilder.hydrateInlineColumns()`**（CJS `dist/core/query-builders/select-query-builder.js:993-1041` / ESM `L990-1038` / TS `src/core/query-builders/select-query-builder.ts:1254-1305`）
   - 无论是 `findByIri()` 回退后的 `select()`，还是直接执行 `db.select().from(taskResource)`，只要表定义了 `object()` 列，`hydrateInlineColumns()` 在 `L1039` 都执行：
     ```ts
     const bindings = await executor.executeQueryWithSource(sparql, sourceUrl); // 缺少 'sparql'，且 sourceUrl 是 .ttl 文件
     ```
   - 即便表已经配置了 `sparqlEndpoint`（如 `/.data/task/-/sparql`）且刚刚已经把该 `.ttl` 文档下载到内存，这里依然绕开 `sparqlEndpoint` 和 `n3.Parser`，强制初始化本地 Comunica 去读同一份 Turtle 文档！

---

### 3.4 F-09：`UpdateBuilder` / `InsertQueryBuilder` 将数组列整体送入 `parseTermString()`，URI 数组退化为单个字面量

1. **数组值在 `UpdateBuilder.buildUpdatePartsForRecord()` 中被按标量处理**：
   - `dist/core/sparql/builder/update-builder.js:384-438`：
     - `L394-396` 仅对 `isInline`（`object` / `json` / `array<object>`）走 `tripleBuilder.buildInsert(...)`；对普通 URI 数组列（如 `uri('hasModel').array()`、`uri('rdfType').array()`、`uri('capabilities').array()`），落入 `L426-435` 的标量分支：
       ```js
       const formatted = this.formatValueOrThrow(value, column, table, setData);
       const objectTerm = this.parseTermString(formatted);
       insertTriples.push({ subject: subjectTerm, predicate: predicateTerm, object: objectTerm });
       ```
     - `helpers.formatValue()` 对 `dataType === 'array'` 返回的是格式化后的项数组（`string[]`），但 `L432` 未遍历数组逐项展开为多条三元组，而是把整个数组直接传给 `parseTermString()`。
     - `parseTermString()`（`update-builder.js:439-442`）：
       ```js
       if (typeof str !== 'string') {
           return { termType: 'Literal', value: String(str) };
       }
       ```
       结果数组被 `String(arr)` 拼成一个逗号分隔的字符串，封装成**单条 `Literal` 三元组**！
2. **`INSERT` 路径存在完全相同的折叠缺陷**：
   - `insert-query-builder` / `buildInsertTriples()` 走同一 `formatValueOrThrow()` -> `parseTermString()` 路径，导致新建记录时（包括省略 `rdfType` 由列默认值注入的 `[AIModel]`）同样把 URI 数组写为字面量。
3. **返回结果掩盖写入已损坏**：
   - `UpdateQueryBuilder.fetchReturningRowsBySubjects()` 会用提交入参（`arrayOverrides`）回填返回行，调用方拿到看似“成功且数组完整”的返回值，实际上 Pod 内持久化的已是损坏字面量，且 `DELETE` 子句通过变量 `?old_<col>_<i>` 清除了该谓词下全部既有 `<iri>` 三元组。
   - 详见 Xpod 仓库历史记录 [`docs/drizzle-solid-link-array-update-todo.md`](../drizzle-solid-link-array-update-todo.md) 与回归锁测试 `scripts/migrate-ai-offering-storage.test.ts`、`ui/src/extensions/XpodAiConnectionsPodStore.test.ts`。

---

### 3.5 F-13：`SelectQueryBuilder.hydrateInlineColumns()` 命中 Comunica 进程内 HTTP 缓存，跨进程写入后内联 `object()` 字段静默丢失

1. **跨进程写读失步机制**：
   - 许多表（如 `taskResource`、`reportResource`、`chatResource`、`sessionResource`）的主查询通过 `sparqlEndpoint` 经 `executeDirectSparqlQuery()`（`sparql-executor.js:704-744`）直接向 CSS 发起 HTTP 查询，**不经过 Comunica 缓存**，因此能立即看到另一个 OS 进程写入的新行及其 subject IRI。
   - 但随后 `SelectQueryBuilder.hydrateInlineColumns()`（`select-query-builder.js:993-1041`）在 `L1039` 调用：
     ```js
     const bindings = await executor.executeQueryWithSource(sparql, sourceUrl);
     ```
     由于未传 `'sparql'` 且 `sourceUrl` 是 `.ttl` 文档 URL（如 `/.data/task/index.ttl`、每日 `reports.ttl`），`executeQueryWithSource()`（`sparql-executor.js:574-585`）把请求交给长驻的 Comunica `this.engine.queryBindings(...)`。
2. **Comunica 缓存仅在“本进程自己执行 UPDATE”时失效**：
   - `ComunicaSPARQLExecutor.invalidateHttpCache(url)`（`sparql-executor.js:446-452`）只会在**本进程内**调用 `executeUpdate()` 时触发；
   - 在多进程长驻架构（例如独立 OS 进程运行的 SuperAgent / Worker / Verifier daemon，或同一用户同时运行 Desktop + CLI + Server Reconciler）中，进程 B 更新 Pod 文档后，进程 A 即使收到 `WebSocketChannel2023` `Update` 通知并立刻重新查询，进程 A 内的 Comunica HTTP 缓存仍保留旧版 `.ttl` 文档快照。
   - 结果：新写入记录的 `parentIri` 在缓存的旧文档中不存在任何 `?parent ?linkPred ?child` 三元组，`hydrateInlineColumns()` 返回 0 条绑定，**静默把 `metadata`、`metricFacts` 等内联 `object()` 字段丢弃为缺失/旧值，且不报任何错**。
3. **缺少公开 API 控制缓存新鲜度**：
   - `PodDatabase` 与 `SelectQueryBuilder` 均未暴露公开的 `invalidateCache(url?)` 或每次查询的 `{ noCache: true }` / 条件 `GET`（`If-None-Match`）选项，外部消费方被迫穿透内部私有链路调用 `(db as any).getDialect().getSPARQLExecutor().invalidateHttpCache()` 才能规避。

---

## 4. Xpod 仓库受影响面与 Patch 对账

### 4.1 `@undefineds.co/models@0.2.60` 中高危表盘点

通过运行时检查 `@undefineds.co/models@0.2.60` 全部导出表：

- **同时含 `.array()` 与 `object()` 列（直接触发 F-01，且受 F-13 影响，不被 Xpod 现有 patch 豁免，共 6 类）**：
  1. `chatResource`：`arrays: ['participants']`，`objects: ['metadata']`
  2. `sessionResource`：`arrays: ['messages']`，`objects: ['metadata']`
  3. `messageResource`：`arrays: ['mentions']`，`objects: ['metadata']`
  4. `reportResource`：`arrays: ['evidence']`，`objects: ['metricFacts', 'metadata']`
  5. `agentResource`：`arrays: ['hasSkill', 'tools']`，`objects: ['authorityPolicy', 'toolPolicy', 'metadata']`
  6. `ideaResource`：`arrays: ['openQuestions', 'related', 'conflicts', 'sourceMessages']`，`objects: ['metadata']`
- **含 `object()` 列（虽无 `.array()` 不受 F-01 截断，但每次查询仍受 F-03 冗余 Comunica 开销与 F-13 多进程缓存失步影响）**：
  - `taskResource`、`runResource`、`runStepResource`、`deliveryResource` 等。
- **含 URI `.array()` 列（直接触发 F-09 写入退化字面量）**：
  - `aiProviderResource` (`hasModel`)、`aiModelResource` (`rdfType`, `capabilities`)、`grantResource` (`rdfType`, `compiledFrom`, `related`)、`contactResource` (`rdfType`)、`inboxNotificationResource` (`rdfType`)、`reportResource` (`evidence`)、`chatResource` (`participants`)、`sessionResource` (`messages`)、`messageResource` (`mentions`)、`issueResource` (`tasks`)、`agentResource` (`hasSkill`)、`ideaResource` (`related`, `conflicts`, `sourceMessages`)。
- **同时含 `.array()` 与 `json()` 列（Xpod 内已被 patch 改为 `xsd:json` 字面量豁免直接回退，但外部未打补丁消费方仍受 F-01 影响）**：
  - `credentialResource` / `apiKeyCredentialResource` / `oauthCredentialResource`：`arrays: ['scopes']`，`jsons: ['metadata']`

### 4.2 Xpod 源码中 F-01 实际命中点（高危）

| 文件与行号 | 调用 | 涉及表与字段 | 实际业务影响 |
|---|---|---|---|
| `src/api/chatkit/pod-store.ts:1760-1770` | `db.findById(Chat, this.buildChatResourceId(resolvedThread.surfaceId))` | `chatResource` (`participants[]` + `metadata: object`) | **高危**：`ensureChatExists` (`pod-store.ts:826`) 建房时必写 `metadata: reconcilerCoordinationMetadata(...)`；当群聊有 >=2 个 Agent `participants` 时，`findById` 截断 `chat.participants` 为 1 个，**破坏多 Agent 服务端群聊唤醒名单**。 |
| `src/api/matrix/PodMatrixStore.ts:755, 306` | `roomSource()` 中 `db.findById(chatResource, ...)` | `chatResource` (`participants[]` + `metadata: object`) | **高危**：`sendEvent` (`L306`) 将 `room.participants` 传入 `appendEvent` -> `reconcileGroupUserMessage`，多 Agent 房间成员被截断为 1 个。 |
| `src/api/matrix/PodMatrixStore.ts:1065-1069` | `getRoomContext()` 中 `db.findById(chatResource, ...)` | `chatResource` (`participants[]` + `metadata: object`) | **高危**：同上，`participants` 被截断为 1 个。 |
| `src/api/matrix/PodMatrixStore.ts:294, 986` | `db.findById(messageResource, ...)` | `messageResource` (`mentions[]` + `metadata: object`) | **中高危**：Matrix 事件通常带 `metadata`；若消息 `@mention` >=2 个对象，读回时 `mentions` 被截断为 1 个，影响去重校验与重放协调。 |
| `src/api/chatkit/pod-store.ts:2254` | `db.findById(sessionResource, session.id!)` | `sessionResource` (`messages[]` + `metadata: object`) | **中危**：当前 `saveRunApprovalSession` 只校验了 `existing.owner` / `existing.thread`，暂未消费 `existing.messages`，但任何后续读取 `existing.messages` 的逻辑均会丢失数据。 |
| `src/api/chatkit/pod-store.ts:816` | `db.findById(Chat, chatResourceId)` | `chatResource` | **低危**（当前仅判空存在性，未读 `participants`，但仍会触发 F-03 冗余 Comunica 开销）。 |

### 4.3 Xpod 源码中 F-02 实际命中点（IdP-SP 分离风险）

搜索全仓 `drizzle(` 构造点：

- **高危命中（未传 `podUrl` 且未 `connect()` 即调用 `findById` / `init`）**：
  1. **`src/api/chatkit/pod-store.ts:312-317` (`PodChatKitStore.createTrustedContext`)**：方法签名接收了 `input.podUrl`（并存入 `context.podUrl`），但 `drizzle(..., { schema })` **漏传 `podUrl: input.podUrl`**，随后仅调 `db.init(...)`。调用方 `src/api/container/routes.ts:301` 在 IdP-SP 分离下若先执行 `findById` 即踩中 F-02。（同文件 `getDb()` L415 传了 `podUrl`。）
  2. **`src/agents/config/resolve.ts:52-64, 108` (`createPodDb` -> `AgentConfigResolver.resolve`)**：未传 `podUrl`，未调 `connect()`，首行操作就是 `this.db.findById(this.metaTable, AGENT_META_RESOURCE_ID)`，在 IdP-SP 分离下必中 F-02。
  3. **`src/agents/AgentExecutorFactory.ts:93-96`**：`drizzle(session, { schema })` 未传 `podUrl`，未调 `connect()`，紧接着执行 `db.findById(Provider, providerId)`，在 IdP-SP 分离下必中 F-02。
  4. **`src/api/service/VectorStoreService.ts:798, 260`**：`getPodDb()` 未传 `podUrl` 且未 `connect()`，若首次调用为 `getVectorStore()` (`L260` `db.findById(VectorStore, id)`)，在 IdP-SP 分离下必中 F-02。
- **低风险（未传 `podUrl`，但首操作走 `select()` / `findMany()` 会隐式触发 `PodExecutor.ensureConnected()`）**：
  - `src/extensions/PodCredentialResolver.ts:76`、`src/ai/service/CredentialReaderImpl.ts:51`、`src/agents/AgentExecutorFactory.ts:185`。
- **当前安全（已显式传 `podUrl`，且 Xpod patch 保证了显式 `podUrl` 优先）**：
  - `src/api/chatkit/pod-store.ts:415` (`getDb`)、`src/api/matrix/PodMatrixStore.ts:472`、`src/api/ai-config/AiConfigStore.ts:262`、`src/api/ai-gateway/auth/PodGatewayAccessKeyRepository.ts:406`、`src/api/ai-gateway/models/PodModelSelectionRepository.ts:1077`、`src/api/ai-gateway/quota/ProviderQuotaAdapter.ts:982`、`src/api/ai-gateway/connect/index.ts:3502`、`src/api/handlers/PodSettingsHandler.ts:233`、`ui/src/solid/XpodSolidRuntime.ts:273`、`ui/src/inrupt-smoke.ts:501`。

### 4.4 与 `patches/@undefineds.co%2Fdrizzle-solid@0.3.25.patch` 对账

核查 `patches/@undefineds.co%2Fdrizzle-solid@0.3.25.patch` 全部 596 行改动，确认：
1. **已包含**：`ldp-executor` 400 provenance 回退 N3 Patch；`pod-dialect` / `select-query-builder` 浏览器侧 `process.env` 守卫；`select-query-builder.inferSourceFromChild` 保留无 fragment 的 HTTP(S) IRI；`pod-root.resolvePodBase` 优先保留显式 `podUrl`；将 `json()` 列改为 `xsd:json` 字面量并在 `pod-database.js:901` 仅对 `object` 设 `hasUnhydratedInlineObject`。
2. **完全未涉及**：
   - F-01：`pod-database.js:710` 的 `.limit(1)` 与 `select-query-builder.js:461` 的 `shouldDeferQueryModifiers` 均未改动；`object()` 列依然走内联节点并触发截断。
   - F-02：`pod-dialect.js:1080` (`registerTable`) 与 `pod-database.js:677/689/696/1053/1104` 均未补 `ensureConnected()`。
   - F-03：`pod-database.js:743` 的冗余 `executeOnResource(documentUrl, query)` 与 `select-query-builder.js:1039` 的无 `'sparql'` Comunica 水合查询均未改动。
   - F-09：`update-builder.js:430-442` 与 `insert-query-builder` 的数组列 `formatValueOrThrow()` -> `parseTermString()` 折叠缺陷未改动。
   - F-13：`select-query-builder.js:1039` 的 Comunica 缓存命中问题与公开缓存失效接口均未改动。

---

## 5. 上游修复建议与临时规避边界

### 5.1 建议的上游 `@undefineds.co/drizzle-solid` 修复方向

1. **修复 F-01（双层修复）**：
   - **层 1（`PodDatabase.findByIri`）**：移除回退查询 `this.session.select().from(resource).whereByIri(iri).limit(1)` 上的 `.limit(1)`——`whereByIri(iri)` 已唯一限定单个 subject，不应下推 `LIMIT 1`。
   - **层 2（`SelectQueryBuilder.execute`）**：当 `this.selectedTable` 存在任一 `.array()` 列（或 `isInlineObjectColumn` 且可能多值）时，将 `hasArrayColumns` 纳入 `shouldDeferQueryModifiers`（或仅在 `mergeRowsBySubject()` 之后应用 `applyDeferredOrderBy` + `applyDeferredOffsetAndLimit`），彻底修复 `findFirst()` 与所有带 `.limit()`/`.offset()` 的集合查询。
   - **层 3（更优：一次文档读取内直接水合）**：`readPredicateObjectRowsFromDocument()` 已把整份 Turtle 文档解析成全部 `quads`，只需保留该文档内所有三元组（而不仅过滤 `quad.subject === iri`），`mapPredicateObjectRows()` 即可在内存中直接完成同文档内联 `object()` 子节点水合，既彻底免回退、又消除 F-03 两次 Comunica 开销与 F-13 缓存失步。

2. **修复 F-02（统一连接前置）**：
   - 在 `PodDialect.registerTable(table)` 入口（或 `PodDatabase.init()` 开始前）以及 `PodDatabase` 所有需要解析 subject / 访问 Pod 的异步入口（`findById` / `findByResource` / `findByLocator` / `updateById` / `deleteById` / `subscribe` / `upsertResourceWithDocument` / `moveDocumentAndRelink` / `deleteResourceWithDocument`）统一先 `await this.dialect.ensureConnected()`（复用 `if (!this.runtime.isConnected()) await this.connect()`）。
   - 同时避免在 `registerTable()` 中将解析后的绝对 URL 回写进共享 `PodTable` 单例的 `base`（否则多用户/多 Pod 共用 `@undefineds.co/models` 单例表时会串味）。

3. **修复 F-03 + F-13（消除非必要 Comunica + 条件 `GET` / 显式缓存控制）**：
   - **代码侧 1**：`PodDatabase.findByIriViaExactResource()` 在 `readPredicateObjectRowsFromDocument()` 已成功拿到 `directRows`、仅因 `hasUnhydratedInlineObject` 返回 `undefined` 时，直接返回 `undefined` 进入回退路径（或直接内存水合），**不得再对 `documentUrl` 调一次必然失败的 `executeOnResource(documentUrl, query)`**。
   - **代码侧 2（根治 F-03 与 F-13）**：`SelectQueryBuilder.hydrateInlineColumns()` 改为优先对目标 `.ttl` 文档发起标准 HTTP 条件 `GET`（支持 `ETag` / `If-None-Match`，命中 `304 Not Modified` 复用解析结果，变更时刷新）+ `n3.Parser` 内存水合，或在表已声明 `sparqlEndpoint` 时走 `executeDirectSparqlQuery`，不再隐式依赖 Comunica 无失效通知的进程内缓存。
   - **API 侧（F-13 诉求）**：在 `PodDatabase` 提供一等公开 API（如 `db.invalidateCache(resourceUrl?)` 与读取选项 `{ cache: 'no-store' | 'revalidate' }`），使订阅 `WebSocketChannel2023` 通知的长驻进程在收到变更事件时可以类型安全地精确失效对应文档缓存。
   - **生态/依赖侧**：在 `@undefineds.co/drizzle-solid` 与 `@undefineds.co/solid-sdk` 文档中注明 Bun `1.4.x` 消费方若安装了 `@comunica/query-sparql-solid@4.x` 且需要 LDP 端侧 SPARQL，需通过 `overrides` 避免 `componentsjs@6.5.0 -> rdf-parse@5 -> @comunica/actor-http-fetch@5.5.1` 拉入不兼容 Bun shim 的 `undici.cacheStores`（直至 Bun 补齐 `undici.cacheStores` 或 Comunica 适配）。

4. **修复 F-09（正确展开数组列为多条 RDF 三元组）**：
   - 在 `UpdateBuilder.buildUpdatePartsForRecord()`（`update-builder.js:430-435`）与 `InsertQueryBuilder` / `buildInsertTriples()` 中，对 `column.dataType === 'array'`（且非 inline object）逐元素展开 `Array.isArray(formatted) ? formatted : [formatted]`，为每个元素分别调用 `parseTermString(item)` 并生成独立三元组（URI 元素生成 `NamedNode` `<iri>`，标量元素生成带正确 datatype 的 `Literal`）。
   - 空数组 `[]` 应仅生成 `DELETE`（清除既有三元组），不写入空字符串字面量。
   - 增加针对 `aiProviderResource.hasModel`、`aiModelResource.rdfType` / `capabilities` 的真实 CSS/RDF 三元组类型回归测试（验证落盘对象为 `NamedNode` 而非 `Literal`）。

### 5.2 临时规避边界（遵循 `AGENTS.md` Pod 数据读写原则）

- **禁止**在 Xpod 业务服务 / Handler 中用裸 SPARQL 或自行推导 Pod 根 URL 绕过问题；若因 F-09 确实阻塞，仅限在已建档跟踪的前提下保留最小范围的集中适配层（如 `XpodAiConnectionsPodStore.ts`），待上游修复后立即移除。
- 若在等待 `@undefineds.co/drizzle-solid` 上游发版前需要在 Xpod 侧紧急止血：
  1. F-01 / F-02 / F-03 / F-09 / F-13 的 ORM 修复应统一收敛在版本绑定的 `patches/@undefineds.co%2Fdrizzle-solid@0.3.25.patch`（同步 CJS 与 ESM 产物），并附针对 `reportResource` / `chatResource`、`aiProviderResource.hasModel`、IdP-SP 分离与多进程缓存失效的单测回归；上游发版升级后删除对应 patch hunk。
  2. 单独顺手修正 Xpod 侧 4 处漏传 `podUrl` 的调用点（尤其是 `PodChatKitStore.createTrustedContext` 已接收 `input.podUrl` 却未透传给 `drizzle()`），保持与 `getDb()` 等其它站点一致。
- 外部消费方在升级前的最小临时规避：
  - **F-01**：读含 `.array()` + `object()` 的资源时暂用 `db.select().from(table)`（不带 `.limit()`）按 `@id` 过滤，或在未修前避免依赖 `findById()` 的数组字段完整性。
  - **F-02**：创建 `db` 时显式传入已解析的 `podUrl`，或在 `db.init()` / `db.findById()` 前显式执行 `await db.connect()`。
  - **F-03**：在 Bun `1.4.2` 消费方 `package.json` 暂时配置 `"overrides": { "rdf-parse": "4.0.0", "@comunica/actor-http-fetch": "4.5.0" }`（或 `"componentsjs": "6.4.0"`）。
  - **F-09**：对 `aiProviderResource.hasModel` / `aiModelResource.rdfType` / `capabilities` 镜像 `XpodAiConnectionsPodStore.ts` 的做法（`insert(...).toIR()` 剔除 URI 数组列写标量 + 独立窄范围 `application/sparql-update` PATCH 写 `<iri>` NamedNode），切勿先让 ORM 写入字面量再 PATCH。
  - **F-13**：长驻多进程消费方在每次收到 `WebSocketChannel2023` 通知准备扫描读取前，先调用 `await (db as any).getDialect().getSPARQLExecutor().invalidateHttpCache()` 清空 Comunica 进程内 HTTP 缓存。
