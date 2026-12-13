# 上游 drizzle-solid 0.3.26 CSS 验收未全绿

2026-12-10，在精确 npm gitHead `a4fa33cdb827b72ec41c2a7fb1807f3992567e92` 导出的测试源码上，使用本任务隔离工作区的真实 Xpod runtime。所有数据库与账号均为临时测试数据；没有连接用户 Gateway/Pod。

上游单元测试 89 文件 / 902 项通过，独立 CRUD 12 项通过。完整 CSS 运行先在通知测试长时间等待，后分开收集结果；不是全部通过。未修改 ORM 源码、查询生成或断言。

## 可复核失败

- 单跑通知第一项：60 秒 timeout，13 项因 -t 未运行。原全套在 8 分钟后由监督者停止，不能报告为全套已结束或测试超时机制失效。
- 排除 notifications 的运行：37 文件，25 通过 / 12 失败；测试 211 通过 / 20 失败 / 2 跳过。examples 的通知场景与后续 socket 地址复用混在此轮，不作为干净的核心回归结果。
- 独立 runtime root 再跑核心（明确排除 notifications、examples-verification）：36 文件，26 通过 / 10 失败；测试 210 通过 / 11 失败 / 2 跳过。无额外排除项。

核心失败包括 document-mode 精确资源定位与对象数组 hydration、multi-variable template 的 URI/id 定位、并发 PATCH 重复值、shape discovery、chat 读回、hybrid LDP/SPARQL 与 sidecar URI 数组。另有 interop-sai 与 typeindex-manager 的 beforeAll 在 @inrupt/solid-client 中报 Invalid URL。不能仅凭差分通过宣称这些端到端失败已解决，也未把它们全部归因于旧问题。

通知阻塞的具体可疑路径：现有 `src/runtime/socket-transport.ts` 在 response end 后才 resolve 完整 body，`fetchViaSocket` 再构造 Response；持续流不能等到 EOF。这两份生产文件在本轮没有改动。需用流式传输或独立端口 fixture 验证根因，不能为通知问题在新 SPARQL 引擎加入回退。

## 与引擎替换的关系

上述运行仍使用上游自己的旧 QueryEngineSolid 作为 ORM 查询引擎，采集其实际成功查询、来源和 RDF 结果。它们与新引擎逐条差分；发现新引擎缺口须修复或单独给出书面结论。端到端断言失败与查询差分失败是独立事实，报告分别列出。

查询异常另存 capture/errors，不进入可成功求值的 fixture；不得把未捕获、超时或缺少来源的查询算作兼容通过。完整 Xpod 集成与模块包检查另外运行，结果见 [实施记录](../testing/comunica-replacement.md)。上游全套验收保持未通过状态。

使用同一份上游测试源码，以已发布的 `@undefineds.co/xpod@0.3.71` 做对照。两次运行采用相同的核心用例及排除项；发布版使用独立 runtime root，并关闭自动注册、清空节点凭据，将 Cloud API 指向 loopback。发布版同样为 210 通过 / 11 失败 / 2 跳过，失败测试与失败套件名称逐项相同。这些失败可在发布版复现。该对照未覆盖通知和 examples，也不代表当前 staging 的逐提交验收。
