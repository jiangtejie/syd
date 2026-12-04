# 微信发送链路改造：从 wechatauto-replica 可搬迁的设计

> 范围：本项目的**出站**链路（把消息送进指定会话），以及参考项目 D:\software\a_data\wechatauto-replica（下称"参考"）里与之相关的全部设计。
> 证据日期：2026-12-04，本机实测（Weixin 4.1.13.12，微信当前为托盘隐藏态，本应用在运行）。
> 结论先行；逐条证据与落点在后。

---

## 0. 三句话结论

1. **"弱且不稳定"不是调参问题，是架构假设问题。** 当前链路的三件事——用截图+OCR 定位、用全局键盘输入、用事后查库确认——都默认"这块桌面此刻只属于机器人"。而本产品是**坐在人工客服的桌上、和人工抢同一块屏幕**。近 15 条真实发送里 14 条失败，失败原因全部落在"桌面状态不满足"，没有一条是内容问题。

2. **参考项目真正值得搬的不是它的 OCR 代码**（那套是"没有 UIA 时的最后手段"，而且参考自己已经从 OCR 主路径迁到了 UIA 主路径）。值得搬的是三层：
   ① **热激活 Qt 无障碍闸门**，把"看屏幕猜控件"换成"问控件要矩形和文本"；
   ② 坐标层的**四条硬化**（遮挡清理、落点归属校验、活动行检测、输入框探测与重校准）；
   ③ 结果层的**双要素水位 + 回车前幂等闸**。

3. **在搬这三层之前，本项目有 3 个"结构性必败"必须先修**，它们与参考项目无关，但正在制造大量假失败：
   - **2 字消息永远发不出去**（`好的`/`收到`/`OK`，实测已复现；**已修**，见 §4.1）；
   - **文件/图片发送零校验**，粘没粘上都按回车，且 `send_log` 恒记 `sent`；
   - **发送后校验不等落库**，且 120 秒内"任意我方消息"都算"已发送"。

---

## 1. 实测证据

### 1.1 桌面几何：微信与应用在同一块屏上

| 窗口 | 位置 | 尺寸 | 可见 |
| --- | --- | --- | --- |
| 微信主窗（pid 30064，`Qt51514QWindowIcon`） | (689, 187) | 988 × 999 | **否**（托盘隐藏） |
| 本应用（pid 39916，`Chrome_WidgetWin_1` 私域运营助手） | (1263, 169) | 1288 × 879 | 是 |

两者横向重叠约 **414 px**。也就是说：即使微信被 `SW_SHOW` 拉起来，右侧四成落在本应用窗口下面。
`send_log` 里那条"微信窗口被其它窗口盖住了（挡在前面的是 electron「Chrome Legacy Window」）"就是这个几何关系的直译。

### 1.2 `send_log` 的真实分布（最近 15 次真实发送）

| 失败原因（归类） | 条数 |
| --- | --- |
| 检测到多个微信实例 | 5 |
| 检测到你正在操作，这次发送已让路 | 3 |
| 微信窗口不可点击（移出屏幕/被遮挡/太小） | 2 |
| 微信窗口焦点被抢 / Focus stolen | 2 |
| 微信窗口被其它窗口盖住（electron） | 1 |
| 未在会话消息里匹配到发出的内容 | 1 |
| **成功** | **1** |

**没有一条是"消息内容有问题"**——全部是"桌面状态不满足"。这是判断"该往哪改"最重要的一条：优化文案、加长超时、多试几次都不会有用。

### 1.3 UIA 现状：现在只有一层壳

用 .NET `UIAutomationClient` 从窗口句柄取根节点：

```
root name=[微信] class=[Qt51514QWindowIcon] ctrl=[ControlType.Window]
（子节点：0 个）
```

与参考项目的描述完全一致：微信 4.x 冷启动时 `QAccessible` 的 active byte 为 0，UIA 只给 Qt 外壳。

### 1.4 参考的"热激活"能不能用在本机这个版本上：能，且已定位到地址

用参考项目的扫描器（**只读，不写进程**）对 `C:\Program Files\Tencent\Weixin\4.1.13.12\Weixin.dll`（196,834,352 B）跑了一遍：

```
scan_seconds=5.8
candidates=[0xAD19668]          # Weixin.dll+0xAD19668
identity=4.1.13.12|196834352|1787836818
known_fallback=None             # 参考的版本兜底表里没有 4.1.13.12
```

两个结论：

- 特征扫描在 4.1.13.12 上**唯一命中**，说明"版本表"没意义、**扫描器才是可移植的部分**；
- 参考的 `QACCESSIBLE_ACTIVE_RVA_BY_VERSION` 只覆盖 4.1.11.22 / 4.1.13.65 / 4.1.15.13 / 4.1.15.53——**照抄版本表必然在本机失效**。

### 1.5 2 字消息判据实测（最影响客服体验的一个 bug）

dot-source `resources/ps/wechat-ocr.ps1` 后直接调用纯函数：

```
好的      ocr=好的      => False     <-- 完全一致，仍然 False
收到      ocr=收到      => False
在的      ocr=在的      => False
好的      ocr=Q 好的    => True      <-- 只有 OCR 多读一个字符才侥幸通过
好的收到  ocr=好的收    => True
--- composer gate (988x999, paneLeft=200) ---
好的                  => False
收到                  => False
OK                    => False
好的收到              => True
我们明天下午三点开会      => True
```

根因在 `wechat-ocr.ps1:348`：

```powershell
if ($n.Length -eq 0 -or $t.Length -lt 3) { return $false }
```

`$t` 是 **OCR 读回的那一行**。两字正文折叠后长度恒为 2 → 无条件 `return $false` → `wechat-inject.ps1:758` 判定"正文没进输入框" → 发 `esc`、不按回车。而"好的 / 收到 / 在的"正是客服最高频的回复。
更糟的是错误串指向"正文没能进到聊天输入框"，把排查引向完全错误的方向；而且 `sendService.ts:205` 把它列为**可重试**——于是每条短回复都要白跑两次（约 26 秒）再失败。

---

## 2. 失败归因：五类问题，对应五种可搬的设计

