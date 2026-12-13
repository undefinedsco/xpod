# Xpod SuperAgent 产品故事与 Homepage 叙事蓝图

> **文档状态**：**叙事基线定稿（2026-12-02）**。按当前阶段决定，**暂不修改** `ui/`、`static/`、`README.md` 或主站 `../homepage/` 代码；本文先行确立对外产品故事、Homepage 分屏文案契约、诚实边界与合规红线，作为后续官网改版与仓内清理的唯一文案基线。
>
> **术语提案标注**：本文提出以 **`POD → POA`**（Personal Online Datastore → Personal Online Agent，双关 *Power of Attorney* 受托代理）作为对外叙事主线，并将原有 `POM`（个人模型）归位为 POA 未来可选的底层演进能力之一。该术语为**本轮新提案**，落地至主站前须与 R5（`../homepage/docs/specs/personal-ai-product-story-r5.md`）及 Foundry 口径完成同步确认。

---

## 1. 文档状态与核心故事定调

### 1.1 第一性原理：把人从串联 AI 的上下文中心摘出来

今天重度使用 AI 的人，并没有真正省心——相反，人沦为了不同模型、不同工具、不同设备之间的**人肉上下文总线**：在笔记本里和 A 聊完需求，复制到台式机交给 B 跑代码，再把截图和日志粘回 C 做总结，换一台设备就断片，换一家模型就失忆。

Xpod 的产品故事只围绕一个第一性原理展开：

> **把人从串联 AI 的上下文中心摘出来——但接过中心的不是某个 AI 厂商或某个 Agent 框架，而是你自己的 Pod。唯一一个随时可替换的 SuperAgent（POA：Personal Online Agent）站在你的 Pod 与多台设备之上替你串联推进，你从此只跟这一个入口沟通、定边界和把关。**

这句话拆成三层不可动摇的事实：
1. **中心归你，不归框架**：上下文、文件、历史决定、偏好规则和授权边界全部长在你自己的 `Pod` 里，而不是锁死在某家云端对话历史中。
2. **大脑可换，资产不丢**：站在 Pod 之上的个人代理（POA）随时可以更换底层模型、执行器甚至整套编排实现；换脑子不等于换记忆。
3. **入口唯一，权责清晰**：你不再同时伺候十几个窗口；你只跟一个入口交代目标、划定权限，并在真实成果面前拍板。

### 1.2 为什么用 `POD → POA` 替代旧的 `POD → POM`

| 维度 | 旧叙事：`POD → POM` | 新提案：`POD → POA`（本轮提案，待同步 R5 / Foundry） |
|---|---|---|
| **直觉连贯性** | `POD` 之后直接跳到“训练个人模型”，对非算法用户门槛高，且容易被误读为“今天就要微调权重” | `POD`（Personal Online Datastore）自然长出 `POA`（Personal Online Agent）：先有归你自己的资料空间，再有站在空间之上替你跑腿的个人代理 |
| **权责隐喻** | 偏技术资产视角，难以直观表达“边界、授权、随时撤销” | **双关 *Power of Attorney*（受托代理）**：在明确授权边界内替你办事，重大决定必须回来请你拍板，决定权永远归你，授权随时可撤销 |
| **“Online”的真实含义** | 易被模糊理解为云端托管模型 | 明确指**网络可寻址与跨设备连通**（依托你的 `WebID` 与多端可达网络），**绝不**承诺免费 7×24 云端托管 |
| **与原有 `POM` 的关系** | 将训练模型放在第一屏主轴 | **`POM` 未被废弃**，而是归位为 POA 未来可选的底层演进能力之一：先把日常把关沉淀为 Pod 里的规则与私人标尺，再经你明确授权演进到个人模型训练（规划中） |

#### 对外候选心智口号与概念层级：`SuperAgent on Pod` vs `POD → POA`

为避免外部传播口号与长期产品叙事打架，本文明确区分两个层级：

| 层级 | 表达 | 状态 | 回答什么问题 |
|---|---|---|---|
| **对外心智口号** | **`SuperAgent on Pod`** | **对外候选心智口号（待最终拍板）** | **横向破局（和市面 SuperAgent 有何不同）**：别人把你的上下文锁进厂商框架，Xpod 让任意可替换的 SuperAgent 站在你的 `Pod` 之上运行 |
| **对内架构边界** | **让任意可替换 SuperAgent 运行在你 Pod 上的底座** | **已定架构原则** | 明确 Xpod 是承载 `Pod`、多设备、连接与授权的底座，不把用户锁死在单一模型、单一编排框架或单一客户端 |
| **个人演进路径** | **`POD → POA`（未来可选演进 `POM`）** | **本轮提案（待同步 R5 / Foundry）** | **纵向成长（用久了会变成什么）**：先拥有自己的 `Pod`，再在授权边界内长出受托办事的个人代理 `POA`，日常把关沉淀为归你自己的规则与私人标尺，未来经授权可演进到 Foundry 个人模型 |

### 1.3 与 `DESIGN.md` 产品边界对齐（Xpod / LinX / Foundry）

根据 [DESIGN.md](../DESIGN.md) 与 [10/1 桌面外壳与共用 applet 规格](./superpowers/specs/2026-10-01-xpod-desktop-shell-and-applets-design.md)，三个产品职责严格切分，Homepage 绝不把 Xpod 包装成“又一个聊天套壳 App”：

| 产品 | 职责边界 | 在用户故事中的位置 |
|---|---|---|
| **Xpod** | 个人运行底座：承载 `Pod`、多设备运行与网络、AI 连接与 `Xpod 密钥`、检索与索引、授权与任务调度 | 你所有设备与 `Pod` 背后的统一底座；桌面端提供「任务」「AI 连接」「Pod」共用视图与「这台设备」「设置」本机控制 |
| **LinX** | 日常工作面：以“工作、知识、我的 AI”承接日常对话、知识编辑、反馈与个人 AI 使用 | 你和个人代理日常沟通、批注与协作的界面，与 Xpod 桌面共享「任务」「AI 连接」「Pod」同一套数据视图 |
| **Foundry** | 个人模型训练、评估与发布治理 | 当你未来授权将 Pod 里的规则与样本用于训练个人模型时，由 Foundry 负责训练、评估与版本治理（规划中） |

