# 私域运营助手 · 技术架构与实现要点

> 面向维护者：**为什么这么实现**、模块边界在哪、口径怎么定。产品能力与使用说明见 [README.md](README.md)。

---

## 1. 定位与技术栈

Electron 桌面应用：读本机微信数据 → 本地库与工作台 → AI 辅助（建议 / 提炼 / 复盘）→ 人工闸门后发送。

| 层 | 技术 | 说明 |
| --- | --- | --- |
| 桌面框架 | Electron 39 + electron-vite 5 | 主进程 / preload / 渲染三端构建；Node 要求 `>=22.12.0`（electron-vite 5 与自检的 `--experimental-strip-types` 两个下限取交集，后者需 ≥22.6）；包管理器 pnpm（`packageManager` 已钉版本） |
| 渲染端 | React 19 + TypeScript 5.9 + zustand 5 | 页面、状态管理（工作台 / 会话 / toast / 确认框） |
| 样式 | 手写 CSS + 语义设计 token | 双主题（默认深色赛博朋克 / 浅色可切）；token 唯一源 `assets/base.css`，控件基元 `ui-*` |
| 本地库 | better-sqlite3-multiple-ciphers 13 | cs.db（WAL）+ 打开微信加密库（兼容 SQLCipher / 明文） |
| 模型 | AI SDK v7（OpenAI 兼容） | 任意兼容 Base URL；预设 OpenAI / DeepSeek / 百炼 / 智谱 / Moonshot / 硅基流动 / 火山方舟 / Ollama |
| 其他 | 飞书 Node SDK（仅通知）、fzstd（zstd）、exceljs | — |
| 打包 | electron-builder 26 | win / mac / linux |

---

## 2. 进程架构与共享契约

```
主进程 main：窗口/托盘/菜单 + cs.db + 微信库解密读库监控 + 群问题引擎 + AI + 发送注入 + 飞书通知
   ▲ ipcRenderer.invoke                      │ webContents.send（事件推送）
preload：contextBridge 暴露 window.api.cs.*（实现即契约，见下）
   ▲
渲染进程 renderer：四个页面 + 设置 + 助理浮层 + zustand；只经 window.api 调 IPC，不直连任何库
```

**桥接口唯一真源**：`src/shared/api.ts` 定义 `PreloadApi`/`CsApi`，preload 以 `const api: PreloadApi = {…}` 对着它编译，
`src/preload/index.d.ts` 只剩 15 行（`window.api: PreloadApi`）。任何一边漏改都会**编译失败** ——
历史上出现过「实现加了方法、声明忘了同步」的漂移，这条约束是为此加的。

**版本错位防御**：preload 与主进程改动必须**完全重启应用**才生效（热更新只换渲染端）。
渲染端因此做了自检与降级：桥缺失时按钮保持禁用并在日志里给出提示；主进程较旧（新 IPC 无 handler）时调用会失败，重启应用即可恢复。

---

## 3. 目录结构

```
src/
├─ main/
│  ├─ index.ts                   入口：窗口/托盘/单实例锁/ct-media 协议/调度器起停
│  ├─ db/
│  │  ├─ database.ts             cs.db 单例（WAL、busy_timeout、mmap）
│  │  ├─ schema.ts               建表 + 增量列迁移（ensureColumn）+ 索引
│  │  └─ repos/                  数据访问：config / keyStore / issueRepo / teamRepo / chatRepo /
│  │                             customerRepo / sendLog / aiRunRepo …
│  ├─ ipc/                       按域注册 handler（见 §11）
│  └─ services/
│     ├─ wechat/                 解密/定位/读库/监控/注入/企微（见 §4）
│     ├─ feedback/               群问题闭环引擎（见 §5）
│     │  ├─ analyzer.ts          编排：读取窗口与水位、单群/全量分析、进度与取消、对外状态
│     │  ├─ shared.ts            消息/文本层公共件：消息→文本、发送人标签、证据合并、分段、读取窗口
│     │  ├─ ruleExtract.ts       规则提取（LLM 兜底：关键词聚类 + 末尾未回复）
│     │  ├─ llmExtract.ts        LLM 提取（分批消费、按段排版、行号回映射、归一化）
│     │  ├─ reconcile.ts         规则型跟进/收尾判定（归属式）
│     │  ├─ replyAttribution.ts  回复归属（纯函数，可自检）
│     │  ├─ textFilters.ts       噪音过滤：纯应答/事务性通知（纯函数，可自检）
│     │  ├─ groupScope.ts        群级监控开关（采购/供应链/内部群可排除）
│     │  ├─ issueSimilarity.ts   议题同一性判据（纯函数，阈值真实数据标定）
│     │  ├─ scheduler.ts         后台入口（定时器 + 库变更钩子）
│     │  └─ passes/              extract / settle 两条通道 + shared
│     ├─ ai/                     provider（模型通道）、suggest（建议）、agentLoop/agentTools（迷你 Agent）、
│     │                          workbench（引擎/工具/审批/工作区）、cap（能力注册表/软件包/工作区工具）
│     ├─ send/                   发送执行与闸门（队列/频控/熔断/闭环校验/审计）
│     ├─ search/                 历史消息索引器与可检索正文规则（见 §6.6）
│     ├─ lark/                   飞书通知：client（凭证/调用）、im（发消息）、contact/personMap（跟进人 → open_id）
│     ├─ media/                  图片 .dat 解密、表情、视频缓存、语音 SILK→WAV、密钥推导
│     ├─ export/                 会话/业务导出
│     ├─ logging.ts  paths.ts    统一日志、缓存分区与路径策略
│     └─ keyStoreService.ts      微信密钥（safeStorage）
├─ preload/                      contextBridge（index.ts 实现 + 15 行 index.d.ts）
├─ renderer/src/
│  ├─ App.tsx                    外壳：标题栏 + 左导航 + 页面区 + ToastHost/ConfirmHost/ErrorBoundary
│  ├─ pages/                     对话(Workbench) / 监控 / 客户 / 数据 / 设置；WorkbenchChat 仅作助理浮层主体
│  ├─ components/                workbench(消息面板/群问题面板/建议面板) · monitor(证据抽屉/状态徽标) · settings
│  ├─ stores/                    workbench / workbenchChat / toast / confirmDialog
│  └─ lib/                       customers / monitorMetrics(已迁 shared) / monitorChips / teamNames / ui / toolTimeline / imageFit / sessionAvatar
└─ shared/                       types.ts（领域类型）· api.ts（桥接口真源）· monitorMetrics.ts（BI 纯函数）
```

---

## 4. 微信数据接入

### 4.1 库解密与定位

微信 4.x 库为魔改 SQLCipher。分三层，纯计算与 IO 分离，纯的那层有自检覆盖：

- `services/wechat/crypto/sqlcipher.ts`（纯函数）：**页结构** 页 4096、reserve=80（IV 16B + HMAC-SHA512 64B）；页 1 前 16B 为 salt，加密区 `file[16:4016]`，解密后补写 `SQLite format 3\0`；页 N 加密区 `page[0:4016]`，IV 在 `page[4016:4032]`，HMAC 在 `[4032:4096)`。
- **密钥派生**：`AES key = PBKDF2-HMAC-SHA512(encKey, salt, iter=256000, dklen=32)`，逐页 AES-256-CBC（无 padding）；`verifyPage1` 先验页 1 的 HMAC，密钥不对立即失败（不再白解一整库）。
- `services/wechat/crypto/wal.ts`（纯函数）：解析 WAL 帧（32B 头 + N×(24B 帧头 + 4096B 页)）。**语义修正**：只有当「WAL 头 salt == 第一帧 salt」时才认为这是**当前日志**（可合并），此时才逐帧校验校验和、只应用到最后一个 commit 帧、按 `nTruncate` 截断；否则说明帧属于旧周期、主库已是最新，**一帧都不合并**。早期按「取头部 salt 连续段」的实现会把旧周期的页盖到新主库上，属于会读出错数据的静默错误 —— 真实数据上 20/20 个微信 WAL 都落在这个分支。
- `services/wechat/decrypt.ts`（IO）编排：`verifyWxDbKey` → 流式分页解密（`BATCH_PAGES=128`，不再整库进内存）→ **逐页 HMAC 校验**（`wechat.decrypt.verifyPages`，默认开）→ 合并 WAL → 合并后跑一次 `PRAGMA quick_check`（失败即丢弃合并结果回落主库）→ 写 `.part` 再 `rename` **原子落盘**。
- **为什么必须逐页校验**：AES-256-CBC 无 padding、页间独立，微信边写我们边读时，撕裂页会「正常解密」成垃圾数据，而副本的 mtime 比源库新 → 会被当成新鲜缓存长期使用（读出错数据的静默故障）。逐页 HMAC 是唯一能精确发现的判据（实测真实库 552/552 页匹配该布局：覆盖「加密区 + IV」+ 小端页号），失败即重解一次；仍失败则明确报「第 N 页校验失败」，**不落盘、不留坏副本**。
- **源库仍在写入时的闭环**：解密前后比对源库签名（主库 + WAL 的 size/mtime），变化就重解一次；仍变化则带 `staleSource` 标记返回（副本是某一时刻的一致快照）。源库本身已是明文库时（用户指向已解密副本）**直接只读打开源文件**，不需要密钥也不需要副本。
- **副本自愈**：明文副本打不开（半截写/坏页/新鲜度误判）→ 丢弃副本重解一次，避免「坏副本 + 判定新鲜」把某个库永久卡死。
- **明文副本**：落 `<cache>/db/<name>_<hash>.db`（以「源库路径 + key」的 md5 命名复用；历史目录 `wx-plain` 启动自动并入），只读打开、用完即关；写入前后有 `prunePlainDbCache` 按 `wechat.plainCacheMaxMB=3072` / `plainCacheMaxFiles=20` 收敛（防「解密副本把磁盘吃满」）。

缓存分区由 `paths.ts` 统一管理（**禁止硬编码子目录**）：
`db/` 明文库副本 · `media/<wxid>/` 附件解码产物（ct-media 映射根）· `files/` 渠道接收文件。
分区表只登记**真有人写**的用途：曾登记过 `tmp/` 与 `export/`，但存取函数零调用、导出实际走用户选定目录，已一并移除（避免「代码里的分区 ≠ 磁盘上的分区」）。

库定位 `dbLocator.ts` 兼容 `<root>/db_storage`、`<root>/<wxid>/db_storage`、`<root>/<wxid>_xxx/db_storage`，递归扫描 `msg_*.db / message_*.db`，加权定位 `session.db / contact.db / head_image.db`。

