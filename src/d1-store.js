import { GUEST_DEFAULT_MODEL } from "./models.js";

function nowUnixSec() {
  return Math.floor(Date.now() / 1000);
}

function createId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

function toBoolInt(value, fallback = 0) {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value === 1 || value === 0) return value;
  return fallback;
}

/**
 * OAuth プロフィールからユーザー・連携アカウント・初期設定・初期スキルを解決
 */
export async function upsertOAuthUser(db, profile) {
  const ts = nowUnixSec();
  const provider = String(profile.provider);
  const providerUserId = String(profile.providerUserId);
  const displayName = String(profile.displayName || profile.login || "User").slice(0, 120);
  const avatarUrl = profile.avatarUrl ? String(profile.avatarUrl) : null;
  const providerLogin = profile.login ? String(profile.login) : null;
  const email = profile.email ? String(profile.email) : null;

  const existingLink = await db
    .prepare(
      `SELECT user_id
       FROM oauth_accounts
       WHERE provider = ?1 AND provider_user_id = ?2`
    )
    .bind(provider, providerUserId)
    .first();

  let userId = existingLink?.user_id ?? null;

  if (!userId) {
    userId = createId("usr");
    await db
      .prepare(
        `INSERT INTO users (id, display_name, avatar_url, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?4)`
      )
      .bind(userId, displayName, avatarUrl, ts)
      .run();

    await db
      .prepare(
        `INSERT INTO oauth_accounts
           (provider, provider_user_id, user_id, provider_login, email, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`
      )
      .bind(provider, providerUserId, userId, providerLogin, email, ts)
      .run();

    await ensureDefaultUserSettings(db, userId, ts);
    await seedUserSkillsFromTemplates(db, userId);
  } else {
    await db
      .prepare(
        `UPDATE users
         SET display_name = ?2,
             avatar_url = COALESCE(?3, avatar_url),
             updated_at = ?4
         WHERE id = ?1`
      )
      .bind(userId, displayName, avatarUrl, ts)
      .run();

    await db
      .prepare(
        `UPDATE oauth_accounts
         SET provider_login = COALESCE(?3, provider_login),
             email = COALESCE(?4, email),
             updated_at = ?5
         WHERE provider = ?1 AND provider_user_id = ?2`
      )
      .bind(provider, providerUserId, providerLogin, email, ts)
      .run();

    await ensureDefaultUserSettings(db, userId, ts);
  }

  return getUserProfile(db, userId);
}

export async function getUserProfile(db, userId) {
  const user = await db
    .prepare(
      `SELECT id, display_name, avatar_url, created_at, updated_at
       FROM users
       WHERE id = ?1`
    )
    .bind(userId)
    .first();
  if (!user) return null;

  const accountsRes = await db
    .prepare(
      `SELECT provider, provider_login, email, created_at
       FROM oauth_accounts
       WHERE user_id = ?1
       ORDER BY created_at ASC`
    )
    .bind(userId)
    .all();

  return {
    ...user,
    accounts: accountsRes?.results ?? [],
  };
}

async function ensureDefaultUserSettings(db, userId, ts = nowUnixSec()) {
  await db
    .prepare(
      `INSERT OR IGNORE INTO user_settings
         (user_id, default_model, memory_enabled, skills_enabled, theme, updated_at)
       VALUES (?1, ?2, 1, 1, 'system', ?3)`
    )
    .bind(userId, GUEST_DEFAULT_MODEL, ts)
    .run();
}

async function seedUserSkillsFromTemplates(db, userId) {
  const existing = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM skills WHERE user_id = ?1`)
    .bind(userId)
    .first();
  if ((existing?.cnt ?? 0) > 0) return;

  const templates = await db
    .prepare(
      `SELECT id, name, description, prompt_body, enabled, priority
       FROM skills
       WHERE user_id IS NULL
       ORDER BY priority ASC`
    )
    .all();

  for (const tpl of templates?.results ?? []) {
    const clonedId = `${tpl.id}_${userId.slice(-8)}`;
    await db
      .prepare(
        `INSERT OR IGNORE INTO skills
           (id, user_id, name, description, prompt_body, enabled, priority)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
      )
      .bind(
        clonedId,
        userId,
        tpl.name,
        tpl.description,
        tpl.prompt_body,
        tpl.enabled,
        tpl.priority
      )
      .run();
  }
}

