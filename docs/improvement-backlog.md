# 私域运营 · 改进与优化清单（审核版）

> **2026-12 P1 变更**：值班/数字员工（C3）、飞书 Base 与云文档（C1）、IM 通道（C2）、PostgreSQL 上报（C4）、运营看板（C5）已从代码中删除。
> 本文中涉及这些模块的条目只作历史存档；C4（数字员工 live 是假承诺）**已通过删除解决**。
> 当前清单与执行记录见 [p1-removal-plan.md](p1-removal-plan.md)。
> 来源：2026-09 一轮代码级审计（4 个并行子代理 + 主审抽验），每条结论都有 `file:line` 证据。
> 定位：**这份文件是排期用的唯一入口**，不要在别处再开第二份清单。
> 体例：A = 已落地；B = 1–2 周内可做；C = 需要产品决策；D = 明确别做（附理由）。

---

## 0. 一句话诊断

**这个产品能力密度远超同类，缺陷几乎全部出在「接缝」上：能力建好了但没接上。**

同一形状反复出现 —— 转写、全局唯一键、状态机、风险分级、客户表、审计列、反馈列、AIGC 标识：
东西都在，就是没连上。单独看每条都是小问题，合起来就是
**「客户没有资产、触达发不出去、效果度量不到、AI 值不值得不知道」**。

---

## A. 已落地（本轮）