### 4.2 密钥管理

`keyStoreService.ts`：取 key 与用 key 解耦，渲染端只看到状态。

- 来源 `registry`（注册表，待探测）/ `import`（导入）/ `manual`（手填）；导入校验 64 位十六进制。
- 落库：`safeStorage.encryptString` 加密后存 `key_store`；**明文 key 只在主进程内存**。
- 状态机 `pending → valid / invalid`：`testKey` 以「试开真实库」验证并回写错误原因。

**库密钥：手动导入为准（自动获取已下线）**：

当前唯一入口是设置页「微信数据与密钥」里的**手动导入**：粘贴 64 位十六进制 → `keyStoreService.importKey` 落 safeStorage →
`testKey` 试开真实库（页 1 HMAC）→ 状态机 `pending → valid / invalid`；「一键接入」（§4.3）里的密钥输入框等价于「粘贴 + 校验 + 落库」一步到位。

**一个账号只有一把密钥（口令 vs 派生密钥，2026-09-18 实测校准）**：微信 4.x 的每个库文件自带独立的随机 16 字节 salt，
该库的 AES 密钥是 `PBKDF2-HMAC-SHA512(账号口令, 该库 salt, 256000, 32)` —— **口令是同一把，派生结果按库各不相同**，
所以设置页粘一次口令就能解开该账号的全部库。微信 4.1.11+ 改变的只是「内存里缓存什么」：它缓存的是**已派生好**的每库密钥
（`Config.Cipher`），于是内存扫描会按库列出 N 个互不相同的值 —— 那些是 KDF **之后**的结果，不是 N 把独立密钥；
PBKDF2 不可逆，它们无法被合并回口令（真机实测：19 个库 19 个不同派生值，按「口令语义」0/19 通过、按「派生密钥语义」19/19 通过，且没有任何一把能开超过 1 个库）。

因此导入校验会区分两种层级：`verifyPage1`（口令语义）失败后再试一次 `verifyPage1Raw`（跳过 KDF 的派生密钥语义），
命中就明确报「这是一把库派生密钥，只能解密它对应的那一个库，不是账号口令」，而不是笼统的「密钥不正确」——
两者都是 64 位十六进制，肉眼无法区分，这也是用户最容易踩的坑。派生密钥**不被接受**为账号密钥（它开不了其余库）；
取口令本身的唯一时机是钩住微信把密钥交给 SQLCipher 的那一刻（配套工具 `wechat-decrypt-cli` 的 `scan --method hook`）。

**每库派生密钥的导入（密钥环 `db_key_map`，2026-09-18）**：既然工具默认扫出来的就是每库派生密钥，设置页支持**直接导入它的密钥文件**
（`{ version: 2, passphrase?, keys: { "session/session.db": "<64hex>" } }`，版本 1 与平铺形态也认），
口令存 `key_store`、`keys` 存 `db_key_map`（新表，按仓库约定直接写在 `schema/base.ts`，无需 user_version 迁移）。
于是拿不到口令（hook 需要管理员权限）时整套派生密钥同样能跑通 —— 这正是 4.1.11+ 的常态，不该逼用户去找那一把口令。

- 取密钥统一走 `keyStoreService.resolveKeyForFile(wxid, filePath)`：**密钥环命中就用该库的派生密钥，否则回退账号口令**。
  `WxReaderContext.keyFor(file)` / `WxSession.keyFor(file)` 是它的绑定版本，读库侧一律 `openWxDbFile(file, ctx.keyFor(file))`，
  调用方不必关心密钥来自哪一层。标签匹配（`wechat/dbKeyLabels.ts`）与配套工具的 `resolveKeyForDb` 同语义：
  精确 → 路径以 `/<label>` 结尾 → 退化文件名，所以绝对路径也能对上 `session/session.db`。
- 解密层用 `crypto/sqlcipher.ts` 的 `resolveDbFileKeys(key, page1)` 把两种层级统一成「AES key + MAC key」：
  先按口令语义（`PBKDF2(口令, 该库 salt, 256000)`）试，再按派生密钥语义（**跳过 KDF，key 即 AES key**）试。
  注意 raw 模式下 MAC key 仍要用 salt 派生（salt 异或 0x3a、迭代 2），那是 salt 唯一还被用到的地方。
- 两种层级的**入口**不同，别混：设置页单个输入框只收口令（`verifyWxDbKey`，粘派生密钥会被识别并提示改用文件导入，
  因为一把派生密钥开不了其余库）；密钥环按库取密钥走 `verifyWxDbFileKey`（两层都接受）。
- `test:crypto` 覆盖：两种层级的解析与互相拒绝、派生密钥整页解密往返、标签匹配三级语义。

> **自动获取整条链路已按用户决定下线（2026-09-11）**，相关代码与依赖全部移除：内置原生组件（`wechat_key_tool.dll` + koffi + 打包配置）、
> 外部工具命令、自备组件协议、扫本机文件、第三方工具预设（chatlog/PyWxDump/wx_key/SharpWxDump 检测与参数模板）。
> 原因是「内置 DLL 在本机取不到 key，而其余来源要么靠猜参数、要么与手动等价」，留着只是维护面。

**下线前的实测记录（供将来重启这项工作时参考，避免重复踩坑）**：
- 运行环境：微信 4.x；本机同时存在 `C:\Program Files\Tencent\Weixin\{4.1.13.7, 4.1.13.12}` 两个版本目录，
  `Weixin.exe` 资源版本 4.1.13.12，但**实际在跑的核心是 `weixin.dll` 4.1.13.7**（只有它被加载进主进程）——判版本要看已加载的 DLL；
- 组件调用链本身是通的：`wkt_challenge` 返回 32B、Ed25519 签名 64B、**认证通过**（正确签名约 120ms 且消耗该次 challenge；
  全零签名与重放都是 0ms 瞬时返回空）——但 `wkt_scan_account_auth` 与 `wkt_scan_image_key_auth` 都返回空；
- 用组件作者自己的 CLI（同一 DLL、同一机器）复现同样失败，说明不是本仓集成问题；
- 最可疑的机制（从组件二进制里读出的字符串）：它含 `weixin.dll` + `module not found`，用的是
  `CreateToolhelp32Snapshot`/`Module32FirstW` + `ReadProcessMemory`，即**必须挑到那个加载了 `weixin.dll` 的进程**；
  而本机 5 个 Weixin 进程里**只有 1 个**加载了它（pid 30064，685MB/184 模块，其余 34–159 模块都没有），
  且组件 117ms 就返回空——更像在「模块查找」阶段退出，而非扫完几百 MB 内存；
- 因此若将来重启：先让组件**遍历所有 Weixin 进程、选中 `weixin.dll` 已加载的那个**（或由宿主选好进程再把 pid 传进去），
  并注意模块真实路径在版本子目录下（`...\Weixin\4.1.13.7\Weixin.dll`），不是 exe 同级。

> 另一条历史结论仍然成立：**自己写一套「盲扫内存取 key」不可行** —— 页 1 校验对每个候选都要一次
> `PBKDF2-SHA512(256000)`（实测 70ms/次），而派生 AES key 不在内存、原始密钥虽在但无可锚定结构（详见 §17）。

**图片密钥（另一套密钥）**：图片 .dat 的 V2 用 aes-128-ecb、V3 用整文件 XOR，与库密钥无关，历史上只能手填。`media/imageKeys.ts` 现在能从本机自动推导：扫 `*_t.dat` 缩略图模板（深度 ≤8、最多 64 个）反解 XOR 低字节（自校验 `y == x ^ 0xd9` + 多模板投票），再用 V2 模板密文做一次 AES 试探（解密后必须像图片）确认 AES key。入口 `cs:wx:deriveImageKeys`，设置页「自动推导图片密钥」一键回填；推导失败仍可手填。

### 4.3 解密一体化（体检 / 一键接入 / 预热）

`services/wechat/cryptoReadiness.ts` + IPC `cs:crypto:*` + 设置页「解密一体化」卡片。

为什么单独做一层：密钥、库解密、图片密钥、语音、转写、缓存单看都能用，但运营一台闲置机器时需要的是
「现在能不能用、不能用卡在哪一步、一键跑通」，而不是在设置页里逐项试。这层只做**编排与状态汇总**：

- `discoverAccounts()`：扫 `Documents\xwechat_files\*`（含 WeChat Files 兼容位），返回 **`accountId`（目录名）+ `wxid`（去后缀）**
  两个标识 —— 本应用历史上就用目录名当账号 id 存密钥（如 `wxid_xxx_7e0b`），只用派生 wxid 查会「明明有密钥却说没有」；两者与 `dir` 一起参与匹配；
- `accountReadiness(wxid)`：7 步体检（账号目录 / 密钥 / 主要库 / 图片密钥 / 语音 / 转写 / 缓存），每步给 ok·warn·fail·skip 与原因；
- `onboardAccount({wxid?, dbPath?, keyHex?})`：定位账号 → 密钥（**粘贴并过页 1 HMAC 才落库**；不粘贴则使用已导入的密钥）→ 推导图片密钥并写配置 → 预热解密 → 回体检；成功后由 IPC 层 `wxService.connect` 拉起监控与调度器；
- `warmupAccount(wxid)`：先解主要库（session / message_0 / message_fts），让「首次打开会话、首次分析」不再承担解密开销。

真机验证（本机）：体检各项 ok（message_0.db 554 页、图片 XOR+AES 齐、media_*.db 1 个 + 已缓存 WAV 9 条、媒体缓存 490 文件/28MB、归档 27MB）；
一键接入 7/7 步成功（预热 session 219ms/36 页、message_0 228ms/554 页）；**粘贴错误密钥 → 页 1 HMAC 拒绝且不动已存密钥**；不带参数也能自动发现账号跑通。

### 4.4 消息读取（`queries.ts` / `content.ts`）

- 会话列表读 `session.db`（兼容多表名），按 `sort_timestamp` 倒序，过滤系统号；enrich 补备注/昵称/头像/置顶/折叠。
- 消息读取：会话 id 经 md5 得表名 `msg_<hash>`，跨多个消息库合并去重，按 `(sort_seq, create_time, local_id)` keyset 分页。
- **增量读取**：`listMessagesSince` / `listMessages(..., sinceSeq)` 走 `WHERE sort_seq > ?`，SQL 侧过滤。
- **enrich 成本**：每页 enrich 都要开一次联系人库，因此大批量场景（群问题分析、上报同步）统一用 `skipEnrich` 读完整批再一次 `enrichMessages`。
- 发送人判定：Msg 表无 `is_send`，用 `real_sender_id` 对照 `Name2Id` 里「我的 rowid」。
- 内容解析：zstd 解压（magic `0xFD2FB528`）、XML/HTML 实体、按 `localType` 映射摘要（文本/图片/语音/名片/视频/表情/位置/文件/系统），提取图片 md5、语音时长、文件名大小。

