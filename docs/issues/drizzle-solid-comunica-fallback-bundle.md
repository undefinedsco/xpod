# drizzle-solid 默认回退把 Comunica 带回宿主 bundle

发现于 2026-12-10，安装版本 0.3.26。状态：Xpod 消费侧补丁已实施，待上游明确引擎装配契约。

复现：宿主仅从公共入口导入 `configureSparqlEngine` 并注册 `PodSparqlEngine`，用 esbuild 打包 `src/runtime/configure-drizzle-solid.ts`。`tests/runtime/configure-drizzle-solid-bundle.test.ts` 的实际 metafile 仍包含 `@comunica/query-sparql-solid` 及其 actor 闭包。

根因：`dist/{esm/,}core/sparql-engine.js` 的默认工厂存在字面量 Comunica 动态导入；宿主注册是运行时状态，打包器不能删除其可达回退。UI 的 `initializeBrowserSparql` 是另一处显式浏览器引擎注册；本次 Node/Bun SQLite 客户端不取代浏览器求值器。

消费侧解决：扩展现有 0.3.26 Bun 补丁，删除自动加载默认 Comunica 的分支。没有实例工厂或全局注册工厂时，保留原有缺引擎错误。显式 `createNodeModuleSparqlEngineFactory` 也会把旧依赖声明带进 Bun 产物；消费补丁保留其符号与工厂类型，但返回明确的缺引擎错误，不再解析旧 provider 模块。工作区没有调用该 API。没有引入不透明加载器，也没有修改查询生成、Pod URI 或 CRUD。API/CSS/CLI 宿主已有早期注册，浏览器继续显式注册其引擎。

验证：实际 Node/Bun 注入 bundle 应不含 Comunica，未注册与实例工厂优先级须有回归，完整集成须在补丁安装后运行。补丁通过 `bun install` 应用，不直接改已安装文件。

独立问题：CSS 上游 `@solid/community-server@8.0.0-alpha.1` 自身依赖 `@comunica/query-sparql`、`@comunica/context-entries`。移除上述默认回退不能消除 CSS 上游自己的依赖；“只替换 ORM 注入点”与“CSS 完整依赖闭包无 Comunica”的范围冲突单独记录在实施验收中。

补充：去掉默认回退后，CJS 与 ESM 各自的模块级注册变量会暴露宿主的双入口装配缺口。消费补丁将同版本的注册工厂收敛到一个 `Symbol.for` 注册位；API runtime 公共入口也显式导入统一初始化。实例工厂仍优先于全局工厂；没有增加第二套注册表。

现有 ORM 的部分集合执行路径会把执行失败转换为空数组；缺引擎错误回归直接检查工厂，不把空数组当作可用。宿主必须先注册，再创建数据库。此处未改变 ORM 的错误传播策略。