| # | 失败类 | 本项目证据 | 根因 | 参考项目里对应的设计 | 搬迁方式 |
| --- | --- | --- | --- | --- | --- |
| F1 | **桌面独占假设** | 5×多实例、3×"你正在操作"、2×不可点击、2×焦点被抢、1×被遮挡 | 注入要求"窗口可见 + 在前台 + 无人操作"，三者任一不满足就失败 | `_minimize_blockers` + `point_belongs_to_wechat` + `bring_to_front` 五段阶梯 | **改进后搬**（P0） |
| F2 | **定位靠 OCR 猜** | "打开的会话不对"、"搜索结果行找不到" | 搜索结果的行/表头/标题全靠 OCR 文本相似度（Dice 系数） | 热激活 `mmui` UIA 树：`session_list` / `search_item_*` / `chat_input_field` / 标题 | **改进后搬**（P1） |
| F3 | **结构性必败** | 2 字消息必拦（§1.5）、文件发送零校验 | 判据把"长度 ≥3"当成了"内容正确"的必要条件 | `_input_box_has_text`（像素非空）+ `_paste_landed`（读回相似度） | **直接搬+改造**（P0） |
| F4 | **确认机制失真** | 校验无等待、120s 宽窗、文件恒 `sent` | 用"时间窗"代替"水位"，用"类型级"代替"条目级" | `_send_watermark`（`sort_seq` + `(seq,local_id)` 集合）+ `_wait_landed`（1s×8s） | **直接搬**（P0） |
| F5 | **错误语义与重试** | 英文串穿透成中文提示、跨层正则失配、固定 1.5s 重试、30s 硬超时 | 错误是自由文本，重试靠正则反推 | `guia` 的 `stuck` 三段归因（会话没开/输入框没定位/点击没生效） | **改进后搬**（P0） |

---

## 3. 参考项目的能力栈：哪几层值得搬

| 层 | 关键实现 | 解决什么 | 可搬性 |
| --- | --- | --- | --- |
| **能力层** | `accessibility.py` / `tools/wake_uia.py`：热写 `QAccessible` 的 1 字节，让 `mmui::` 树物化 | 让"控件"重新存在 | **可搬（P1 核心）**，但要换成 PowerShell/.NET 或 Node 实现 |
| **定位层** | `guia.py`：加权找窗、渲染子窗、比例布局、布局校准缓存、活动行检测、输入框探测、遮挡最小化、落点归属 | 在"没有控件"的前提下尽量稳 | **挑 4 条搬**（§4.4/§4.5），其余不搬（用 UIA 替掉） |
| **会话层** | `open_chat` 的"侧栏→活动行→搜索兜底"三段 + `_current_chat` 复用 | 防 toggle 关闭、防重复搜索 | **`_current_chat` 直接搬**；侧栏/活动行不搬（4.x 走搜索更短） |
| **结果层** | 水位 + 幂等闸 + 回读相似度 | 把"看起来成功"变成"确认成功" | **直接搬**（本项目已有 `sort_seq` 能力） |
| **节奏层** | `rhythm.py`：`gate()` 写动作节流、贝塞尔鼠标、逐字输入 | 拟人 + 节流 | **暂不搬**（理由见 §6.3） |
| **并发层** | `utils/lock.py`：进程内可重入锁 | 串行化 UI 操作 | **不搬原实现**，但"跨进程"这个坑要按正确方式补（§6.1） |

---

## 4. P0：先修三个结构性必败 + 四个低风险硬化（3–4 天）

> 这一批**不引入任何新依赖**（不读内存、不接 UIA），全部是在现有 PS/TS 里改判据和顺序。目标：把"假失败"清零。

### 4.1 [P0-1] 短消息回车闸：改判据，而不是加白名单

**问题**：`wechat-ocr.ps1:348` 的 `$t.Length -lt 3`（已修，见下）。

**参考做法**：参考有两条互相独立的闸——`_input_box_has_text`（像素：暗像素 > 20，只回答"框里有没有东西"）与 `_pending_text_ok`（UIA 读回 + `difflib` 相似度 0.6，只回答"东西对不对"）。短文本走前者，长文本走后者。

**改造（已实施，2026-12-04）**：

1. `Test-WxTextLanded` 在长度门槛**之前**加一条"折叠后逐字相等即通过"的快路径，并让它的长度门槛只拦后续的模糊规则（精确匹配与长度无关）；
2. 新增 `Test-WxShortBodyLanded`（正文折叠后 ≤3 字时启用）：接受"包含整个正文、且最多多一个字符"的行（多出的那个通常是输入框图标被 OCR 读成字母，如 `Q 好的`）；
3. `Test-WxComposerHasBody` 对短正文**只走这条规则、不再落回模糊路径**——0.5 的相似度阈值是"长度 ≥3"的契约，套到两个字上，任意一个相同汉字就能过。同时要求该行**左对齐**（`x ≤ paneLeft + 60`）：输入框从窗格左缘开始，而我方气泡是右对齐的，这是"空输入框 + 上一条自己发的'好的'"这种冒充的拦路点；
4. **没有**把门槛直接降到 2——那会让"上一条我方消息"更容易冒充（`$minY = $WinH - 160` 已经把最后一条气泡圈进来了，见 `wechat-ocr.ps1:279`）。

> 已知取舍：正文两字、而 OCR 把输入框内容与远处的按钮文字**合并成一行**（折叠后 4 字）时，这条规则会拒绝——方向是"不发"，DB 水位校验（§4.3）会把它记成未确认，人工可重试。自检里 `a longer line that merely contains the short body does not count` 就是钉住这个取舍的夹具。

**验收**：`好的 / 收到 / 在的 / OK / 嗯嗯` 五条短回复各发 3 次，全部 `verified=true`；上一条消息为"好的"时，空输入框不得通过（加一条自检夹具）。

### 4.2 [P0-2] 文件/图片：回车前必须读回草稿

**问题**：`wechat-inject.ps1:811-816` 粘完文件直接回车，一帧都不截；`sendService.ts:352-360` 再把它乐观记成 `sent`。

**参考做法**：`_paste_attachment_and_send_uia` 轮询输入框 `Value` 是否出现 **U+FFFC**（附件占位符），最多 4 秒，3 次都没草稿就**明确不按回车**；旧路径用 `_input_box_has_color_draft`（彩色像素 > 30）判图片草稿。

**改造（已实施，2026-12-04）**：

1. PS 侧在 `ctrl+v` **之前**拍一次输入框底部条带的像素签名（`Get-WxComposerBandRect` 给出条带，
   `Get-WxDraftSignature` 每 6px 采一个 RGB），粘贴后轮询到条带变化超过 2% 才继续（`Wait-WxDraftChange`，5 秒）；
2. 为了不用 OCR 判「有没有草稿」——粘进去的图片根本没有文字，文件也只剩一个文件名卡片——改用**像素变化**，
   一个探针同时覆盖图片缩略图与文件卡片；第 3 项要的条目级判定（类型 + 文件名）仍由 §4.3 的水位负责；
3. **探针自己失败（截不到图 / 两次签名不可比）一律放行**：`Get-WxSignatureDiff` 返回 -1、`Wait-WxDraftChange` 返回 `$null`，
   调用方只在「探针工作正常且确实没变化」时才拒绝——看不见不等于没发生；