### 4.5 库变更监控（`monitor.ts` + `watchService.ts`）

`fs.watch` 监听库目录 + 2s 轮询比对 mtime/size 兜底 → 500ms debounce → 广播 `cs:wx:dbChanged`（含 `sessionChanged`）并触发主进程提醒；按 wxid 管理生命周期，幂等。

---

## 5. 群问题闭环引擎（核心）

### 5.1 数据流

```
微信库 ──readGroupMessages(窗口+序号水位)──▶ 消息窗
   ├─ 主区：水位后的新行（含补录的旧时间行）──▶ LLM 分批提炼 / 规则兜底 ──▶ 议题(NewIssue)
   └─ 附录：每个 open 议题的锚点行 + 最近尾巴 ──▶ 供模型理解延续与闭环
议题 ──同一性判据(复用既有 key / 合并)──▶ upsert(cs.db: issue_feedback + _msg)
   └─ 规则跟进/收尾判定（归属式）──▶ follow_up / follow_up_at / last_reply_by / 静默收尾 / 超期搁置
```

### 5.2 提取

- **窗口与水位**：增量按水位（`msgTime` + `sortSeq` 双线单调推进），补录/回拨的旧时间消息也能读到；首次/重算按自然日窗口（默认 2 天），并向前扩展到 open 议题锚点（上限 14 天）。
- **LLM 分批**：主区按会话段（间隔 ≥15min 分段）切成 ≤200 行/批，逐批落库后再取下一批的「现存待办」提示；某批失败则从成功边界起用规则补读，杜绝高活跃群截断丢段。
- **规则兜底**：关键词命中按「同客户 + 同类型 + 60min 窗」聚成议题，另加末尾「客户留言无回复」兜底。
- **计数口径**：`count` = **真正新建**的行数（既有行更新不计），提示音/桌面通知/飞书推送据此触发。

### 5.3 跟进与收尾判定（规则管跟进、LLM 管闭环）

判定在 `reconcile.ts`，输入是消息窗 + 团队名单，输出是状态写入：

- **归属式回复判定**（`replyAttribution.ts`）：每条我方/团队消息归属给**最近一条客户消息的发送人**；议题只看「本议题客户名下、且不早于锚点」的回复。
  > 为什么不用「下一条客户消息即结束回合」：客户连发几句（补图/追问/@客服）极常见，回合会被截断，
  > 客服回复被漏掉，跟进状态永远不变（线上 issue 82 实测）。归属法同时避免了「群里另一位客户被回复」被误算。
- 锚点本身是我方/团队消息（模型把客服回复当最早证据）→ 视为已在处理中。
- **静默收尾**：本议题客户在该回复后再无发言、且静默超 `monitor.autoCloseHours`（默认 72h，0=关）→ `done(autoDone)`。
- **超期搁置**：锚点早于 14 天回溯范围且无法判定 → `stalled(auto)`。
- 跟进超时按 `follow_up_at` 动态计算（默认 12h），**不再用「最后一条证据是不是我方」这种会被重析污染的旧口径**。

### 5.4 去重（三层）

1. LLM 可指认「与既有待办 #N 是同一条」→ 直接复用其 key（`topic` 字段）；
2. 附录**优先保住每个 open 议题的锚点行**，让模型看得见原议题；证据合并（key 复用时保留最早锚点）；
3. 同一性判据兜底（`issueSimilarity.ts`，阈值用真实库标定）：标题 bigram 相似度（真重复 ≥0.40 / 不同主题 ≤0.20）、证据消息重叠覆盖率、同客户+同类型+时间邻近（弱兜底）。
   判据只用于**提取时的 key 复用**：命中既有 open 议题就并入同一条，不在库里长成两条。历史遗留的重复条目由人工在监控页处置（保留更完整的一条）。

### 5.5 后台两通道（`scheduler.ts` + `passes/`）

| 通道 | 频率 | 说明 |
| --- | --- | --- |
| `passes/extract` | 库变化事件(15s 冷却) + 60s | 近 7 天活跃群前 30 增量提取；无新消息/2 分钟内已尝试 → skipped（零 LLM）；失败不推进水位，下轮补读；**冷启动补扫**每分钟补 1 个无水位的群（不打开面板也能覆盖） |
| `passes/settle` | 2 分钟 | 对**有 open 问题的群**做规则跟进/收尾判定（零 LLM，跳过联系人 enrich）；只在真正写入时广播 |

### 5.6 统计口径

- 闭环率 =（done + 已闭环后归档）÷（done + open + stalled + 已闭环后归档）；人工「不是问题」的归档不计入闭环，也不作为 LLM 反例。
- 「今日解决 / 趋势」用 `resolved_at`（置 done/stalled 时写入，重开清空），不受重析刷新 `updated_at` 影响。

---

## 6. AI 能力层

### 6.1 模型通道（`ai/provider.ts`）

统一 `complete(system, user, opts)`，配置 `ai.enabled/baseUrl/apiKey/model/temperature`（API Key 落库前 safeStorage 加封）。
未配置或调用失败时，各功能按自己的降级策略处理（建议 → 空并对 UI 报错；群问题提取 → 规则兜底；工作台 → 报错提示）。

**输出预算策略（`ai/outputBudget.ts`，纯函数 + 自检 `scripts/ai-budget-selftest.mjs`）**：
思考型模型（DeepSeek Reasoner、Qwen 思考模式、GLM-Z、o 系列…）的**思考过程也算进 `maxOutputTokens`**。调用点原本各自写死一个数（工作台 2400、JSON 路径 600），思考一长就把预算吃光、一个字正文都不写，报出来还是「模型未返回内容(预算或通道问题)」——用户既不知道原因也不知道改什么。现在收敛成一条规则：
- `planOutputBudget`：设置里的 `ai.maxOutputTokens`（>0）优先；否则用调用点默认值，**模型名看着像思考型就抬到 8192 下限**（避免必然白跑一次）；上一轮预算用完后按 **4 倍递增**，硬上限 32768。
- **流式引擎（`workbench/engine.ts`）在「没有正文 + 没有跑过工具」时自动放大预算整轮重试一次**，并在事件流里明说「思考过长已耗尽输出预算，放大到 N 重试…」。跑过工具就不重试 —— 重试会重复副作用与重复审批。
- 仍然失败时给出**带真实数字**的诊断（本次输出 M tokens、其中思考 K tokens、预算上限 N）与下一步（去设置调高预算 / 换非思考模型），而不是一句「返回为空」。
- 「思考吃光预算」与「通道/结构异常」必须分开：只有**有思考或接口明说 `finish_reason=length`** 才判定为预算问题（`looksBudgetExhausted`）；后者放大预算也没用。

### 6.2 回复建议（`ai/suggest.ts` + `agentLoop.ts` + `agentTools.ts`）

本地背景（本群待办、历史问题、团队名单）零成本注入 → 模型可调用**只读工具**（读群问题/搜历史/查团队）→ 输出 1~3 条候选。发送始终是人工闸门。

### 6.3 助理 / 工作台引擎（`ai/workbench/*` + `components/AssistantBrain`）

> 入口已收为全局「助理」浮层（右下角 / Ctrl/⌘+K），不占导航；`pages/WorkbenchChatPage.tsx`
> 以 `minimal` 模式嵌入，侧栏/页头不渲染。

标准 agent 循环：`engine`（多轮 + 工具调用 + 事件流）· `tools`（能力注册表派生的工具面）· `skills`（技能说明）· `approval`（写操作审批）· `context`/`memo`（会话上下文与备忘录）· `events`（`ai:wb` 推向渲染端）。会话可绑定**工作区目录**，智能体可读写其文件。

### 6.4 能力注册表（`ai/cap/*`）

工具的唯一清单在 `cap/registry.ts`（分组 / 停用 / 审批标记），元数据在 `cap/catalog.ts`（纯数据，可离线自检），能力实现分散在 `chat/skills.ts`（微信业务）、`cap/software.ts`（软件状态/数据范围）、`cap/wsTools.ts`（工作区读写、CSV/Excel）。

P1 删掉了第二套引擎（`ai/chat/service.ts`）与会话级能力挂载层（`mounts/tiers/meta`）：它们只服务 IM 通道，而 IM 通道已下线。现在只有一个引擎 —— 工作台引擎（`ai/workbench/engine.ts`），事件走 `ai:wb`。

### 6.5 上下文窗口与长会话压缩（`ai/contextWindow.ts`）

**为什么单独一份**：工作台引擎与（已下线的）IM 助手引擎原本各写了一遍同样的算法（单条 6000 字截断、总量预算、40 条上限、「保留最近一半 + 旧段摘要」、每行 400 字、摘要输入 24k、输出 1400 字）。复制之后只有一边改了常量，缺陷就只长在其中一份上：

- 工作台裁剪上限 24k **小于**压缩触发阈值 36k → 24k~36k 之间先静默丢行、永远等不到压缩；助手侧预算 48k 大于阈值，同样的代码却没这个 bug。
- 压缩可见性的修复也只落了一份（工作台落 `compact` 行 + 推 `compaction` 事件，助手侧什么都没有）。

现在三条口径都由纯函数收口（`npm run test:ai-context`）：

1. **触发阈值由预算派生**（`预算 × 0.75`），结构上保证「先压缩、后裁剪」，不可能再配反；助手侧 48k → 36k 与它原阈值一致，行为不变。**超行数上限同样触发压缩**，不再按条数静默丢行。
2. **裁剪结果显式回传 `dropped`**，两个引擎都必须落 `compact` 行 + 推事件（不许静默）。
3. **摘要带水位**：`chat_session.summary` + `summary_upto_id`。水位之前的行只活在摘要里，不再进上下文也不再重复喂模型 —— 每行最多被摘要一次，长会话成本不随轮次线性叠加（自检实测 40 轮从近 40 次摘要降到 7 次）。**摘要失败不推进水位**，否则旧段既不在摘要也不在上下文，等于永久丢失。

`clearChatMessages` 必须把摘要与水位一起清（只删消息不清摘要，模型会「记得」已删掉的对话）—— `npm run test:chat-summary` 在临时库上跑真 SQL 钉住这条。

---

### 6.6 历史消息检索（`services/search/*` + `db/searchStore.ts`）

