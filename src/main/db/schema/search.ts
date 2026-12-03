/**
 * 历史消息检索的本地索引（P1 之后的「助理」地基）。
 *
 * 为什么需要：微信库只提供「按会话、按时间翻页」的读取方式；助手此前只能看某个会话
 * 最近 N 条，答不出「上周王姐说的那批货到哪了」。这里把消息正文抽出来建一份本地索引，
 * 让检索成为一次 SQL 查询而不是全库扫描。
 *
 * 设计取舍：
 * - **FTS5 + trigram 分词**：中文没有空格，unicode61 会把整句当一个 token；trigram 支持
 *   任意子串匹配（≥3 字），2 字以内退化为 LIKE（见 searchStore）。
 * - **正文只存 FTS 表**，msg_index 存元数据：避免同一份文本在库文件里存两遍。
 * - **显式行数上限与清理**：索引是可重建的派生数据，不参与备份，也不需要保留全部历史。
 * - 建表失败（个别 SQLite 构建没编 FTS5）不让应用起不来：migrate 里单独 try/catch，
 *   失败只在日志里记一条，检索工具降级为不可用。
 */

export const SEARCH_TABLES: string[] = [
  `CREATE TABLE IF NOT EXISTS msg_index (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    wxid TEXT NOT NULL,
    session_id TEXT NOT NULL,
    session_name TEXT NOT NULL DEFAULT '',
    sort_seq INTEGER NOT NULL,
    create_time INTEGER NOT NULL,
    sender_username TEXT,
    sender_name TEXT NOT NULL DEFAULT '',
    is_send INTEGER NOT NULL DEFAULT 0,
    local_type INTEGER NOT NULL DEFAULT 0,
    text TEXT NOT NULL
  )`,
  // 同一条消息只索引一次：sort_seq 在会话内单调（跨分片库合并后仍唯一）
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_index_uniq ON msg_index(wxid, session_id, sort_seq, create_time)`,
  `CREATE INDEX IF NOT EXISTS idx_msg_index_ts ON msg_index(wxid, create_time DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_msg_index_session ON msg_index(wxid, session_id, create_time DESC)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS msg_fts USING fts5(text, tokenize='trigram')`,
  `CREATE TABLE IF NOT EXISTS msg_index_cursor (
    wxid TEXT NOT NULL,
    session_id TEXT NOT NULL,
    -- 增量水位：已索引的最大 sort_seq / 时间
    last_sort_seq INTEGER NOT NULL DEFAULT 0,
    last_ts INTEGER NOT NULL DEFAULT 0,
    -- 回填断点：keyset 游标，create_time 是**库原始值**（与 MessageCursor 一致，不是毫秒）；0 = 从最新开始
    before_sort_seq INTEGER NOT NULL DEFAULT 0,
    before_time INTEGER NOT NULL DEFAULT 0,
    before_local INTEGER NOT NULL DEFAULT 0,
    backfill_done INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (wxid, session_id)
  )`
]
