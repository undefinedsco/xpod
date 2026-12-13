# 原生夹具契约

本规范适用于 QLever、RDF backend、SQLite/PG native adapter，以及测试中动态生成的 C/C++ 头文件、共享库和可执行文件。夹具的职责是尽早暴露生产接口、ABI 和语义不一致；它不是兼容层。

## 接口与 ABI

- 优先直接编译生产头文件。只有生产依赖过重、无法在快速门禁中独立编译时，才允许生成最小头文件夹具。
- 最小夹具必须完整实现被测生产代码实际调用的接口，包括复制/移动语义、返回类型、强类型索引、版本与 capability 字段。不能用同名但签名更宽松的替代接口掩盖问题。
- 生产接口变化时，接口实现、夹具和对应编译测试必须在同一提交中更新。缺少接口应在快速编译门禁失败，不能在产品代码里增加 fallback 来迁就旧夹具。
- ABI 夹具必须使用生产协议头中的 `abi_version`、`struct_size`、字段顺序和函数指针签名。禁止复制一份独立结构定义。

## 阶段派生观察预算

SDK 的预算策略必须显式版本化，并与实际执行源一起冻结。`legacy-fixed-v1` 保留历史的 1 秒 VMA 观察窗口和 1800 秒 configure cap，已发布的旧 SDK 继续使用其历史字节，不得被重新解释。

`phase-parent-v1` 是当前策略：configure 只使用已授权的全局 deadline 减去既有 4200 秒下游 reserve，不创建新的固定 cap；VMA 窗口使用当前 phase 的同一绝对 parent deadline，不得在进入、嵌套、重试或 closing 时重算、重置或延长。窗口记录必须带精确 policy declaration；缺失、未知、被伪造或与 parent/ownership 不一致的记录必须拒绝。两种策略都不通过环境变量或 CLI 选择。

## 行为与语义

- mock 返回成功时必须产生该能力约定的副作用或结果；不允许“无条件成功”的空实现。
- capability 只声明夹具真正实现的能力。声明物理过滤、事务、向量检索等能力后，夹具必须验证请求确实到达对应路径。
- RDF Literal 夹具必须覆盖生产会写入的结构化内容，至少包含内嵌引号、反斜杠和 JSON；不得只用无转义的短字符串证明字面量解析正确。原生桥接应使用上游提供的结构化 Literal API，不能解析调试用 `toStringRepresentation()`。
- 原生查询/更新能力还必须有一条产品入口门禁：通过实际 UI/Repository 写入，再由实际查询消费者读取。协议级夹具证明 ABI 和语义，不能代替产品数据通路。
- 同一业务值在 native、bridge 和 fallback-free 路径中必须采用相同公开表示。例如向量候选公开稳定的 `retrieval_point_key`，不能有的路径返回内部数字键、有的路径返回解析后的正文。
- 断言优先验证状态、结果、权限、事务和可观察副作用。内部调用次数只有在它本身是性能或安全契约时才做精确断言，避免把冗余调用固化成行为要求。
- 负向用例必须 fail closed：缺字段、缺 capability、列声明不一致、ABI 不兼容或解析失败都不得返回部分成功。

## 分层门禁

接口改动后按以下顺序验证，前一层失败时不进入镜像构建：

1. 运行受影响的单文件编译/行为测试，例如：
   `bun test qlever/tests/QleverCandidateOperationBridge.test.ts qlever/tests/QleverExecutorFactory.test.ts`
2. 运行完整原生契约：`bun test qlever/tests`
3. 运行 Python 构建与交付契约：
   `python3 -m unittest discover -s qlever/tests -p 'test_*.py'`
4. 再进入 TypeScript 全量、integration、immutable image 和集群验收。

完整镜像 conformance 是最终交付证据，不能替代前面的快速夹具门禁。

## Local SQLite 元数据新鲜度夹具

`tests/integration/ExplicitMetadataReadEmbeddedFresh.integration.test.ts` 启动默认 Local Xpod。通过真实 Pod HTTP 创建目录、写入及替换 `PATCH .meta`、删除目录，每次操作后立即查询 facet。夹具将 QLever 命令指向不存在的路径，因此启动和读写能够验证默认配置没有依赖外部查询进程。它也覆盖 HTTP 的分组 `VALUES` 投影与不支持查询的 `rewrite_query` 响应。

以 `bun run test:integration:lite` 运行。QLever 原生协议和 PostgreSQL 扩展仍使用各自的原生夹具验收。