`msg_index`（元数据）+ `msg_fts`（FTS5，trigram）+ `msg_index_cursor`（增量水位与回填断点）。
连账号即回填最近 30 天（每轮 6 会话 × 4 页，断点续扫），库变更 60s 节流增量；
工具 `search_messages` / `search_status` / `messages_digest` 经能力注册表暴露；对话页搜索框走同一 IPC。
`messages_digest` 按时间窗把每个会话的最后若干条分组返回（可只列「最后一条是客户」的），供模型做「今天谁找过我」这类总结；
对话页左栏的「待回复」视图走 `cs:search:pending`（窗口函数取每会话最后一条，按等待时长排序）。中文 ≥3 字走 FTS、2 字以内走 LIKE。
详见 `docs/search-layer-design.md`。

## 7. 发送执行与闸门（`send/*`）

- **全局串行队列**：注入是独占资源，排队逐个执行。
- **注入引擎**：`injector.ts` 调 PowerShell（`resources/ps/wechat-inject.ps1`）→ Win32 找窗口 → 抢前台 → `Ctrl+F` 搜会话 → 剪贴板粘贴 → Enter。
- **让开自己**：注入期间把本应用窗口最小化（仅当它**可见且在前台**，`inject.yieldWindow`，默认开）。
  生产环境里挡在微信前面的往往就是本应用，而 Windows 不允许后台进程从别的应用手里抢前台——
  脚本会拍到自己、按键也会落在自己身上。恢复放在 `injector.ts` 的 `finally` 里（不是 PowerShell
  子进程），所以子进程被超时杀掉也不会把窗口留在最小化；用户自己收起的窗口不会被我们还回来。
- **闸门与会话策略**：`sendGate.ts` 决定「AI 是否可发 / 是否需人工审批」——总开关 `send.agentEnabled`，逐次审批跟随统一的工具审批策略（`wb.approval.*`；旧 `send.approve=0` 仍视为免确认）。
- **频控与熔断**：日上限（默认 200）、拟人化延迟；发送后回查微信库做**闭环校验**，连续失败自动熔断。
- **闭环校验 = 水位**（`guard.ts` 的 `pickWatermark` / `checkTextLanded` / `checkFileLanded`）：
  发送**前**拍该会话的「最大 `sort_seq` + 该序号上的 `(sortSeq,localId)` 身份集合」，发送后按 1s 轮询
  （文本 10s、文件 12s），只认**严格越过水位**的新我方消息。并列 `sort_seq` 靠身份集合排除，
  所以「刚发出去、序号恰好与上一条相同」不会被判成旧消息；反过来，**水位之前**就存在的同文消息
  也不可能冒充这一次发送。判据不看 `create_time` 与本地时钟的差值（微信是服务端时间，几秒偏差
  就把刚发的筛掉）。校验结论分四种：`verified`（内容/类型对上）、`unverified`（有新我方消息但内容
  没对上）、`missing`（超时且确认没有新消息）、`unverifiable`（没拍成水位/库读不出来）。
  **只有 `missing` 计入熔断**——读库失败是我们的观测能力问题，不是微信没发出去。
- **风控闸门（服务器侧「像不像人」，纯函数 + 自检）**：
  ① **同会话连发**：同一会话在 90 秒窗口内最多 3 条（`send.sessionBurstWindowSec` / `send.sessionBurstMax`），
  第 4 条即拦。口径刻意不做「两条之间硬间隔 N 秒」——客户追问、客服补一条，人 20 秒内回两条很正常，
  硬间隔会把正常客服一起挡住；而机器在同一会话里短时间连发很多条才是特征。
  ② **内容重复率**：同一条文案在 24 小时内发往 ≥ 20 个会话即拦（`send.dupMaxSessions` / `send.dupWindowHours`），
  比较用 `normalizeForCompare`（去空白/零宽、只比前 80 字），同文案换个称呼前缀也算同一条。
  两者都**只拒绝、不排队等待**：队列是串行的，等 90 秒会把后面所有任务一起拖住，而且渲染端 60s 就超时；
  拦截统一记 `send_log`（status=rejected）并回中文原因。设置在「设置 → 发送」里可调，0 = 关闭。
- **粘贴前先点输入框**：打开会话「通常」会把焦点给输入框，但不是保证——焦点可能停在会话列表或工具栏上，
  这时 Ctrl+V 落空，正文闸会误判成「没发出去」。参考项目为此显式调 `focus_input`，我们照做（点位由
  `Get-WxComposerClickPoint` 从输入区矩形算：横向 30%、纵向 45%，避开工具栏与发送按钮），
  并在**落空时重试一次**（重定位焦点 → 清空 → 再粘），两次都不行才拒绝按回车。文本与附件两条路一致。
- **置顶与失败取证**：注入期间把微信临时置顶（`inject.keepTopMost`，默认开，脚本 finally 无条件收回）——
  最大化的浏览器会让每个探针点判成「被遮挡」、把每个按键吃掉，而 `SetForegroundWindow` 只能改前台关系、改不了物理层级。
  抢前台失败与「被遮挡」是两回事，现在分别报错并各留一张截图（`wx-focus-failed.png` / `wx-covered.png`）；
  遮挡判定失败前会再抢一次前台重测（人机共用桌面时很常见）。注入失败的**英文原文**（含 stage 与遮挡详情）一律先写日志再翻译。
- **视觉系统**：深色「未来科技」的 token、HUD 语言、动效清单与硬规则见 [docs/visual-system.md](docs/visual-system.md)。
- **交互与可观测性**：键盘地图、批量写操作的两段式确认、页面常驻/卸载的判定、导出队列语义，
  以及主进程 / 渲染期 / 渲染异步三层错误捕获与上报闸门，见
  [docs/interaction-and-observability.md](docs/interaction-and-observability.md)。

- **UIA 能力探测（可选，发送链路不依赖它）**：`services/wechat/uiaCapability.ts` 调 `resources/ps/wechat-uia.ps1`——  自带 PE 扫描在 Weixin.dll 里定位 QAccessible 闸门地址（不再依赖外部工具）→ 写 1 字节 → 读无障碍树 →  **无论结果如何都写回原值** → 按 DLL 身份（版本目录|大小|mtime）缓存。微信升级后身份变化，下一次连上微信  会自动重测一次（`inject.uiaProbe=0` 可关）；「设置 → 发送」显示「UIA 控件树：可用/不可用/未检测」，  右上「检测 UIA」可手动重探。本轮只判定能不能用，不启用 UIA 操作——真要用时这里是现成入口。
- **失败码与重试矩阵**：脚本的每个失败点由一个纯函数 `Get-WxErrorCode` 归到稳定 code
  （`WINDOW_COVERED` / `SEARCH_ROW_MISSING` / `WRONG_CHAT` / `FOCUS_STOLEN` / `STATE_UNKNOWN` / `TIMEOUT` …），
  `guard.ts` 的 `retryPolicyFor` 决定「能不能重试 / 等多久 / 计不计熔断」——改一句提示文案不再
  影响重试语义；只有拿不到 code 的路径才退回字符串判据。口径：**只有「还没按回车」的失败可重试**；
  `BODY_NOT_IN_INPUT` 与 `OCR_MISSING` 计入熔断（链路根本干不了活），用户操作 / 锁屏 / 被遮挡不计数。
- **跨进程发送锁**：注入是「抢键盘 + 改剪贴板」的独占动作，而 `requestSingleInstanceLock` 只防「同一个
  安装包开两份」——打包版 + 开发版、或两个 Windows 会话照样会同时驱动同一块桌面。现在每次发送前在
  `%TEMP%\wechat-cs-send.lock` 上抢锁（**会话级**而非 userData 级：打包版与开发版的 userData 不同，
  放 userData 等于各锁各的，正好漏掉要防的场景）（`wx` 独占创建，被抢再判一次），锁内记 `pid/since`；持有者已死或超过 2 分钟
  未释放则接管（崩溃后不会永久卡死），释放时只删自己的锁。拿不到锁 → 本条 `rejected/LOCKED_BY_PEER`，
  宁可少发一条，也不让两个实例同时打字。
- **附件的回车闸**：文件/图片以前粘完直接按回车——粘不进去就是在空输入框上按回车，外面还记一条「已发送」。
  现在粘贴前先拍一次输入框底部条带的像素签名（`Get-WxComposerBandRect` + `Get-WxDraftSignature`），粘贴后轮询到条带
  出现变化（`Wait-WxDraftChange`，5 秒）才按回车；没变化就发 `Esc` 并以 `ATTACHMENT_MISSING` 失败（可安全重试，
  因为这次什么都没发出去）。**探针自己失败（截不到图）一律放行**——看不见不等于没发生。用像素不用 OCR 的原因：
  粘进去的图片根本没有文字，文件也只剩一个文件名卡片。
- **审计与观测**：全部发送写 `send_log`（mode/source/result/verified/error_reason），error_reason 存「CODE · 中文提示」。  「设置 → 发送 → 近 7 天发送质量」读 `cs:reply:overview`：已发送 / 闭环校验通过率 / 未确认 / 失败，以及按 **CODE** 归并的失败原因 Top  （老记录没有 code 时退回整串分组，两种口径共存；界面把 code 翻成人话，悬停看原始码）。

### 7.1 为什么这条链路要按「发出去收不回」来设计

注入的本质是「把消息送进指定的那个会话」，而早期实现是「搜会话名 → 回车打开第一个结果」，
**判错就是发错群且收不回**。所以这一节的加固都围绕「宁可发不出去，也不能发错」：

```
目标唯一性预检（guard.ts，纯函数）
  ├─ 同名会话            → 拒绝，提示手动发送
  ├─ 前 30 字撞车        → 拒绝（搜索词被微信截断后会指向别的会话）
  └─ 包含关系（宜家/宜家德邦）→ 拒绝（模糊搜索最易误命中）
        ↓ 通过
注入（PS：微信实例检测 → 抬窗+点开搜索框 → OCR 定位结果行并点击 → OCR 读回会话标题校验 → 清空输入框 → 粘贴正文 → Enter）
        ↓ 只在「还没输入正文」的阶段失败才安全重试一次（抢前台/剪贴板/搜索框没开/截图失败/打错会话）
闭环校验（发送前拍 sort_seq 水位 → 注入 → 1s 轮询 10s/12s，只认越过水位的新我方消息）
  ├─ 内容/类型命中           → 已发送（verified）
  ├─ 有新我方消息但内容不同  → 已发送（未逐字校验），**不熔断**
  ├─ 没拍成水位 / 库读不出来 → 已发送（无法校验），**不熔断**（这是观测能力问题，不是发送失败）
  └─ 超时且确认没有新消息     → 失败，连续 2 次熔断（**熔断状态持久化，重启仍拦截**）
```

