# 朋友圈 UIA 自动化：可移植说明与工作量评估

> 范围：在**本项目**（wechat-cs-desktop，Electron + TS + PowerShell 注入栈）里新增“朋友圈界面操作”（定位、点赞、评论、回复）。
> 参考实现：D:\software\a_data\wechatauto-replica\wechatauto\moment.py（3970 行，Python + uiautomation + pyautogui + OpenCV）。
> 证据日期：2026-12-04。参考实现按其 4.1.13 / 4.2.x 实测描述；本项目现状按当前工作区代码核对（本次未修改任何代码）。

---

## 0. 三句话结论

1. **参考实现是“真 UIA”，不是 OCR 猜坐标。** 它能在朋友圈里定位到某一条动态、再点赞/评论，靠的是“热激活 mmui 控件树 → 用数据库当标尺滚动对齐 → 每个写动作都有独立验证”。这套骨架可以搬。
2. **本项目已经具备底座的三分之二**：gate 字节扫描与写入（wechat-uia.ps1）、四级抢前台、拟人点击 + 落点归属复验、整窗截图 + 系统 OCR（带包围盒）、像素抽样差分、跨进程互斥锁、用户空闲等待。缺的是 **UIA 常驻遍历**、**滚轮/右键**、**朋友圈域服务**。
3. **建议先做“定位 + 点赞”闭环（8–11 人日）**，评论再加 4–6 人日；“回复某人评论”单独评估（2–3 人日，且是最容易出错的一环）。**不做发朋友圈**（参考实现也已放弃）。

---

## 0.1 P0 实测结果（2026-12-04，WeChat 4.1.13.7）

结论：**当前客户端不暴露 MMUI 控件树，UIA 路线在本机不可用**。不是脚本或权限问题，是微信这个 build 没有把控件发布出来。

现场数据（`scripts/moments-uia-spike.ps1`，只读 + 用完还原）：

| 项 | 值 |
| --- | --- |
| 运行中的客户端 | 4.1.13.7（DLL 196,448,304 B，2026-08-13）；目录里另装了 4.1.13.12（196,834,352 B，2026-09-04），启动器版本已是 4.1.13.12，**但仍在跑更新前的旧进程** |
| gate 扫描 | 342ms，3 个候选 RVA；候选 181134952 把根类从 `Qt51514QWindowIcon` 改成 `mmui::MainWindow`（另两个无效果） |
| 控件树 | 根节点下 **只有 1 个后代**：`MMUIRenderSubWindow`（自绘渲染面）；RawView 走查同样只有它 |
| 等待与激活 | 轮询 3.5s 不增长；AppActivate + Ctrl+F 开搜索后仍为 1 |
| 生产探针 | `wechat-uia.ps1 -Action probe` 判定 `supported=false, descendants=1, restored=true` —— 应用本身早已把 UIA 视为不可用 |

含义：

- 参考实现依赖的 `mmui::SNSWindow` / `mmui::TimeLineListView` / `TimeLineCell` 在这台机器上**一个都不存在**，P1 之后的所有设计失去前提；
- 本应用现有的发送链路走 OCR 是正确选择，没有"UIA 可用但没用"的遗漏；
- 唯一还没排除的变量是**版本**：装在盘上的 4.1.13.12 是参考项目文档标注验证过的那个 build，而当前跑的是旧进程。重启微信加载 4.1.13.12 后必须复测；若那时仍是 1 个节点，本计划应判定为"阻塞"，而不是加人日硬做。

复测命令（只读，跑完自动还原字节/隐藏窗口）：

```
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/moments-uia-spike.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/moments-uia-spike.ps1 -RawView   # 连原始视图一起走查
```

判读：`materialized=true` 且 `descendants > 1` 才算通过；`descendants=1`（只有 MMUIRenderSubWindow）即不通过。

## 1. 参考实现解剖

### 1.1 运行时前提

朋友圈点赞/评论是**服务端行为**，只能走界面。参考实现的前提链条：

1. 运行中的 Weixin.exe 冷启动时只暴露 Qt51514QWindowIcon 空壳；
2. 扫描 Weixin.dll 找到 Qt accessibility gate 的 1 字节状态位并写 1（不重启进程、不注入代码）；
3. 该字节生效后，UIA 树物化为 mmui::* 控件；
4. 之后所有定位——时间线列表、动态 cell、“…”后面的浮层按钮——都从这棵树里读。

没有这棵树时 WeChat.Moment 直接返回 None，不做 OCR 降级。锁屏、窗口不在前台、被别的窗口压住，动作会失败而不是“猜着点”。

