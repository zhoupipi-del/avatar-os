-- ============================================================
-- Avatar OS — Memory Lite SQLite Schema (v1)
-- ============================================================
-- 设计原则：不搞重型 RAG，只做 append-only 行为历史 + 用户画像。
-- 这是壁垒从 PPT 变资产的那一刻——FSM 每次状态迁移都写入这里。
-- ============================================================

-- 1. 用户基础属性与习惯 (User Identity & Habits)
CREATE TABLE IF NOT EXISTS user_profile (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  confidence REAL DEFAULT 1.0,
  updated_at INTEGER NOT NULL
);

-- 2. 关键事件记录表 (Key Lifecycle & Behavior Events)
CREATE TABLE IF NOT EXISTS lifecycle_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,          -- e.g., 'WORK_LATE', 'CLICK_TOUCH', 'WORK_FATIGUE'
  payload TEXT,                      -- JSON 数据
  importance_score REAL DEFAULT 0.5, -- > 0.8 才进入长期回忆
  timestamp INTEGER NOT NULL
);

-- 3. 长期记忆事实表 (Long-term Memory Facts)
-- 大模型从聊天里提炼的"关于她的事"，按固定分类存储。
-- 不预置任何示例数据——预置数据会在 init 时覆盖真实数据（曾误置示例姓名冲掉真名，已移除）。
-- 冲突更新：同一 (category, text) 再次出现时仅更新 updated_at；可逐条删除、可全部清空。
CREATE TABLE IF NOT EXISTS memory_fact (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL,            -- 固定分类：name/preference/schedule/people/work/health/event/other
  text TEXT NOT NULL,                -- 提炼后的事实文本（已清洗）
  source_at INTEGER NOT NULL,        -- 首次被记住的时间戳
  updated_at INTEGER NOT NULL        -- 最近一次被确认/更新的时间戳
);