其他配套：队列上限 20（防雪崩）、渲染端 60s 超时兜底（防 `sending` 卡死导致全站发不出）、
渲染端以「发送时会话快照」守卫乐观回显与结果提示（防切群后消息气泡串台）。
回归：`npm run test:send`（重名/前缀/包含/归一化/比对容忍度）、`npm run test:win`（微信窗口识别/多开判定，需 Windows）。

#### 7.1.1 微信窗口识别（`resources/ps/wechat-window.ps1`）

注入是「往当前前台窗口敲键」，**认错窗口就是发错人**，所以窗口识别按实例判定：

- **一个 PID = 一个微信客户端**（实例），同一进程下的隐藏孪生窗口、被拖出的独立聊天窗口都算同一个实例，
  不会误判成"多开"；只有**多个微信进程各有主窗口**（真·双开）才拒绝发送，并在提示里带上 pid 与窗口标题。
- 窗口来源用 `EnumWindows` 全量枚举（含类名/标题/可见/是否属于其它窗口），不再依赖
  `Get-Process` 的 `MainWindowHandle`；`WeChatAppEx`（小程序宿主）/ `WeChatOCR` 等辅助进程一律排除。
- 主窗口打分：可见 > 隐藏，标题等于「微信」> 含「微信」> 英文产品名；托盘隐藏的窗口按标题选，
  不会被同进程里那个隐藏的 `Weixin` 内部窗口抢走；恢复用 `SW_SHOW`（托盘隐藏不是最小化）。
- 校验顺序：**抢前台后先复验焦点，再敲第一个键**（搜索词也不许敲进别的应用），出现半截状态立即中止；
  剪贴板写入失败时直接返回，不再继续 `Ctrl+V` + 回车。
- 回归：`npm run test:win`、`npm run test:send`。`-Action list` 可只读打印当前识别到的实例（排查用）。

> 2026-09 事故：旧实现用 `(Get-WeChatWindows).Count` 数**窗口**，而单个窗口时 PowerShell 会把一元数组
> 塌回 Hashtable，`Hashtable.Count` 是**键数**（hwnd/title/pid = 3），于是「一个微信」被判成多开，
> **所有发送被拒**。现在判定结果一律是集合，`.Count` 对 0/1/N 都稳定。

#### 7.1.2 打开会话：微信 4.x 只能「看着点」（`resources/ps/wechat-ocr.ps1`）

**先判「要不要搜」**：同一会话连发时，脚本先只读**一帧**会话标题（`wx-reuse.png`），标题严格匹配目标
（≥0.8）且没有被会话列表里更近的名字压过时，直接进入粘贴——跳过下面第 1–4 步（两次点击、三张截图、
两次清空）。证明不了就照旧完整搜索，**一个字都不会先打出去**。缓存由主进程持有（`send.reuseChatSec`，
默认 60 秒，0 = 关闭），注入失败即清空——窗口状态未明时不拿旧标题去赌。

「搜会话名 → 回车」在微信 4.x 上**必然打开错东西**：搜索面板最上面是「搜索网络结果」加两条联想词，
回车命中的第一行从来不是群聊。而 4.x 是自绘界面（UI Automation 只暴露一个 `MMUIRenderSubWindow`），
3.x 时代那套「UIA 读列表 + 选中行」的写法在 4.x 上直接失效。所以打开动作是：

1. **抬窗**（topmost 抖动 + `BringWindowToTop`）后**点击搜索框**——实测 `SetForegroundWindow` 对后台进程
   会被拒；即便"成功"，Qt 也收不到真正的激活（窗口看着在前台，按键全被吞掉），只有鼠标点击能激活它。
   而且**「激活窗口」的那一次点击会被系统吃掉**（生产环境里微信永远在后面，所以第一击必然被吞），
   于是搜索框要点两下：第一下激活、第二下才真正打开并聚焦。
   搜索框位置不再写死：点之前先截一帧 OCR，用**结构锚点**找它（标题栏那条带里、图标栏右侧、
   会话窗格左侧的**最靠左的短文本**就是它；会话窗格左边界由会话标题那一行给出）。拿不到就退回旧的
   固定偏移当第二意见（重试时用另一个点，避免同一点连错两次）。
2. 清空搜索框（`Ctrl+A` + `Delete` + 30 次退格：微信搜索框会记住上次的词，`Ctrl+A` 不总生效）后粘贴会话名。
3. **截图 + Windows 自带 OCR**（zh-Hans，约 150ms/帧，截图放大 2 倍）读回面板文字，按「离该行最近的区块
   表头」判定它属于哪个区：`web`（搜索网络结果＋联想词，**永不点**）、`group`（群聊）、`contact`（联系人）、
   `common`（最常使用）、`other`（功能：文件传输助手这类内置目标）、`none`（在所有**已识别**表头之上——
   微信把联系人命中放在最上面，而它那行浅灰小字表头 OCR 经常读不到）。按「是否匹配目标类型 > 中性区块 >
   表头之上 > 聊天记录」分层，再按相似度选行；长名字的行会被省略号截断，因此**比目标短且相似度≥0.5** 的行
   也算候选。**搜索框下边界是必传参数**：不加这条界，包含查询词的那一行本身就是最佳匹配，会被当成结果行点掉。
   只点**目标区块里**与目标名最像、且长度相当的那一行，然后真实点击它。
4. 再截一帧 OCR **读回会话标题**：与目标名的相似度要够高，且不能比会话列表里任何别的名字更近
   （`names` 由主进程把会话名清单写成临时文件传进来）。不达标 → **一个字都不输入**直接中止，
   提示「打开的会话不是目标会话」，杜绝发错群。
5. 通过后才清空聊天输入框（避免把别人的草稿一起发出去）→ 粘贴正文 → Enter。

**三道闸门，失败方向一律是「不发」**：① 点击前校验坐标真的落在微信窗口上（`Resolve-WxClickPoint`，
窗口被移出屏幕/被别的窗口占住时**直接拒绝**，绝不改点标题栏——那会把「被遮挡」伪装成「搜索框没打开」）；② 打开会话后 OCR 读回**会话标题**并与会话全表做最近邻
比对；③ 输入正文后 OCR 读回**聊天输入框**（长正文会滚动，判据接受任意可见片段），对不上就不按回车。
锁屏（`GetForegroundWindow()==0`）直接给明确错误，不做无谓的重试。

> 遮挡探针覆盖标题栏 / 搜索条 / 下拉结果 / 输入框四条带（`Get-WxCoverProbePoints`，六点采样），并跳过桌面、任务栏与输入法（`Test-WxBenignOverlay`）——只探标题栏与搜索框两点时，盖在结果面板上的浮层会被当成微信自己的画面，最后以「找不到结果行」收场。
> 抢不到前台也**不再报成「被遮挡」**：没有别的窗口在顶上时，错误串直接说「微信窗口没能拿到前台焦点」（模态/UAC/全屏/锁屏）。

每次发送的诊断落在 `userData/inject-shots/<yyyyMMdd-HHmmss>-<4位随机>/` 一个目录里（整目录回放，不再互相覆盖）：截图 `wx-*.png`、每帧 OCR 的文本行 `ocr-*.json`（搜索探针 / 结果 / 会话标题 / 输入框 / 复用帧）、阶段时间线 `phase.log`、以及给进程层判断「回车按没按」的 `wx-phase.txt`。注入失败时日志里会打出这个目录，可以直接看微信当时到底显示了什么、又被识别成了什么。目录名**故意不带会话 id**（截图里已经有客户名，路径不该再泄一份）。保留策略按目录滚动（`wechat.injectShotsKeepFiles` 现在指目录数，默认 20；`wechat.injectShotsKeepDays` 默认 3 天），老版本散在根目录的截图仍按文件清理，升级不用迁移。
可以直接看微信当时到底显示了什么。诊断：`-Action list`（微信实例）、`-Action open -Target 群名`
（只打开并读回标题，绝不输入正文）。

> 关键坑：`SwitchToThisWindow`/`SetWindowPos` 那套"硬抢前台"会让窗口**看起来**是前台但 Qt 没激活，
> 之后所有按键静默失效——所以它只在前面几招都失败时兜底使用。

---

#### 7.1.3 微信 4.x 客户端踩坑记录（实测）

这一节是「代码为什么长这样」的注解：每条都在真机上复现或量过，动这块之前先读一遍。

**客户端行为**

| 现象（实测） | 对应的代码约束 |
| --- | --- |
| UI Automation 只暴露一个 `MMUIRenderSubWindow` 自绘表面 | 3.x 时代「UIA 读列表 + 选中行」的写法失效，只能截图 + OCR |
| 搜索结果第一行永远是「搜索网络结果」+ 联想词，会话结果在下面 | 回车命中的第一行**从来不是**会话；必须按区块定位后再点击 |
| 联系人命中排在**所有区块表头之上**，而它那行浅灰小字表头 OCR 经常读不到 | 「无表头」的行必须算合法候选，否则 1:1 永远发不出去 |
| 区块不止「群聊」：还有最常使用 / 功能（文件传输助手这类内置目标）/ 聊天记录 | 表头名单要认全；漏认会让行被归到「搜索网络结果」区而被拒 |
| 表头文字 OCR 会漏字（「最常使用」读成「常使用」） | 标签按多种写法容错匹配 |
| 搜索输入框那一行 OCR **读不出内容**（只读到放大镜符号） | 判据不能依赖它（曾因此把正常搜索判成「搜索框没打开」），证据取自下拉结果行 |
| 长名字的结果行被省略号截断，且长名字 OCR 会掉字（相似度掉到 0.79） | 截断行单独放宽（比目标短 + 相似度 ≥0.5），否则长名会话发不出去 |
| 搜索框**记得上次的查询**；`Ctrl+A` + `Delete` 在微信输入框里不总生效 | 清空要退格扫尾，且要读回确认放进去的是这次的词 |
| 「激活窗口」的第一次点击**会被系统吃掉**（只把窗口带到前台，进不到控件） | 生产环境微信永远在后面 → 搜索框点两下：第一下激活、第二下打开 |
| 同一进程里有个隐藏的 `Qt51514QWindowIcon`「Weixin」窗口；托盘隐藏时主窗口 `IsWindowVisible=false` | 实例判定按 **PID**（不是窗口数）；恢复用 `SW_SHOW`（隐藏 ≠ 最小化） |
| `Get-Process.MainWindowHandle` 只给「可见且无 owner」的窗口，托盘隐藏时返回 0 | 旧实现因此「找不到微信」；窗口枚举一律走 `EnumWindows` |
| 同进程隐藏孪生窗口与主窗口标题不同（`Weixin` vs `微信`） | 主窗口按标题打分选（等于「微信」> 含「微信」> 英文名），否则会去点那个不可见的内部窗口 |