/* =========================
 * user_settings
 * ========================= */

export async function getUserSettings(db, userId) {
  const ts = nowUnixSec();
  await ensureDefaultUserSettings(db, userId, ts);

  const row = await db
    .prepare(
      `SELECT user_id, default_model, memory_enabled, skills_enabled, theme, updated_at
       FROM user_settings
       WHERE user_id = ?1`
    )
    .bind(userId)
    .first();

  return {
    userId: row.user_id,
    defaultModel: row.default_model,
    memoryEnabled: Boolean(row.memory_enabled),
    skillsEnabled: Boolean(row.skills_enabled),
    theme: row.theme,
    updatedAt: row.updated_at,
  };
}

export async function updateUserSettings(db, userId, patch = {}, allowedModels = null) {
  const current = await getUserSettings(db, userId);
  const ts = nowUnixSec();

  let nextModel = current.defaultModel;
  if (typeof patch.defaultModel === "string") {
    if (!allowedModels || allowedModels.has(patch.defaultModel)) {
      nextModel = patch.defaultModel;
    }
  }

  const nextMemoryEnabled =
    patch.memoryEnabled !== undefined
      ? toBoolInt(patch.memoryEnabled, 1)
      : toBoolInt(current.memoryEnabled, 1);

  const nextSkillsEnabled =
    patch.skillsEnabled !== undefined
      ? toBoolInt(patch.skillsEnabled, 1)
      : toBoolInt(current.skillsEnabled, 1);

  const validThemes = new Set(["system", "light", "dark"]);
  const nextTheme = validThemes.has(patch.theme) ? patch.theme : current.theme;

  await db
    .prepare(
      `UPDATE user_settings
       SET default_model = ?2,
           memory_enabled = ?3,
           skills_enabled = ?4,
           theme = ?5,
           updated_at = ?6
       WHERE user_id = ?1`
    )
    .bind(userId, nextModel, nextMemoryEnabled, nextSkillsEnabled, nextTheme, ts)
    .run();

  return getUserSettings(db, userId);
}

/* =========================
 * threads & messages
 * ========================= */

export async function listThreads(db, userId, limit = 50) {
  const res = await db
    .prepare(
      `SELECT id, title, model, active_skills_json, created_at, updated_at
       FROM threads
       WHERE user_id = ?1
       ORDER BY updated_at DESC
       LIMIT ?2`
    )
    .bind(userId, limit)
    .all();

  return (res?.results ?? []).map(normalizeThreadRow);
}

export async function getThread(db, userId, threadId) {
  const row = await db
    .prepare(
      `SELECT id, title, model, active_skills_json, created_at, updated_at
       FROM threads
       WHERE id = ?1 AND user_id = ?2`
    )
    .bind(threadId, userId)
    .first();

  return row ? normalizeThreadRow(row) : null;
}

export async function createThread(db, userId, { title, model, activeSkillIds = [] } = {}) {
  const ts = nowUnixSec();
  const id = createId("thr");
  const safeTitle = String(title || "New Chat").trim().slice(0, 120) || "New Chat";
  const safeModel = String(model || GUEST_DEFAULT_MODEL);
  const skillsJson = JSON.stringify(
    Array.isArray(activeSkillIds) ? activeSkillIds.map(String) : []
  );

  await db
    .prepare(
      `INSERT INTO threads
         (id, user_id, title, model, active_skills_json, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`
    )
    .bind(id, userId, safeTitle, safeModel, skillsJson, ts)
    .run();

  return getThread(db, userId, id);
}

export async function updateThreadMeta(db, userId, threadId, { title, model, activeSkillIds }) {
  const existing = await getThread(db, userId, threadId);
  if (!existing) return null;

  const ts = nowUnixSec();
  const nextTitle =
    typeof title === "string" && title.trim()
      ? title.trim().slice(0, 120)
      : existing.title;
  const nextModel = typeof model === "string" && model ? model : existing.model;
  const nextSkillsJson = Array.isArray(activeSkillIds)
    ? JSON.stringify(activeSkillIds.map(String))
    : JSON.stringify(existing.activeSkillIds);

  await db
    .prepare(
      `UPDATE threads
       SET title = ?3,
           model = ?4,
           active_skills_json = ?5,
           updated_at = ?6
       WHERE id = ?1 AND user_id = ?2`
    )
    .bind(threadId, userId, nextTitle, nextModel, nextSkillsJson, ts)
    .run();

  return getThread(db, userId, threadId);
}

