# API 补丁源码与 publisher notice 文件集不一致

发现于 2026-12-10 的独立 API preview 产物验收。正常 API build/stage 成功；以固定 registry lock 和仓库 notice-supplements 运行 notice-material，离线 attestation 验证后在 publisher-file-set 比较失败。

核对 supplement 中所有 sourcekit package：只有 `@inrupt/solid-client-authn-core@3.1.1` 的已安装文件集与保留的 npm 原始 archive 不同。安装态已应用现有 authn transport/cleanup 补丁，原始许可材料不能直接冒充该补丁后完整 payload 的身份。此问题未通过修改 notice 校验器、删除 authn 补丁或改写原始 archive 绕过。

默认受控 preview notice/pack 仍可生成 `publishReady:false` / `noticeAudit:pending` 产物，其 dependency-form、package check、公开 CLI 安装与 Bun/Node health 检查通过；这些检查不证明完整法律或正式发布材料通过。

后续应让 sourcekit 显式证明 publisher 原始文件集 + 已声明补丁的派生关系，同时保留原始 notice。未建立该证明前，完整 supplement 校验保持失败，正式发布资格不成立。本问题与 Comunica 查询引擎是否进入生产闭包分开验收。