**焦点与键盘（最容易白干的一类）**

- `SetForegroundWindow` 对**后台进程会被系统拒绝**；即使「成功」，Qt 也可能收不到真正的激活 —— 窗口看着在前台，**按键被静默吞掉**。
- 反过来「硬抢前台」（`SetWindowPos` 置顶抖动 + `SwitchToThisWindow`）会让窗口**看起来**是前台而 Qt 没激活，之后所有按键继续静默失效
  → 只能当最后兜底，不能当常规手段。
- 结论：**用鼠标点击激活**（Qt 认的是这个），之后每一步都复验 `GetForegroundWindow() == 微信窗口`；不满足就一个字都不敲。

**性能（都量过，别再凭感觉优化）**

| 项 | 耗时 |
| --- | --- |
| `EnumWindows`（572 个窗口） | 2ms |
| 逐 pid `Process.GetProcessById`（112 个进程） | **550ms** ← 曾是主要开销，已改成一次快照 |
| 一次 `Process.GetProcesses()` 快照（417 个进程） | 8ms |
| `Add-Type` 编译 60 类 C# | ~100ms |
| `Add-Type -Path` 加载已编译 DLL | ~170ms ← **比现场编译还慢，所以不要做编译缓存** |

单次注入约 13s，其中约 6s 是「拟人节奏 + 等用户空闲」的有意成本，不是性能问题。

**PowerShell 5.1 / 脚本层（`resources/ps/*.ps1`）**

- **单元素数组会塌回 Hashtable**，`($r).Count` 变成**键数** —— 一个微信被判成「多开」、所有发送被拒（最初的线上故障就是这个）。
  返回值一律用集合（`New-Object ArrayList` + `return ,$list`），调用方再 `@(...)` 包一层。
- `$Pid` 是**只读自动变量**，不能当参数名（会直接报错）。
- 无 BOM 的 UTF-8 `.ps1` 会被按 **ANSI** 解析 → 这些脚本必须纯 ASCII，中文用码点拼（`[char]0x5FAE`），注释也只用英文。
- `@{ }` 里的分隔符必须是 `;` 或换行，**不能是逗号**（自检里踩过；数组字面量里逗号才是合法的）。
- `Add-Type` 的 C# 写在 here-string 里会被 `$` **插值** → C# 代码里不能出现 `$` 或反引号；
  用到的每个 `DllImport` 都要在**同一个类**里声明，少一个整段编译失败、模块直接加载不了。

**OCR（Windows 自带，zh-Hans）**

- 界面小字（约 13px）直接识别很差，**放大 2 倍**后明显变好（`Get-WxWindowShot -Scale 2`，坐标再除回去）。
- 截图取自屏幕（`CopyFromScreen`）→ 必须先抬窗且不被遮挡；锁屏 / RDP 下是黑屏，此时直接中止（安全方向）。
- OCR 的错误是**随机且局部**的（「特」读成「持」、`5` 读成 `S`）→ 判据用容错相似度 + 结构锚点，
  最后一道永远靠「读回会话标题」兜底；纯函数部分全部有真机夹具自检（`npm run test:win`）。

---

## 8. 外部集成（只剩飞书通知）

新问题 / 每日日报 → 群或个人的文本消息：开关、事件级节流、日限额、幂等键按「事件 + 45 分钟时间片 + 问题集合」派生（跨时间片的再次提醒不会被去重吞掉），全部落 `feishu_send_log`。
发送身份是设置页配置的自建应用（`lark.appId/appSecret`，safeStorage 加封）；跟进人 → open_id 的映射走通讯录（`lark/contact.ts` + `personMap.ts`），映射不上就留空，绝不猜。

> P1 下线：飞书机器人（长连接收消息）、云文档/多维表格工具、议题双向同步、微信 ClawBot、PostgreSQL 数据上报。
> 它们各自引入了一整套凭据/权限/失败重试与第二运行时，与「聊天记录助理」定位无关；清单见 `docs/p1-removal-plan.md`。

---

## 9. 媒体与文件

- **图片**：`mediaService` + `datDecrypt` —— 定位 `msg/attach` 下 `<md5>.dat`；V1/V2（15B 头 + AES-128-ECB + XOR）、V3（整文件 XOR）；解密后处理 wxgf（HEVC 容器）：优先内嵌 JPEG/PNG，纯 HEVC 交外部 ffmpeg 转首帧；结果写 `media/<wxid>/`，经自定义 `ct-media://` 协议暴露（含路径与文件名强校验）。
- **wxgf（HEVC）多图分段（`media/datDecrypt.ts` + 自检 `scripts/wxgf-nal-selftest.mjs`）**：
  微信常在真图**之前**放一张纯白占位帧 —— 实测本机 232 张 HEVC 默认图里 42 张（18%）如此，占位帧的 IDR 只有百来字节、解出来约 6~9KB。
  早期实现切 NAL 时把起始码一起切进了 unit，`hevcNalType(unit)` 读到的永远是起始码首字节 0x00 → 类型恒为 0，
  「按 VPS 分组」的分支从未生效：整个文件被当成一段交给 ffmpeg，而 `-vframes 1` 只解第一张 = **纯白图**；
  `extractWxgfViewable` 的判据又是「第一个解出 >1KB 的就返回」，占位帧照样通过。两条合起来就是
  「配上 ffmpeg 反而比 180px 缩略图更糟」。现在 NAL 单元剔除起始码、分段真正生效，并按**载荷从大到小**尝试取第一个解得出帧的段
  （真图那段必然更大）。修完实测 232/232 全部出真图（此前纯白的那 5 张变成 790×966 / 790×996 / 602×852 / 550×954 / 600×1008）。
- **图片档位（`shared/imageTier.ts` 纯函数 + 自检）**：微信把一张图按三档落地 —— `<md5>_t.dat` 缩略图（接收即落地）、`<md5>.dat` 默认图（PC 端自动下载）、`<md5>_h.dat` 高清原图（要在客户端点开「查看原图」才有）。
  请求语义只有一条：**`best` = 高清 → 默认 → 缩略图**（`orig` 的兜底是 默认 → 高清 → 缩略图，缩略图永远排最后）。
  **三档到底差在哪**（本机实测；这里曾经按「存在率」误当成「清晰度收益」，已更正）：
  - 默认图 vs 缩略图：136 对同图配对里 **0 例缩略图更大**，默认图边长中位是缩略图的 6 倍（4KB → 76KB）——「默认图 ≥ 缩略图」成立；但体积不是判据（个别长条图默认图反而更小）。
  - 默认图 vs 高清原图：317 张里 **241 张（76%）逐字节相同**（高清档只是副本，切过去没有增益），真正更高画质的 **76 张（24%）**恰好是默认图被微信用纯 HEVC(wxgf) 压过的那批，其 `_h.dat` 为普通 JPEG/PNG，体积中位 3.5 倍、最大 61 倍。
  - 近 14 天群图 301 张：默认图 299、只有缩略图 2；同时有高清的 169 张里，134 张是副本、**35 张（占群图 11.6%）才是真升级**。
  - 比清晰度更要命的是**解得开解不开**：本机 **232/484（48%）的默认图是纯 HEVC**，而 ffmpeg 没配上时旧顺序（orig 优先）对这批**根本解不出来**（0 张能靠内嵌图直接出），只能退回 180px 缩略图；改成高清优先后其中 75 张可直接拿到真原图。
  - 配上 ffmpeg、把 HEVC 正确解码之后复核过一遍（75 张同时有高清档的图）：**高清档像素更多 10 张、基本持平 65 张、更少 0 张** —— 高清优先不会更差，这条顺序可以放心用。
  而回退成功时返回的 `ok:true` 让「拿到的是缩略图」这件事完全静默（大图预览、飞书证据附件、上报归档都以为自己拿的是原图）。
  **降级必须是可诊断的**：这条链路原来完全静默 —— 用户只看到一张糊图，日志里一个字都没有。现在
  `extractWxgfViewableDetailed` 区分 `no-ffmpeg`（可修复）与 `decode-failed`，`decryptImage` 把它归一成
  `degradedReason` 回传，主进程按「同一张图只记一次」打一条 WARN（含 md5 前 8 位与修复指引），
  渲染端在大图预览里直接写出「这张图的默认图是 HEVC，本机没有可用的 ffmpeg …… 设置 → 图片解密」。
  起因是一次真实事故：宜家德邦快运群 47 张图 **100% 是 HEVC**，而应用进程的 PATH 是 09-08 的环境快照
  （ffmpeg 后来才加进机器 PATH），spawn 报 ENOENT → 整群退回 180px 缩略图，且无处可查。
  现在 `decryptImage` 回传 `foundKind`，三处消费方各自标注：大图预览工具栏显示档位徽标（降级时给出「在微信里点开查看原图后重开即可升级」的提示）、飞书附件名带档位后缀（`image_<md5:8>_hd.jpg`）且 `lark_media_map.tier` 记住缓存那份的档位（拿到更好的档会重传，更好的才重传）、上报归档日志按档位计数（全高清不写噪音）。
- **语音**：`media/voice.ts` —— 微信 4.x 把语音 SILK 放在 `db_storage/message/media_*.db` 的 `VoiceInfo` 表（`svr_id / local_id / create_time / voice_data`）。按「消息行自己的 serverId」优先、`local_id + create_time`（按量级自动选秒/毫秒窗口）兜底定位，`silk-wasm` 解码成 PCM → 包 44 字节 WAV 头（24kHz 单声道）→ 落 `media/<wxid>/voices/<id>.wav`。渲染端只在用户点播放时才要音频（IPC `cs:media:voiceWav`），不在打开会话时批量解码。
  ct-media 协议因此多了**三段布局** `/<wxid>/voices/<id>.wav`（图片/视频仍是两段 `/<wxid>/<md5>_<kind>.<ext>`）；解析规则抽到纯函数 `media/mediaProtocol.ts` 并有自检 —— 早期把 `voices/x.wav` 整体 `encodeURIComponent`，`/` 变 `%2F` 导致整条路径只剩两段被判 403，渲染端只看到「播放失败」；现在这类 URL 由自检直接拦下。