### 1.2 控件契约（最值得照抄的部分）

| 对象 | 定位规则 | 备注 |
| --- | --- | --- |
| 朋友圈容器（旧版独立窗） | 顶层窗口 ClassName == mmui::SNSWindow | 4.1.12 之前的布局 |
| 朋友圈容器（4.x 合并布局） | 从主窗句柄 BFS 找 mmui::SNSContentView，再退 mmui::TimeLineListView | 内容嵌在主窗子树里 |
| 时间线列表 | ControlType == ListControl 且 ClassName 含 TimeLineListView / Moment，或 AutomationId 含 moment | 兜底：ListControl 直接子元素里有 Name == 评论 |
| 动态正文 cell | ListItemControl / CustomControl；ClassName 含 ContentCell / GridImageCell / AdNormalCell / AdBaseCard | 4.2.0 起带图帖与广告帖换了类名，白名单必须跟上 |
| 装饰性 cell | Name 为空、等于 评论/评论区、或匹配 ^余下\d+条$ | 必须剔除，否则会当成一条动态 |
| 评论区 cell | mmui::TimelineCommentCell，Name 只有“评论区”、零子节点 | **文字不进 UIA 树**，要读赞/评只能截图 OCR |
| “…” 按钮 | **没有 UIA 节点**（自绘）→ 在 cell 矩形内做多尺度模板匹配 | 模板 moments_more_dark.png / moments_more_light.png |
| 浮层“赞 / 评论 / 取消” | 从 UIA 根节点深度优先搜索，Name **精确等于**文案的 ButtonControl（深度上限 40） | 不限定在 cell 内，因为浮层是独立覆盖层 |
| 评论输入框 | 深度搜索 EditControl，Name 含“评论”或为空；**坐标可能为 (0,0,0,0)** | 坐标为 0 时假定“点评论后已自动聚焦” |
| 评论“发送”按钮 | **自绘**，没有 UIA 节点 → 模板匹配 moments_send.png | 区域＝时间线视口底边往上 320、往下 88 |
| 旧版独立评论窗 | 顶层 ClassName == Qt51514QWindowToolSaveBits，子节点里有 ButtonControl Name=发送 | 旧版可用；新版走上面的浮层 |
| 旧版操作菜单 | 同一 Qt51514QWindowToolSaveBits 窗口，子按钮 Name ∈ {赞, 取消, 评论} | 新版首选浮层，菜单是兜底 |

参考行号：容器/列表 moment.py:473-519、583-618；装饰 cell 180-199；类名白名单 189-190；“…”模板 1346-1397；浮层搜索 1631-1683；输入框 1776-1800；发送模板 1823-1894；旧窗口 2787-2942。

### 1.3 cell 文本解析规则

微信在两种布局下给 cell 的 Name 形状不同，解析要分叉（moment.py:274-408）：

- **多行**（旧布局）：第一行＝昵称；包含N张图片 → 图片数；以“赞”开头 → 点赞行；某行恰好等于“评论” → 其后全部是评论；含“广告” → 广告标记；命中时间正则 → 时间；其余 → 正文。
- **单行摘要**（4.1.13 合并布局）：昵称 正文片段 包含N张图片 39分钟前。
  - 时间取**最靠右**的匹配（刚刚 / N分钟前 / N小时前 / N天前 / 昨天 / 绝对时间）；
  - 去掉媒体标记（包含N张图片、视频）；
  - 第一个 token 当昵称，其余当正文片段（长文会被微信截断成摘要）。
- **评论行**：作者 回复 被回复者：内容 或 作者：内容，正则拆出 reply_to（moment.py:221-249）。
- **点赞行**：去掉“赞”前缀后按语言表里的分隔符（中文顿号）切分（202-218）。

> 这套解析是“字符串启发式”，不是结构化数据。它对昵称含空格、正文以数字开头等边界很敏感——参考实现专门做了“用 DB 权威昵称边界回填”的补丁（1014-1034）。移植时这部分应当做成**纯函数 + 固定夹具测试**，而不是散落在流程里。

### 1.4 定位算法：用数据库当标尺

这是整套实现里最巧的一层（moment.py:1079-1272）。朋友圈时间线是虚拟列表，滚一屏才加载一屏，光靠“一直往下翻”无法判断还有多远。参考实现的做法：