| #      | 事项                                                                  | 改了什么                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 自检                                      |
| ------ | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **A1** | **语音转写接通最后一公里**                                            | `feedback/msgText.ts`（新，零依赖）：`msgToText` 的 `case 34` 改为读 `parsedContent`；新增 `hasTranscriptText` / `isMachineReadable`。`wxService.enrichMessages` 收口语音装饰（议题读取与值班走的是 `skipEnrich` 批量路径，以前永远读到「[语音]」）。`duty.ts` 读消息后补装饰，「看不懂才转人工」改判                                                                                                                                                                                                                                                                                                                                                                                                                                  | `npm run test:voice-pipeline`             |
| **A2** | **消息表匹配失败要可见**                                              | `wechat/messageTableScan.ts`（新，零依赖）：表名命中判定 + 扫描结论判定。`queries.listMessages` 统计「打开库数/候选表数/合规名表数/命中数」，**一张 `msg_<32hex>` 都没有时返回显式错误**（以前静默返回空数组，全链路「看起来没人说话」）。未读探针的同一判据统一走 helper，避免两处漂移                                                                                                                                                                                                                                                                                                                                                                                                                                                | `npm run test:msg-table`                  |
| **A3** | **风险 B 独立成 `confirm`**                                           | `agent/matcher.ts`：B 不再与 A 共用一个 `action:'reply'`，改为 `confirm`。`duty.ts` 新增分支落 `queued`（需人工接手）。`shared/types` 的预演行 action 增加 `confirm`，值班页预演徽标显示「需确认」。**原自检里那条 `价格优惠 → reply` 的断言正是把坑固化下来的地方，已改正**                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `npm run test:matcher`                    |
| **B8** | **首启向导 + 落地「对话」+ 统一空态**                                 | 新增 `shared/onboarding.ts`（纯判定，含自检）：① **落地页**改为「记住的页 / 首启默认**对话**」——以前固定停在导航第一项 AI 工作台，而对话排第三，客服装完先看到空聊天框；② **首启向导**（`components/onboarding/FirstRunWizard.tsx`）：三步条「找到账号 → 导入密钥 → 开始使用」，只在**确实缺东西**时弹（已有账号又有密钥就闭嘴，哪怕从没点过），允许「稍后再说」（落 `onboarding.done`）；③ **统一未连接空态** `ConnectGuide`（客户页从此是可点引导，不再是一句不可点的纯文本）；④ 页面记忆落 `cs.page`（`gotoSession` 也走 setPage，否则跳会话不落记忆）                                                                                                                                                                              | `npm run test:onboarding`                 |
| **B1** | **客户档案落库**（战略地基）                                          | ① **修掉根因**：`migrations.ts` 的迁移 3 原本会把「预留且为空」的业务表 DROP（customer/session/…）——它**每次新装库都跑一遍**，于是客户表在任何一台新机器上都被建出来又删掉，客户资产永远是零；现只清真正下线的表。② 新增 `customer_profile` + `customer_tag`（表名不叫 customer：reserved.ts 里躺着旧形状 DDL，同名会撞 `IF NOT EXISTS` → 列对不上）。③ 新增 `shared/customerProfile.ts`（纯逻辑，两端一份口径：实时状态标签 + 合并语义）、`db/customerStore.ts`（SQL 层，db 由调用方传入故可自检）与仓储/仓库转发。④ IPC `cs:customers:sync/list/setTag/removeTag/setFields`。⑤ 客户页：会话（实时）叠档案（持久），抽屉新增「客户档案」区（来源/内部备注/人工标签/建档时间）。**硬规矩：会话同步只写微信侧事实，绝不碰用户填的字段** | `npm run test:customer`                   |
| **B6** | **明文数据治理**                                                      | 新增 `securityPolicy.ts`（纯判定，含自检）与 `wechat/injectShots.ts`：① **注入截图纳入保留期**（默认 3 天 / 最多 20 张，启动清一轮 + 每 6h），且**退出即清**（默认开）—— 截图里是完整客户会话画面，不需要密钥就能看，此前无保留期无清理（实测常驻 6 张 4.8MB）；② **图片解密密钥加封**：`img:<wxid>:xorKey/aesKey` 此前**明文落库**（键名带账号、不在固定名单里，认不出来），现在读写两侧统一走 `sealSecret/openSecret`，并在启动时按前缀迁移存量明文；③ 新增 `clearPlainDbCache()` 与开关 `security.clearPlainCacheOnExit`                                                                                                                                                                                                            | `npm run test:security`                   |
| **B4** | **AI 通道超时/重试/并发 + 计量**                                      | 新增 `ai/retryPolicy.ts`（纯判定：可重试状态、错误分类、指数退避+抖动、尊重 Retry-After）与 `ai/limit.ts`（并发闸门）。`provider.ts` 把 `complete`/`streamOnce` 统一收进 `withGate`：**全局并发 4**、非流式 60s 时限、流式 300s 硬上限 + **45s 空闲超时**（这才是「流挂死」的正解，固定总时限会误杀长回答）、429/5xx/网络/超时可重试（**用户取消绝不重试**）。新增 `ai_run` 表 + `aiRunRepo`：每次真实调用落一行（模块/模型/耗时/尝试次数/token/错误码），面板「AI 运行与成本」可见；11 个调用点全部打上模块标签；纳入保留期清理                                                                                                                                                                                                       | `npm run test:ai-retry`                   |
| **B3** | **统一微信库「变化」口径**                                            | 新增 `wechat/dbFileWatch.ts`（纯判定）：监控把 **`-wal` 也算变化**（主库 mtime 常不动），但对外只报**库文件本身**（报 -wal 会让下游按路径判 sessionChanged 的逻辑全部失配）；WAL 变化按 3s 冷却节流，主库变化立即放行。`decrypt.openWxDbFile` 增加**增量刷新**：主库没动、只有 WAL 追加时，把当前日志的帧合进已有明文副本（`quick_check` 通过才采用），不再整库重解；判据保守，任一不成立即回落原路径                                                                                                                                                                                                                                                                                                                                  | `npm run test:wx-watch`                   |
| **B5** | **Base 同步键换全局 uid**（本轮提前做）                               | 新增 `issueUid(wxid, key)`（`baseMapping.ts`）与 Base 列 `议题UID`；`议题ID`（本地行号）保留只作展示。`lark_sync_map` 增 `remote_uid`，推送/拉取/认领三处一律**先按 uid 对齐**，认不出才退回行号；老映射命中后自动补写 uid。表里没有 `议题UID` 列时自动退化为原行为（不报错、不拒收记录）                                                                                                                                                                                                                                                                                                                                                                                                                                              | `npm run test:lark-uid`                   |
| **A4** | **崩溃兜底 + 任务终态对账**                                           | `services/crashGuard.ts`（新）：`uncaughtException`/`unhandledRejection` 落 `logs/crash-<ts>.log` + 标记文件 + error 日志，**故意不退出进程**（常驻后台还跑着调度）。`db/reconcile.ts`（新）：启动时把「早于本次进程启动」的非终态任务改判 `interrupted`（im_audit / report_run）。`main/index.ts`：尽早注册兜底 + 启动对账 + 读走崩溃标记并记 error                                                                                                                                                                                                                                                                                                                                                               | `npm run test:reconcile`                  |
| **B9** | **长会话上下文压缩收敛**（2026-11 落地） | 根因是**同一套算法复制了两份**：`workbench/engine.ts` 与 `chat/service.ts` 各写了一遍「单条 6000 截断 + 总量预算 + 40 条上限 + 保留最近一半 + 旧段摘要（每行 400 字 / 输入 24k / 输出 1400 字）」，复制后只有一边改了常量 → 工作台预算 24k **小于**触发阈值 36k，24k~36k 静默丢上下文；助手侧 48k 大于阈值反而没这个 bug。压缩可见性的修复也只落了工作台一份。现收敛为 `ai/contextWindow.ts`（纯函数）：① **阈值由预算派生（×0.75）**，结构上不可能再配反，助手侧 48k→36k 行为不变；② 超行数上限同样触发压缩，不再按条数静默丢行；③ 裁剪回传 `dropped`，两个引擎都落 `compact` 行 + 推事件；④ **摘要落库带水位**（`chat_session.summary` + `summary_upto_id`），每行最多摘要一次（自检实测 40 轮从近 40 次降到 7 次），**摘要失败不推进水位**否则旧段永久丢失；⑤ `clearChatMessages` 连摘要与水位一起清 | `npm run test:ai-context` + `test:chat-summary` |
| **A5** | **工程配置收口**（2026-11） | ① `electron-builder.yml` 的 `files` 补 `!docs/** !scripts/** !ARCHITECTURE.md` —— 此前内部审计资料整个进了 `app.asar`（实测 docs 21 文件 + scripts 46 文件 + ARCHITECTURE 67KB），而运行时只读 `resourcesPath/ps\|bin`；② 删 stale `package-lock.json`（含 09-13 就已移除的 tailwind 56 处，实际安装器是 pnpm 11.7.0），README 安装口径改 pnpm，`packageManager`/`engines` 钉死；③ `esbuild` 显式进 devDependencies（22 个自检脚本 import 它却零声明，靠 electron-vite 传递依赖活着）；④ `.prettierignore` 补 `out-preview`/`scripts/_tmp`/`resources/bin`（6f7d4c1 只修了 eslint，`npm run format` 仍会重写 200 个产物文件）；⑤ Node 下限抬到 `>=22.12.0`（16 处 `--experimental-strip-types` 需 ≥22.6，Node 20 下 `test:all` 必红） | `prettier.getFileInfo` 实测 + 排除模式匹配验证 |
| **A6** | **死代码清理**（2026-11） | 按 TS AST 精确删除 **28 个零引用导出**（判据：全仓含本文件、含 scripts 自检在内零引用；「仅本文件内使用的多余 export」不在此列）。含 `chat/service.ts` 照工作台形状写的死副本 `stopChatById/retryChat/clearChat`（IM 侧实际用 `stopChat(wxid,chatId)`）、死转发壳 `decrypt.wechatSourceSignature`（内部 `sourceSignature` 仍在用，**保护没断**）、无人使用的 `paths.getTmpDir/getExportDir`。级联清掉 7 个无用 import 与 1 个变死的本地函数；`db/repos/_json.ts` 清空后整文件删除。渲染端删零 import 的 `ui/Modal.tsx`+`ui/Feedback.tsx`、`lib/useCountUp.ts`+`lib/useEscape.ts`、`lib/ui.formatMessageTime`，以及只被它们使用的 CSS 块 —— **`ui-empty*`/`ui-spin`/`ui-err` 保留**（页面手写 markup 直接复用这些类名，`ui-empty` 有 60 处引用）。**经用户确认**：`setReplyStatus`/`feedbackValueOf`/`findSyncRefByRemoteUid`/`runBaseSyncNow`/`runBasePullNow` 这 5 个「待排期能力挂钩」一并删除，将来接功能时按需重写 | `typecheck` + `lint` + `test:all` 全绿 |
| **A7** | **渲染端口径收敛**（2026-11） | ① 状态徽标：`GroupIssuesPanel` 内联重写的那套文案改走 `lib/monitorChips.statusChip`（全仓唯一口径），并补齐 `.gip-st.is-follow/is-overdue/is-auto` 三条缺失样式 —— 此前「跟进超时」和「跟进中」落到同一个底色，超时看不出来；删零引用的 `MONITOR_STATUS_LABEL`。② 时间精度：`WorkbenchChatPage` 自写的 `HH:MM` 改用 `lib/ui.formatSessionTime`（秒级），补齐 `time-format-convention` 的漏项。③ 时长文案：`fmtAuditDur` 委托 `lib/toolTimeline.fmtDuration(ms, subSecond=false)`，统一 `1m03s` 补零口径（此前审计侧输出 `1m3s`）；顺带修掉**先拆后取整**导致的 `1m60s`/`60s` 显示错误 | `npm run test:timeline`（新增 9 条断言） |