4. 拒绝时发 `Esc` 清场并返回 `Attachment draft not detected, Enter not pressed`，
   分类器给 `ATTACHMENT_MISSING`，策略表标为**可重试 1 次、不计熔断**（这次什么都没发出去）；
5. `sendService` 的条目级校验在 §4.3 已落地（`checkFileLanded`：类型 + 文件名键，把 `(1)` 后缀归一），这里不再重复。

**验收**：图片与文件各 5 次，`verified` 全真；故意在粘贴后 0ms 按回车（模拟微信卡顿）时，不得产生"库里没有但日志 sent"的记录。

### 4.3 [P0-3] 发送后校验：时间窗 → 双要素水位

**问题**：`sendService.ts:145` 的 `sawOutgoing = mine.some(m => m.createTime >= sinceMs - 120_000)`——**只要两分钟内这个会话有我方任意一条消息，就判"已发送（未逐字校验）"**；且 `:378` 是注入返回后**立刻**读库，没有任何等待。

**参考做法**：`_send_watermark` 先拍 `{seq: max(sort_seq), ids: {(sort_seq, local_id)}}`（参考里明说：真实 `sort_seq` 大量并列，只比 `>` 会把刚发的判成旧消息，所以并列时用身份集合排除）；`_wait_landed` 按 1s 间隔轮询 8s；`mode='exact'` 用**逐字相等**而不是包含（草稿残留会让"包含"照样通过）。

**改造（已实施，2026-12-04）**：

1. `guard.ts` 新增四个纯函数：`pickWatermark`（最大 `sort_seq` + 该序号上的 `(sortSeq,localId)` 身份集合）、`isAfterWatermark`、`checkTextLanded`、`checkFileLanded`——全部带自检，不碰 IO；
2. `sendService` 在**注入之前**拍水位，注入之后按 `send.verifyIntervalMs`（默认 1s）轮询 `getMessages(…, skipEnrich=true)`，上限 `send.verifyTimeoutMs`（文本 10s）/ `send.verifyFileTimeoutMs`（文件 12s）。跳过 enrich 是有意的：校验只要元信息，不该为它每轮开一次联系人库；
3. 判据**不使用** `create_time` 与本地时钟的差值——微信的 `create_time` 是服务端时间，机器时钟差几秒就会把刚发的消息筛掉。轮询到上限才下结论：有匹配 → `verified`；有任意新我方消息 → `unverified`；一条都没有 → `missing`；
4. 删掉 120s 宽窗兜底。熔断只对 `missing` 自增；`unverified` / `unverifiable`（没拍成水位、库读不出来）一律不计数——那是观测能力问题，不是微信没发出去；
5. 文件/图片不再"乐观 sent"：类型对（图片 `localType=3` / 文件 `49`）才算 `verified`，文件名再做一次键比对（去掉扩展名与微信加的 `(1)` 后缀），对不上记 `unverified`。

**验收**：连续发 20 条到不同会话，`verified=true` 比例 ≥ 95%；人为让落库变慢 3 秒时仍能等到，不误判失败。

### 4.4 [P0-4] 遮挡清理：先让开自己，再最小化别人

**问题**：`Get-WxCoveredBy`（`wechat-inject.ps1:445`）只在**两个固定点**（标题栏中点、搜索框位置）取 `WindowFromPoint`，且**同 pid 的窗口一律放过**；一旦命中就直接报错让用户去摆窗口——这是把问题交回给人。

**参考做法**：`_minimize_blockers`——枚举所有可见、非最小化、非本进程、与微信矩形相交的窗口，`ShowWindow(SW_MINIMIZE=6)`，记录句柄；整批发完 `restore_blockers` 用 `SW_SHOWNOACTIVATE=4` 还原（不抢前台）。

**改造（2026-12-04 部分落地）**：

1. **让开自己（已实现）**。注入前把本应用窗口最小化——但只当它**可见且在前台**（`inject.yieldWindow`，默认开），
   后台自动发送不动用户的窗口。恢复放在 `injector.ts` 的 `finally` 里由 Node 执行，而不是 PowerShell 子进程：
   子进程被超时杀掉也一定会把窗口还回来；且只恢复「我们按下去的」，用户自己收起的窗口不会被我们弹出。
2. **遮挡检测升级（已实现）**。探针从 2 个点扩到四条带六点（`Get-WxCoverProbePoints`：标题栏 / 搜索条 /
   下拉结果 / 输入框），并跳过桌面、任务栏、输入法（`Test-WxBenignOverlay`）——只探标题栏和搜索框时，
   盖在结果面板上的浮层会被当成微信自己的画面，最后以「找不到结果行」收场。
3. **错误归因（已实现）**。抢不到前台但没有任何窗口在顶上时，不再谎报「被遮挡」，而是 `WeChat window did not
   take focus ...`，中文提示直接指向模态弹窗 / UAC / 全屏 / 锁屏。
4. **移动/最小化第三方窗口（未做，仍是待拍板的 D2）**。参考项目会 `SW_MINIMIZE` 所有压在微信上的窗口再还原，
   这对「别人家的窗口挡住微信」确实有效，但代价是动用户的桌面。在 D2 定调之前只做检测与归因，不做静默挪窗。

**验收**：本应用最大化且微信在其下方时，发送成功；发送结束后用户窗口状态与发送前一致（截图对比）。

### 4.5 [P0-5] 落点归属：**中止，而不是改点**

**问题**：`wechat-ocr.ps1:395` 的 `Resolve-WxClickPoint`（已修，见下） 在请求点落在别人窗口上时，**不报错**，而是改点"标题栏中点"并返回成功——调用方以为点到了搜索框，实际点了标题栏，最后以"搜索框没打开"收场。这是会掩盖真因的静默重定向。

**参考做法**：`point_belongs_to_wechat(x, y)` 用 `WindowFromPoint` + `GetWindowThreadProcessId` 判落点进程，不属于微信就**丢弃这次投递并告警**。

**改造（已实施，2026-12-04）**：`Resolve-WxClickPoint` 删掉标题栏重定向，归属判定抽成纯函数 `Test-WxPointOwned`（便于自检），归属错误时返回 `$null`；三个调用点（搜索框锚点、固定偏移兜底、结果行）本来就有 `$null` 分支，现在它们会以"被遮挡/窗口被移走"收场，并在错误串里点名原因。

**验收**：造一个覆盖在搜索框上的窗口，发送必须失败且错误串为"被遮挡"，不能出现"搜索框没能打开"。

### 4.6 [P0-6] 会话复用：`_current_chat` + `_chat_is_open`

