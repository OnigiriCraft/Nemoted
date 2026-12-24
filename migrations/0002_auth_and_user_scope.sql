PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  avatar_url TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_accounts (
  provider TEXT NOT NULL CHECK (provider IN ('github', 'bitbucket', 'gitlab', 'microsoft')),
  provider_user_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  provider_login TEXT,
  email TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, provider_user_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS user_settings (
  user_id TEXT PRIMARY KEY,
  default_model TEXT NOT NULL DEFAULT 'nvidia/nemotron-3.5-super',
  memory_enabled INTEGER NOT NULL DEFAULT 1 CHECK (memory_enabled IN (0, 1)),
  skills_enabled INTEGER NOT NULL DEFAULT 1 CHECK (skills_enabled IN (0, 1)),
  theme TEXT NOT NULL DEFAULT 'system' CHECK (theme IN ('system', 'light', 'dark')),
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- ゲストのチャット送信回数・ストリーミング制限をサーバー側で追跡
CREATE TABLE IF NOT EXISTS guest_rate_limits (
  client_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- 既存テーブルへ user_id を追加（NULL は移行前または非ユーザー所属レコード用）
ALTER TABLE threads ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE memories ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE skills ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_oauth_accounts_user
  ON oauth_accounts(user_id);

CREATE INDEX IF NOT EXISTS idx_threads_user_updated
  ON threads(user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_memories_user_pinned_updated
  ON memories(user_id, pinned DESC, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_skills_user_enabled_priority
  ON skills(user_id, enabled DESC, priority ASC);

CREATE INDEX IF NOT EXISTS idx_guest_rate_limits_updated
  ON guest_rate_limits(updated_at);