**为什么先做这四条**：A1 与 A2 分别对应「已付费的能力被丢弃」和「最难排查的事故」，
各只值几十行；A3 是**会漏钱**的设计缺口；A4 是「出事时手上什么都没有」。
四条都不依赖任何外部供应商或产品决策。

---

## B. 1–2 周（成本 M，收益高）

> B 组已全部落地（B1–B9 + 提前做的 B5，B9 于 2026-11 落地见 A 表）；下表只剩刻意未做的跟进项。

| #       | 事项                                           | 关键证据                                                                                                                                                                                                                                                                                                                      | 修好哪条接缝 |
| ------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| **B3b** | **`openWxDbFile` 句柄缓存**（本轮刻意未做）    | 现状：每次读库都 `openWxDbFile` + 用完 `db.close()`，翻 10 页消息就是 10×分片 次开关库（`wechat/queries.ts` 现有 10 处 `.close()`、全仓 15 个 `openWxDbFile` 调用点）。**没做增量句柄缓存是因为所有权契约**：调用方（`queries.ts` 各处）现在负责关库，改成缓存就得同时改掉全部调用点的 close，风险大于本轮收益。等 B3 的增量刷新稳定运行后再单独排期，届时要一起改调用点                                     | —            |

---

## C. 需要产品决策（不是排期问题）