**问题**：`injector.ts:216` 无条件 `Open-WxSession`——每条消息都要重新搜索、两下点击、两次清空、7 帧 OCR。13 秒/条的主要成本在这里，**每次都在重新暴露风险**。

**参考做法**：`send_msg` 先判 `who == _current_chat and _chat_is_open(who)`，命中就跳过 `open_chat` 直接输入；`_current_chat` 在成功打开/换窗时维护。

**改造（已实施，2026-12-04）**：

1. PS 侧 `Open-WxSession` 增加 `-AssumeOpen`：先只截一帧（`wx-reuse.png`）读会话标题，用**同一套**最近邻比对
   判定「当前打开的就是目标」；判定更严——`direct ≥ 0.8` 且不被任何更近的会话名压过，而且**必须带会话名清单**
   （清单就是最近邻护栏，没有清单就不复用）。通过则跳过搜索直接返回（`box='reuse'`），不通过就照旧走完整搜索，
   全程一个字都没打出去——判错的方向永远是「多搜一次」，不是「发错群」；
2. 主进程按 `(wxid, sessionId)` 缓存「最近一次确认打开的会话」（`lastOpenedChat`），命中且未超过
   `send.reuseChatSec`（默认 60 秒，0=关闭）时把标题传给 `-AssumeOpen`；`shouldReuseChat` 是纯函数，带自检；
3. 缓存只在注入成功后写入、失败即清空——窗口状态未明时不拿旧标题去赌。

**验收**：同一会话连发 3 条，第 2、3 条耗时 ≤ 5 秒（当前约 13 秒）；用户中途切到别的会话后，下一次发送必须重新打开且不误发。

### 4.7 [P0-7] 错误结构化：别再从中文串反推重试

**问题**：`injector.ts:112` 把英文错误翻成 15 条中文正则；`sendService.ts:205` 又用**中英混合**正则反推"能不能重试"——其中 `focus stolen|clipboard busy|window not found|...` 这些英文分支**永远不会命中**（因为已经被翻译成中文了）。任何文案微调都会静默改变重试语义。

**参考做法**：`guia` 把失败归成三条 `stuck`：`会话没打开 / 输入框没定位到 / 发送点击没生效`，并写进最终错误串——这是"归因"，不是"翻译"。

**改造（已实施，2026-12-04）**：

1. **一个分类器，而不是改 34 个返回点**。脚本里所有失败串保持原样（它们带着诊断信息：谁挡在前面、读回的是哪个会话名），
   在分发出口用纯函数 `Get-WxErrorCode` 把消息归到稳定 code（`WINDOW_COVERED` / `SEARCH_ROW_MISSING` /
   `WRONG_CHAT` / `FOCUS_STOLEN` / `MULTI_INSTANCE` / `STATE_UNKNOWN` / `TIMEOUT` / `SCRIPT_ERROR` …）。
   为什么不在每个返回点手写 code：34 处改动、每处都要维护 message 与 code 的一致性，等于把「文案即接口」换个地方复现；
   一个出口分类 + 20 条真串自检，`Get-WxErrorCode` 的**唯一契约**就是「生产环境真实出现的字符串」。
2. `guard.ts` 的 `retryPolicyFor` 给每个 code 定 `{ retryable, retryAfterMs, countsTowardsBreaker }`；
   `injectWithRetry` 按表重试（并用表里的等待时间），`noteInjectFailure` 按表决定计不计熔断；
   只有拿不到 code 的路径（老脚本 / 输出解析失败）才退回原来的字符串判据。
3. `humanizeInjectError` 保留原样，只做「给人看的中文翻译」，**不再参与任何重试判定**——它现在是纯粹的表现层。
4. 重试口径按原文收紧到「**只有还没按回车的失败可重试**」：`STATE_UNKNOWN` / `TIMEOUT` 永不重试；
   顺带修掉旧口径的一个反向错误——`SEARCH_ROW_MISSING`（搜索结果 OCR 漏读，最常见的瞬时失败）以前**不重试**，现在重试一次。
5. 熔断口径：`BODY_NOT_IN_INPUT`（粘贴/焦点链路坏了）与 `OCR_MISSING`（系统缺中文 OCR 组件，重试无意义）计数；
   用户操作 / 锁屏 / 被遮挡 / 抢不到前台**不计数**——拿一次性环境问题去停通道，人只会看到一个解不开的「已熔断」。
6. 审计：`send_log.error_reason` 存 `CODE · 中文提示`，看板按 code 前缀分组（老记录没有 code 时退回整串分组，无需迁移）。

**验收**：`send_log.error_reason` 改存 `code`，看板能按 code 出 Top 失败原因；改一句中文提示不再影响重试行为。

---

## 5. P1：把"热激活 UIA"接成识别与校验层（1–2 周）

### 5.0 实测结论（2026-12-04，Weixin 4.1.13.7 / 安装目录 4.1.13.12）：闸门开得了，但这版没有控件树

先做了 §5.6 的验证，结果直接改变了 P1 的定位：

| 步骤 | 实测 |
| --- | --- |
| 扫 gate 地址 | `4.1.13.12` 的 Weixin.dll 上**唯一命中** `0xAD19668`（进程实际加载的是 4.1.13.7，同一个地址也命中） |
| 热写 1 字节 | 成功（OpenProcess 0x43C、ReadProcessMemory 读到 0、WriteProcessMemory 写 1） |
| 树是否物化 | 根节点 `Qt51514QWindowIcon` → **`mmui::MainWindow`**；回写 0 后立刻退回 Qt 外壳 |
| 控件树深度 | **1 个后代**：`MMUIRenderSubWindow`。没有 `ChatMasterView` / `session_list` / `chat_input_field` |

验证条件：窗口可见、已置前；先等 1.5 秒、再连续轮询 9 秒，Raw / Control / Content 三种视图都只给一个子节点，
`FindAll(Descendants, TrueCondition)` 恒为 1。又补了一次**交互验证**（点左侧会话行打开会话、点「微信」页签切页，再各等 1.8 秒），
后代仍然恒为 1——所以不是「控件要等交互才注册」的时序问题。

另一个反直觉的实测：两个版本的 Weixin.dll 里**都有**这些字符串——`mmui::ChatMasterView`、
`mmui::ChatInputField`、chat_input_field、mmui::XTableView。所以准确的说法不是「这版没有新 UI 框架」，
而是「**这一版的控件没有暴露到无障碍树**」（框架与类名都在，只是 provider 只给出自绘表面）。
另外当前进程加载的是 `4.1.13.7` 的 DLL（8 月 13 日启动），而磁盘上 8 月 27 日已装 `4.1.13.12`——
**.12 的树尚未测过**，重启微信即可让新 DLL 生效，是最后一次零成本验证。
`FindAll(Descendants, TrueCondition)` 返回 1。所以不是遍历方式的问题，也不是"没激活"的问题——
provider 是活的（根节点类名变了），**只是它没有暴露控件**。

