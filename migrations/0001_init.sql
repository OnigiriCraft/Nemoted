PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  model TEXT NOT NULL,
  active_skills_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  fact TEXT NOT NULL,
  source_thread_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (source_thread_id) REFERENCES threads(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  prompt_body TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  priority INTEGER NOT NULL DEFAULT 100
);

CREATE INDEX IF NOT EXISTS idx_messages_thread_created
  ON messages(thread_id, created_at);

CREATE INDEX IF NOT EXISTS idx_threads_updated
  ON threads(updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_memories_pinned_updated
  ON memories(pinned DESC, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_skills_enabled_priority
  ON skills(enabled DESC, priority ASC);

-- ログインユーザー向け初期スキル（ゲスト時はサーバー側で参照・注入しない）
INSERT OR IGNORE INTO skills (id, name, description, prompt_body, enabled, priority)
VALUES
  (
    'skill_code_review',
    'Code Review',
    'バグ、セキュリティ、エッジケースを優先してレビューします。',
    'コードレビュー時は重大度順に指摘し、再現条件と修正案を簡潔に提示してください。',
    1,
    10
  ),
  (
    'skill_concise_spec',
    'Spec Structuring',
    '要件や設計を曖昧さとトレードオフに分けて整理します。',
    '設計相談では前提条件、データ契約、失敗時の挙動を明示してください。',
    0,
    50
  );