export async function deleteThread(db, userId, threadId) {
  const res = await db
    .prepare(`DELETE FROM threads WHERE id = ?1 AND user_id = ?2`)
    .bind(threadId, userId)
    .run();
  return (res?.meta?.changes ?? 0) > 0;
}

export async function listMessages(db, userId, threadId, limit = 100) {
  const thread = await getThread(db, userId, threadId);
  if (!thread) return null;

  const res = await db
    .prepare(
      `SELECT id, thread_id, role, content, created_at
       FROM messages
       WHERE thread_id = ?1
       ORDER BY created_at ASC
       LIMIT ?2`
    )
    .bind(threadId, limit)
    .all();

  return res?.results ?? [];
}

export async function appendMessage(db, userId, { threadId, role, content }) {
  const thread = await getThread(db, userId, threadId);
  if (!thread) return null;

  const ts = nowUnixSec();
  const id = createId("msg");

  await db.batch([
    db
      .prepare(
        `INSERT INTO messages (id, thread_id, role, content, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)`
      )
      .bind(id, threadId, role, String(content), ts),
    db
      .prepare(
        `UPDATE threads
         SET updated_at = ?3
         WHERE id = ?1 AND user_id = ?2`
      )
      .bind(threadId, userId, ts),
  ]);

  return { id, thread_id: threadId, role, content: String(content), created_at: ts };
}

