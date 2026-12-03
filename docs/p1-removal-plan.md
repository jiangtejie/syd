# P1 删除计划（可执行清单）

> 目标：把「客服团队中台」的外围清掉，只留「读微信 / 看对话 / 要回复建议 / 问一句」。
> 范围：值班、飞书 Base/云文档/机器人、IM 通道、PostgreSQL 上报、运营看板。**不含**发送改造、监控瘦身、客户/导出合并、索引层（见 §9）。
> 口径（2026-12 完成）：**65 个源文件删除 / 源码净减 21,330 行（-31.6%）**、**55 条 `cs:*` 通道**、**14 张表停止读写**、**2 个运行时依赖**、**5 个自检脚本**；`typecheck / lint / test:all / build` 全绿。
> 文中的“文件 / 行数”是各步骤**计划时**的口径，实际执行记录见每节的 `E. 执行记录`。

---

## 0. 前置

1. 从 `master` 开分支 `refactor/p1-trim`；打 tag `pre-p1`。
2. 基线指标（删之前先记录，删完对比）：
   ```
   npm run typecheck && npm run lint && npm run test:all
   npm run build          # 记录 out/ 体积
   ```
   另外记录：`dist` 安装包体积、冷启动到可交互耗时、`cs.db` 行数（`select count(*) from issue_feedback` 等）。
3. **每完成一个提交都要全绿再进下一个**；不要一次删完再编译。

### 悬空引用自检（删文件前先跑一遍，确认修改点没漏）

```js
// node scripts/_tmp/check-orphans.mjs  （_tmp 已在 .gitignore）
// 用途：给定「本提交要删的文件集合」，列出仍 import 它们的存活文件 —— 那就是本提交必须改的地方
```
实现见附录 A。它只会漏「动态字符串引用」，不会漏静态 import；本仓库没有动态 import 被删模块的情况。

---

## 1. 为什么是这个顺序（依赖决定，不是重要性决定）

当前依赖是**「飞书 → IM / 上报」「上报 → 飞书」互相咬着**的：

```
lark/notify.ts   → im/mention.ts            ← 保留通知就保留了这条边
lark/im.ts       → im/mdToPlain.ts
lark/tools.ts    → im/mention.ts
lark/mediaUpload → report/mediaArchive.ts
baseSync.ts      → agentReplyRepo / replyScriptRepo   ← 值班的表
lark/client.ts   → imRepo（复用 IM 里保存的飞书应用凭证）
```

所以**先剪飞书**（它同时压着 IM 与上报），再删 IM，最后删值班/上报：

| 提交 | 内容 | 解锁了什么 |
| --- | --- | --- |
| C1 | 飞书瘦身（留通知薄片） | `lark → report`、`lark → im` 的边全部断开 |
| C2 | IM + 第二套 Agent 运行时 | 挂载层、channel files、`qrcode` |
| C3 | 值班 / 数字员工 | 3 个 repo、4 张表、16 IPC |
| C4 | PostgreSQL 上报 | `pg`、`mediaArchive` |
| C5 | 运营看板 | 一个页签 |
| C6 | 收尾（依赖/脚本/文档/指标） | — |

> 如果你更想「一刀切」，C1–C5 可以合成一个分支合并提交；但**逐个提交能保证任何一步都能单独回滚**，而且每一步的 `typecheck` 会告訴你漏改了哪里。

---

## C1 · 飞书瘦身：删 Base 双向同步 + 云文档工具 + 机器人，保留「手机上收提醒」

**决策**：保留 `client / im / notify / issueDigest / personMap / contact / baseMapping`（7 文件 ≈1.5k 行），它支撑「新问题告警 + 每日日报 + 立即发一条」——这是飞书里唯一有日常价值的部分。
（`url.ts`、`errorClass.ts` 只被将删的 `api.ts / baseCore.ts` 引用，C1 后即成死代码，一并删。）
**代价**：`@larksuiteoapi/node-sdk` 暂时保留（P2 可换成 webhook 再摘）。

### A. 删除（18 文件 / ≈5.2k 行）

