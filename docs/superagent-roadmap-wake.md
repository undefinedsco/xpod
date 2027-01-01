# superagent 订阅 ROADMAP

晋升后的会话以 Pod 里的 ROADMAP 为准。这份文档说明：ROADMAP 变了，谁会被叫起来，以及怎么叫。

## 做法

Pod 是唯一权威，不为此增加 HTTP 接口：

1. worker 直接从 Pod 读晋升登记（`superAgentBindingResource`），只看本机、仍处于晋升状态的会话。
2. 对登记里的 `roadmapUrl` 订阅 Pod 通知（`PodDocumentChanges`），同时每 60 秒核对一次，通知丢了也不会漏。
3. 有变化时先等 20 秒，把连续的改动合在一起，再和上次看到的内容逐行比较。
4. 改动或新增的行里写了某个会话 id 的前 8 位，就把这几行作为一条消息续到那个会话里。用的是它原来的会话，上下文还在；没在跑的会被启动。

代码：`src/api/runs/SuperAgentUpdates.ts`，由 `AgentWorker` 启动。

## 写 ROADMAP 的约定

特性和 issue 的每一行都写负责人会话 id 的前 8 位。没有写 id 的改动不会叫醒任何人。

## 不叫或晚叫的情况

- 会话两分钟内还在干活时，点到它名字的改动视为它自己写的，不通知它。别人恰好在这时改了它的行也会被略过，它要到下次读 ROADMAP 才知道。
- 同一会话十分钟内最多通知一次，期间的改动攒着一起给。
- 会话正忙时稍后再试。
- 不可续接的会话（例如 Remote Control）不能晋升，也就不在此列。
- 只读取主人自己 Pod 内的 `roadmapUrl`。

worker 在私有目录里记住看到哪里、还欠谁通知，所以重启不会漏。这只是它自己的进度，不是另一份 ROADMAP。