- **语音转写（腾讯云「一句话识别」，`media/asrTencent.ts` + 纯逻辑 `asrTencentPure.ts`）**：
  选它的理由是**微信语音就是 SILK，而该接口官方支持 `VoiceFormat=silk`** —— 直接把 `VoiceInfo` 里的原始数据
  base64 直传，**不解码 WAV、不重采样**，链路最短且信息无损（限制：≤60s、base64 后 ≤3MB）。
  签名用 TC3-HMAC-SHA256，**实现与腾讯官方 Node SDK 的 `sign3` 完全一致**（SignedHeaders 取 `content-type;host`）——
  自检里存了两组**由官方 SDK 生成的黄金向量**做已知答案测试（见 `scripts/asr-tencent-selftest.mjs`）。
  凭据：`SecretId` 明文存 `app_config`，**`SecretKey` 用 `safeStorage` 加密后存 `enc:<base64>`**，
  渲染端只提交新值、只读到「已保存」；解密失败（换机器/换系统账号）按未配置处理并提示重填。
  产物：识别文本写到语音缓存目录下与 WAV 同名的 `.txt`（`media/voiceTranscript.ts` 读取，
  消息读取层 enrich 后由 `decorateVoiceTranscripts` 并进 `parsedContent`）——
  界面与议题分析读到同一份文本；`.txt` 不参与容量淘汰（只清 `.wav`）。
  失败面：错误码/信息/RequestId 原样回给界面（`AuthFailure.*`、`RequestLimitExceeded` 等），识别为空串时报「没听清」。
- **转写文本如何进入分析**：消息读取层在 enrich 后调用 `decorateVoiceTranscripts`，
  把已缓存的转写并进 `parsedContent`（`[语音] N″ 文本`）。这样**界面与议题分析读到的是同一份内容**，
  不需要各自去读文件；批量同步路径（`skipEnrich`）不做这次文件探测，避免拖慢上报。
- **表情/视频**：表情解析、视频缓存到 media 分区。
- **缓存容量治理**（`media/mediaCache.ts` + 纯策略 `media/mediaCachePolicy.ts`）：
  媒体目录里混着三类文件，**只有可再生的那类可以删** —— 解密产物（`<md5>_orig|thumb|hd|video|emoji.<ext>`）
  与早期遗留命名（`<md5>.<ext>`，现在已无人读取）按「年龄软上限（默认 180 天）+ 容量硬上限（默认 8GB / 5 万文件）」
  淘汰；上报归档与不认识的命名一律不动。**容量上限只算可回收部分**，否则归档一大就会把缓存全删光
  （这条语义有自检钉死）。展示缓存与归档都由 6 小时一轮的后台治理处理（`startMediaHousekeeping`），
  也挂在「文件管理 → 清理过期/孤儿」这个入口上。
- **大图预览几何（`renderer/src/lib/imageFit.ts` 纯函数 + 自检）**：预览的 `src` 是**会变**的（占位 → 解密真图 → 更高档位），
  而 naturalWidth/Height 是每张图各自的事实。早先把「上一张图的原图尺寸 × 缩放」写进 `style`，且尺寸一旦量到就再也不重测 ——
  本地占位 SVG（360×480）先 onLoad 定下 3:4 的盒子，随后到来的横图被强行拉成 3:4，**看起来只是图丑了**，没有任何报错。
  现在几何全部走纯函数：自然尺寸与 `src` 绑定（换图即作废、等新图 onLoad 重测），显示宽高 = 原图宽高 × 同一个缩放系数（不取整，避免小图被舍入歪比例），
  自适应可用区与 `overlays.css` 同口径（92vw / 80vh 减去弹层内边距与工具栏），窗口缩放时自适应状态会重算；解密中与加载失败各有中性提示，不再闪占位图。
  自检钉死两条不变量：**显示宽高比 == 原图宽高比**、**自适应结果放得进弹层**。
---

## 10. 本地数据模型（cs.db）

只存「索引、状态、配置、审计」，消息本体在微信库。

schema 分三层，改表前先判断属于哪一层（见 `db/schema/`）：

1. **幂等形状 DDL**（`schema/base.ts`）：每次启动对齐表与索引，新装库由此建成；
2. **幂等补列**（`schema/columns.ts`）：`CREATE TABLE IF NOT EXISTS` 不会给既有表加列，缺列则 `ALTER`；
3. **一次性数据迁移**（`schema/migrations.ts`）：改形状 / 搬数据 / 清旧表，按 `PRAGMA user_version` 门控只跑一次。
   编号从 3 起（历史版本把 user_version 写成 2 却从未读过，老库停在 2，新迁移必须大于它）。
   基座 DDL 与每条数据迁移各自包事务：失败即回滚并抛给启动流程，不会留下「迁移到一半」的库。

| 表 | 状态 | 用途 |
| --- | --- | --- |
| `app_config` | 在用 | 全局 KV 配置（见 §12）。**只放配置，不放状态**：分析水位/节流戳曾以 `issue.wm:*` 之类的 JSON 串塞在这里，已迁至下面两张状态表 |
| `issue_group_state` | 在用 | 每账号每群一行：增量水位（msg_time + sort_seq）+ 自动分析节流戳 + 覆盖度 |
| `reply_script` / `group_autoreply` / `agent_reply` / `agent_duty_state` | **已下线（P1-C3）** | 数字员工的话术库、群开关、决策记录、值班水位；表与数据保留，不再读写 |
| `issue_account_state` | **已停用（P2）** | 曾记录全量重析结果与失败标记；全量重析入口已删除，表保留 |
| `key_store` | 在用 | 微信密钥（safeStorage 密文）+ 来源 + 状态 |
| `send_log` | 在用 | 发送审计（结果/闭环校验/失败原因） |
| `issue_feedback` / `issue_feedback_msg` | 在用 | 群问题议题与证据（状态/跟进/复发/归档来源） |
| `team_member` | 在用 | 团队客服名单（判定「我方同事」的唯一来源） |
| `ai_agent` | 在用 | 智能体（人设/风格/提示词） |
| `chat_session` / `chat_message` / `wb_feedback` | 在用 | AI 助手/工作台会话、消息、反馈（👍/👎）。`chat_session` 另带 `summary` + `summary_upto_id`（长会话摘要与水位，见 §6.5） |
| `im_channel_account` / `im_chat_map` / `im_audit` / `im_file_record` | **已下线（P1-C2）** | 外部 IM 渠道、会话映射、审计、接收文件索引；表与数据保留 |
| `feishu_send_log` | 在用 | 飞书通知审计（目标/内容/结果/幂等） |
| `report_job` / `report_run` / `report_cursor` | **已下线（P1-C4）** | 定时上报任务、运行历史、增量游标；表与数据保留 |
| `lark_sync_map` / `lark_media_map` / `lark_evidence_attach` | **已下线（P1-C1）** | 议题 ↔ 多维表格映射、证据附件映射 |
| `msg_index` / `msg_fts` / `msg_index_cursor` | 在用 | 历史消息检索：元数据 / 正文 FTS5(trigram) / 会话游标（增量水位 + 回填断点） |
| `customer_profile` / `customer_tag` | 在用 | 客户档案与标签（会话同步只写微信侧事实，绝不碰用户填的字段）。表名不叫 `customer`：`reserved.ts` 里有旧形状 DDL，同名会撞 `IF NOT EXISTS` |
| `session` / `tier_rule` / `knowledge_item` / `reply_decision` | 预留（**不再建表**） | 门控/转人工、条件规则、知识库、决策状态机。DDL 留在 `schema/reserved.ts`，接入时再搬进 `base.ts` —— 此前每次新建库都建出这些空表，导致「库里有的表 ≠ 代码在用的表」 |
| `phrase_book` / `skill_package` / `agent_memory` / `ai_custom_tool` / `ai_mcp_server` | 已下线 | 老库残留，由数据迁移一次性删除（`schema/reserved.ts` 的 `LEGACY_TABLES`） |

审计类表（`feishu_send_log` / `send_log` / `ai_run`）按保留期清理，由 `db/housekeeping.ts` 启动即清一轮 + 每 6h 一次。
已下线模块的表不再写入也不再清理（历史数据留着，需要时可导出）。
证据表另加唯一索引 `(issue_id, seq)`，防止重复追加导致 `msgCount` 虚高。

---

## 11. IPC 一览

渲染端只经 `window.api.cs.<域>.<方法>` 调用，按域注册在 `src/main/ipc/*.ts`：

| 域 | 代表通道 | 说明 |
| --- | --- | --- |
| `key` | `getStatus/list/importKey/test` | 密钥状态/导入/验证 |
| `wx` | `connect/getSessions/getMessages/getMessagesSince/getAvatar/contactNames/opsStats/startWatch/deriveImageKeys/scanDbKey` | 微信读库、联系人、运营统计、监控、密钥推导/自动获取（可选组件） |
| `issue` | `list/analyzeGroup/listGroup/setGroupScope/groupSenders/clearGroup/setStatus/confirmDoubt/detail/groupBadges` | 问题清单与群问题面板 |
| `team` | `list/save/remove` | 团队客服名单 |
| `reply` | `overview/stats/getSendStatus/resetCircuit/stopAll` | 发送质量与熔断 |
| `ai` `agent` | 生成候选、智能体 CRUD | AI 建议 |
| `wb` | `listChats/searchChats/messages/create/stop/retry/approve/workspace/skills/trustTool/…` | 助理浮层（工作台引擎） |
| `crypto` | `discover/readiness/warmup/onboard` | **解密一体化**：账号发现、体检、预热解密、一键接入 |
| `media` | `decryptImage/decryptVideo/resolveEmoji/testImageDecrypt/voiceWav/voiceTranscript/asrStatus/asrSaveSecret` | 媒体解密与云语音转写 |
| `feishu` | `notify/digest/contact` | 飞书通知、每日日报、通讯录（跟进人 → open_id） |
| `search` | `messages/pending/status/rebuild` | 历史消息检索（本地 FTS 索引；对话页搜索与助手工具共用） |
| `export` | `chat/business/openFolder/writeFile` | 导出 |
| `config` `app` `dialog` `logs` | 配置 KV、应用信息、目录选择、日志 | 通用 |

**推送事件**（主进程 → 渲染端）：`cs:wx:dbChanged`、`cs:issue:changed`、`cs:export:progress`、`ai:wb`、`app:navigate`。

---

## 12. app_config 配置键