function normalizeThreadRow(row) {
  let activeSkillIds = [];
  try {
    const parsed = JSON.parse(row.active_skills_json || "[]");
    if (Array.isArray(parsed)) activeSkillIds = parsed.map(String);
  } catch {
    activeSkillIds = [];
  }

  return {
    id: row.id,
    title: row.title,
    model: row.model,
    activeSkillIds,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/* =========================
 * memories
 * ========================= */

export async function listMemories(db, userId, limit = 100) {
  const res = await db
    .prepare(
      `SELECT id, fact, source_thread_id, pinned, updated_at
       FROM memories
       WHERE user_id = ?1
       ORDER BY pinned DESC, updated_at DESC
       LIMIT ?2`
    )
    .bind(userId, limit)
    .all();

  return (res?.results ?? []).map((r) => ({
    id: r.id,
    fact: r.fact,
    sourceThreadId: r.source_thread_id,
    pinned: Boolean(r.pinned),
    updatedAt: r.updated_at,
  }));
}

export async function createMemory(db, userId, { fact, sourceThreadId = null, pinned = false }) {
  const ts = nowUnixSec();
  const id = createId("mem");
  const safeFact = String(fact || "").trim();
  if (!safeFact) throw new Error("Memory fact is required");

  await db
    .prepare(
      `INSERT INTO memories (id, user_id, fact, source_thread_id, pinned, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
    )
    .bind(id, userId, safeFact, sourceThreadId, toBoolInt(pinned, 0), ts)
    .run();

  return { id, fact: safeFact, sourceThreadId, pinned: Boolean(pinned), updatedAt: ts };
}

export async function updateMemory(db, userId, memoryId, patch = {}) {
  const ts = nowUnixSec();
  const current = await db
    .prepare(
      `SELECT id, fact, source_thread_id, pinned
       FROM memories
       WHERE id = ?1 AND user_id = ?2`
    )
    .bind(memoryId, userId)
    .first();
  if (!current) return null;

  const nextFact =
    typeof patch.fact === "string" && patch.fact.trim()
      ? patch.fact.trim()
      : current.fact;
  const nextPinned =
    patch.pinned !== undefined
      ? toBoolInt(patch.pinned, 0)
      : current.pinned;

  await db
    .prepare(
      `UPDATE memories
       SET fact = ?3,
           pinned = ?4,
           updated_at = ?5
       WHERE id = ?1 AND user_id = ?2`
    )
    .bind(memoryId, userId, nextFact, nextPinned, ts)
    .run();

  return {
    id: memoryId,
    fact: nextFact,
    sourceThreadId: current.source_thread_id,
    pinned: Boolean(nextPinned),
    updatedAt: ts,
  };
}

export async function deleteMemory(db, userId, memoryId) {
  const res = await db
    .prepare(`DELETE FROM memories WHERE id = ?1 AND user_id = ?2`)
    .bind(memoryId, userId)
    .run();
  return (res?.meta?.changes ?? 0) > 0;
}

/* =========================
 * skills
 * ========================= */

export async function listSkills(db, userId, { enabledOnly = false } = {}) {
  const sql = enabledOnly
    ? `SELECT id, name, description, prompt_body, enabled, priority
       FROM skills
       WHERE user_id = ?1 AND enabled = 1
       ORDER BY priority ASC, name ASC`
    : `SELECT id, name, description, prompt_body, enabled, priority
       FROM skills
       WHERE user_id = ?1
       ORDER BY priority ASC, name ASC`;

  const res = await db.prepare(sql).bind(userId).all();
  return (res?.results ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    promptBody: r.prompt_body,
    enabled: Boolean(r.enabled),
    priority: r.priority,
  }));
}

export async function setSkillEnabled(db, userId, skillId, enabled) {
  const res = await db
    .prepare(
      `UPDATE skills
       SET enabled = ?3
       WHERE id = ?1 AND user_id = ?2`
    )
    .bind(skillId, userId, toBoolInt(enabled, 0))
    .run();

  if ((res?.meta?.changes ?? 0) === 0) return null;
  const row = await db
    .prepare(
      `SELECT id, name, description, prompt_body, enabled, priority
       FROM skills
       WHERE id = ?1 AND user_id = ?2`
    )
    .bind(skillId, userId)
    .first();

  return row
    ? {
        id: row.id,
        name: row.name,
        description: row.description,
        promptBody: row.prompt_body,
        enabled: Boolean(row.enabled),
        priority: row.priority,
      }
    : null;
}

export async function upsertUserSkill(db, userId, skill) {
  const id = skill.id ? String(skill.id) : createId("skl");
  const name = String(skill.name || "").trim().slice(0, 80);
  const description = String(skill.description || "").trim().slice(0, 240);
  const promptBody = String(skill.promptBody || "").trim();
  const enabled = toBoolInt(skill.enabled, 1);
  const priority = Number.isFinite(Number(skill.priority)) ? Number(skill.priority) : 100;

  if (!name || !promptBody) {
    throw new Error("Skill name and promptBody are required");
  }

  await db
    .prepare(
      `INSERT INTO skills (id, user_id, name, description, prompt_body, enabled, priority)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         prompt_body = excluded.prompt_body,
         enabled = excluded.enabled,
         priority = excluded.priority
       WHERE skills.user_id = ?2`
    )
    .bind(id, userId, name, description, promptBody, enabled, priority)
    .run();

  return { id, name, description, promptBody, enabled: Boolean(enabled), priority };
}

/* =========================
 * guest_rate_limits
 * ========================= */

export async function consumeGuestRateLimit(
  db,
  clientKey,
  { maxRequests = 5, windowSeconds = 600, nowSec = nowUnixSec() } = {}
) {
  const row = await db
    .prepare(
      `SELECT client_key, window_start, request_count
       FROM guest_rate_limits
       WHERE client_key = ?1`
    )
    .bind(clientKey)
    .first();

  if (!row || nowSec - row.window_start >= windowSeconds) {
    await db
      .prepare(
        `INSERT INTO guest_rate_limits (client_key, window_start, request_count, updated_at)
         VALUES (?1, ?2, 1, ?2)
         ON CONFLICT(client_key) DO UPDATE SET
           window_start = excluded.window_start,
           request_count = 1,
           updated_at = excluded.updated_at`
      )
      .bind(clientKey, nowSec)
      .run();

    // 古いレコードを間引き掃除
    await db
      .prepare(`DELETE FROM guest_rate_limits WHERE updated_at < ?1`)
      .bind(nowSec - windowSeconds * 6)
      .run();

    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - 1),
      resetAt: nowSec + windowSeconds,
    };
  }

  if (row.request_count >= maxRequests) {
    return {
      allowed: false,
      remaining: 0,
      resetAt: row.window_start + windowSeconds,
    };
  }

  const nextCount = row.request_count + 1;
  await db
    .prepare(
      `UPDATE guest_rate_limits
       SET request_count = ?2, updated_at = ?3
       WHERE client_key = ?1`
    )
    .bind(clientKey, nextCount, nowSec)
    .run();

  return {
    allowed: true,
    remaining: Math.max(0, maxRequests - nextCount),
    resetAt: row.window_start + windowSeconds,
  };
}