1. **出站通道**：发送是 UI 自动化（`wechat/injector.ts:9-12`），锁屏直接失败（`ARCHITECTURE.md:375`）、
   队列 20、日限 200、全局串行。**任何「群发/召回/朋友圈 SOP」在此架构下无法规模化。**
   三选一：① 只做「生成 + 复制/深链，人工发」；② 把已在用的官方 iLink 通道
   （`im/wechatClawService.ts:18-25`，目前只承载 AI 会话）接进客户/议题闭环；③ 接受不做主动触达。
2. **单聊**：三条引擎全部 `s.isGroup`（`feedback/passes/extract.ts:102`、`agent/duty.ts:117`、`feedback/analyzer.ts:627`）。
   私域成交主战场在闭环外 —— 要不要做「单聊轻闭环」？
4. ~~**数字员工 live**~~：**已通过删除解决（P1-C3）**，无需再决策；原文：`feedback/passes/reply.ts:32-33` 显示 live 只改轮询间隔；
   `services/agent/` 全目录发送与通知调用**均为 0**；决策状态无人改（`setReplyStatus` 挂钩已随 A6 删除）。
   要么接发送通道，要么把「正式模式」文案改掉 —— **不能让 UI 承诺一个不存在的能力**。
5. **坐席/绩效**：`team_member` 只有 `(account_wxid, username, label)`，全仓无 user/role/seat 表。

---

## D. 明确别做（已有依据，不要被重新提上来）

| 项                                                | 理由（来自仓库自身审计）                                                                                                                                 |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 给 `listChatMessages` / `listIssues` 加全局 LIMIT | `docs/performance-audit.md:384`：调用方一半在引擎里做上下文压缩，加 LIMIT 等于**悄悄改掉模型看到的上下文**；listIssues 加 LIMIT 会让监控页**静默少显示** |
| 按行数拆文件                                      | `docs/ui-architecture-audit.md:262`：已正式取消 ——「行数不是指标，接缝才是」                                                                             |
| 为 `set-state-in-effect` 专门开一轮               | `docs/ui-architecture-audit.md:333`：收益不明确就不动                                                                                                    |
| 现在就做多账号 / Web 端 / 复杂 RBAC               | 架构是单机单账号（注入需要前台独占）；**先修接缝**，别在断裂的地基上加层                                                                                 |