推论：

- **闸门机制可用**：可回滚、可自愈、不改代码段；参考项目对它的所有描述在这台机器上复现；
- 但这版客户端（4.1.13.7）的 `mmui` provider **只暴露自绘表面**。参考项目看到丰富控件树的版本是
  `4.1.13.65` / `4.1.15.x` / `4.2.x`——都晚于本机这个 build；
- 所以 §5.2 的"三条尺子"（会话身份 / 输入框矩形 / 正文回读）**在本机拿不到**。P1 从"改造现有链路"降级为"给新版客户端
  准备的增量能力"，而且必须先做**能力探测**：树深度够才启用，不够就继续走 OCR。

**已落地：应用自带的能力探测**（`resources/ps/wechat-uia.ps1` + `services/wechat/uiaCapability.ts`）。
今后微信升级，只要 DLL 身份变了，应用在连上微信时会自动重测一次并缓存结论——**新版本能不能用 UIA 由机器自己回答**，
不需要人去翻参考项目。设置 → 发送 里有「UIA 控件树」一行和一个「检测 UIA」按钮。
> 决策含义：P1 的投入产出取决于**用户群实际装的微信版本**。本机是 4.1.13.7，最可能的场景是 OCR 路径继续当主力——
> 这反过来说明 §4 那批硬化不是过渡方案，而是主力方案。P2（并发与可观测性）的优先级应当高于 P1。

### 5.1 先纠正一个预期：它换掉的是"感知"，不是"输入"

参考项目的 UIA 发送路径（`uia_driver.send_text`）依然是：**点击输入框拿焦点 → 剪贴板 Ctrl+V → 校验读回 → SendKeys(Enter)**。它**没有**绕过前台，也没有绕过真实键盘。

它真正改变的是四件事：

1. **会话身份**可以精确读（`chat_input_field` 的 `Name` 剥掉占位符尾巴 → 当前会话名），不再靠 OCR 相似度 + 最近邻；
2. **控件矩形**是精确的（搜索框、输入框），不再靠"比例 + OCR 锚点"，也就没有"把搜索词粘进别人会话输入框"这类事故；
3. **输入框内容**可以用 `ValuePattern` 读回（参考用 `difflib` 相似度 0.6，且**读不到就判通过**——"没有探测能力不等于内容错了"）；
4. **搜索结果行**是列表项（`search_item_*`，带 `AutomationId` 与分区表头），不再需要 OCR 猜"这行属于哪个区块"。

对本项目的意义：现在 14/15 的失败里，有 6 条（会话认错、正文没进框、搜索结果行找不到、多实例）属于"感知不可靠"，UIA 能把它们从**概率问题**变成**确定问题**。

### 5.2 三条尺子，按这个顺序接（不要一次全换）

> 前提：客户端要真的暴露控件。本机 4.1.13.7 实测只有自绘表面（§5.0），这三条尺子在这版上一条都用不了。

| 尺子 | 现在用什么 | 换成 | 风险 | 收益 |
| --- | --- | --- | --- | --- |
| **会话身份** | OCR 标题 + Dice ≥0.6 + 最近邻差 >0.02 | `input_field.Name` 精确比对 | 低（读不到回退 OCR） | 消除"发错群"残余风险与"认错会话"假失败 |
| **正文回读** | 整窗 OCR + 字数 ≥3 的模糊匹配 | `ValuePattern.Value` + 归一化比对（表情折 U+FFFC） | 低 | 短消息闸门天然正确（§4.1 也可以不改 OCR） |
| **输入框矩形** | 比例 `H-160` + `paneLeft` | 控件 `BoundingRectangle` | 低 | 窄窗/高 DPI/独立聊天窗下不再漂移 |

**搜索流程（点搜索框、选结果行）放到最后**：它依赖"列表项可被程序化选中"，而参考实测 `Control.Click()` 打不中（自绘层带 `WS_EX_TRANSPARENT`，需要坐标 `mouse_event`）、部分控件 `Invoke()` 是空操作。收益大但不确定性也大，应在 §4.4/§4.5 的坐标硬化做完之后再动。

### 5.3 落地形态：PS 加三个只读动作，不重写 pipeline

现有 `wechat-inject.ps1` 的结构（打开会话 → 校验标题 → 清空 → 粘贴 → 校验正文 → 回车）是对的，**只把"校验"与"矩形"这两类感知换掉**：

```
# 新增（不改变现有 -Action）
-Action state     # 只读：树状态 + 关键控件
  -> @{ ok; tree='mmui'|'qt-shell'; mainHwnd; gateRva;
        chatTitle; inputRect={x,y,w,h}; searchRect; composerText }

-Action uia-ensure# 幂等：确保树已物化（写 1 字节 + 校验 + 回滚）
-Action uia-dump  # 只读：打印树的前 N 层（诊断用）
```

Node 侧新增 `src/main/services/wechat/uia.ts`，只暴露一个"尽力而为"的探针：

```ts
export interface UiaState {
  ok: boolean
  tree: 'mmui' | 'qt-shell'
  chatTitle?: string        // 输入框 Name 剥尾巴
  inputRect?: { x: number; y: number; w: number; h: number }  // 屏幕坐标
  composerText?: string     // ValuePattern 读回；undefined = 读不到
}
export async function probeState(hwnd: number): Promise<UiaState>
```

调用方（`injector.ts`）只在**三处**消费它：`opened` 的判定、`-AssumeOpen` 的复验、回车前的正文闸。**任何一处 `ok:false` 都退回现有 OCR 逻辑**，不做"UIA 失败就报错"。

### 5.4 自愈与缓存（照参考的坑抄作业）

- gate 字节**每次微信重启/更新/重新登录都会归零** → 必须周期自愈：参考在 `_get_uia()` 里用 30 秒节流窗口做"未物化 → 重新激活 → 仍不可用则降级 OCR"；
- 缓存 key 用**版本目录名 + dll size + mtime**（本机：`4.1.13.12|196834352|1787836818`），升级自动失效；负结果也要落盘，否则每次重扫 196 MB（实测 5.8 秒）；
- 候选顺序应为：**已验证地址 → 特征扫描 → 版本表**。参考有个坑值得修正：它把版本表排在最后、且只试前 4 个候选，扫描候选一多，版本表的正确地址可能一次都试不到（本机已复现"版本表没有 4.1.13.12"）；
- 写失败/树不动必须**回滚原字节**再试下一个候选——校验判据只能是"根节点类名变成 `mmui::MainWindow` 或一级子节点出现 `mmui::`"，不能是"写完没报错"。