```
main/services/lark/api.ts            466
main/services/lark/baseCore.ts       666
main/services/lark/baseEvidence.ts   506
main/services/lark/baseSync.ts       841
main/services/lark/baseSyncScheduler.ts 76
main/services/lark/baseSystem.ts     336
main/services/lark/evidenceMedia.ts  158
main/services/lark/fieldPages.ts      66
main/services/lark/fields.ts          49
main/services/lark/mediaUpload.ts    146
main/services/lark/recordFields.ts    59
main/services/lark/tools.ts          167
main/ipc/larkHandlers.ts             252
renderer/src/components/settings/LarkBaseSyncSection.tsx  954
main/db/repos/larkSyncRepo.ts        159
main/db/repos/larkMediaRepo.ts        ~70
main/services/lark/url.ts             70   ← 只被 api.ts 用
main/services/lark/errorClass.ts      18   ← 只被 baseCore.ts 转出
```

### B. 修改（按编译错误清）

| 文件 | 位置 | 动作 |
| --- | --- | --- |
| `main/index.ts` | :38 import、:502 调用；:60 import、:442 注册 | 删 `stopBaseSyncScheduler` 与 `registerLarkHandlers` |
| `main/ipc/cryptoHandlers.ts` | :5、:58 | 删 `startBaseSyncScheduler` 调用（**最容易漏的一处**：密钥接入成功后会启动 Base 同步） |
| `main/ipc/wechatHandlers.ts` | :5、:15、:51 | 同上（连接账号、切账号各一处） |
| `main/services/ai/cap/registry.ts` | :4 `:157` `:239` | 删 `findLarkTool` / `LARK_CAPS` / resolve 链里的 `findLarkTool` |
| `main/services/ai/cap/catalog.ts` | `LARK_CAPS` 块、`GROUP_TEXT.cloud` | 删云文档 6 个能力元数据 |
| `main/services/ai/workbench/tools.ts` | :45 `order` 数组 | 去掉 `'cloud'` |
| `shared/types.ts` | 第 886–1046 行 | 删 `LarkBaseStatus` 等 9 个类型（实测无 `lark_*` 中文名条目，`TOOL_CN_NAMES` 不用改） |
| `renderer/src/pages/SettingsPage.tsx` | :17、:205–237、:413–434、:488–497、:873–1005 | 删 `LarkBaseSyncSection`、`cs.lark.status` 状态与 `testLark`、`larkReload`；把「飞书云文档」卡改写成**只留 App ID / Secret 的「飞书应用凭证」卡**（告警/日报仍需要它） |
| `renderer/src/pages/MonitorPage.tsx` | :32、:82–91、:581–702、:711–730、:795–823、:879–924 | 删「同步到飞书」徽标/按钮/一键配置面板与 `cs.lark.*` 调用（**计划时漏了，编译期没报、是 `cs.lark` 类型消失后才暴露**） |

### C. 契约 / 数据 / 测试

- `shared/api.ts` `lark` 段（848–943）；`preload/index.ts` `lark` 块（842–948）。
- `shared/types.ts`：`LarkBaseStatus / LarkBaseVerify / LarkEvidence* / LarkSystemUpgrade / LarkPersonConfig / LarkSyncOut / LarkPullResult`（**保留** `LarkDigestConfig` 与 notify 相关类型）。
- 表：`lark_sync_map`、`lark_media_map`、`lark_evidence_attach` —— **停写不 DROP**（`schema/base.ts` 的 DDL 保留，加一行「P1 起停用」注释）。
- 配置键：`lark.baseToken / baseTableIssues / baseLink / baseName / baseTableIssuesName / canWriteBack / baseTableReplies / primaryField / fieldMap / fieldConflicts / sync.history / baseTableEvidence / evidence.linkField / evidence.enabled / sync.evidenceAt / sync.lastEvidence / evidence.media / sync.enabled`（18 个）——**保留 `lark.appId / appSecret / defaultUrl`**。
- 脚本：`scripts/lark-sync-selftest.mjs`、`scripts/lark-uid-selftest.mjs`；`package.json` 删 `test:lark`、`test:lark-uid`、`test:all` 对应项；`scripts/tool-registry-selftest.mjs` 断言要改（能力数 35→29）。
- 文档：删 `docs/feishu-base-system-upgrade.md`、`docs/issue-evidence-base-sync-design.md`、`docs/issue-monitor-base-sync-design.md`、`docs/feishu-cloud-doc-design.md`。

