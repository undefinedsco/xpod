# 旧 CLI 的 SDK 来源依赖 npm hoist

2026-12-10，PR #361 的 legacy-root-node 消费者在 Node 24.22.3 安装成功，运行 xpod --help 失败：xpod-client/dist/peer.cjs 无法解析 @inrupt/solid-client-authn-node。Bun lane 通过，不能代替 Node 正常安装布局。

旧 CLI 的 solid-auth adapter 经 xpod-client/session 导出 Session，该显式子路径要求 SDK peer 对 client 可见；npm 可把宿主的直接 SDK 依赖安装到 xpod 自己的 node_modules。减少 Comunica 闭包改变 hoist 后，原隐含位置假设暴露。认证能力仍属于共享 client，SDK 实现与发行来源由宿主拥有。

修复：旧 CLI 在自己的入口通过现有 registerSolidAuthnSdkLoader 接口绑定直接 SDK；Session adapter 从同一宿主 SDK 导出真实类。独立 CLI 保持自己的入口与 loader，不给 client 增加隐式路径搜索，也不改变可选 peer 契约。用 client 外部位置没有 peer、宿主内部有 SDK 的真实 Node 模块布局回归类身份与共享 authenticate 调用。

继续沿导入图检查发现 Root 的命令、输出、认证助手和 capability-library 同样经 ./client 获取 SDK 无关能力，仍会提前加载 Session 值。为此增加共享 CLI 的 ./host 入口，复用同一组实现但不导出 Session 值；旧 ./client 保留真实 Session 与原 peer 契约。Root SDK 无关 adapter 统一使用 ./host，认证 SDK 由自己的既有 loader 接口提供。回归包含真实 host adapter 与命令导入，不能只测 Session adapter。
