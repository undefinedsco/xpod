# Inngest 可选组件

2026-11-28 决定：本地 `spawn` 模式用的 Inngest 服务端二进制改为**按需下载的可选组件**，不再随 API 模块和桌面版发布。

## 1 为什么

- `inngest-cli` 不是 AI 工具，是 Inngest 持久化工作流引擎的完整服务端（Go 单文件，含调度执行、状态存储、内置控制台），单个二进制约 97 MB，占 linux-x64 API 包解包体积（521 MiB）近五分之一。
- 它只在本地显式启用 `XPOD_INNGEST_MODE=spawn` 时使用；未配置任何 Inngest 变量时默认关闭，Chat 走 inline runner。桌面默认不启用，却每次都内置它。
- Cloud 用集群里单独部署的 `xpod-inngest` 服务（`managed` 模式），从不需要本地二进制。
- 内置意味着由我们分发 SSPL 软件：API 产出要从源码受控构建 Inngest、附带源码与 NOTICE、做人工许可审查，这也是 API 产物构建慢的主要来源之一。从上游下载后这些义务不再落在我们的发布物上。

## 2 运行时行为

二进制查找顺序（`EmbeddedInngestService.resolveBinary`）：

1. 显式 `XPOD_INNGEST_BIN`：只用它；不可用就告警并关闭持久化投递，不下载、不回退。
2. 已安装组件：`<数据根>/.components/inngest/<版本>/<平台>/inngest`，数据根与 Inngest 状态目录相同（`CSS_ROOT_FILE_PATH`，默认 `./data`）。
3. 开发依赖（仓库 `node_modules` 里的 `inngest-cli`）与 PATH 上的 `inngest`。
4. 都没有：下载上游官方发布，校验后安装到第 2 步的位置。失败时告警，Chat 走 inline runner（`durableDelivery=false`），API 照常启动。

下载声明在 `src/api/runs/InngestComponent.ts`（`INNGEST_COMPONENT`）：版本、各平台归档文件名与 sha256，取自上游 GitHub Release 的 `checksums.txt`。这是随程序发布的声明，不是用户配置。

- 归档 sha256 不符：拒绝，不解压。
- 只保留归档里的 `inngest` 与 `LICENSE.md`，先解到临时目录，再整体改名到位，中断不会留下半个二进制。
- 未声明的平台（目前 Windows）：报错并提示使用 `XPOD_INNGEST_BIN` 或 PATH。

升级 Inngest：改 `INNGEST_COMPONENT` 的版本与四个 sha256（从上游 `checksums.txt` 抄），旧版本目录不再被使用。

## 3 步骤

| 步骤 | 内容 | 状态 |
|---|---|---|
| 1 | 运行时按需下载与校验（本文第 2 节） | #249 |
| 2 | API 模块不再依赖 `inngest-cli`：去掉 `packages/xpod-api` 依赖、API 产出里的 Inngest 源码受控构建（`inngest-controlled-build.py` 等）、消费者探针里的 Inngest 安装字节校验，以及桌面 API 能力里的对应部分。旧模块发布路径的准入代码仍引用这些辅助文件，随旧路径一起删除 | 本 PR |
| 3 | 根包的 `inngest-cli` 依赖与 `trustedDependencies` 改为只服务开发与集成测试，或改用本组件；它的 postinstall 下载是 `bun install` 卡住的已知原因 | 待做 |
| 4 | 更新 `docs/RELEASE.md`、`docs/bun-runtime-distribution.md` 中内嵌 `inngest-cli` 的段落 | 随第 2 步 |
| 5 | 收敛进统一的扩展安装器与发现（[`xpod-extension-todo.md`](xpod-extension-todo.md)）；`InngestComponent` 是过渡实现 | 待设计 |

## 4 验收

- 本地 `spawn` 模式、无任何 Inngest 二进制时，首次启动自动下载、校验并以持久化投递运行。
- API 模块产物不含 `inngest-cli`，linux-x64 解包体积减少约 97 MB。
- 下载失败时 API 照常启动，日志说明原因，Chat 可用（非持久化）。