### D. 验收
```
npm run typecheck && npm run lint && npm run test:registry && npm run test:all
```
手测：设置 → AI 助手 里不再有「议题同步到多维表格」；「飞书通知 → 立即发一条」仍能发出。

### E. 执行记录（2026-12）
- 实际：**37 个文件变更 / -7,373 行 / +50 行**；`typecheck`、`lint`、`test:registry`（能力 35→29、分组 5→4）、`test:all` 全绿。
- 与计划的两处偏差已回写本表：① `MonitorPage` 也调用 `cs.lark.*`（计划漏列，类型消失后才暴露）；② `SettingsPage` 不能整卡删——飞书通知要靠这份应用凭证，改为只留 App ID / Secret。
- `@larksuiteoapi/node-sdk` 仍被 `lark/client.ts` 使用，本提交不动依赖；`lark.defaultUrl` 仍被 `client.ts` 读取（现已无 UI 入口，留到 C6 清）。

---

## C2 · IM 通道 + 第二套 Agent 运行时

### A0. 先搬家（2 个文件，避免 notify 与 im.ts 断链）

```
git mv src/main/services/im/mention.ts    src/main/services/lark/mention.ts     # 27 行
git mv src/main/services/im/mdToPlain.ts  src/main/services/lark/mdToPlain.ts   # 100 行
```
改 `lark/notify.ts`（`../im/mention` → `./mention`）、`lark/im.ts`（`../im/mdToPlain` → `./mdToPlain`）。

### A. 删除（23 文件 / ≈6.2k 行；含第二套运行时）

```
main/services/im/{cards,channelFiles,feishuCommands,feishuService,sessionBridge,wechatClawService}.ts   2,247
main/ipc/imHandlers.ts                    176
main/ipc/channelFileHandlers.ts            82
main/services/ai/chat/service.ts        1,073   ← 第二套 Agent 循环
main/services/ai/cap/mounts.ts            193
main/services/ai/cap/tiers.ts             ~120
main/services/ai/cap/meta.ts              ~130
main/db/repos/{imRepo,imFileRepo,imAuditRepo}.ts  ~460
renderer/src/pages/ImPage.tsx             722
renderer/src/components/workbench/ChannelFileTray.tsx 414
renderer/src/components/settings/FeishuAuditPanel.tsx  ~90
renderer/src/components/settings/FeishuTaskPanel.tsx      73   ← 只被 ImPage 用
renderer/src/components/settings/auditView.tsx            21   ← 上面两个面板的唯一用户
renderer/src/components/settings/useAuditPolling.ts       68   ← 同上
```

> 后三个是**二阶孤儿**：删掉 ImPage 之后没人再引用它们。这类文件只能靠「删完再扫一遍」发现，见附录 A 的 `--orphans` 模式。

### B. 修改

| 文件 | 位置 | 动作 |
| --- | --- | --- |
| `main/index.ts` | :55、:59、:66、:437、:441、:454、:503 | 删 `registerImHandlers / registerChannelFileHandlers`、`startFileHousekeeping/stopFileHousekeeping`、`stopAllIm` |
| `main/index.ts` | :392–394 | 对账结果只剩 `report_run`，日志里的 `im_audit` 计数删掉 |
| `main/db/reconcile.ts` | :18、:30–35 | 删 `im_audit` 那条 UPDATE（`report_run` 留到 C4；文件此时只剩一半） |
| `main/ipc/feishuNotifyHandlers.ts` | :17、:170 | 删 `cs:feishu:audit:list`（审计面板随 IM 一起走） |
| `main/ipc/workbenchHandlers.ts` | :42–43、:315–316、:384–385 | 删 `dropSession / dropSessionCapTier` 两个 import 与 4 处调用（挂载层最后残留） |
| `main/services/ai/cap/software.ts` | :6、:48–55、:145、:175–181、:272–297 | 删 `im_channels_status` 工具、`imAccountsStatus` 与 `imRepo` 依赖；`software_status` 里的「IM 渠道」段同步删。**`export_preview` / `bi_stats` 保留**（宿主模块 P1 不删，留给 P2 的导出降级一起处理） |
| `main/services/lark/client.ts` | :3、:86–95 | 删「复用 IM 渠道里保存的飞书应用」兜底，只读 `lark.appId/appSecret` |
| `renderer/src/pages/SettingsPage.tsx` | :25、:596、:615–619 | 删 `ImSection`、`'im'` tab 与其面板 |
| `renderer/src/pages/WorkbenchChatPage.tsx` | :15、:1091 | 删 `ChannelFileTray` |

