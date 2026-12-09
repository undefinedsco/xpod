# Comunica 查询引擎替换：实施与验收

记录日期：2026-12-10。采集基线为 `8d9bc44b35f8da3685366d93376d04bd974474a4`；实现分支已同步到包含新版 spec 的 staging `0f815213c`。本记录描述未发布的工作区结果，不授予 RC、桌面或正式发布资格。

## 实现边界

Node 宿主通过统一入口注入 `PodSparqlEngine`：HTTP 文档 SELECT/ASK 复用统一前端与 SQLite RDF-3X；显式端点使用会话 fetch 下推。文档、端点、JSON-LD context 请求遵守同一认证 fetch、超时、重试与取消；缓存按 fetch 身份隔离，遵守 no-store/no-cache/max-age 和条件验证，支持写后 URL / 全局失效。

CSS RDF PATCH 链保持 N3Patcher 优先，随后等位替换为 `XpodSparqlUpdatePatcher`。默认图 DELETE/INSERT、BGP、复合更新、空白节点及错误行为与原 CSS 8 实现差分。上游 query-sparql 入口仍能构造，执行必定失败；退出断言检查被业务捕获的误调用。

旧服务端引擎移出生产导出，留作 dev 测试参照。浏览器显式 Comunica 初始化未改动；它不使用 Node SQLite。CSS 格式转换 actor 依照 spec §9.4 保留，完整 context-entries 也保留。因此旧 §7 的全面归零口径按后增 §9 的分层边界解释，不能声称 CSS 所有 Comunica 包归零。

两个依赖问题先记录再修复：[ORM 隐式加载](../issues/drizzle-solid-comunica-fallback-bundle.md)、[models 运行依赖](../issues/models-comunica-runtime-dependency.md)。ORM 补丁不改查询生成；models 派生 archive 只改两处发布文件，200 个其他文件保留固定 npm 原始字节，见 [可重建证明](../../vendor/MODELS-PACKAGING.md)。

## 差分依据

切换前跑完整 Xpod 集成采集到 965 条成功的真实 ORM 查询，每条保存实际来源、RDF 快照和 bindings。记录器不保存认证头；正式夹具一致替换 7 个测试凭据字面量，原始与脱敏数据均完整回放通过。比较 RDF term 类型、语言、datatype、变量名与结果多重集，并对跨行空白节点做同构规范化。

- `tests/fixtures/pod-sparql/integration.json`：集成语料与去重快照，由 `scripts/benchmarks/package-pod-sparql-corpus.ts` 生成。
- `orm.json`：公开安装 ORM 的 read 变体，比较查询、bindings 与 hydration。
- `css-patcher.json`：原 CSS 实现捕获 43 个更新用例（26 接受、17 拒绝）；新 patcher 全部一致，包括复合校验、GRAPH、重复变量与上游原始 term 替换行为。
- 上游 drizzle-solid 精确 `v0.3.26` tag（npm gitHead `a4fa33cdb827b72ec41c2a7fb1807f3992567e92`）：89 文件、902 单元测试通过；真实 CSS CRUD smoke 12 项通过。完整 CSS 验收未全绿：核心套件 210 通过 / 11 失败 / 2 跳过，另有两个 beforeAll Invalid URL 与通知超时；具体命令及排除项见 [上游验收 issue](../issues/upstream-drizzle-css-acceptance.md)。

最终夹具合并 Xpod 965 条与上游 ORM 673 条成功查询，共 1,638 条 / 655 个去重数据集，100% 新旧引擎差分通过。实际语料包括 BGP、OPTIONAL、FILTER、VALUES、排序、LIMIT/OFFSET、DISTINCT、GROUP、COUNT/SUM/AVG 和相关 EXISTS；全部为文档来源 SELECT。ASK、GRAPH 与显式端点由补充用例和真实 HTTP 集成另验。语料发现的 !(EXISTS) 已统一识别为现有相关子查询，5 种 EXISTS/NOT EXISTS/逻辑取反写法差分一致，未改 ORM 查询生成。

补充测试覆盖显式端点 SELECT/ASK、跨文档 blank node 隔离、JSON-LD context、HTTP freshness、缓存失效并发、认证隔离、取消/超时、临时 SQLite 清理、物理 GRAPH/FROM 与独立 Node/Bun bundle。

## 本地门禁

运行时：Bun 1.4.2；官方 Node 24.11.1（官方 archive / SHASUMS256 验证，未修改系统或应用内 Node）。

| 检查 | 结果 |
| --- | --- |
| 完整 `bun run test:integration`，带 stub 退出守卫 | compat 30；lite 211 通过 / 18 跳过；full 68；总通过 309，未调用 stub |
| 强制标准 get/patch/set 回退的真实 HTTP PATCH | ORM setup/readback、BGP/blank-node PATCH 通过；stub 未调用 |
| API 独立生产 build | 通过；main 与 worker 输入无 Comunica |
| CSS dependency-form → stamp-repository → check-package | 通过 |
| CSS 实际 tar 经公开 CLI module install | 通过 |
| 安装后 Bun / Node 24 启动与 OIDC discovery | 均通过 |
| API preview pack / dependency-form / check-package / CLI install | 全部通过；Bun 与 Node 24 health 均通过。完整 notice supplement 校验另有下述问题 |
| staging exact SHA 的 RC 三模式 / 桌面 | 未执行；待 PR 审查、普通 merge 与共享 RC 排队 |