---

## 2. 反同质化定位、核心用户价值与种子用户分层

### 2.1 拓扑对比：人肉上下文总线 vs Pod + 唯一可替换入口

```mermaid
flowchart TB
    subgraph NOW["现状：人被迫充当多窗口与多设备的人肉上下文总线"]
        direction LR
        H1["你（人肉搬运上下文）"]
        W1["聊天窗口 A（厂商私有历史）"]
        W2["编码工具 B（仅见单台本机目录）"]
        W3["桌面工具 C（换设备即断片）"]
        H1 <-->|"反复粘贴背景"| W1
        H1 <-->|"手动同步文件"| W2
        H1 <-->|"重复解释偏好"| W3
    end

    subgraph XPOD["Xpod 方式：Pod 承接上下文中心，唯一可替换入口替你推进"]
        direction LR
        H2["你（只定目标 · 划边界 · 把关）"]
        POA["唯一可替换入口（POA 个人代理）"]
        POD["你的 Pod（唯一权威事实 · 文件 · 授权 · 规则）"]
        D1["Xpod 云端 / 笔记本"]
        D2["工作站 / 家庭主机（Xpod 边缘）"]
        VIEW["真实文件 · 共用视图 · 专属工作面板"]

        H2 <-->|"只跟这一个入口沟通"| POA
        POA <-->|"读上下文 · 写边界与记录"| POD
        POA -->|"按能力推进"| D1
        POA -->|"按能力推进"| D2
        D1 -->|"交回真实成果"| POD
        D2 -->|"交回真实成果"| POD
        POD --> VIEW
        VIEW -->|"打开核对 · 通过 / 打回 / 微调"| H2
    end
```

### 2.2 与主流 SuperAgent 的 4 维度冷酷对比

市面上的通用 Agent 产品都在争当“最聪明的云端中心”；Xpod 反其道而行之——**不争当锁死你的黑盒中心，而是把中心还给你的 Pod**。

| 对比维度 | 典型云端 / 框架中心型 SuperAgent（Manus / DeepSeek DSH / Claude Teams / DeerFlow / OpenClaw 等） | Xpod（POD → POA） |
|---|---|---|
| **1. 上下文中心与归属** | 框架或厂商云端当中心；记忆、对话与文件沉淀在平台私有库里，换工具就要从零搬家 | **你的 `Pod` 当中心**；资料、记录、授权和偏好全部归你，站在上面的个人代理与底层模型**随时可替换** |
| **2. 运行拓扑与设备协同** | 要么锁在厂商云端沙箱（碰不到你本机环境和私有文件），要么困在单台电脑终端里 | **多设备真实集群**：可在 `Xpod 云端` 与你自己的多台 `Xpod 边缘` 设备之间连成一体，按设备能力推进任务 |
| **3. 成果验收方式** | 大段聊天文字汇报、静态摘要或纯代码 PR，用户不得不在对话框里猜它改对了没有 | **真实文件与专属工作面板验收**：直接打开 Pod 里的真实文档、截图、改动，或在共用视图与专属工作面板（预览/规划中）里逐项核对并顺手微调 |
| **4. 长期记忆与个人判断** | 黑盒记忆文件，越积越脏，无法验证，也无法随你带走到下一代模型 | **每次把关沉淀为归你自己的规则与私人标尺**；打回与微调可查、可删、可复用，未来可按你的授权用于个人模型演进 |

### 2.3 四大核心用户价值

1. **走出上下文搬运地狱**：不再在十几个聊天窗和终端之间复制背景、重复交代偏好；你的资料与上下文统一长在自己的 `Pod` 里。
2. **多台设备合成一块，权责留在你手里**：笔记本、台式机、家用主机与 `Xpod 云端` 都能接入同一张个人网络；超边界动作必须停下来等你确认，随时可撤销。
3. **所见即所得的真实把关**：不在聊天框里读几千字“工作汇报”猜结果，直接打开 `Pod` 里的真实文件与工作面板，通过、打回或顺手改两下。
4. **脑子随时可换，判断越用越像你**：今天接入你手头最顺手的模型连接，明天换一家模型或更强的代理内核，你的资料、授权边界与过往把关标准毫发无损。

### 2.4 种子用户分层与现阶段不追的人群

| 切入顺序 | 种子人群 | 典型痛点与触发场景 | 为什么 Xpod 能第一时间击中他们 |
|---|---|---|---|
| **Tier 1（Day 1 首发）** | **多设备重度 AI 独立开发者 / Tech Lead** | 同时持有笔记本 + 台式机/工作站 + 云主机；每天开 4–6 个 AI 工具，跨设备接续极其痛苦，对明文密钥与越权执行高度警惕 | 一套 `WebID` + `Pod` + `Xpod 密钥` 串起常用编码客户端与多台设备；授权与把关清晰克制，不锁死任何模型 |
| **Tier 2（第二波扩张）** | **一人公司创始人 / 独立研究员 / 重度知识产出者** | 长期推进文档、调研、内容与项目交付；厌倦在聊天框里粘贴整套背景，重视在真实文档和对照视图里快速审稿 | 资料与检索留在自己的 `Pod`，用真实文件与工作面板审阅交付物，日常微调逐步沉淀成个人写作与判断标准 |
| **Tier 3（生态杠杆）** | **自托管 / Agent 极客与开源贡献者** | 反感厂商锁定，关注开放协议、数据主权与可插拔架构，愿意在家庭服务器或本机折腾个人集群 | 开放标准底座 + 无状态执行器可热替换，既能拿来就用，也能按透明协议自己扩展 |