### C. 契约 / 数据 / 测试

- `shared/api.ts`：`files`（295–339）、`im`（596–627）；`preload/index.ts`：`files`（227–261）、`im`（500–536）。
- `shared/types.ts`：`ImChannelKind / ImChannelReceiveMode / ImChannelAccount / ImChannelAccountInput / ImAuditEntry`。**`AiChatEvent` 保留**——它不是 IM 专属，`wb.onEvent` 在用。
- 表：`im_channel_account`、`im_chat_map`、`im_file_record`、`im_audit` —— 停写不 DROP。
- 依赖：`qrcode`（仅 ClawBot 扫码登录用）从 `package.json` 移除。
- 脚本：`test:reconcile` 的 `im_audit` 断言改掉；`tool-registry-selftest` 再减 1 项。
- 文档：`docs/feishu-command-automation-assessment.md`、`docs/feishu-send-message-assessment.md`（机器人相关）可删。

### D. 验收
`npm run typecheck && npm run lint && npm run test:reconcile && npm run test:registry && npm run test:all`
手测：设置里没有「IM 渠道」；工作台底部没有渠道文件托盘；AI 页正常多轮工具调用（确认删的是 IM 那套，不是工作台引擎）。

### E. 执行记录（2026-12）
- 实际：**45 个文件变更 / +65 / -6,822 行**（22 删除、2 迁移、其余为契约与接线清理）；能力 29→28；`qrcode` 依赖移除（`pnpm-lock.yaml` 留到 C6 与 `pg` 一起更新）。
- 偏差：① `cap/software.ts` 的 `software_status` 摘要里还有一段 IM 渠道读数（计划只列了工具本身）；② `FeishuNotifySection` 的凭证来源文案引用了 IM 复用，需改成「设置页凭证」；③ `db/reconcile.ts` 与 `scripts/task-reconcile-selftest.mjs` 的 `im_audit` 分支/断言必须同步删，否则 `test:all` 红。
- 保留：`export_preview`、`bi_stats` 两个软件能力（宿主未删）；`lark/client.ts` 的 `LarkApi` 接口里仍有 bitable/docx 类型声明，属死类型，留到 C6 一起清。

---

## C3 · 值班 / 数字员工

### A. 删除（12 文件 / ≈3.8k 行）

```
main/services/agent/{duty,intent,intentLexicon,matcher,starters}.ts   1,165
main/ipc/dutyHandlers.ts                  317
main/services/feedback/passes/reply.ts    ~65
main/db/repos/{replyScriptRepo,agentReplyRepo,agentGroupRepo}.ts  ~560
renderer/src/pages/DutyPage.tsx           796
renderer/src/pages/duty.css               518
```

### B. 修改

| 文件 | 位置 | 动作 |
| --- | --- | --- |
| `main/index.ts` | :52 import、:434 调用 | 删 `registerDutyHandlers` |
| `main/services/feedback/scheduler.ts` | :10、:19、:56、:69、:80 | 删 `runReplyPass / resetReplyState`——**值班是挂在议题调度器上的第四条通道**，漏了会留下幽灵定时器 |
| `main/services/feedback/digest.ts` | :4、:128–155 | 删「数字员工」统计段与 `replyStats` |
| `main/services/feedback/digestText.ts` | `DigestData.agent` 与其渲染行 | 删字段与文案（日报变短，测试夹具同步改） |
| `renderer/src/pages/CustomersPage.tsx` | :320–388、:451–468、:492–501、:586–694、:697/704、:712、:723–734、:771–790 | 删顶部「数字员工」条、批量勾选、每行开关与「自动回复」筛选（**错位设计**：值班的开关不该在客户页）；`groupCount` 保留给 HUD |
| `renderer/src/pages/customers.css` | 数字员工条 150–233、`.cu-row` 网格、`.cu-row.is-picked`、`.cu-cell-pick`、`.cu-cell-agent/.cu-agent-toggle` | 表格从 8 列降到 6 列（去掉勾选列与数字员工列） |
| `renderer/src/components/TitleBar.tsx` | :15 | 页面标题映射去 `duty` |
| `renderer/src/components/settings/AiRunPanel.tsx` | :32–33 | 模块标签去 `duty` / `intent` |
| `main/services/lark/baseMapping.ts` | :188–194、:289–350 | 删「数字员工回复 → Base」整段 + `INTENT_SOURCE_TEXT`（C1 后已是死代码） |
| 日报配置 `includeAgent` | `digest.ts`、`digestText.ts`、`shared/types.ts`、`shared/api.ts`、`preload`、`feishuNotifyHandlers`、`FeishuNotifySection` | 「日报附数字员工统计」开关与类型一并删（否则留一个永远无效的复选框） |
| `renderer/src/App.tsx` | :40、:83–95、:114–122 | 删 `duty` 导航项与图标 |
| `renderer/src/stores/workbench.ts` | :26 | `WorkbenchPage` 去 `'duty'` |
| `shared/onboarding.ts` | :17 | 页面键列表去 `'duty'` |
| `renderer/src/pages/SettingsPage.tsx` | — | 若有值班配置项（当前无独立 tab，仅在客户页）则一并清 |