### 5.5 灰度与回滚

- 配置项 `inject.uia`（默认 `off`）：`off` / `probe`（只读，不影响发送）/ `on`；
- `probe` 模式跑一周，把"UIA 读到什么"与"OCR 读到什么"同时写进 `send_log` 的 detail，用真实数据判断该不该切；
- 任何 UIA 异常都在**一次发送的范围内**降级，不污染队列（参考的语义就是这样：UIA 失败且未按回车 → 落 OCR；已按回车 → 绝不重发）。

### 5.6 验证已完成（2026-12-04）：闸门通过，控件树为空

做法与 §5.0 一致：找到主窗（`hwnd` + 进程加载的 Weixin.dll 基址）→ 用参考项目的扫描器算出 gate RVA
（本机唯一命中 `0xAD19668`）→ `OpenProcess(0x43C)` → 读原字节（0）→ 写 1 → 从 PowerShell 用 .NET
`UIAutomationClient` 读根节点类名 → 数后代 → **无论结果如何都在 finally 里回写原字节**。

微信升级后想复验，四条命令即可（`python` 一节只在参考项目目录下有意义）：

```powershell
cd D:\software\a_data\wechatauto-replica
python tools\wake_uia.py --status                    # 期望 exit 1：还没物化
python tools\wake_uia.py --rva 0xAD19668             # 热激活（会自校验）

# 只看"深度"，这才是 P1 能不能用的判据：
Add-Type -AssemblyName UIAutomationClient
$h = (Get-Process -Name Weixin | ? MainWindowHandle -ne 0 | Select -First 1).MainWindowHandle
$root = [System.Windows.Automation.AutomationElement]::FromHandle($h)
$root.Current.ClassName                                   # mmui::MainWindow = 闸门开了
$root.FindAll([System.Windows.Automation.TreeScope]::Descendants,
  [System.Windows.Automation.Condition]::TrueCondition).Count   # 1 = 只有自绘表面（本机现状）

python tools\wake_uia.py --rva 0xAD19668 --off       # 还原成 0
```

改为用应用自带脚本（不依赖参考项目，且会自己回滚）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File resources\ps\wechat-uia.ps1 -Action selftest      # 扫描器离线自检（合成 PE，不需要微信）
powershell -NoProfile -ExecutionPolicy Bypass -File resources\ps\wechat-uia.ps1 -Action status        # 只读：客户端身份 + 上次结论
powershell -NoProfile -ExecutionPolicy Bypass -File resources\ps\wechat-uia.ps1 -Action probe -Force  # 现场重测（写 1 字节并回滚）
```
```

**判据不是"根节点变没变"，而是"后代有多少"**。根节点变了只证明闸门在位；要有 `ChatMasterView` /
`session_list` / `chat_input_field` 这一层，§5.2 的三条尺子才用得上。

这条结论不依赖 OCR，也**不影响 §4 那批硬化**——它们是独立收益，且在这版客户端上就是主力。

---

## 6. P2：并发与可观测性

### 6.1 跨进程互斥：不要抄 `multiprocessing.Lock`

参考的 `utils/lock.py` 用 `multiprocessing.Lock()`——在 Windows 上是**无名信号量**，两个独立启动的进程之间**不互斥**，只是"看起来很安全"；它还是无超时阻塞，一次卡死会永久占锁。

本项目的现状更诚实但也更窄：`sendService` 的队列 + `app.requestSingleInstanceLock()`，只防"同一个应用开两份"。

**改造（已实施，2026-12-04）**：用**锁文件**而不是命名互斥体——命名互斥体需要 ffi/原生模块，而锁文件用
`openSync(path, 'wx')` 就能拿到「只有文件不存在才创建」这条内核级原子语义，零依赖、跨进程、可人工排查。

- 位置 `%TEMP%\wechat-cs-send.lock`，内容 `{ pid, since, scope }`。**会话级而不是 userData 级**：打包版与开发版的
  userData 不是同一目录，放 userData 等于两个副本各锁各的，正好漏掉要防的场景；不同 Windows 会话有各自桌面，本来就不冲突；
- 判定（纯函数 `decideSendLock`，13 条自检）：没锁 / 是自己的残留 / 持有者已死 / 超过 2 分钟 → 接管；否则让路；
- 被抢（`EEXIST`）时重读一次再判，避免两个实例同一瞬间都拿到；
- 释放只删自己的锁（`shouldReleaseSendLock`）——别人接管过之后不能把别人的锁删掉；
- 拿不到锁 → 本条 `rejected/LOCKED_BY_PEER`，不排队、不重试（等它发完再来）。

> 剪贴板租约没做：锁已经覆盖了「两个实例同时改剪贴板」这个真实场景，单实例内剪贴板本来就是串行的。

### 6.2 诊断目录按 job 落盘

现在 5 张固定名截图（`wx-before-search/after-click/last-search/last-opened/before-enter.png`）互相覆盖，phase 只有单个 `wx-phase.txt`——线上问题只能靠"下一次复现"。

**改造（已实施，2026-12-04）**：

- 目录名 `inject-shots/<yyyyMMdd-HHmmss>-<4位随机>/`，形状由 `INJECT_JOB_DIR_PATTERN` 钉死；
  **故意不带会话 id**：截图里已经有客户名，路径不该再泄一份（清理是递归整删，形状收紧也是防误删）；
- 目录里：截图 `wx-*.png`、每帧 OCR 的 `ocr-*.json`（搜索探针 / 结果 / 会话标题 / 输入框 / 复用帧）、
  `phase.log`（带毫秒时间戳的阶段流水）、`wx-phase.txt`（给进程层判「回车按没按」）；
- 注入失败时日志打出目录路径（`sendLog.warn('注入失败诊断目录：…')`），不用再等复现；
- 保留策略按目录滚动：`wechat.injectShotsKeepFiles` 现在指**目录数**（默认 20），`wechat.injectShotsKeepDays` 默认 3 天；
  老版本散在根目录的截图仍按文件清理，升级不用迁移。
### 6.3 节奏：现在**不必**搬 `rhythm.gate`

参考的 `gate()` 是"写动作最小间隔 2.5–6s + 120s 内 6 次 + 冷却 30–75s"，状态落盘且明文说"跨进程是最后写入者赢，故意没做更强一致"。

本项目的发送已经是**全局串行 + 拟人延迟（0.9–2.6s）+ 会话间 2.5–7s**；再叠一层节流只会让"点了发送等 30 秒"更严重，而它防的服务器侧特征（同会话连发、内容重复）已被 `guard.ts` 的两个闸门覆盖，且更贴合客服场景（"90 秒内最多 3 条"而不是"每条之间至少 2.5 秒"）。

