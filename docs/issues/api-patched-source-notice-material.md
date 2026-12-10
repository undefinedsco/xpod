# API 补丁源码与 publisher notice 文件集不一致

发现于 2026-12-10 的独立 API preview 产物验收。正常 API build/stage 成功；以固定 registry lock 和仓库 notice-supplements 运行 notice-material，离线 attestation 验证后在 publisher-file-set 比较失败。

核对 supplement 中所有 sourcekit package：只有 `@inrupt/solid-client-authn-core@3.1.1` 的已安装文件集与保留的 npm 原始 archive 不同。安装态已应用现有 authn transport/cleanup 补丁，原始许可材料不能直接冒充该补丁后完整 payload 的身份。此问题未通过修改 notice 校验器、删除 authn 补丁或改写原始 archive 绕过。

默认受控 preview notice/pack 仍可生成 `publishReady:false` / `noticeAudit:pending` 产物，其 dependency-form、package check、公开 CLI 安装与 Bun/Node health 检查通过；这些检查不证明完整法律或正式发布材料通过。

补充材料生成和离线复验现在从锁定的 npm 归档重放仓库的 refresh、transport 补丁，计算完整派生文件集的指纹，并保留上游原始条款。隔离产物验证了实际 sourcekit 指纹，篡改指纹会被拒绝。发布者归档和 sourcekit 均为 116 个文件，其中五个文件由补丁改变。

同一 API preview 产物的严格检查仍缺少六个依赖的原始条款。五个依赖没有补充材料条目：`tr46@0.0.3`、`@aws-sdk/nested-clients@3.998.4`、`proxy-agent-negotiate@1.1.0`、`@aws-sdk/credential-provider-http@3.972.87` 和 `@aws-sdk/credential-provider-login@3.972.93`。`@earendil-works/pi-tui@1.7.0` 的补充材料已保留历史 LICENSE，校验仍标记 native 内容的条款未覆盖。正式发布材料仍待验收。