### C. 契约 / 数据 / 测试

- `shared/api.ts` `duty`（680–756）；`preload/index.ts` `duty`（707–727）。
- `shared/types.ts`：`DutyScript / DutyScriptInput / DutyRiskLevel / DutyGroupSwitch / DutyReply / DutyStatus / DutyStats / DutyPreview* / DutyScriptPattern`。
- 表：`reply_script`、`agent_reply`、`group_autoreply`、`agent_duty_state` —— 停写不 DROP。
- 配置键：`agent.reply.defaultEnabled`、`agent.reply.defaultMode`、`agent.shadowLlm`（`duty.ts` 里的 `CFG_SHADOW_LLM` 字符串不在上面的统计里，删文件即消失）。
- 脚本：删 `scripts/reply-matcher-selftest.mjs`、`scripts/intent-selftest.mjs`；`package.json` 删 `test:matcher` 与 `test:all` 里的对应项，**`test:monitor` 改为只跑 `monitor-selection-selftest`**；`scripts/digest-selftest.mjs` 的 `agent:` 夹具与两条断言删掉（4 处）。
- 文档：`docs/agent-intent-design.md`、`docs/agent-design-assessment.md` 的对应章节标注失效。

### D. 验收
`npm run typecheck && npm run lint && npm run test:digest && npm run test:monitor && npm run test:onboarding`
手测：客户页不再有「数字员工」条；日报里不再出现 🤖 行；监控页照常。

### E. 执行记录（2026-12）
- 实际：**34 个文件变更 / +31 / -4,785 行**（13 删除 + 1 文档删除）；`test:all` 全绿。
- 偏差：① `CustomersPage` 的批量勾选、筛选胶囊、表格两列都与值班绑定，删的是**整块 UI**（表格 8 列→6 列，`customers.css` 同步改）；② 日报的「附数字员工统计」开关必须端到端删（含 `shared/types` / `api` / `preload` / `feishuNotifyHandlers` / 设置 UI），否则留一个永远无效的复选框；③ `lark/baseMapping.ts` 里「数字员工回复 → Base」整段在 C1 后就已是死代码，本次一并清掉；④ `onboarding-selftest` 的页面数断言 7→6。
- 保留：4 张表（`reply_script` / `agent_reply` / `group_autoreply` / `agent_duty_state`）停写不 DROP。

---

## C4 · PostgreSQL 上报

### A. 删除（10 文件 / ≈3.3k 行）

```
main/services/report/{chatSyncRunner,mediaArchive,messageRow,messageText,pgWriter,scheduler}.ts  1,843
main/ipc/reportHandlers.ts                109
main/db/repos/reportRepo.ts               451
renderer/src/components/settings/ReportJobsSection.tsx  667
main/db/reconcile.ts                     ~43   ← 只剩 report_run 一个数据源
```

### B. 修改