| 分组 | 键 |
| --- | --- |
| AI | `ai.enabled/baseUrl/apiKey/model/temperature/agent/nativeTools`、`wb.allowReasoner`、`wb.skills.enabled/maxOn`、`wb.approval.mode/allow/deny`、`cap.disable` |
| 发送 | `send.agentEnabled`、`send.dailyLimit`、`send.humanizeDelay`、`send.halted`、`inject.enabled`、`inject.uiaProbe`（UIA 能力探测总开关）、`uia.capability`（探测结论 JSON，只读）、`inject.keepTopMost`（注入期间把微信临时置顶，默认开）、`send.verifyIntervalMs`（默认 1000）、`send.verifyTimeoutMs`（默认 10000）、`send.verifyFileTimeoutMs`（默认 12000）、`send.reuseChatSec`（默认 60，0=不复用）、`inject.yieldWindow`（默认开）、`inject.idleTimeoutMs`（默认 15000） |
| 检索 | `search.enabled`、`search.indexDays`、`search.pending:<wxid>` |
| 群问题 | `monitor.scope`、`issue.autoScan.enabled`、`monitor.autoCloseHours`、`monitor.alertSound` |
| 飞书 | `lark.appId`、`lark.appSecret`、`feishu.notify.enabled/targets/events/dailyLimit`、`lark.digest.*`、`lark.person.*` |
| 通用 | `cache.path`、`logs.keepDays`、`logs.ringMax`、`notify.enabled`、`media.ffmpegPath`、`wb.defaultWorkspace` |
| 密钥/媒体 | `img:{wxid}:xorKey`、`img:{wxid}:aesKey`、`key:{wxid}:error` |
| 解密/缓存 | `wechat.decrypt.verifyPages`（默认 true：逐页 HMAC 校验）、`wechat.plainCacheMaxMB`（3072）、`wechat.plainCacheMaxFiles`（20）、`wechat.voiceCacheMaxMB`（256）、`wechat.voiceCacheMaxFiles`（500） |
| 语音转写（腾讯云） | `asr.tencent.secretId`、`asr.tencent.secretKey`（safeStorage 密文，存 `enc:<base64>`）、`asr.tencent.region`（ap-guangzhou）、`asr.tencent.engine`（16k_zh）、`asr.tencent.voiceFormat`（silk）、`asr.tencent.timeoutMs`（20000） |
| 媒体缓存保留 | `wechat.mediaCacheAutoClean`（默认开）、`wechat.mediaCacheKeepDays`（180）、`wechat.mediaCacheMaxMB`（8192）、`wechat.mediaCacheMaxFiles`（50000）、`wechat.report.archiveMigrated`（迁移完成标记）、`wechat.report.pathRepairCursor`（归档路径修复游标） |

---

## 13. 桌面体验

单实例锁（二次启动聚焦已有窗口）· 自定义标题栏（`titleBarStyle: hidden` + 自绘 36px 拖拽区）· 关闭最小化到托盘 · 未聚焦时桌面通知 + 任务栏闪烁（节流）· 窗口背景色与渲染端一致防白闪 · `ct-media://` 统一 dev/生产子资源加载 · 渲染端错误边界（崩了给兜底页而不是白屏）。

---

## 14. 质量与验证

```bash
npm run typecheck     # tsc --noEmit（主进程 + 渲染端）
npm run lint          # ESLint（Prettier 规则内含）
npm run test:feedback # 跟进判定「回复归属」+ 议题同一性判据 回归自检（真实数据标定）
npm run test:digest   # 日报文案（时长文案/空口径/行数上限，纯函数）
npm run test:send     # 发送前目标唯一性与文本比对（纯函数）
npm run test:ai-context   # 上下文窗口：阈值恒小于预算（24k~36k 静默丢上下文回归）、水位不重复摘要、dropped 可见
npm run test:chat-summary # 摘要水位持久化：临时库跑真 SQL，钉住「清空会话必须连摘要与水位一起清」
npm run test:schema   # schema 迁移自检：合成老库上跑三条数据迁移 + 幂等性（不碰真实库）
npm run test:crypto   # 库解密：合成 SQLCipher 页/WAL 帧，验密钥校验、篡改拒绝、页往返、WAL commit/nTruncate/断帧/跨周期
npm run test:media-proto # ct-media 路径解析：两段/三段布局、整体编码回归、目录穿越与非法命名
npm run test:media-tier  # 图片档位优先级：best/orig/thumb 的尝试顺序、后缀与中文口径、附件名带档位、归档日志文案
npm run test:image-fit   # 大图预览几何：宽高比不变量、占位图尺寸污染回归、自适应放得进弹层、脏输入兜底
npm run test:wxgf        # wxgf(HEVC) 解析：起始码剥离与多图分段（白图故障回归）、段选择、内嵌图优先、无 ffmpeg 时返回 null
npm run test:asr      # 腾讯云转写：TC3 签名对官方 SDK 黄金向量、请求体字段、响应解析
npm run test:win      # 微信窗口识别 + 搜索结果行/会话标题判定（真机 OCR 夹具，需 Windows PowerShell）
npm run build         # typecheck + electron-vite 三端构建
```

- **纯函数优先**：判据、归属、指标聚合都做成无 IO 的纯函数（`issueSimilarity` / `replyAttribution` / `shared/monitorMetrics`），既能两端复用，也能用真实样本做回归断言。
- **schema 三层分离**（见 §10）：幂等形状 DDL / 幂等补列 / 按 `user_version` 门控的一次性迁移，各自包事务 —— 事故教训是老库 `user_version` 早被写成 2 却不读版本号，新迁移差点被整段跳过（第一次在真实库副本上演练才发现）。
- **状态进状态表，配置进 app_config**：水位、节流戳这类会随群增长的运行态不放 KV（`app_config` 里塞状态会带来「不可查询 + 用空值当删除 + 群删了键还在」三重问题）。
- **阈值留证据**：判据阈值、窗口、上限写成模块级常量并注明标定依据；调参先看自检与线上样本。
- **事故驱动的加固**（都已沉淀为代码约束）：桥接口唯一真源（防类型漂移）、渲染端降级 + 版本提示（防主进程/渲染错位）、确认框「单回调」契约（`ConfirmDialog` 只回传一次用户选择，宿主 `onResolve` 负责 close —— 防「确认」被先到的 `onClose` 结算成「取消」，那会让所有确认类按钮点了没反应；合并重复的页内确认条是同一事故的兜底）、`skipEnrich` + 批量 enrich（防逐页开库）。

---

## 15. 已下线模块（P1，2026-12）

为了让代码与产品定位对齐，P1 删掉了四块「与聊天记录本身无关」的能力。表与历史数据保留，代码已移除：

| 模块 | 当时的形态 | 为什么删 | 执行记录 |
| --- | --- | --- | --- |
| 数字员工 / 值班 | 话术库 + 关键词/正则匹配 + 风险分级 + 影子记录 + 回放预演 | 只记录不发送（`status` 恒为 shadow，而 UI 显示「可发送」），是「生产无人消费的决策」 | C3 |
| 飞书 Base 双向同步 + 云文档工具 | 议题同步到多维表格、冲突比对、证据附件上传、6 个云文档能力 | 用表格当协作后端；每 2 分钟「先拉后推」+ 多机孤儿清理风险 | C1 |
| IM 通道 | 飞书机器人 + 微信 ClawBot + 第二套 Agent 运行时 | 只在桌面端常驻时可用；为此维护 `ai/chat/service.ts` 与能力挂载层 | C2 |
| PostgreSQL 上报 + 运营看板 | 定时 ETL、游标、媒体归档、BI 看板 | 桌面端不该跑数据仓库；看板是管理者视角 | C4/C5 |

逐文件、逐 IPC、逐表的清单与每步的验证结果见 `docs/p1-removal-plan.md`。

## 17. 待完善与已知边界

- **预留表未接入**：`session`（门控/转人工）、`tier_rule`、`knowledge_item`、`reply_decision` —— DDL 在 `schema/reserved.ts`，**不再建表**，接入功能时搬回 `base.ts`。
  > 原文这里还列着 `customer`（客户档案），**已失效**：客户档案已落库为 `customer_profile` + `customer_tag`（`schema/customer.ts`），客户页是「会话实时态叠档案持久态」，不再只由会话+问题派生。表名刻意不叫 `customer`，因为 `reserved.ts` 里躺着旧形状 DDL，同名会撞 `IF NOT EXISTS` 导致列对不上。
- **密钥存储已统一加封**：微信 DB 密钥走 `key_store` + safeStorage；图片解密密钥（`img:<wxid>:aesKey/xorKey`）读写两侧统一走 `secrets.ts` 的 `sealSecret/openSecret`，启动时按前缀迁移存量明文。
  > 原文写「图片密钥仍是 `app_config` 明文，敏感度不同但应统一」，**已失效**（见 `cryptoReadiness.ts` 写侧与 `mediaService.ts` 读侧）。
- **单聊仍不在分析范围内**：群问题提取只处理群聊（`s.isGroup`），单聊只有回复建议。这是「聊天记录助理」下一步要补的。
- **检索只有关键词**：`search_messages` 命中原文，没有语义/向量召回，同义改写会漏；图片没有 OCR。
- **约束偏松**：核心表 `NOT NULL` 覆盖率低（靠代码纪律保证），布尔/枚举列无 `CHECK`；`AUTOINCREMENT` 用法不统一（审计表用，核心表不用）。
- **密钥自动探测**：`registry` 来源尚未实现，目前靠手动导入（图片密钥可从本机模板推导，见 §4.2）。
- **语音转写走云侧**：需要腾讯云凭据（`SecretId/SecretKey`）与开通「语音识别」服务；未配置时语音只播放不转写。
- **64 位 `svr_id` 的精度坑（已修）**：`VoiceInfo.svr_id` 是 19 位 INTEGER，经 better-sqlite3 读进 JS 会按 double 舍入
  （实测 `…795967` → `…796000`），而渲染端拿到的 `message.serverId` 正是这种值。
  语音查找因此做了三档：精确文本 → **数值容差**（`ABS(svr_id - ?) <= 4096`，相邻 svr_id 相差上亿，窗口很安全）→ `local_id + create_time`。
- **ct-media 只支持单段 Range**：`bytes=a-b` / `a-` / `-N` 都支持（206 + `Content-Range` + `Accept-Ranges`，播放器可拖进度），
  多段（multipart/byteranges）不实现 —— Chromium 媒体栈只发单段。
- **库密钥只支持手动导入/粘贴**：自动获取（内置 DLL / 外部工具 / 自备组件 / 扫本机文件 / 第三方工具预设）已按决定全部下线，原因与下线前的实测证据见 §4.2。
