# Xpod 扩展与发现 TODO（2026-11-28）

来源：2026-11-28 讨论 Inngest 改为可选下载时发现，「找到并获取一个可选组件」已经有三套各自的实现。本文只记设计要点，不做具体设计；动手前先写设计文档。

## 背景：现有机制

| 机制 | 管什么 | 缺口 |
|---|---|---|
| pi packages（`pi install npm:…`） | Agent 侧扩展：extensions（工具、provider、命令）、skills、prompts、themes；版本锁定、资源过滤、包画廊、启动时装不上就告警跳过 | 不管 CSS 组件与原生二进制；「装了什么」只存在本机 `~/.pi/agent/settings.json` |
| Components.js（`lsd:module`） | CSS 侧组件的发现与装配（依赖注入、等位替换） | 不下载；只认 JS 组件；只在 CSS；Bun 单文件产物里不扫描 `node_modules` |
| CLI `ModuleStore`（`xpod module install`） | Xpod 模块（CLI/AFS/CSS/API），npm registry + SRI | 只认自己的模块 |
| `InngestComponent`（`src/api/runs/InngestComponent.ts`） | Inngest 上游二进制按需下载、sha256 校验 | 专用实现，应收敛为一条声明 |
| ACP 适配器 / 用户自装 CLI | claude、codex 等由用户安装，Xpod 通过 ACP 访问 | 发现逻辑未统一 |

## 设计要点

- [ ] **不另起一套**：一个 Xpod 扩展就是普通 npm 包，各段交给原宿主——`pi` 键交给 pi 加载，`lsd:module` 交给 Components.js 装配；只补它们表达不了的部分。
- [ ] **新增 `xpod` 清单键**：只放前两者表达不了的内容——原生二进制（来源、各平台摘要）、依赖用户自装的 CLI（只描述如何发现，不安装）、所需 Pod 权限。schema 进 `@undefineds.co/models`。
- [ ] **统一安装器**：合并 `ModuleStore` 与 `InngestComponent`；npm 包与上游二进制走同一套校验、原子落盘、版本目录。Inngest 改为一条 `xpod` 声明。
- [ ] **统一发现**：显式配置 → 已安装 → PATH 上用户自装 → 按声明安装；结果供 AI Connections 展示（如「检测到 Claude Code CLI」）与插件中心使用。
- [ ] **三层数据归属**（遵守「程序能力不进用户数据」）：
  - 目录（有哪些扩展、来源、摘要）：随程序发布的声明，以后是插件中心；
  - 用户选择（启用了哪些、过滤、授予的权限）：**用户 Pod**，换设备登录按清单补装；
  - 本机状态（下载的字节、发现到的本机 CLI）：本机，不进 Pod。
- [ ] **权限走 Solid**：扩展访问 Pod 需声明资源、用户授权、记入 ACL；接 `packages/extension-sdk/src/solid-permissions.ts`。不采用 pi「信任项目即可运行任意代码」的模型。
- [ ] **CSS 插件**：扩展包由安装器装到外部模块目录，作为 Components.js 的扫描根；单文件 CSS 需支持该外部根。
- [ ] **宿主不在构建期依赖 applet**：目标是宿主（xpod 壳、LinX）在运行时从安装目录加载 applet，applet 与模块同为 npm 包、由同一安装器安装。过渡期（2026-12-02 决定）：`@undefineds.co/ai-connections` 等 applet 包仍作为宿主的构建期 npm 依赖，先完成模块拆分；运行时加载、版本隔离与权限声明随插件中心设计一起做。
- [ ] **与现有 extensions 体系的关系**：`extension-sdk`、`extension-host-contracts`、`@undefineds.co/extensions` 管能力扩展（provider 适配器、applet）。设计时明确两者是同一包格式的不同段，还是分层，不要出现两套注册。

## 不在本文范围

- 插件中心 UI、包画廊、签名与发布者信任模型（先记为后续问题）。