| 文件 | 位置 | 动作 |
| --- | --- | --- |
| `main/index.ts` | :60、:64、:68、:442、:459、:467、:498 | 删 `registerReportHandlers`、`startReportScheduler/stopReportScheduler`、`migrateArchiveLayout()` |
| `main/index.ts` | :33 import、:392–394 调用 | 对账的唯一数据源（`report_run`）随本提交消失 → 整个调用与 import 删掉 |
| `main/db/reconcile.ts` | 全文件 | 删（只剩 `report_run` 分支）；`scripts/task-reconcile-selftest.mjs` 与 `test:reconcile` 同步删 |
| `renderer/src/pages/SettingsPage.tsx` | :15、:598、:657–661 | 删 `'report'` tab 与面板（`SettingsTab` 联合类型与 `SETTINGS_TAB_KEYS` 同步） |
| `main/db/housekeeping.ts` | :57–58 | 删 `reconcileInterruptedTasks` 的转出口（reconcile.ts 已删） |
| `main/index.ts` | :333 | `processStartedAt` 只服务对账，删除后成未使用变量 |

### C. 契约 / 数据 / 测试

- `shared/api.ts` `report`（1060–1085）；`preload/index.ts` `report`（978–1001）。
- `shared/types.ts`：`ReportPgTarget / ReportChatScope / ReportScheduleKind / ReportJobInput / ReportJobInfo / ReportRunInfo`。
- 表：`report_job`、`report_cursor`、`report_run` —— 停写不 DROP。
- 依赖：`pg` + `@types/pg` 从 `package.json` 移除（**electron 打包后会少一个 native/纯 JS 依赖树**）。
- 脚本：删 `scripts/task-reconcile-selftest.mjs` 与 `test:reconcile`；**`report-voice-selftest.mjs` 改名为 `voice-text-selftest.mjs`**（它 80% 测的是 `media/voiceText.ts`，只有第 7 节测 `report/messageText.ts`，删该节后保留），`test:report-voice` → `test:voice-text`；删 `report-voice-pg-smoke.mjs` 与 `test:report-voice-pg`。
- 文档：`docs/report-tasks-design.md` 删除。

### D. 验收
`npm run typecheck && npm run lint && npm run test:all`

### E. 执行记录（2026-12）
- 实际：**22 个文件变更 / +13 / -3,829 行**（12 删除 + 1 重命名 + 1 文档）；`test:all` 全绿。
- 偏差：① `housekeeping.ts` 里有 `reconcile` 的转出口，删文件后必须一起删；② `processStartedAt` 只服务对账，删除后变未使用变量；③ `report-voice-selftest` 不能整删——它大部分测的是 `media/voiceText.ts`（语音文本口径，产品仍在用），改名为 `voice-text-selftest` 并只删第 7 节；④ `messageText.ts` 随上报一起删，其 5 条断言不再保留。
- 结果：`pg` 依赖移除，`test:all` 从 32 步降到 29 步（`test:report-voice`→`test:voice-text`、删 `test:reconcile`/`test:report-voice-pg`）。

---

## C5 · 运营看板

### A. 删除（2 文件 / ≈1.5k 行）
```
renderer/src/pages/DashboardPage.tsx   902
renderer/src/pages/dashboard.css       471
```

### B. 修改
| 文件 | 位置 | 动作 |
| --- | --- | --- |
| `renderer/src/pages/MonitorShell.tsx` | 全文重写 | 只留问题监控面板，页签机制整体删除（单页签的页签条是纯噪声） |
| `renderer/src/stores/workbench.ts` | :28–31、:51–65、:70–71、:182、:252、:968–971 | 删 `MonitorTab` 类型 / localStorage 键 / 读写函数 / state 字段 / action；**顺带删掉 C3 漏掉的 `WorkbenchPage` 里的 `'duty'`** |
| `renderer/src/App.tsx` | :109–110、:198、:211–221 | 删 `'dashboard'` 别名与 `setMonitorTab` 订阅（`VALID_PAGES` 直接由导航项派生） |

### C. 不要顺手删的
- `pages/monitorCharts.ts`：**MonitorPage 在用**（趋势图）。
- `lib/useChartTheme.ts`、`components/EChart.tsx`、`echarts`：同上。
- `services/wechat/opsStats.ts`：被 `watchService` / `wxService` 引用，是读库侧统计，不是看板专属。

> 更正上一轮评审里的一条：**删看板并不会省掉 echarts**，因为监控页仍在画图。要省 1.1MB 得连监控页图表一起去掉。

