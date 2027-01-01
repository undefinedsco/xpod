# models 将完整查询引擎带入 schema 消费者

发现于 2026-12-10，`@undefineds.co/models@0.2.65`，0.2.69 仍存在。状态：消费端同源重打包；待上游移除该依赖与引擎补丁行为。

复现：从 `@undefineds.co/xpod-afs` 递归解析物理依赖，652 个包、290 个 `@comunica/*`；反向边是 `@undefineds.co/models -> @comunica/query-sparql-solid`。替换 CSS 自身 query-sparql 后，完整 CSS 包仍有 291 个 Comunica 包。

原因：models 生产 dependencies 包含 `@comunica/query-sparql-solid`；`dist/comunica-patches.js` 还提供动态模块解析的 observer 补丁。profile 数据库帮助函数调用该补丁。此处不属于 schema 职责，宿主现在已有明确的引擎装配入口，浏览器也有自己的显式初始化。

消费侧处理：固定公开 npm 0.2.69 的原始 tarball URL / integrity，确定性重打包，删除这一条查询引擎依赖，将已弃用的补丁帮助函数保留为返回 false 的兼容符号。所有模型/schema 文件与上游 tarball逐字节相同；不在 Xpod 创建、修改或维护第二套建模定义。原始包是唯一 schema 权威，重打包脚本和原始完整性可复核。

发布形态通过 root resolution 指向版本固定的本地 archive，CSS dependency-form 携带同一 archive。不得通过不透明加载器绕开闭包检查。验证应包括差分语料、profile/Pod 集成、模型文件未变证明和真实安装后的闭包。