**结论**：这层是参考为自己的批量场景设计的。本项目该做的是**把 `guard.ts` 的阈值做成可解释的提示**（"再等 42 秒即可发送"），不是搬节流。

---

## 7. 明确不搬的六件事

| 不搬 | 理由 |
| --- | --- |
| **拼音回退输入**（`input_text` 的 `type_pinyin` + 回车提交候选） | 该路径里 `VK_RETURN` 是在"提交输入法候选"，但若拼音被当英文字面输入，这一下回车**直接把半成品发出去**；参考自己也把"回退后立即回车"列为风险。这是"宁可发错也不失败"的取向，与本项目"宁可失败也不发错"相反。 |
| **`sender_id == 2` 判定"自己"** | 参考的 `db.py` 自己写着"自己账号在 message_0/1/2.db 的 rowid 分别是 2/4/1"。本项目已用 `isSend` 正确解析，不该倒退。 |
| **`multiprocessing.Lock`** | 见 §6.1，跨进程无效。 |
| **每次 `quick_send` 新建实例** | 参考每次都 `WeChatGUI()`，重复枚举窗口、重复布局校准、缓存全失效。本项目是长驻进程，应反过来——单实例 + 缓存。 |
| **OCR 找"发送"按钮** | 参考里这段是**死代码**（`SEND_BUTTON_RATIO`/`send_button_region` 只有写入没有读取，实际发送只按回车）。别把不存在的机制当经验搬。 |
| **整套 Python 依赖**（pywin32/comtypes/uiautomation/numpy/pypinyin） | 本项目已有 PowerShell + .NET `UIAutomationClient` 这条更短的桥（本机已验证 `AutomationElement.FromHandle` 可用）。引入 Python 运行时只会让打包与部署更糟。 |

---

## 8. 路线图与验收

| 阶段 | 内容 | 工期 | 验收指标 |
| --- | --- | --- | --- |
| **P0** | §4.1 短消息闸、§4.2 附件读回、§4.3 水位校验、§4.4 遮挡清理、§4.5 落点中止、§4.6 会话复用、§4.7 错误码 | 3–4 天 | ① 文本发送成功率（失败=没发出且日志诚实）≥ 95%；② 2 字回复可发；③ 同会话连发第 2 条起 ≤5s；④ `send_log` 不再出现"库里没有但记 sent" |
| **P1**（**暂缓**） | §5 三条尺子（身份/回读/矩形）+ gate 自愈 + `inject.uia=probe` 灰度 | 1–1.5 周 | 前置条件：客户端暴露控件（4.1.13.7 上实测只有自绘表面，见 §5.0）。做之前先加**树深度探测**，浅就完全不启用 |
| **P2** | §6.1 跨进程锁（**已落地**）、§6.2 诊断目录、错误码看板 | 3–5 天 | ① 双副本同时运行不会互相踩键盘；② 任一失败可从目录回放 |

**回归**：`npm run test:win` 目前**不在** `test:all` 里（`package.json:49` vs `:50`），而它正是覆盖窗口识别与 OCR 行选择的唯一真机自检。P0 的每一条都要往这两个 selftest 里加夹具（短消息、遮挡、落点中止），并把 `test:win` 接进 `test:all`。

**P0 进度（2026-12-04）**：§4.1 短消息闸、§4.2 附件回车闸、§4.3 水位校验、§4.5 落点中止、§4.6 会话复用、§4.7 错误码**均已落地**；§4.4 遮挡清理**部分落地**（让开自己 + 六点探针 + 焦点/遮挡归因，第三方窗口挪窗仍待 D2 拍板）。`test:win` / `test:send` / `test:hygiene` / `typecheck` / `eslint` 全绿。
**P1 前置验证（2026-12-04）**：闸门可热激活（根节点 → `mmui::MainWindow`，可回滚），但本机 4.1.13.7 的控件树只有 1 个后代（自绘表面），三条尺子用不了 → **P1 暂缓**，P2 优先。详见 §5.0 / §5.6。
**P2 进度（2026-12-04）**：§6.1 跨进程发送锁、§6.2 按 job 落诊断目录**已落地**；§6.3 节奏明确不搬。至此方案里除 §4.4b（第三方挪窗，待 D2）与 P1（待客户端支持控件树）外全部完成。

---

## 9. 三个需要拍板的决策

**D1｜"前台独占"能不能去掉？** 三个档位：

| 档 | 做法 | 前台需求 | 风险 | 建议 |
| --- | --- | --- | --- | --- |
| T1 保守 | UIA 只做感知（§5.2 三把尺），输入仍是"前台 + 剪贴板 + 回车" | 需 2–3 秒前台 | 低 | **先做这个** |
| T2 激进 | `SetFocus()` 把焦点设到输入框 + `SendKeys`/`PostMessage(WM_CHAR)` 给它 | 可能不需要 | 中（Qt 未必认程序化焦点；`SendInput` 永远走前台窗口） | 值得做一次 2 小时 spike |
| T3 彻底 | 多账号/官方通道/云机 | 不需要 | 高（架构级） | 不在本轮 |

T2 如果成立，收益是**质变**：人工客服改文案时，机器人可以在后台把消息发出去。建议把它写成一张明确的 spike 卡（验收标准：微信全程在后台、无抢焦点，能完成一次文本发送），而不是散落在方案里。

**D2｜微信窗口"让位"策略**：本应用最大化时，是"让开自己"（收起到托盘/置底）还是"移动微信到空位"？推荐前者——不改变用户的窗口状态，且本应用有完整控制权。

**D3｜和人工抢桌面的礼貌边界**：现在是"检测到用户在操作就放弃"（`Wait-WxUserIdle` 只查一次，6 秒上限），用户看到"检测到你正在操作，请停下来再点一次"。建议改成**排队等空闲**（最多等 60 秒，期间界面显示"正在等鼠标空闲…"），失败成本比等待高得多。

---

## 10. 风险与放弃条件

| 风险 | 表现 | 处置 |
| --- | --- | --- |
| 微信升级换实现 | gate 扫不到 / 树不再物化 | `inject.uia=off` 一键退回 OCR；扫描器优先于版本表（§5.4） |
| 读进程内存的性质 | 用户/合规视角的顾虑 | 明确边界：只**读 DLL 文件**做特征扫描；进程内存只**写 1 字节**（可回滚），不注入、不挂钩子、不改代码段；配置默认关闭，需显式开启 |
| UIA 调用卡死 | 某些 Qt 隐藏窗口会让 COM 调用无限阻塞 | 遍历限定在已知 root 下 + 深度上限 + 单调时钟 deadline；单次发送仍有 30s 上限兜底 |
| 服务端风控 | 被识别为自动化 | 与参考无关；现有 `guard.ts` 双闸门 + 全局串行更贴合客服场景，别为了"批量"牺牲它 |