### D. 执行记录（2026-12）
- 实际：**5 个文件变更**（2 删除 + 3 修改），`test:all` 全绿。
- 偏差：`MonitorTab` 不是「只留 issues」而是**整体删除** —— 一个页签的页签条只会让人以为还有别的；`cs.monitorTab` 旧 localStorage 值自然失效，无需迁移。
- 顺手修掉 C3 的漏项：`WorkbenchPage` 联合类型里还留着 `'duty'`（编译不报错，但会让 `setPage('duty')` 合法且落到空页）。

---

## C6 · 收尾

### A. 实际做了什么

1. **依赖**：`pg` / `@types/pg` / `qrcode` / `@types/qrcode` 移除，`pnpm install --lockfile-only` 同步 `pnpm-lock.yaml`（16 → 14 个运行时依赖）。
2. **脚本**：删 `test:lark` / `test:lark-uid` / `test:matcher` / `test:reconcile`；`test:monitor` 只留 monitor-selection；`test:report-voice` 改名 `test:voice-text`；`test:all` 29 步。
3. **死代码**：
   - `lark/client.ts`：删 drive/docx/wiki 类型声明与 `larkUploadMedia/larkDownloadMedia`（只服务已删的 Base 附件），`LarkApi` 收窄到 `request`；权限提示不再提 bitable/docx。
   - `lark/baseMapping.ts` **整文件删除**：只用 `personMap` 需要的 `personFieldValue/parseManualMap`，已并入 `personMap.ts`（287 行 → 0）。
   - `db/housekeeping.ts`：不再清理 `im_audit`（表停用），只清 feishu_send_log / send_log / ai_run。
   - `WorkbenchPage` 里的 `'duty'`（C3 漏项）在 C5 修掉。
4. **工具面**：删 `export_preview` / `bi_stats` / `memory_view` 三个「向模型介绍本软件」的能力（能力 28 → 25）。
5. **表注释**：`schema/base.ts` 给 4 组停用表加「P1 起停用，表与数据保留」；**未 DROP**。
6. **文档**：README（功能全景/后端能力/技术栈/目录/门禁/首次配置/隐私/设计文档）、ARCHITECTURE（§1/§3/§6.4/§8/§9/§10/§11/§12/§14；§15 改为「已下线模块」并吸收 §16）、`improvement-backlog` 与 `ui-architecture-audit` 加 P1 抬头说明。

### B. 验收与终值（2026-12）

`npm run typecheck` / `lint` / `test:all` / `build` 全绿。终值：源码 **46,272 行 / 216 文件**（起点 67,602 / 278）；`cs:*` 通道 **191 → 136**；能力 **35 → 25**；运行时依赖 **16 → 14**；`out/` 产物 **4.39 MB**；`test:all` **29 步**。

> 迁移脚本（`pnpm-lock.yaml`）会随本提交一起入库；表一律保留，回滚不需要数据迁移。

---

## 7. 回滚

- 每个提交独立、可单独 `git revert`；C1 依赖 C2/C3 都不存在，所以**倒序回滚**（C6→C1）才安全。
- 数据层没动（表都在），回滚后功能立刻恢复，只是少了删除期间新产生的数据（值班/上报本来就没在跑）。
- 不建议用「恢复文件」的方式回滚——`shared/api.ts` 与 preload 一起改过，必须整提交回退。

---

## 8. 风险与陷阱（按踩坑概率排序）

1. **crypto/wechat handlers 里的 `startBaseSyncScheduler`**（3 处）：删了 lark 却忘了这里，`typecheck` 会报，但如果你用 `// @ts-expect-error` 之类绕过就埋雷——不要绕过。
2. **notify 的依赖链**：`notify → lark/im → mdToPlain`、`notify → im/mention`。删 IM 前不搬家，C2 必红。
3. **digest 的三个位置**：`digest.ts` 统计、`digestText.ts` 渲染、`digest-selftest.mjs` 夹具——只改一处会出现 `agent: undefined` 或测试红。
4. **`cap/software.ts`**：`im_channels_status` 依赖 `imRepo`；`export_preview`/`bi_stats` 依赖的模块也在本计划删除。工具清单与 `catalog.ts`、`toolCnName` 三处必须同步。
5. **`workbenchHandlers` 的挂载层清理调用**：这是 `cap/mounts` 唯一残留在工作台侧的引用。
6. **settings 的 localStorage**：`SETTINGS_TAB_KEYS` 有 `includes` 兜底，删 tab 不会白屏；但 `page` 记忆里的 `'duty'` 要让 `resolveInitialPage` 回落（`shared/onboarding.ts`）。
7. **别名/历史键**：`'dashboard'` 分支删干净，否则菜单跳转会落到不存在的页。
8. **删文件不删目录**：`services/im/`、`services/agent/`、`services/report/` 清空后目录要删掉，否则 `ls` 还会让人误以为模块存在。