1. 从 sns.db 取一份**有序列表**（最新在前，最多 500 条）当“尺子”；
2. 每次读屏后，把最顶部可见 cell 对齐到尺子的某个索引 pos：先按“DB 的昵称+正文（去空白）是否为 cell Name 的连续子串”，再按 昵称|正文前12字 签名，最后按“同昵称 + 正文前10字互相包含”；
3. diff = target_idx - pos：正数表示目标更旧 → 向下滚；负数 → 向上滚；
4. 按距离自适应步长：|diff| ≤ 3 滚 2 格、≤20 滚 3 格、≤60 滚 5 格、其余 7 格；
5. 防震荡三件套：
   - 反向（向上）最多 1 次，超过就改**只向下**扫描；
   - 接近目标索引（|diff| ≤ 3）但连续 4 屏没命中 → 也转单向；
   - 顶部指纹（前 3 个 cell 的 Name + 几何）连续 3 屏不变 → 先反向“解锁”一次，仍不变就判定到底并放弃；
6. 命中后还要“稳住句柄”：矩形为 (0,0,0,0) 说明 cell 被回收，按 昵称+正文+时间 在同屏重新认领，认不回就放弃（宁可不点，也不给另一条点赞）。

关键常量：最多 300 屏、接近阈值 3、每屏后 sleep 0.2–0.25s、滚轮一格 120、每格间隔 0.05s、滚动前必须确认前台。

“本条是否完整可见”的判据也很讲究（877-939）：**下一条朋友圈 cell 已经出现在本条下方**即停；只有当本条是最后一条（永远没有下一条）时，才退回“底边距视口 40px”的像素余量判据。

### 1.5 三个写动作的验证链

**点赞**（1719-1739、2280-2296）：

```
确保前台 → 在 cell 内模板匹配 “…” → 点击（含 hover 停顿）
        → 验证浮层：右缘 200px 带状区域像素变化 ≥ 5%
                     或 UIA 里出现 Name=赞/评论 的 Button
        → 点“赞”（取消赞先找“取消”再找“赞”）
        → rhythm.gate(like) 拟人节流
```

验证失败不会静默返回 True（1590-1628）：先重试点击，再试 hover 展开，再试 UIA InvokePattern 直接触发 cell 内按钮，最后才进入下一轮微调滚动，最多 8 轮。

**评论**（1742-1894、2298-2334）：

```
“…” → 点“评论” → 尝试聚焦输入框（失败不致命，假定已聚焦）
     → 剪贴板 + Ctrl+V → 在视口底部区域模板匹配“发送” → 点击
     → rhythm.gate(comment)
```

发送按钮匹配参数：区域 = 时间线视口 bottom-320 起、高 320+88；多尺度 0.7–1.2；NCC 阈值 0.55。它贴的是视口**内侧底边**——早期版本按“视口下方”找，永远匹配不到。

**回复某人**（2340-2467）：点目标评论的 TextControl → 输入 → 发送；退路是“评论区矩形截图 + OCR 按行匹配作者”。这是全套里最脆的一条，因为评论行本身不在 UIA 树里。

### 1.6 失败与重试策略总表

| 阶段 | 成功判据 | 失败处理 | 上限 | 放弃后的语义 |
| --- | --- | --- | --- | --- |
| 确认前台 | GetForegroundWindow == 主窗 | SetForegroundWindow 轮询；仍不行点标题栏（先校验落点 PID） | 2s，每 0.3s | 返回 False，**不点击** |
| 找列表 | 命中上述 ListControl 规则 | 0.3s 轮询重建 BFS | 3s | MOMENTS_LIST_NOT_FOUND |
| 读 cell | 能取到 Name 与矩形 | 跳过异常 cell | — | 空列表视为未加载 |
| 滚动 | 滚轮已发出且落点属于微信 | 光标未落位重试 8 次；落点不是微信则**不发滚轮** | 8×0.05s | 返回 False，不盲目滚 |
| 目标命中 | publisher 精确或 keyword 子串 | 继续按标尺滚动 | 300 屏 | MOMENTS_TARGET_NOT_FOUND |
| cell 句柄失效 | 矩形非零 | 同屏重认领；再滚入视野一次 | 1 次重认领 | MOMENTS_CELL_STALE |
| 滚动卡死 | 指纹变化 | 反向解锁一次 | 1 次 | 判定到底，放弃 |
| “…” 定位 | 模板 NCC ≥ 0.65（多尺度） | 微调滚动后重试 | 8 轮 | MOMENTS_MORE_NOT_FOUND |
| 浮层弹出 | 像素 diff ≥ 5% **或** UIA 见“赞/评论” | 重试点击 → hover 1.5s → UIA Invoke 0.8s | 8 轮 | MOMENTS_MENU_NOT_OPENED |
| 点“赞” | 找到浮层按钮 | 取消赞先找“取消”再找“赞” | 2.5s 内轮询 | MOMENTS_LIKE_FAILED |
| 评论输入 | 浮层“评论”可点 | 失败退回旧独立评论窗 | 1 次回落 | MOMENTS_COMMENT_BOX_NOT_FOUND |
| 发送 | 模板 NCC ≥ 0.55 并点击 | 不回落到旧窗（避免发两遍） | 单次 | MOMENTS_SEND_NOT_FOUND |