**放弃条件（写下来，避免无限投入）**：若 §5.6 的验证在连续 3 个微信版本上都失败，或 `inject.uia=probe` 跑两周后"UIA 可用率 < 60%"，就放弃 P1，只保留 P0 + P2。P0 的四条硬化不依赖 UIA，是独立收益。

---

## 11. 附："收"这一侧要不要搬（结论：不搬，除了一个并发模型）

用户问的是"操作微信自动收发"，前面的分析都在"发"。收这一侧本项目的实现已经与参考同源、且更完整：

| 维度 | 参考（`db.Listener`） | 本项目 |
| --- | --- | --- |
| 数据源 | 解密本地库轮询 | 解密本地库 + `fs.watch` + 2s 轮询兜底（`monitor.ts`） |
| 增量游标 | 每会话 `sort_seq` 水位 | `listMessagesSince(sort_seq)` + `msg_index_cursor` 回填断点 |
| 检索 | 无 | FTS5 trigram + `msg_index` |
| 撤回 | `RecallGuard` 镜像库 | 无（产品不需要） |

**唯一值得抄的是它的线程模型**：轮询线程只负责"读库 + 派发"，每个被监听会话一条**串行的 worker**，跨会话并行。这条对"自动回复"是硬要求——同一会话的两条回复必须有序，不同会话的慢 AI 调用不能互相堵住。本项目现在是"库变了 → 下游全部刷新"，没有"按会话串行"的分层；一旦真的开自动回复，这里会出现两类问题：同一会话两条回复乱序、一个卡住的模型调用拖慢所有会话。

**另一个前提**：自动发送的可信度等于发送链路的可信度。在 §4 的 P0 落地之前，"自动回复"只会把"偶尔发不出去"放大成"成批发不出去 + 熔断误触发"。建议的推进顺序是 P0（把发送做成可信）→ 自动回复灰度（影子模式只记录不发送）→ 打开闸门。

---

## 附录 A：参考项目关键索引

| 主题 | 位置 |
| --- | --- |
| 闸门字节特征 | `wechatauto/accessibility.py:83`（正则）、`:413-433`（反算目标 RVA）、`:429-444`（候选排序） |
| 候选顺序 | `wechatauto/accessibility.py:454`（verified → scan → 版本表）、`:543`（只试前 4 个） |
| 物化校验 | `wechatauto/accessibility.py:504`、`tools/wake_uia.py:371` |
| 独立 CLI | `tools/wake_uia.py`（`--status/--off/--rva/--cache/--timeout`） |
| 加权找窗 | `wechatauto/guia.py:607`（+5/+4/+3/+2，阈值 5） |
| 前台阶梯 | `wechatauto/guia.py:1015`（SPI 前台锁超时 + AttachThreadInput + TOPMOST + 5 轮） |
| 落点归属 | `wechatauto/guia.py:1085` `point_belongs_to_wechat` |
| 遮挡最小化 | `wechatauto/guia.py:1101`（SW_MINIMIZE=6）、`:1157`（SW_SHOWNOACTIVATE=4 还原） |
| 活动行检测 | `wechatauto/guia.py:1500`（绿 (21,172,112) vs 灰 (238,238,240)，计数 >20） |
| 输入框探测 | `wechatauto/guia.py:1869`（7 个探针行 + 1–4px 分界线 + 4 项合取） |
| 重校准 | `wechatauto/guia.py:1832`（连续 6 次失败 → 每实例一次 calibrate） |
| 正文落地判据 | `wechatauto/uia_driver.py:1753`（difflib 0.6 + 表情折 U+FFFC） |
| 水位 + 轮询 | `wechatauto/guia.py:2294`、`:2319`、`:2337` |
| 幂等闸 | `wechatauto/guia.py:2089`（回车**前**置 `_send_attempted`） |
| 写动作节流 | `wechatauto/rhythm.py:289` |
| 进程锁 | `wechatauto/utils/lock.py`（注意：非跨进程） |

## 附录 B：本项目关键落点

| 文件 | 现有关键点 |
| --- | --- |
| `resources/ps/wechat-inject.ps1` | `:230` 键盘归属守卫、`:277` phase 写入、`:376` 前台四段阶梯、`:445` 遮挡检测（2 点）、`:487` Open-WxSession、`:712` Invoke-SendText、`:758` 正文闸、`:775` Invoke-SendFile（无校验） |
| `resources/ps/wechat-ocr.ps1` | `:188` 搜索框结构锚点、`:250` Test-WxShortBodyLanded（新增）、`:266` Test-WxComposerHasBody、`:338` Test-WxTextLanded（`:348` 曾是 2 字必败点）、`:374` Test-WxPointOwned（新增）、`:395` Resolve-WxClickPoint（不再静默改点）、`:422` Select-WxSearchRow |
| `resources/ps/wechat-window.ps1` | `:84` 窗口打分、`:111` 按 PID 分实例 |
| `src/main/services/wechat/injector.ts` | `:97` 调 PS、`:101` 30s 硬超时、`:112` 错误翻译、`:199` 30 字截断、`:226` phase 判读 |
| `src/main/services/send/sendService.ts` | `:63` 队列、`:129` verifySend（`:145` 120s 宽窗）、`:163` verifyFileSend、`:199` 重试正则、`:222` drain |
| `src/main/services/send/guard.ts` | `:49` 目标唯一性、`:134` 同会话连发、`:163` 内容重复、`:191` 文本比对 |
| `package.json` | `:49` test:win、`:50` test:all（未包含 test:win） |

## 附录 C：术语

- **gate byte / 热激活**：Qt 在响应 `WM_GETOBJECT` 前检查进程内的一个运行时布尔量（QAccessible active）。冷启动为 0 时 UIA 只能拿到 `Qt51514QWindowIcon` 外壳；热写成 1 后当前进程立即返回 `mmui::` 控件树。**不重启、不注入、不挂钩子、不改代码段**。
- **mmui**：微信 4.x 自绘 UI 的无障碍类名前缀（`mmui::MainWindow`、`mmui::ChatMasterView`、`mmui::XTableView`、`mmui::ChatInputField` 等）。
- **水位（watermark）**：发送前记录的"该会话消息最大 `sort_seq` + 最近若干 `(sort_seq, local_id)` 身份集合"，用于判定发送后是否出现新的我方消息。
- **U+FFFC**：对象替换符。微信输入框把图片/文件/表情渲染成该字符，是"附件已在草稿里"的可靠信号。