---

## 9. 本计划明确不做（留给 P2/P3）

| 项 | 为什么不在 P1 |
| --- | --- |
| 发送注入下线 | 涉及交互与合规选择（A/B/C），先不动 |
| 监控瘦身（KPI/指派/盯办/合并/归档） | 与议题数据强耦合，需要先定「个人助理要不要跟进人」 |
| 客户页并入对话、导出降级 | 纯 UI 重构，收益小于 P1，但会碰 `CustomersPage`（C3 已改过它） |
| 飞书通知换 webhook、摘 `@larksuiteoapi` | 需要先确认你是否还想要手机推送 |
| 索引层（FTS5 / 检索工具 / 单聊覆盖） | 这是 P3 的正题，删完再做，避免边删边建 |

---

## 附录 A · 悬空引用 / 二阶孤儿自检脚本

```js
// scripts/_tmp/check-orphans.mjs   用法:
//   1) 删文件前： node scripts/_tmp/check-orphans.mjs <本提交删除清单...>
//      → 输出仍 import 这些文件的存活文件 = 本提交必须改的地方
//   2) 删文件后： node scripts/_tmp/check-orphans.mjs --orphans <累计删除清单...>
//      → 输出「零入边」的存活文件 = 二阶孤儿（ImPage 删除后的 auditView 就是这样找到的）
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const MODE = args[0] === '--orphans' ? 'orphans' : 'dangling'
const DEL = new Set(MODE === 'orphans' ? args.slice(1) : args)
const ROOT = 'src'

const files = []
;(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name)
    if (e.isDirectory()) walk(p)
    else if (/\.(ts|tsx)$/.test(e.name)) files.push(path.relative(ROOT, p).replace(/\\/g, '/'))
  }
})(ROOT)

const resolve = (from, spec) => {
  const t = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec))
  return [t + '.ts', t + '.tsx', t + '/index.ts'].find((c) => files.includes(c))
}

const alive = files.filter((f) => !DEL.has(f))
const edges = new Map() // target -> Set(source)
for (const f of alive) {
  const src = fs.readFileSync(path.join(ROOT, f), 'utf8')
  for (const m of src.matchAll(/from '(\.{1,2}\/[^']+)'/g)) {
    const t = resolve(f, m[1])
    if (!t || !alive.includes(t) || t === f) continue
    if (!edges.has(t)) edges.set(t, new Set())
    edges.get(t).add(f)
  }
}

if (MODE === 'dangling') {
  let bad = 0
  for (const f of alive) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8')
    for (const m of src.matchAll(/from '(\.{1,2}\/[^']+)'/g)) {
      const t = resolve(f, m[1])
      if (t && DEL.has(t)) { console.log(f, '->', t); bad++ }
    }
  }
  console.log(bad === 0 ? 'OK: 无悬空引用' : `${bad} 处引用需修改`)
} else {
  // 入口与路由页走动态 import()，不算孤儿
  const SKIP = [/^main\/index\.ts$/, /^preload\//, /^renderer\/src\/(main|App)\.tsx$/, /\.d\.ts$/, /^renderer\/src\/pages\//]
  const orphans = alive.filter((f) => !edges.has(f) && !SKIP.some((re) => re.test(f)))
  console.log(orphans.length ? orphans.join('\n') : 'OK: 无孤儿文件')
}
```

用法：
- **删之前**：`node scripts/_tmp/check-orphans.mjs main/services/lark/api.ts ...` → 输出就是 §B「修改」表的输入；
- **删之后**：`node scripts/_tmp/check-orphans.mjs --orphans <累计删除清单>` → 找出「只被已删文件引用」的二阶孤儿。

> 我在写这份计划时用同一套逻辑跑过 C1–C5：C1 因此补出 `lark/url.ts`、`lark/errorClass.ts`，C2 因此补出 `FeishuTaskPanel / auditView / useAuditPolling`。这三处靠读代码是看不出来的。
