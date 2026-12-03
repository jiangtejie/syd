# 历史消息检索层（P2）

> 状态：已实现（2026-12）。目标：让助手答得出「上周王姐说的那批货到哪了」「这个客户三个月前投诉过什么」——
> 而不是只能读某个会话最近 30 条。

---

## 1. 为什么需要一层索引

微信库只提供「按会话、按时间翻页」的读取方式（`queries.listMessages`）。模型侧此前只有 `recent_messages`
（某会话最近 N 条）与 `search_issue_history`（已提炼的议题），对消息正文没有任何检索能力。
不建索引的替代方案只有两种，都不可接受：

- 每次提问现扫微信库：几十万条 × 逐库解密，一次问答几十秒；
- 让模型读全量：上下文装不下。

---

## 2. 数据模型（cs.db）

| 表 | 作用 |
| --- | --- |
| `msg_index` | 元数据：wxid / session_id / session_name / sort_seq / create_time / sender / is_send / local_type |
| `msg_fts` | FTS5 正文索引，`rowid = msg_index.id`；`tokenize='trigram'` |
| `msg_index_cursor` | 每会话游标：增量水位（last_sort_seq/last_ts）+ 回填断点（before_sort_seq/time/local）+ backfill_done |

**为什么 trigram**：中文没有空格，默认 unicode61 会把整句当一个 token（实测「孜然粉」查不到）。
trigram 支持任意子串，但要求查询 ≥3 字；2 字以内由 `searchStore` 退化为 LIKE（本地库量级下可接受）。

**为什么正文只存 FTS 表**：同一份文本在 `msg_index` 再存一份会让库体积翻倍；查询用
`msg_fts JOIN msg_index ON id = rowid`，摘要用 `snippet()`。

**可重建**：索引是派生数据。设置里清空缓存/重建索引都安全，不涉及用户资产；表不参与备份。

---

## 3. 索引策略（`services/search/indexer.ts`）

- **范围**：最近 `search.indexDays` 天（默认 30，最大 365），跳过系统消息与无 sort_seq 的行；**媒体消息也会入索引（正文为空）**，因为「待回复」要看每个会话最后一条是谁发的——只索引文本会把「客户发图、我只回图」误判成客户在等。
- **节奏**：每轮 6 个会话、每会话 4 页（每页 200 条），页间 `await sleep(0)` 让出事件循环；
  回填断点落 `msg_index_cursor`，下一轮从断点继续，不重扫。
- **触发**：
  1. 连接账号 / 一键接入时立即触发（`ensureSearchIndex`）；
  2. 微信库变更事件触发，按账号 **60s 节流**（`installSearchHook`）。
- **并发**：同一账号同一时刻只有一轮；触发排队，跑完补一轮。
- **失败**：读取失败只记 WARN，不推进游标（下轮自然重试）。

---

## 4. 检索接口（`db/searchStore.searchMessages`）

- 输入：query（必填）、sessionId、sinceMs/untilMs、limit（1–50）。
- ≥3 字：`msg_fts MATCH "短语"`，按时间倒序；FTS 语法异常自动回落 LIKE。
- <3 字：`msg_index.text LIKE '%q%'`（转义 `%`/`_`）。
- 输出：`{ id, sessionId, sessionName, ts, senderName, isSend, snippet }`。

**工具面**（`chat/skills.ts`，经能力注册表暴露给工作台）：

| 工具 | 作用 |
| --- | --- |
| `search_messages` | 跨会话检索；可按会话（显示名/备注/username）、天数、发送人过滤；返回带时间/会话/发送人的命中行 |
| `search_status` | 索引条数/会话数/待回填数，模型据此判断「要不要等索引建完」 |
| `messages_digest` | 按时间窗（今天/昨天/日期/最近 N 天）把每个会话的**最后若干条**按会话分组返回，`only_unanswered` 只留「最后一条是客户发的」；用于「今天谁找过我」「哪些在等我回」 |

工具输出行会被工作台的证据编号机制加上 `[n]`，回答可直接引用原文。

---

## 5. 单聊纳入分析（`monitor.scope`）

三个分析入口此前全部硬编码 `s.isGroup`，单聊完全不可见。现在：

- `groupScope.inMonitorScope(s)`：默认只群聊；`monitor.scope=all` 时单聊也纳入；
- 排除名单（`issue.groups.exclude`）仍只作用于群；
- 设置 → 偏好与数据 → 问题监控口径里加开关「把单聊也纳入分析」（默认关：单聊噪音与成本都更高）。

---

## 5.1 跨会话摘要（messages_digest）

不是把全部消息丢给模型，而是「先收窄再总结」：

- 时间窗由 `services/search/timeWindow.ts` 纯函数解析（today / yesterday / YYYY-MM-DD / days），
  本地时区边界有自检（昨天到今天 00:00 前 1ms）；
- `digestSessions` 每组只取**最后 N 条**（默认 12），并给出该会话消息数、最后一条是否我方；
- 工具输出主动收口在 ~3800 字符（工作台证据上限 4000），避免尾部被静默截断；
- 索引为空时明确区分「正在回填」与「未连接」，不假装「没有消息」。

## 5.2 待回复视图（对话页左栏）

`cs:search:pending`：每个会话取**最后一条**消息（窗口函数 `ROW_NUMBER()`），只保留客户发的，
按等待时长升序。比「未读数」可靠——微信未读会因点开清零，但「客户说了话、我们没回」不会消失。

- 左栏顶部「待回复 N」切换：只列这些会话，每行带「等 2天3小时」；
- 索引未建完时退化为「有未读且最后一条不是我」的估算，并明确标注；
- 会话不在当前会话列表里（极少见）则跳过，不凭空造条目。

## 6. 边界与未做

- 图片/视频**没有 OCR/理解**：索引里只保留占位后的补充文本（如文件名）或空正文，用于“最后发送方”判定，不参与文本检索。
- 语音只在**已转写**时进索引（腾讯云 ASR，见 README 的语音转写配置）；未转写语音仍保留空正文行，用于判定谁最后发言。
- 不做语义检索（无向量）：关键词命中，召回答不到同义改写；后续可加 embedding 通道。
- 索引不跨账号共享：`wxid` 是分区键。
- 对话页搜索框已接入（≥2 字防抖检索，命中行点击跳到该会话对应时间）；设置 → 偏好与数据里有索引状态与「重建索引」。

## 7. 自检

```bash
npm run test:search
```
临时库上验证：写入/去重、中文 ≥3 字 FTS、2 字 LIKE、会话/时间过滤、引号转义、游标单调、
清空重建（FTS 与元数据同步清）、`indexableText` 的取舍规则（系统消息/语音转写/占位）。