---

## E. 接缝清单（把散落各处的同类项收敛到一处）

| 缝            | 断点                                                                                                                                                                     | 对应项                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| 内容 → 分析   | 语音转写被 `return '[语音]'` 丢弃；图片只登记 md5                                                                                                                        | **A1 已修**；图片待做                                                                                                      |
| 落盘 → 治理   | 注入截图无保留期；`img:*` 密钥明文落库                                                                                                                                   | **B6 已修**（截图默认退出即清；密钥加封 + 存量迁移）                                                                       |
| 库 → 新鲜度   | 新鲜度算 WAL、监控不算 WAL                                                                                                                                               | **B3 已修**（句柄缓存未做，见下）                                                                                          |
| 客户 → 主数据 | `customer` 被迁移删除；Base 用本机行号当 ID                                                                                                                              | **B1 已修**（档案落库 + 迁移不再删表）+ **B5 已修**                                                                        |
| 决策 → 审计   | AI 采纳记 manual；`send_log` 无 `agent_reply_id`；决策状态无人改（`setReplyStatus` 原为零调用挂钩，**A6 已按用户决定删除**，接功能时重写）                                                                                                | A3 局部；B4                                                                                                                |
| 决策 → 播报   | `queued`（高风险/看不懂）没有消费者、也没有通知                                                                                                                          | 待排期（低成本）                                                                                                           |
| 反馈 → 聚合   | `wb_feedback` 写得进读不出（`feedbackValueOf` 原为零调用挂钩，**A6 已按用户决定删除**）；`replyStats` 忽略 `feedback`                                                                                                               | 待排期                                                                                                                     |
| 能力 → 计量   | token 只进单条消息 meta，全仓无聚合                                                                                                                                      | **B4 已修**（`ai_run` + 面板）                                                                                             |
| 任务 → 终态   | `running` 行被清理逻辑排除，无启动对账                                                                                                                                   | **A4 已修**                                                                                                                |
| 证据 → 多机   | **证据表仍用「证据ID = 本地 msgId」**，且孤儿清理按「不在本机集合里就删」。多台桌面端共用一张证据表时，**A 机会把 B 机写的证据行当孤儿删掉**（破坏性，比议题串号更严重） | ⚠️ 待做：证据行同样加 uid（`证据UID = hash(wxid,msgId)`）+ 孤儿清理按「本机 uid 空间」收窄，或检测到多机写入时直接禁用清理 |

---

## F. 保护清单（已做好，别动）

- **解密层**：密钥先行校验、流式分批写盘、WAL 校验合并 + quick_check 回退、原子 rename 落盘。
- **媒体协议白名单**：`media/mediaProtocol.ts:50-65` + `main/index.ts:169-186`，路径穿越处理干净。
- **发送安全**：熔断持久化、队列上限、逐次审批闸门、`injector` 的 phase 标记
  （「状态未知绝不自动重试」）—— 工程含量最高的一块。
- **写路径事务**：`issueRepo` 证据重建包事务、`analyzer.applyExtracted` 整批事务。
- **渲染端**：EChart 按需注册、页面 lazy、workbenchChat 不可变更新、MessagePanel 行 memo、
  消息窗口化 + rAF 合并 + 迟到帧丢弃。

---

## G. 三条主线

1. **客户资产** —— `customer` 落库是私域运营的地基，也是客户来源归因的唯一落点。
2. **出站通道** —— 注入路径决定了产品只能做「识别 + 建议」，做不了「主动触达」。先决策。
3. **度量** —— AI 采纳率、token 成本、内容回流，三个数字决定「值不值得继续投」。

---

## 附录 · 方法与素材

- 审计方法：读实现而非 README；每条带 `file:line`；未验证的推断显式标注。
- 私域闭环完整评审稿（317 行）原为 `scripts/_tmp/review-private-domain-loop.md`，**已不在仓库与工作区中**
  （当时未纳入版本管理，无法找回）。留这一行是为了别再去找它。