### 1.7 参考实现的隐含假设（本项目不完全成立）

- **独占桌面**：全程抢前台、真实鼠标点击；本项目是和人工客服抢同一块屏幕。
- **只有单个微信实例**：参考实现按一个主窗句柄工作；本项目已有“多实例检测 + 拒绝”的策略。
- **像素尺度稳定**：模板匹配靠多尺度兜分辨率差异，但 DPI 切换、深色主题、字体缩放都会让 NCC 掉下去。
- **UIA 树一直活着**：参考实现把 gate 字节留着不回滚（进程退出也不管）；本项目探针是“测完必须还原”。

---

## 2. 本项目现状

| 能力 | 现状 | 证据 |
| --- | --- | --- |
| gate 字节扫描 + 写入 + **还原** | 已有（扫描 RVA → 写 1 → 读树 → 无论成败还原 → 按 DLL 身份缓存） | resources/ps/wechat-uia.ps1:376-455 |
| UIA 树遍历/常驻 | 缺。只有 Descendants.Count 和根 ClassName；脚本 dot-source 会直接执行探测 | 同上 407-418 |
| 抢前台 | 已有。四级阶梯（普通激活 → ALT 骗前台 → AttachThreadInput → ForceForeground），每次读回验证 | wechat-inject.ps1:430-469 |
| 托盘隐藏恢复 | 已有 Restore-WeChatWindow（SW_SHOW + SW_RESTORE） | 422-426 |
| 遮挡检测 | 已有 Get-WxCoveredBy 六点探测 + Test-WxBenignOverlay | 505-570、wechat-ocr.ps1:599-653 |
| 拟人单击 + 落点归属复验 | 已有 Invoke-WxClick（多段移动 + 抖动 + 按下停留；点击前复验 PID） | wechat-ocr.ps1:912-951 |
| 双击 / 右键 | 缺。只有单击左键 | wechat-ocr.ps1:912 |
| 滚轮 | 缺 | — |
| 窗口截图 | 已有 Get-WxWindowShot（整窗、2× 放大、PNG 路径；无任意矩形/字节接口） | 849-873 |
| 区域像素抽样 + 差分 | 已有 Get-WxDraftSignature(Rect) / Get-WxSignatureDiff / Wait-WxDraftChange | 690-781 |
| OCR（带包围盒） | 已有 Get-WxOcrLines（Windows.Media.Ocr zh-Hans，返回 text/x/y/w/h，单位为窗口像素） | 876-905 |
| 模板匹配 / 图像相似度 | 缺（不引 OpenCV，也没有现成 Node 图像库） | package.json 依赖 |
| 用户空闲等待 | 已有 Wait-WxUserIdle（默认 1.2s 空闲、8s 超时） | wechat-inject.ps1:363-371 |
| 跨进程互斥 | 已有 send.lock + 队列（同一块桌面只能有一个写入者） | send/lock.ts、lockLogic.ts |
| 动作期间压低本应用窗口 | 已有。注入前后最小化/恢复（避免自家窗口挡住微信） | injector.ts:194-220 |
| 朋友圈数据库只读 | 已有 snsService / snsParse（正文、媒体、赞、评、时间） | services/wechat/snsService.ts、shared/sns.ts |
| 朋友圈 UI | 已有。客户抽屉里的只读动态列表 | renderer/src/pages/CustomersPage.tsx |
| 审计表 | 只有 send_log（会话消息语义，参与日限/连发/内容重复风控）；无朋友圈动作表 | db/schema/base.ts:44 |
| 能力探测接线 | 已有。连接微信时 ensureUiaCapability()，设置页显示状态 | ipc/wechatHandlers.ts:16-24、SettingsPage.tsx:486 |
| PS 自检基建 | 已有 scripts/*-selftest.ps1 + test:win（dot-source + 夹具 + Check） | package.json:50、scripts/wechat-ocr-selftest.ps1 |

结论：**硬底座齐了，缺的是“朋友圈域”本身**。最贵的一项（gate 扫描与写入）已经能用，且比参考实现的安全姿态更好（用完还原）。

---

## 3. 移植设计

### 3.1 两个方向性决策

**决策 A：不引入模板匹配，用 UIA + OCR 替代。**
参考实现用 OpenCV 是因为它当时只能“看屏幕”。本项目有两条更硬的路：

- “发送”：按钮上有文字，直接 Get-WxOcrLines 找 text == 发送，取框中心点击；再退 UIA Button Name=发送；再退 Enter（仅旧版独立窗，那里有真实按钮）。
- “…”：优先 UIA 找 cell 内第一个可见 ButtonControl 并 InvokePattern.Invoke()；失败右键 cell（需新增约 15 行 mouse_event 右键）；再失败用“cell 右缘、昵称行高度”的几何兜底。三档都不需要图像资源。

代价：比模板匹配少一层“像素级确认”，所以**浮层验证必须保留**（UIA 见“赞/评论”或 Get-WxSignatureDiff 对右缘带状区域前后对比）。

**决策 B：不做常驻进程，一次 execFile 跑完一个高层动作。**
与现有 injector.ts 的契约一致（单行 JSON、稳定错误码、超时兜底）。代价是搜索循环与解析必须写在 PS 里；收益是没有生命周期、编码、并发三摊新问题。超时按动作给：定位/点赞/评论 180s（评论要先定位，之后才是输入与发送；现有发送是 45s）。若后续需要进度条，再升级为常驻 worker（协议见 §3.3 附注）。

**参考做法 → 本项目替代**（移植时逐条对照，避免把 Python 的临时手段一起搬过来）：

| 参考实现 | 本项目替代 | 说明 |
| --- | --- | --- |
| pyautogui 点击 / 移动 | Invoke-WxClick | 拟人轨迹 + 点击前落点归属复验，比 pyautogui 更严 |
| cv2 多尺度模板匹配 | OCR 文本定位 / UIA 节点 / 右键菜单 | 三档降级，无图像资源、无 OpenCV 依赖 |
| numpy 像素差分 | Get-WxDraftSignature + Get-WxSignatureDiff | 现有函数，按矩形抽样即可 |
| Python 直读 sns.db | Node 读库后写标尺 JSON | 数据库知识留在 TS，PS 只做对齐 |
| rhythm.gate 拟人节流 | 现有 jitter/pause + TS 频控 | 频控放在业务层，PS 不管策略 |
| 异常文本 + 日志猜原因 | 稳定 code + 阶段字段 | 与现有 RETRY_POLICY 的判据一致 |

### 3.2 模块与文件清单

| 文件 | 职责 | 预估 |
| --- | --- | --- |
| resources/ps/wechat-uia-lib.ps1（重构自 wechat-uia.ps1） | 把 PE 扫描、WriteByte、树探测抽成函数；wechat-uia.ps1 变薄壳 | 迁移约 260 行 |
| resources/ps/wechat-uia.ps1 | 保留 status / probe / selftest 三个 action，行为不变 | 200 → 80 行 |
| resources/ps/wechat-moments.ps1（新） | nav / list / find / like / comment / comments；含滚轮/右键、cell 解析、标尺对齐、浮层验证 | 约 850 行 |
| scripts/wechat-moments-selftest.ps1（新） | 夹具驱动：两种布局的 cell 解析、装饰 cell 过滤、标尺对齐、失败判定 | 约 220 行 |
| scripts/fixtures/wechat-moments-cells.json（新） | 真实抓取的 cell Name 样本（脱敏） | 约 60 行 |
| src/main/services/wechat/momentsPs.ts（新） | execFile 封装、按动作超时、JSON 解析、错误码映射 | 约 120 行 |
| src/main/services/wechat/momentsRuler.ts（新） | 从 snsService 生成标尺（纯函数，可测） | 约 90 行 |
| src/main/services/wechat/momentsService.ts（新） | 编排：锁 → 空闲等待 → 能力检查 → 调 PS → DB 回读验证 → 审计 | 约 240 行 |
| src/main/db/schema/base.ts + repos/momentActionLog.ts | moment_action_log 表与仓储 | 约 60 行 |
| src/main/ipc/momentsHandlers.ts（新） | cs:moments:act / cs:moments:status（handler 内 try/catch，返回 {ok:false,error}） | 约 40 行 |
| src/main/index.ts | 在 whenReady 的注册区调用 registerMomentsHandlers() | +2 行 |
| src/shared/api.ts / types.ts / sns.ts | 桥接口与类型 | 约 50 行 |
| src/preload/index.ts | 挂 cs.moments（对象按 PreloadApi 编译，漏改即编译失败） | 约 15 行 |
| renderer/.../CustomerMomentsPanel.tsx（或改 CustomersPage） | 每条动态“赞 / 评论”按钮 + 确认框 + 结果 toast | 约 150 行 |
| scripts/moments-ruler-selftest.mjs（新） | 标尺与解析的纯函数测试 | 约 120 行 |

合计约 **2.3k–2.6k 行**（PS 约 1.3k，TS/TSX 约 0.7k，测试约 0.4k）。

### 3.3 数据契约

调用（Node → PS）：

```
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <res>/ps/wechat-moments.ps1
  -Action like -Publisher "张三" -Keyword "开业" -RulerPath <tmp>/ruler.json
  -MaxScreens 120 -IdleTimeoutMs 8000 -ShotDir <tmp>/moments-20261204-...
```

标尺（Node 写好，PS 只读）：

```json
{ "wxid": "wxid_abc", "self": "我的昵称",
  "posts": [ { "i": 0, "nickname": "张三", "text": "开业大吉…", "ct": 1764800000 } ] }
```

成功（stdout 最后一行，与现有脚本一致）：

```json
{ "ok": true, "action": "like", "code": null,
  "matched": { "i": 7, "nickname": "张三", "time": "2小时前" },
  "screens": 9, "elapsedMs": 18432 }
```

失败：

```json
{ "ok": false, "action": "like", "code": "MOMENTS_MENU_NOT_OPENED",
  "stage": "open_more", "screens": 3, "elapsedMs": 9210,
  "detail": "no float after 8 attempts", "shotDir": "…" }
```

约定：**单行 JSON、其余输出走 stderr、失败也退出码 0**（由 ok/code 表达）。PS 5.1 对无 BOM 文件按 ANSI 解析，脚本保持 ASCII，中文文案用码点构造或从夹具 JSON 读（wechat-ocr.ps1 已是这个写法）。

附注（若以后转常驻）：stdin 每行一个 {id,cmd,...}，stdout 每行一个 {id,ok,...}；TS 侧维护 pending map；生命周期里 gate 只在首条命令时打开、quit 时还原。

### 3.4 PS 侧主流程（like）

```
1  解析参数、读标尺、找微信实例（复用 Get-WeChatWindowInstances）
2  若 UIA 未物化：扫描/读缓存 → 写 gate 字节 → 校验 mmui → 记录“本次由我打开”
3  Focus-WeChatWindow（含托盘恢复、遮挡清理）；必要时把本应用窗口最小化
4  若当前不在朋友圈页：点“发现”→点“朋友圈”→等 TimeLineListView 出现（3s）
5  循环（≤ MaxScreens）：
    a  读 ListControl 直接子项 → 过滤装饰 cell → 解析 Name
    b  若命中 Publisher/Keyword → settle（矩形非零；否则重认领）→ 跳出
    c  对齐顶部 cell 到标尺 → diff → 方向/步长（含防震荡状态机）
    d  先确认前台 → 在视口中心滚轮 → sleep 0.22–0.25
6  定位 “…”：UIA Invoke → 右键 → 几何兜底，最多 8 轮，每轮失败微调滚动
7  验证浮层：UIA 见“赞/评论” 或 右缘带状区域像素 diff ≥ 5%
8  点“赞”；关闭浮层（Esc）
9  输出 JSON；finally 里还原 gate 字节（仅当本次由我打开）
```

第 9 步很重要：参考实现不回滚，本项目探针的语义是“必须还原”。建议**动作结束即还原**——多开一秒就多一秒影响用户其它读屏软件的风险。

### 3.5 TS 侧编排

```
take send lock（同一块桌面只允许一个写入者）
  → Wait-WxUserIdle（人正在打字就让路，不抢）
  → 能力检查：uiaCapability 必须 supported 且 identity 与当前 DLL 一致
  → 写标尺 → 调 PS（按动作超时）→ 解析
  → 成功则 DB 回读验证：like 看自己是否出现在 likes；comment 看评论内容
    （3 次 × 1.5s；DB 未更新记 verified=0，不判失败）
  → 写 moment_action_log
  → 释放锁
```

失败码与处理（TS 只看 code，不看文案）：

| code | 含义 | 是否重试 | 用户可见提示 |
| --- | --- | --- | --- |
| MOMENTS_UIA_UNAVAILABLE | 客户端不支持/树没物化 | 否 | 该微信版本不支持界面操作，请用只读 |
| MOMENTS_MULTI_INSTANCE | 多个微信实例 | 否 | 请只登录一个微信 |
| MOMENTS_USER_BUSY | 用户正在操作 | 否（提示稍后） | 你正在使用微信，本次已让路 |
| MOMENTS_WINDOW_COVERED | 窗口被遮挡且无法置顶 | 否 | 朋友圈窗口被挡住 |
| MOMENTS_NAV_FAILED | 进不去朋友圈页 | 1 次 | 请手动打开朋友圈后重试 |
| MOMENTS_LIST_NOT_FOUND | 找不到时间线 | 1 次 | 朋友圈还没加载出来 |
| MOMENTS_TARGET_NOT_FOUND | 标尺内找不到 | 否 | 没翻到这条动态 |
| MOMENTS_CELL_STALE | 控件回收且认领失败 | 否 | 朋友圈列表刚刷新，请重试 |
| MOMENTS_MORE_NOT_FOUND | “…” 定位失败 | 否 | 找不到这条动态的操作菜单 |
| MOMENTS_MENU_NOT_OPENED | 浮层没弹出 | 否 | 操作菜单没弹出来 |
| MOMENTS_SEND_NOT_FOUND | 发送按钮没识别到 | 否 | 找不到“发送”按钮 |
| MOMENTS_TIMEOUT / SCRIPT_ERROR | 进程层 | 否 | 操作超时/脚本异常 |

重试原则：**跨轮次不自动重试**。动作是公开可见的写操作，重试等于放大风险；让用户看到失败原因并决定。这与现有 RETRY_POLICY（只查 code 表）保持一致。

### 3.6 闸门与审计

- **确认**：评论必须弹确认框（显示目标昵称 + 正文摘要 + 评论内容）；点赞允许“确认一次、连续 N 条”。
- **频控**：配置项 moments.likePerMinute（默认 6）、moments.commentPerHour（默认 10）、moments.dailyCap（默认 100），超限直接拒绝并写审计。
- **范围**：只允许对“客户抽屉里可见的、属于当前账号的”动态操作；不做全自动巡航。
- **既有闸门要复用**：inject.enabled、send.halted、发送队列上限、跨进程锁。注意 securityPolicy.ts **不是**写入闸门（它只管敏感配置键与截图目录清理）。
- **锁的持有时间**：定位最多可翻 300 屏（约 2–3 分钟），如果全程持 send.lock，人工发送会排队到超时。建议持锁但把默认 MaxScreens 压到 60（约 30–40s），锁等待超过 5s 直接放弃并提示“稍后再试”；宁可少点一次赞，也不要把客服的消息卡住。
- **审计**：moment_action_log(id, wxid, moment_id, action, content, result, code, verified, created_at)。**不要复用 send_log**：它的 result=sent 参与日限计数与同会话风控，混入朋友圈会把统计和拦截判据一起污染。保留期沿用 housekeeping（默认 90 天）。

---

## 4. 工作量评估

假设：1 名熟悉该栈的工程师，参考实现可读，真机可反复试验；人日为净开发时间，不含评审等待。

| 阶段 | 内容 | 人日 | 关键风险 |
| --- | --- | --- | --- |
| **P0 可行性** | 复用现有 gate 探针：写字节后**暂不还原**，用 AutomationElement 读时间线 5 个 cell 的 Name/矩形，打印后还原。只读，不点任何东西 | 0.5–1 | 目标微信版本的树结构是否与参考一致 |
| **P1 导航 + 读取** | gate 常驻（本次会话）+ 还原；nav（发现→朋友圈）；list（找 ListControl、过滤装饰 cell、解析）；脚本骨架 + JSON 契约 | 2–3 | 合并布局入口差异；cell Name 形状 |
| **P2 定位 + 点赞** | 标尺生成 + 对齐；滚动（滚轮注入、前台/落点校验、防震荡、卡死检测）；“…”三档定位；浮层验证；点赞/取消赞 | 3–4 | 滚轮落点归属；“…”是否有 UIA 节点 |
| **P3 评论** | 打开评论框、聚焦、剪贴板输入、OCR 找“发送”、发送后状态判定 | 3–4 | 自绘输入框焦点；发送按钮识别 |
| **P4 回复某人** | 评论行定位（UIA TextControl → OCR 行匹配）、点击、输入 | 2–3 | 最脆；建议默认关闭 |
| **P5 接线** | IPC / preload / 类型 / 渲染端按钮与确认框 / 审计表 / 设置项 | 2–3 | 与现有 send 锁和队列的互斥 |
| **P6 稳定性** | 多版本回归、托盘/遮挡/锁屏/多人操作、10 次连续点赞、日志与失败码校准 | 2–3 | 桌面状态组合爆炸 |

**结论**：

- 最小可用闭环（P0–P2 + P5 精简 + P6 一半）：**8–11 人日**
- 含评论（P0–P3 + P5 + P6）：**13–16 人日**
- 含回复与完整 UI/审计（全部）：**16–20 人日**
- 只做可行性验证（P0）：**0.5–1 人日**，且不动任何现有链路

> P0 已于 2026-12-04 执行，结论见 §0.1：**当前 build 不通过**。P1 之后的人日只有在"换 build 复测通过"之后才有意义；在现版本上投人日等于做一套永远找不到控件的代码。

参考量级：参考实现这套 UI 代码约 1400 行 Python（Moment 类 1170 行 + 浮层/菜单/对话框 280 行），PS 重写通常比 Python 长 30–50%，但本项目可以砍掉模板匹配与 OpenCV 相关的约 200 行。

---

## 5. 验收与测试

**离线（必须，进 npm run test:win / npm run test:moments）**

- cell 解析：两种布局的 Name、广告 cell、余下N条、空 Name、昵称含空格、正文以数字开头；
- 标尺对齐：连续子串、签名、同昵称退化三档各 2 例，外加“对不上”必须返回 null；
- 方向/步长状态机：给定 (pos, target, 历史) 输出 (direction, notches)，覆盖反向上限、单向兜底、卡死；
- 失败判定：浮层未弹、发送按钮未识别、句柄失效各返回固定 code。

**真机（人工 checklist）**

1. 连续点赞 10 条，作者各不相同，全部 verified；
2. 评论 3 条（短文本 / 长文本 / 含表情），DB 回读命中；
3. 微信托盘隐藏状态下发起 → 能自动拉起并完成；
4. 本应用窗口压在微信上 → 能置顶或明确拒绝；
5. 用户正在打字（IdleMs < 1.2s）→ 拒绝并提示“已让路”；
6. 双开微信 → 直接拒绝；
7. 锁屏 → 明确失败，不产生半截动作；
8. 取消赞 → 浮层里确实出现“取消”。

**回滚**：脚本级开关 + 设置项关闭；PS 文件独立，删掉不影响发送链路。

---

## 6. 明确不做 / 已知取舍

- **不做发布朋友圈**：参考实现已判定 4.x 自绘界面不可靠；收益低、风险高。
- **不做“全量抓取朋友圈”**：数据库路线已经能读全量，界面滚动抓取只用于“要操作的那一条”。
- **不做自动回复/自动点赞巡航**：这是公开可见的账号行为，必须人在回路。
- **默认不开放“回复某人”**：评论行不在 UIA 树里，归属靠 OCR 猜，错一次就是回复错人。
- **不做模板匹配**：少一层像素确认，用“浮层 UIA 存在性 + 像素 diff”补；如果后续发现“…”在目标版本上既无 UIA 也不响应右键，再单独补一个小模板（约 +1 人日）。

---

## 7. 附录

### 7.1 参考实现行号索引

| 主题 | 行号 |
| --- | --- |
| 时间/装饰 cell 判定 | 134–199 |
| 点赞/评论文本解析 | 202–249 |
| 单条动态解析 | 252–408 |
| 列表定位 | 464–519 |
| 容器定位（两种布局） | 583–618 |
| 滚动与指纹 | 711–798 |
| 句柄重认领 / 完整可见 | 835–939 |
| DB 标尺 | 942–1077 |
| 滚动定位主循环 | 1079–1272 |
| 模板匹配 | 1279–1397 |
| 浮层验证 / 前台 | 1399–1490 |
| “…”点击重试 | 1492–1628 |
| 浮层按钮搜索 | 1631–1705 |
| 评论打开/输入/发送 | 1742–1894 |
| 公开 API（Like/Comment/GetComments） | 1972–2345 |
| 评论 cell / 展开 | 2497–2561 |
| 旧版菜单 / 评论窗 | 2787–2942 |

### 7.2 需要跟进的类名清单（版本漂移的第一现场）

mmui::SNSWindow、mmui::SNSContentView、mmui::TimeLineListView、mmui::TimelineContentCell、mmui::TimelineGridImageCell、mmui::TimelineAdNormalCell、mmui::TimelineAdBaseCardImageCell、mmui::TimelineCommentCell、mmui::MainTabBar、Qt51514QWindowToolSaveBits。

建议把这串类名放进一个常量文件，并在启动时做一次“存在性探测”，缺失时降级而不是硬失败。