**现阶段明确先不追的人群**：
- 只想免费“一句话生成旅行攻略 / PPT”的轻度消费尝鲜用户（一次性工具更适合他们，不需要个人底座）；
- 期待“零配置全托管、7×24 全自动替我上班、我完全不用看”的免打扰幻想用户（与 Xpod 诚实边界和“人在把关位”理念冲突）；
- 强依赖复杂企业级多租户 RBAC、合规审计与组织审批流的大型企业 IT 采购团队（现阶段聚焦个人与小团队主权场景）。

---

## 3. Homepage 分屏结构与示范文案

> **本节合规声明**：
> - **Hero 首屏与第一幕至第四幕**为**面向普通用户的示范主文案区块**，严格遵守 [10/1 规格 §8](./superpowers/specs/2026-10-01-xpod-desktop-shell-and-applets-design.md#L258-L270) 用语红线——**零实现词、零违规承诺、零虚构数字**，所有目标界面示意均显式标注「新版界面预览」。
> - **开发者专屏（Why Solid + Pi）**为单列技术分区，明确面向技术种子用户，仅在此屏允许使用精准架构术语。

---

### 3.1 Hero 首屏

#### 眉标 / 对外候选心智口号（待最终拍板）

- **候选口号**：**`SuperAgent on Pod`**（**对外候选心智口号，待最终拍板**）
- **使用方式**：可放在 Hero 主标题上方的精简眉标位，用于一句话区分“锁在厂商云端里的通用代理”与“站在你自己 `Pod` 之上的可替换个人代理”；正文与第四幕仍用 `POD → POA` 讲清个人演进路径，两层各司其职、不混用。

#### 三组克制的主 / 副标题候选对比

| 方案 | 中文主标题 | 中文副标题 | 英文要点（EN Headline / Subheadline） | 气质与适用建议 |
|---|---|---|---|---|
| **方案 A（推荐）** | **把上下文交回你的 Pod，你只跟一个入口把关** | 不必再把背景复制到十几个窗口。Xpod 把你的资料、AI 连接与多台设备收进同一套个人底座，让一个随时可换的个人代理替你推进，边界与决定权始终留在你手里。 | **Keep your context in your Pod. Work through one doorway.** / Stop copying context across a dozen windows. Xpod brings your Pod, your devices, and your AI connections together so one replaceable personal agent moves work forward—while you set the boundaries and make the calls. | 最直接击中第一性原理，克制、有辨识度，兼顾普通用户与技术种子用户 |
| **方案 B** | **别再替 AI 串联上下文了** | 你的资料、连接与规则留在自己的 Pod 里。交代一次目标，由你的设备分头推进；结果摊开在真实文件里，由你把关、随时换脑子。 | **Stop being the glue between your AI tools.** / Your files, connections, and rules stay in your own Pod. State your goal once, let your devices carry the work forward, and review real files—free to switch models whenever you want. | 痛点抓人，口语感更强，适合传播裂变页与首发落地页 |
| **方案 C** | **从你的 Pod，长出你的受托代理** | 先把资料、身份与连接握在自己手里，再让个人代理在你的授权边界内办事。换设备不断片，换模型不失忆，每一次把关都在沉淀你的判断。 | **From your Pod, grows your Personal Online Agent.** / Own your files, identity, and connections first. Let a personal agent act within your limits across your devices—continuous across hardware, free from lock-in, shaped by every review you make. | 品牌感最稳，直接呼应 `POD → POA` 长期主张，适合官网主品牌页 |

#### 行动按钮（CTA）与首屏界面预览规范

- **主 CTA**：`下载桌面版`（或已登录场景：`打开你的 Pod`）—— 44px 高度，墨紫 `#563E84` 实底 + 纸色 `#F7F4ED` 文字。
- **次 CTA**：`在自己设备上部署`（面向自托管 / 命令行用户）与 `看看它怎么工作`（锚点滚动至第一幕）。
- **首屏视觉画面（必须标注：`新版界面预览`）**：
  - 画布使用纸色 `#F7F4ED`，标识与头像使用圆角方形与留缝折角，零渐变、零玻璃拟态、零光晕装饰；
  - 展示一张干净的真实工作区合成画面：左侧是精简图标导航栏，中间是「在等你」确认卡（含「只这一次」「拒绝」动作），右侧是直接打开的 Pod 真实文稿与修订对比；
  - 图注固定一行小字：`新版界面预览 · 展示目标协作形态，部分多设备与工作面板能力正在分阶段接入`。

---

### 3.2 第一幕｜把你的设备和 Pod 连成一块

> **核心传达**：上下文归你的 `Pod`，不归某家网站；换设备不断片，换模型不失忆。

#### 示范主文案（面向普通用户）

- **眉标**：`第一幕 · 个人底座` / `ACT I · YOUR OWN FOUNDATION`
- **标题**：**你的上下文，不该分散在十几个网站里**
- **正文**：
  > 今天你在一家工具里聊了一整周，明天换个模型、换台电脑，一切又得从头讲起。
  >
  > 在 Xpod 里，你的资料、笔记、检索索引和连接设置都保存在你自己的 `Pod` 中，由你的 `WebID` 标识归属。你可以把 `Pod` 放在 `Xpod 云端`，也可以装在自己的电脑或家用主机上（`Xpod 边缘`），连入同一张个人网络。
  >
  > 你手头常用的大模型账号与密钥统一收进「AI 连接」，发给外部工具的只有可随时停用的「Xpod 密钥」。换一台设备接着干，上下文还在；哪天想换一家模型，你的资料和过往积累一样不丢。
- **英文要点**：
  > **Your context does not belong scattered across a dozen websites.**
  > Your files, notes, search index, and AI connections live in your own Pod under your WebID—hosted on Xpod Cloud or on your own hardware at the edge. Switch machines without losing the thread; switch models without losing your history.
- **三点事实条**：
  - `归属清晰`：资料存放在你选择的 `Pod` 位置，何时访问、谁能访问由你授权。
  - `一把密钥统一接入`：为常用工具签发「Xpod 密钥」，上游账号与额度留在你自己的连接池里，不到处散落明文密钥。
  - `清晰说明外发边界`：当你开启语义检索或调用云端模型时，页面会明确告知哪些资料片段会发往对应服务，绝不暗中处理。

#### 画面示意规范（标注：`新版界面预览`）

- 展示 `Pod` 与「这台设备」的网络连通状态卡片（本机 / 局域网 / 其他网络状态一目了然）叠加「AI 连接」上游凭据池与下游「Xpod 密钥」视图；
- 画面底部小字标明：`新版界面预览 · 本机可访问不代表模型在本地计算，外发范围由你的连接选择决定`。

---

### 3.3 第二幕｜你只跟一个入口聊目标，边界和决定权留在你手里

> **核心传达**：只跟一个入口沟通，由它按设备推进任务；越界动作必须停下来等你拍板。

#### 示范主文案（面向普通用户）

- **眉标**：`第二幕 · 统一入口与边界` / `ACT II · ONE DOORWAY, CLEAR LIMITS`
- **标题**：**只交代一次目标，决定权永远留在你手里**
- **正文**：
  > 你不需要在五个窗口之间来回复制背景、盯着每一步敲回车。你只跟这一个入口说清楚要做什么、能动哪些资料、哪些事必须先问你。
  >
  > 日常可以按计划推进的事，会进入你的「任务」与「待办」，按定时、周期或事件触发，并在适合的设备上分头完成（多设备自动调度正在逐步开放）。
  >
  > 只要遇到超出范围、涉及外部改动或需要你拿主意的节点，执行会立刻停在「在等你」，同时出现在右上角「需要你处理」、托盘和「收件箱」里。任何一次批准默认**只这一次有效**；只有当你主动设定长期规则（规划中），它才会在你划定的风险边界内直接放行——并且你随时可以收回。
- **英文要点**：
  > **State your goal once. Keep every final call in your hands.**
  > Speak through one doorway instead of juggling five tabs. Scheduled and follow-up work appears cleanly in your tasks and to-dos. Whenever an action crosses a boundary or needs judgment, it pauses in "Waiting for you"—one-time approval by default, revocable at any moment.
- **三点事实条**：
  - `「在等你」始终置顶`：需要你拍板的事项绝不埋在成百条「动态」里，任一入口处理完，其他入口同步消掉。
  - `先授权，再动作`：要动什么、影响多大、何时过期，审批卡片当面写清；拒绝即止，不先斩后奏。
  - `边界可随时收回`：无论是外部应用权限还是个人代理的放行范围，都能在「授权」里一键查看与撤销。

#### 画面示意规范（标注：`新版界面预览`）

- 展示「任务与待办」列表顶部展开的「在等你」分组，以及一张极简审批确认卡（写明要做什么、风险高低、有效期限，提供「只这一次」「拒绝」以及标注为规划中的「以后都允许」选项）；
- 画面底部小字标明：`新版界面预览 · 多设备自动派活与长期授权规则处于预览与规划阶段`。

---

### 3.4 第三幕｜别在聊天框里猜结果，打开真实文件与专属工作面板把关

> **核心传达**：把验收拉出聊天框，回到真实文件、共用工作视图和按任务呈现的工作面板。

#### 示范主文案（面向普通用户）

- **眉标**：`第三幕 · 真实成果验收` / `ACT III · REVIEW REAL WORK, NOT CHAT GUESSES`
- **标题**：**别在聊天框里猜它做对了没，直接打开成果把关**
- **正文**：
  > 最耗神的从来不是让 AI 写一段汇报，而是对着几百字“我已完成”去猜它到底改了哪里、漏了什么。
  >
  > 在 Xpod 里，任务交付的不是一串转瞬即逝的对话气泡，而是落在你 `Pod` 里的真实文档、截图、清单与改动记录。你可以直接打开原文件查看，在 Xpod 桌面与 LinX 共用的「任务」「AI 连接」「Pod」视图里核对来龙去脉；针对复杂对比、批量审核或结构化整理，还能在受控的专属工作面板（预览 / 规划中）里逐项勾选。
  >
  > 满意就通过，不对劲就打回并留下一句原因，或者顺手改两处——所有的批准与修改动作，都在你信任的界面原生完成。
- **英文要点**：
  > **Stop guessing from chat summaries. Open the real files and review.**
  > Finished work lands as real documents, screenshots, and clear change records inside your Pod—not buried in scrollback. Inspect them directly, or review side by side in focused workspaces (preview), then approve, send back, or tweak a line yourself.
- **三点事实条**：
  - `所见即真相`：先看真实文件与核验记录，再看摘要说明，不靠口头保证过关。
  - `双端同一套视图`：日常在 LinX 里对话与编辑，在 Xpod 桌面里管设备与连接，共用同一份「任务」「AI 连接」「Pod」事实。
  - `受控工作面板（预览）`：按需呈现审阅与对照界面，但审批拍板与密钥管理永远锁在原生外壳里。

#### 画面示意规范（标注：`新版界面预览`）

- 展示左右分栏审阅态：左侧是任务详情与核验清单，右侧直接打开 Pod 内的 Markdown 文稿/对比面板，底部是克制的原生动作条（`通过` / `打回并说明` / `打开原文件`）；
- 画面底部小字标明：`新版界面预览 · 按需生成的专属工作面板为规划中能力`。

---

### 3.5 第四幕｜每一次把关，都在让它学会你的判断（`POD → POA`）

> **核心传达**：日常把关不白费，先沉淀为归你自己的规则与标尺，再自然通向更懂你的个人代理与未来个人模型。

#### 示范主文案（面向普通用户）

- **眉标**：`第四幕 · POD → POA` / `ACT IV · SHAPED BY YOUR JUDGMENT`
- **标题**：**你每一次打回和微调，都在沉淀归你自己的判断**
- **正文**：
  > 你对一封邮件的语气要求、对一份报告的取舍标准、对哪些改动绝不能越界的底线，原本每次纠偏完就随着聊天窗口关闭而消失了。
  >
  > 在 Xpod 里，你的每一次把关、修订和明确放行，都可以经你确认沉淀到自己的 `Pod` 中，形成可查阅、可修订的偏好规则与私人对照标尺（规划中）。
  >
  > 这就是从 `POD` 长出 `POA`（Personal Online Agent）的方式：不是把你交给某个黑盒厂商去猜，而是让你亲手把自己的标准留下来。这些经你确认的规则与标尺（规划中）会先用来约束你当前接入的模型，随后在更换新模型时做对照验证；未来当你在 Foundry 中明确授权训练属于自己的个人模型（`个人模型训练：规划中`）时，你过去积累的判断标准依然归你所有、随时可用同一把标尺验真。
- **英文要点**：
  > **Every review you make shapes judgment that stays yours.**
  > Corrections and edits no longer vanish when a chat ends. Confirmed preferences and personal review benchmarks stay in your Pod (planned)—guiding your active model first, verifying new models next, and building toward authorized personal model training in Foundry later (Personal Model Training: Planned) without ever locking you in.
- **三点事实条**：
  - `规则可见可改`：哪些纠偏进了你的偏好与标尺，来源是谁、何时生效，全部在你的 `Pod` 里透明可查，可随时删改。
  - `绝不暗中训练`：资料已索引不等于模型已训练；只有经你明确授权，材料才会进入未来的训练流程。
  - `效果如实对照`：新规则或新模型必须经得起你的真实历史用例检验；没有改善就保留现用版本，绝不拿虚构分数糊弄你。

#### 画面示意规范（标注：`新版界面预览` / `个人模型训练：规划中`）

- 展示一条三步递进卡片：
  1. `你的一次把关`（打回或顺手改写某段输出）
  2. `沉淀为你的规则与标尺`（标注来源与可编辑开关，`规划中`）
  3. `验证新模型或授权训练个人模型`（明确角标：`个人模型训练：规划中`，展示“对比现用版本 / 保留现用”，**不出现任何量化百分比提升数字**）。

---

### 3.6 开发者专屏（Why Solid + Pi）

> **分区说明**：本屏独立于面向普通用户的四幕叙事（在官网中可作为页面底部独立技术分区或“给开发者看”展开区块），**允许使用精准架构与协议术语**，直接回答技术种子用户最关心的底层问题。

- **标题**：**给开发者：为什么是 Solid + Pi，而不是又一个黑盒 Agent 框架？**
- **副标题**：把状态还给开放协议，把大脑做成无状态可热替换组件。

| 技术选择 | 解决的核心问题 | 为什么能长期演进且不锁死 |
|---|---|---|
| **Solid 协议作为唯一事实层** | WebID 身份 + Pod RDF/文件存储承载全部文档、配置、Task/Run/Approval/Evidence/Report；不另建私有中心调度数据库 | 数据布局开放透明，任何符合 Solid 规范的客户端或自建工具都可直接读写（受权限约束） |
| **Pi 无状态执行核心** | 编排者（SuperAgent）只读规划与验收，执行者（Worker）在受限工作区完成具体操作，会话与记忆不锁死在引擎进程内 | 今天用 Pi + 任意模型，明天出现更好的编排器或执行引擎，直接整块热替换，Pod 里的记忆、规则与 Living Benchmark 原封不动 |
| **CLI 与多设备边缘集群** | 一套 Xpod 运行时同时支持 Cloud、Local 与 Standalone；笔记本、工作站与云节点通过同一套认证与任务认领协议协同（多设备 `waiting_runner` 认领处于演进路线 Phase 2） | 算力跟着你的硬件走：私有代码库留在工作站本地目录，轻量整理交给云端节点，不再把整个环境上传到第三方沙箱 |
| **Gateway + Xpod 密钥统一收口** | 上游 provider 凭据留在 Pod 凭据池，下游 CLI（如 Codex、Claude Code、Pi 等）只消费统一端点与可撤销的 Xpod 密钥；后台 Worker 逐步收敛为短时窄 scope 调用令牌 | 避免在十几个工具里散落高权限明文 Key，凭据吊销与额度冷却集中在统一边界处理 |
| **宿主原生安全护栏** | 审批与凭据动作锁死在宿主原生界面；未来动态工作面板优先采用零任意 JS 的声明式受控 View Schema | 彻底杜绝第三方/AI 生成内容同源越权、伪造审批或窃取会话凭据 |

- **延伸阅读按钮**：`阅读完整技术架构与演进路线（docs/superagent-architecture.md）`（链接见第 7 节）。

---

## 4. 诚实边界与真实状态对照表

本节是官网上线与对外沟通的**硬性诚实契约**：任何页面、演示、宣讲或社媒文案，都不得把右栏的「预览 / 规划中」表述成左栏的「今天已可用」。

### 4.1 今天已可用 vs 预览 / 规划中

| 能力领域 | 今天已可用（可如实介绍与体验） | 预览 / 规划中（必须显式标注状态） |
|---|---|---|
| **Pod 与部署方式** | 在 `Xpod 云端` 或本机 / 自托管设备（`Xpod 边缘`）运行 Xpod，显式创建与管理 `Pod`，查看本机服务状态、日志与网络访问 | Pod 导入、导出、跨设备数据迁移；多条公网隧道同时生效与健康主地址自动切换 |
| **身份与授权** | `WebID` 身份、Account 账号管理（独立于 WebID 会话）、应用访问授权（Consent）与单次访问审批 | 统一的长期授权规则（`以后都允许` / 风险上限 / 分类授权页）；绑定已有外部 Pod 的控制权证明协议 |
| **AI 连接与密钥** | 管理多家上游服务的账号/密钥连接池、额度查看与自动冷却切换；签发下游「Xpod 密钥」并接入常见 AI 工具 | 仅限 AI 范围的细粒度密钥（当前密钥范围为整个 Pod）；按应用分别计量的流量与访问记录；统一“免费额度”目录入口 |
| **检索与模型设置** | 按用途配置默认模型、全文检索与语义检索开关、更换向量模型并重建索引、外发前显式提示 | 语音合成、语音识别、图像生成、视频生成与决策类模型默认项；更细粒度的资料来源跨端交接 |
| **任务、待办与多设备推进** | 底座已具备定时/周期/事件任务、运行记录与单次等待确认机制 | 共用「任务与待办」桌面/LinX 完整交互界面；从失败步骤断点续跑；跨多台设备自动认领与漂移调度（Phase 2） |
| **成果验收与工作面板** | 直接访问 Pod 内的原始文件与资源地址 | 完整的结构化成果回执/验收视图、双端指针无缝跳回、以及按任务生成的声明式专属工作面板（Phase 3） |
| **个人判断沉淀与个人模型** | 由你在日常工作中自行整理资料、知识与规则文件存入 Pod | 从审批打回与微调自动采样私人对照标尺（Phase 4）；在 Foundry 中授权训练、评估与发布个人模型（必须标「个人模型训练：规划中」） |

### 4.2 四条不可越过的承诺红线（及两条延伸底线）

| 红线编号 | 不可越过的事实 | 严禁出现的误导表述 | 允许的诚实表达 |
|---|---|---|---|
| **红线 1** | **本机可访问 ≠ 本地推理** | “装在自己电脑上就是纯本地 AI”“完全离线运行大模型” | “你的 `Pod` 可以跑在自己的设备上；至于模型在云端还是本机运行，完全取决于你在「AI 连接」里配置的模型服务。” |
| **红线 2** | **Pod 保存 ≠ 永不外发** | “数据永不离开你的电脑”“绝对零外发、100% 隐私无忧” | “原始资料默认保存在你的 `Pod` 里；当你启用语义检索或调用外部模型时，相关片段会发送给对应模型服务，页面会提前说明外发范围。” |
| **红线 3** | **索引就绪 ≠ 模型已训练** | “连上 Pod 就能自动学会你的一切”“系统已在后台持续训练你的专属模型” | “检索索引就绪只代表你的资料可被查找引用；个人模型训练为规划中能力，且未来必须经过你明确授权才会使用指定材料。” |
| **红线 4** | **一次同意 ≠ 长期授权** | “授一次权以后全自动替你办”“AI 全权代表你做决定” | “你批准一次操作，默认只对这一次有效；长期放行必须由你主动设定边界，且随时可以撤销。” |
| **延伸 5** | **退出界面 ≠ 后台必然续跑** | “7×24 永不停歇，关掉电脑也一直在干活” | “服务在线状态取决于你实际部署的设备与运行方式；关闭或停止本机 Xpod 只影响这台设备，界面会如实告知当前影响范围。” |
| **延伸 6** | **目标画稿 ≠ 已上线功能，严禁虚构量化数字** | “效率提升 10 倍”“节省 90% 上下文时间”“准确率高达 99%” | 所有目标界面一律标注「新版界面预览」，未接入能力标「规划中」，绝不杜撰未实测的提升百分比。 |

---

## 5. 视觉、用语合规卡与仓内旧文案清理欠账

### 5.1 品牌视觉红线速查卡

依据 [DESIGN.md](../DESIGN.md)、[9/27 实施 Spec §8.1](./superpowers/specs/2026-09-27-xpod-product-experience-spec.md#L308-L337) 与 [10/1 桌面规格 §1](./superpowers/specs/2026-10-01-xpod-desktop-shell-and-applets-design.md#L26-L31)：

| 项目 | 必须遵守 | 严禁出现 |
|---|---|---|
| **主色调** | 浅色画布纸色 `#F7F4ED`、墨紫操作色 `#563E84`、正文 `#2B2621`、辅助文字 `#655D53`；深色画布 `#211D19`、深色操作色 `#B7ABC3`、深色正文 `#F7F4ED` | 旧电紫 `#7C4DFF` / `#6B3FE8`、冷灰底色（如 `zinc-50` 风格）、自建红绿橙状态色盘 |
| **材质与装饰** | 克制、扁平、高可读性（正文对比度 ≥ 4.5:1，控件边界 ≥ 3:1） | 渐变背景、玻璃拟态（`backdrop-blur`）、弥散光晕球、旧纸肌理贴图、装饰性假数据图表 |
| **标识与头像** | 圆角方形 + 留缝折角（`xpod-app` / `xpod-symbol`），旧 Logo 保留归档但不作为新主视觉 | 圆形头像/标识、已废止的金唱片/盾牌意象 |
| **字体与排版** | 系统无衬线字体栈 + 系统等宽字体；正文 14px 起步，最小 12px | 额外加载花哨营销字体、重要说明缩至 10–11px |

### 5.2 面向普通用户主文案：规范词 vs 禁用词速查表

依据 [10/1 桌面规格 §1（S-08）、§8 与 §9.1](./superpowers/specs/2026-10-01-xpod-desktop-shell-and-applets-design.md#L24-L270)，下表适用于官网主叙事区、产品引导页及一切非开发者面向的界面文案：

| 规范用户用语（用） | 禁用实现词 / 旧词（不用） | 备注 |
|---|---|---|
| `Pod` | `storage space`、`存储空间`、`Storage`（指代 Pod 时） | §9.1 已正式停用“存储空间”，统一称 `Pod` |
| `WebID` | `issuer`、`identity URL` | 首次可轻说明为“你的网络身份标识” |
| `Xpod 云端` / `Xpod 边缘` | `cloud node`、`edge daemon` | 表达托管在云端还是运行在自己设备 |
| `设备` / `网络` | `route`、`binding`、`tunnel profile` | 面向普通用户只谈设备与网络可达性 |
| `连接` | `provider`、`provider credential`、`offering` | 指上游模型服务商的账号或密钥连接 |
| `Xpod 密钥` | `API Key`（单独使用易混淆）、`client credential`、`Gateway Key` | 专指发给下游客户端的统一密钥 |
| `模型设置`、`检索与索引`、`授权应用`、`数据管理` | `AI Config`、`Search & Indexing`、`Index Lifecycle`、`用途` | 对应 Pod 内四个清晰管理区块 |
| `入口网关`、`Solid 服务`、`API 服务`、`查询引擎`、`任务调度` | `Gateway`、`CSS`、`API Server`、`QLever`、`Inngest` | 右列英文实现词仅限开发者模式、技术专屏或技术文档 |
| `任务`、`待办`、`在等你`、`定时 / 周期 / 事件` | `Task`、`Run`、`waiting_input`、`cron`、`interval` | 面向用户说“在等你确认”，不说 `waiting_input` |
| `需要你处理`、`动态`、`收件箱` | `notification`、`LDN` | 区分状态（需要你处理）、事件（动态）与他人来信（收件箱） |

### 5.3 仓内旧文案与旧视觉清理欠账清单（本轮暂不修改）

以下文件经一手源码核实，目前仍残留已废止的“AI Secretary / Personal Messages Platform / 7×24 / 电紫 `#7C4DFF` / 存储空间”旧文案或旧视觉，登记为后续页面改版时的必清欠账：

| 文件路径 | 精确行号 | 残留问题核实 | 后续改版处理建议 |
|---|---|---|---|
| [`ui/src/pages/AboutPage.tsx`](../ui/src/pages/AboutPage.tsx) | L14–18、L22–25、L37、L41–46、L82、L88–93 | 仍使用已废止的 `Personal Messages Platform`、`Simplify Life with Your AI Secretary`、`Your AI Secretary Never Stops`（`Runs 24/7`）、`One Place for Your Whole Life`、`One Secretary, Many Agents`（`Full power, full privacy`），且保留弥散光晕（`blur-[150px]` / `blur-[100px]`） | 替换为本文定调的克制产品介绍（Pod + 设备 + 个人代理边界），移除弥散发光背景，统一纸色 `#F7F4ED` / 墨紫 `#563E84` |
| [`static/landing/index.html`](../static/landing/index.html) | L6–7、L11–18、L22、L36、L44–59、L74–94、L107–140、L153 | 全页残留已停用电紫 `#7C4DFF` / `#6B3FE8`、冷灰 `zinc-50`、`backdrop-blur-md` 玻璃拟态与渐变光晕；主文案全套沿用 `Personal Messages Platform`、`Simplify Life with Your AI Secretary`、`runs 24/7`、`expresses wisdom on your behalf`、`One Secretary, A Thousand Agents`；L123–127 及 L139 仍写旧仓库名 `linQ` | 后续统一按本文第 3 节重构落地页（或与主站 `../homepage/` 对齐），替换旧视觉体系、清零违规承诺并将 `linQ` 校正为 `LinX` |
| [`ui/src/auth/xpod-account-copy.ts`](../ui/src/auth/xpod-account-copy.ts) | L77–78、L87–94、L100–102、L111–124、L166、L174–181、L185–189、L236–237、L250–252、L298–299、L313–314 | 广泛残留已按 `2026-10-01` §9.1 停用的「存储空间」/ `Storage`；L188 混用英文 `Cloud`；L251–252 与 L313–314 仍把 `Solid 客户端凭据` 与 `Xpod API Key` 拆开叙述（按 §4.2 与 §11 应统一收敛为「Xpod 密钥」并链往 `AI 连接 › Xpod`） | 在登录与账号文案收口工单中统一替换为 `Pod`、`Xpod 云端` 与「Xpod 密钥」口径 |

---

## 6. Homepage 专项自我拷问（Q12–Q15）与 `POA` 命名拷问（Q16）

### Q12：Homepage 会不会不知不觉滑回已废止的“AI 秘书 7×24 全权替你做主”旧叙事？

- **风险根源**：历史上 [docs/landing-page-copy.md](./landing-page-copy.md) 与仓内 `static/landing/index.html`、`AboutPage.tsx` 长期使用“AI Secretary”“Never Stops 24/7”“Knows your whole life”话术；讲 SuperAgent 时极易顺手写成“替你全天盯盘、什么都自动办好”。
- **本案解法**：
  1. 主语彻底翻转：不是“一个无所不知的秘书替你过日子”，而是**“你的 `Pod` 承接上下文，你定目标、划边界、在真实成果前把关”**；
  2. 把“随时停在「在等你」”“一次同意默认只这一次”“随时撤销”作为第二幕核心卖点，把“克制与可控”变成差异化优势，而不是藏在免责小字里。

### Q13：Homepage 把 SuperAgent 讲得很完整时，会不会越界抢占 LinX 与 Foundry 的地盘？

- **风险根源**：如果不讲日常对话、验收和个人判断成长，Xpod 容易沦为干瘪的“服务器状态控制台”；但讲太满又会违背 [DESIGN.md](../DESIGN.md) 关于“LinX 承接日常工作面、Foundry 承接训练发布治理、Xpod 不复制聊天和训练表单”的边界。
- **本案解法**：
  1. 在第 1.3 节和第 3 节中把定位锚死为**“Xpod 是你所有设备与 `Pod` 背后的个人运行底座，与 LinX 共用「任务」「AI 连接」「Pod」视图，未来经你授权对接 Foundry 个人模型演进”**；
  2. 第三幕强调“打开 Pod 里的真实文件与共用视图”，第四幕明确个人模型训练归属 Foundry 且当前为规划中，三者各守其位、协同成整体故事。

### Q14：Homepage 展示目标体验时，会不会把未落地能力写成“今天就能用”的既成事实？

- **风险根源**：多设备自动派活、长期授权规则、声明式专属工作面板、Pod 跨设备迁移以及个人模型训练都还处于分期演进（Phase 2–4）或规划中；一旦官网混为一谈，种子开发者装完桌面端 5 分钟就会识破并彻底失去信任。
- **本案解法**：
  1. 执行 [9/27 Spec §15–16](./superpowers/specs/2026-09-27-xpod-product-experience-spec.md#L528-L586) 铁律：一切目标态画稿强制标注「新版界面预览」，训练相关内容就近标注「个人模型训练：规划中」；
  2. 第 4 节单列「今天已可用 vs 预览 / 规划中」逐项对账表与 4 条承诺红线，上线评审时逐条过关，宁可少说半句，绝不透支信任。

### Q15：普通用户看不懂技术黑话，而开发者又觉得太空泛，用语红线如何两头兼顾？

- **风险根源**：若整页塞满 `CSS / QLever / Inngest / route / binding / waiting_input`，普通用户一眼劝退，且直接违反 [10/1 规格 §8](./superpowers/specs/2026-10-01-xpod-desktop-shell-and-applets-design.md#L258-L270)；若全页只谈“让生活更简单”，Day 1 种子开发者又看不出它和套壳 Agent 有何本质区别。
- **本案解法**：
  1. **分层分屏**：Hero + 第一至第四幕**严格零实现词**，全部使用规范用户用语讲清价值与边界；
  2. **单列开发者专屏（Why Solid + Pi）**：在同一页面底部独立开辟技术深水区，用精准架构语言直击“数据归 Pod、无状态执行可热替换、多设备 CLI 集群、宿主安全护栏”，并链向技术架构文档；
  3. 用第 5.2 节禁用词对照表作为自动化门禁，防止实现词渗漏回主文案区。

### Q16（`POA` 命名专项拷问）：`POD → POA` 好记又有双关，但它有哪些潜在误读与口径冲突？

- **拷问 1：“Online”会不会被误读为“必须上云 / 承诺 7×24 在线托管”？**
  - **对策**：首次展开 `POA（Personal Online Agent）` 时必须紧跟一句话释义——这里的 Online 与 `POD（Personal Online Datastore）` 同源，指**基于开放网络协议可寻址、可跨设备连通**，可以跑在 `Xpod 云端`，也可以跑在你的本机与边缘设备上，不承诺免费全天云端托管。
- **拷问 2：“Power of Attorney（受托代理）”会不会引来法律代理责任的误解？**
  - **对策**：仅在品牌故事与深度解读中把 *Power of Attorney* 用作**权责边界的文化隐喻**（“委托人定范围、代理人在边界内办事、随时可撤销授权”），**不在官网主标、产品 UI 或法律条款里暗示任何真实法律委托效力**。
- **拷问 3：与既有 R5 文档的 `POD → POM` 口径不一致怎么办？**
  - **对策**：本文顶部与第 1.2 节均显式标注 **`POD → POA` 为本轮新提案**，明确 **`POM` 并未废弃**（而是 POA 未来经授权在 Foundry 演进的底层个人模型能力）。在正式改动主站 `../homepage/` 前，需先发起一次跨仓口径对齐，同步更新 `../homepage/docs/specs/personal-ai-product-story-r5.md` 与品牌词表，杜绝对外出现两套打架的缩写。

---

## 7. 与架构文档及既有规格的索引链接

### 7.1 本仓核心配套文档（相对路径）

- **配套技术架构与 Phase 0–4 演进路线**：[docs/superagent-architecture.md](./superagent-architecture.md)
- **产品设计总入口与边界声明**：[DESIGN.md](../DESIGN.md)
- **桌面外壳、共用 Applet 与用户用语红线（§1 / §8 / §9.1 / §10）**：[docs/superpowers/specs/2026-10-01-xpod-desktop-shell-and-applets-design.md](./superpowers/specs/2026-10-01-xpod-desktop-shell-and-applets-design.md)
- **产品、交互、视觉参数与诚实展示合同（§2 / §8.1 / §13 / §15–16）**：[docs/superpowers/specs/2026-09-27-xpod-product-experience-spec.md](./superpowers/specs/2026-09-27-xpod-product-experience-spec.md)
- **产品与体验纲领（XP-01 至 XP-12）**：[docs/product-design-charter.md](./product-design-charter.md)
- **设计校正记录（旧 AI Secretary 退场依据）**：[docs/design-alignment-2026-09-27.md](./design-alignment-2026-09-27.md)
- **历史落地页文案存档（已替代，仅作追溯）**：[docs/landing-page-copy.md](./landing-page-copy.md)
- **Pod-native Applet 平台与个人模型架构**：[docs/superpowers/specs/2026-08-12-pod-native-applet-platform-architecture.md](./superpowers/specs/2026-08-12-pod-native-applet-platform-architecture.md)
- **登录、Pod 与宿主生命周期规范**：[docs/superpowers/specs/2026-09-19-xpod-login-and-host-design.md](./superpowers/specs/2026-09-19-xpod-login-and-host-design.md)
- **Pod 接口与密钥规范**：[docs/pod-interface-key.md](./pod-interface-key.md)
- **Reconciler 与 Wake 运行时**：[docs/reconciler-wake-runtime.md](./reconciler-wake-runtime.md)
- **任务系统设计**：[docs/task-system-design.md](./task-system-design.md)
- **AI Connections 产品规范**：[docs/ai-connections-product-spec.md](./ai-connections-product-spec.md)
- **仓内待清理旧文案入口（本轮未修改）**：
  - [ui/src/pages/AboutPage.tsx](../ui/src/pages/AboutPage.tsx)
  - [static/landing/index.html](../static/landing/index.html)
  - [ui/src/auth/xpod-account-copy.ts](../ui/src/auth/xpod-account-copy.ts)

### 7.2 相邻主站仓库参考（跨仓路径，位于相邻 `homepage` 检出）

> 以下文档位于相邻 `homepage` 仓库（本工作树未检出，仅列路径供跨仓对齐）：
> - `../homepage/DESIGN.md`（主站品牌设计规范）
> - `../homepage/docs/story-and-style.md`（故事与风格边界）
> - `../homepage/docs/specs/personal-ai-product-story-r5.md`（R5 个人 AI 产品故事——待同步 `POD → POA` 提案）
> - `../homepage/docs/specs/personal-ai-product-experience-r6.md`（R6 跨产品联合体验与交接）