退出守卫同时用于 Bun 和 Node 子进程，业务捕获 stub 错误也会令整轮失败。故意调用 stub 的单元测试单独执行。

API 原始 notice 补充链发现 `@inrupt/solid-client-authn-core@3.1.1` 的已安装补丁文件集与原始 npm payload 不相同，完整 publisher-file-set 门禁拒绝。不得删除补丁、伪造原始文件集或把 preview 的 `noticeAudit: pending` 误报为正式许可材料通过。默认 preview notice/pack 与完整 supplement 验证分别保留结果。

生产/测试类型检查、依赖状态自检、88 项专项测试及修复后的 179 项前端/执行器/语料回归通过。API/CSS 安装检查各 8 项通过，CLI/client 来自同一正常 producer 的真实 tarball，版本依赖一致；预览材料明确保留 dirty 工作区身份。

## 同口径体积

`bun scripts/benchmarks/measure-pod-sparql.ts` 使用相同 esbuild 参数比较客户端入口，ESM/node，external 仅 bun:sqlite：

| 项 | 旧引擎 | 新引擎 |
| --- | ---: | ---: |
| bundle bytes | 8,844,958 | 2,846,285 |
| 构建输入 | 2,123 | 350 |
| Comunica 输入 | 1,196 | 0 |
| PG / PGlite 输入 | 0 | 0 |

旧完整查询引擎安装依赖闭包 628 包、85,922,487 bytes；新解析器依赖 33 包、18,127,427 bytes。后者仅是 n3/sparqljs/jsonld seed 闭包，SQLite 已计入上方 bundle，不能误称完整 AFS 安装大小。

同一平台两次实际 CSS stage 的 node_modules 常规文件字节总和（不跟随 symlink）为 266,549,802 → 224,463,759 bytes，约减少 40.1 MiB。具有 name/version 的 package.json 为 935 → 588，其中 Comunica manifest 为 298 → 37。该清点含内部 manifest，不能与 spec 的递归 package graph 包数混用。剩余含 fail-on-use stub 及明确保留的格式 actor。

## 复验

```sh
bun run build:ts
bun run typecheck:test
bun scripts/check-dependency-state.ts
bun run vitest --run tests/runtime/pod-sparql-captured-replay.test.ts
bun run vitest --run tests/storage/XpodSparqlUpdatePatcher.differential.test.ts
BUN_OPTIONS="--preload=$PWD/tests/helpers/assertNoComunicaQueryStub.cjs" \
NODE_OPTIONS="--require=$PWD/tests/helpers/assertNoComunicaQueryStub.cjs" \
bun run test:integration
```

模块使用正常 producer 的 preview stage/pack，再按 module-release.yml 执行 dependency-form、repository stamp、package check 与 CLI install check；API 各步需使用同一个官方 Node 24 PATH。原件和日志留在隔离工作区 .test-data 与监督日志目录。RC 按 [RELEASE.md](../RELEASE.md#先合入再发-rc) 从 staging 不可变 SHA/digest 单独验收，不部署本工作区临时组合到共享环境。

## PR 远端检查发现的追加修复

PR #361 初次远端完整集成通过；综合检查要求更新静态 Account UI，已通过正常 Vite producer 重建。unit3 有 8 项失败来自两份测试 fixture 仍直接实例化旧 CSS patcher，现已使用同一生产 replacement，全部 45 项断言通过。没有改变断言或为旧夹具增加产品回退。

旧根包 Node 安装成功而 `--help` 无法从 client 的可选 peer 位置找到宿主 SDK。根因与修复见 [SDK owner issue](../issues/legacy-root-sdk-owner.md)：共享 `/host` 程序入口不提前导出 Session，旧 `/client` 兼容契约保留；Root 通过既有 loader 绑定自身 SDK。CJS/ESM 的真实宿主 adapter、命令及 capability-library 在无环境 peer 的隔离 Node 布局中验证类身份与 authenticate。相关 57 项测试以及 CLI 自身 verify 的 93 项测试通过；最终完整集成与安装产物再次复核。

追加修复后的最终工作区再次通过完整集成（309 / 18 skip）、生产/测试类型检查与依赖自检；最终 CLI 正常 producer、API/CSS preview stage/pack/dependency-form/package check 均成功。v3 实际 API/CSS 归档通过新 CLI 的 module install，并在 Bun / Node 24 下分别得到 health / OIDC discovery；每模块安装检查各 8 项通过。封存语料与 PATCH 差分再次通过。远端 CI 结果必须绑定后续具体提交，不能继承先前失败 run 的资格。
