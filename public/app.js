const state = {
  authenticated: false,
  user: null,
  settings: null,
  limits: null,
  models: [],
  threads: [],
  memories: [],
  skills: [],
  activeThreadId: null,
  streaming: false,
};

const el = {
  sidebar: document.getElementById("sidebar"),
  toggleSidebarBtn: document.getElementById("toggleSidebarBtn"),
  guestBadge: document.getElementById("guestBadge"),
  newChatBtn: document.getElementById("newChatBtn"),
  tabs: [...document.querySelectorAll(".nav-tab")],
  panels: {
    threads: document.getElementById("panel-threads"),
    memories: document.getElementById("panel-memories"),
    skills: document.getElementById("panel-skills"),
    settings: document.getElementById("panel-settings"),
  },
  guestLocks: {
    threads: document.getElementById("guestLockThreads"),
    memories: document.getElementById("guestLockMemories"),
    skills: document.getElementById("guestLockSkills"),
    settings: document.getElementById("guestLockSettings"),
  },
  threadList: document.getElementById("threadList"),
  memoryForm: document.getElementById("memoryForm"),
  memoryFactInput: document.getElementById("memoryFactInput"),
  memoryPinnedInput: document.getElementById("memoryPinnedInput"),
  memoryList: document.getElementById("memoryList"),
  skillEditor: document.getElementById("skillEditor"),
  skillNameInput: document.getElementById("skillNameInput"),
  skillDescInput: document.getElementById("skillDescInput"),
  skillPromptInput: document.getElementById("skillPromptInput"),
  saveSkillBtn: document.getElementById("saveSkillBtn"),
  skillList: document.getElementById("skillList"),
  settingThemeSelect: document.getElementById("settingThemeSelect"),
  settingMemoryEnabled: document.getElementById("settingMemoryEnabled"),
  settingSkillsEnabled: document.getElementById("settingSkillsEnabled"),
  saveSettingsBtn: document.getElementById("saveSettingsBtn"),
  userSummary: document.getElementById("userSummary"),
  userName: document.getElementById("userName"),
  logoutBtn: document.getElementById("logoutBtn"),
  oauthButtons: document.getElementById("oauthButtons"),
  activeThreadTitle: document.getElementById("activeThreadTitle"),
  modelSelect: document.getElementById("modelSelect"),
  restrictionNotice: document.getElementById("restrictionNotice"),
  messageList: document.getElementById("messageList"),
  chatForm: document.getElementById("chatForm"),
  promptInput: document.getElementById("promptInput"),
  sendBtn: document.getElementById("sendBtn"),
  streamStatus: document.getElementById("streamStatus"),
};

async function init() {
  bindEvents();
  await bootstrap();
}

function bindEvents() {
  el.toggleSidebarBtn.addEventListener("click", () => {
    el.sidebar.classList.toggle("is-open");
  });

  for (const tab of el.tabs) {
    tab.addEventListener("click", () => switchTab(tab.dataset.tab));
  }

  el.newChatBtn.addEventListener("click", async () => {
    state.activeThreadId = null;
    el.messageList.innerHTML = "";
    el.activeThreadTitle.textContent = state.authenticated ? "新規チャット" : "ゲストチャット";
    renderThreads();
  });

  el.logoutBtn.addEventListener("click", async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    location.reload();
  });

  el.chatForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    await sendChat();
  });

  el.promptInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      el.chatForm.requestSubmit();
    }
  });

  el.memoryForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!state.authenticated) return;
    const fact = el.memoryFactInput.value.trim();
    if (!fact) return;

    const res = await fetch("/api/memories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fact,
        pinned: el.memoryPinnedInput.checked,
      }),
    });
    if (res.ok) {
      el.memoryFactInput.value = "";
      el.memoryPinnedInput.checked = false;
      await loadMemories();
    }
  });

  el.saveSkillBtn.addEventListener("click", async () => {
    if (!state.authenticated) return;
    const name = el.skillNameInput.value.trim();
    const description = el.skillDescInput.value.trim();
    const promptBody = el.skillPromptInput.value.trim();
    if (!name || !promptBody) return;

    const res = await fetch("/api/skills", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, description, promptBody, enabled: true }),
    });
    if (res.ok) {
      el.skillNameInput.value = "";
      el.skillDescInput.value = "";
      el.skillPromptInput.value = "";
      await loadSkills();
    }
  });

  el.saveSettingsBtn.addEventListener("click", async () => {
    if (!state.authenticated) return;
    const res = await fetch("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        theme: el.settingThemeSelect.value,
        memoryEnabled: el.settingMemoryEnabled.checked,
        skillsEnabled: el.settingSkillsEnabled.checked,
        defaultModel: el.modelSelect.value,
      }),
    });
    if (res.ok) {
      const data = await res.json();
      state.settings = data.settings;
      applyTheme(state.settings.theme);
      el.streamStatus.textContent = "設定を保存しました";
    }
  });
}

function switchTab(tabName) {
  for (const t of el.tabs) {
    t.classList.toggle("is-active", t.dataset.tab === tabName);
  }
  for (const [key, panel] of Object.entries(el.panels)) {
    panel.classList.toggle("is-active", key === tabName);
  }
}

async function bootstrap() {
  const res = await fetch("/api/bootstrap");
  if (!res.ok) {
    el.streamStatus.textContent = "初期化に失敗しました";
    return;
  }

  const data = await res.json();
  state.authenticated = Boolean(data.authenticated);
  state.user = data.user;
  state.settings = data.settings;
  state.limits = data.limits;
  state.models = data.models || [];

  applyTheme(state.settings?.theme || "system");
  renderAuthState();
  renderModels();
  renderGuestLocks();

  if (state.authenticated) {
    await Promise.all([loadThreads(), loadMemories(), loadSkills()]);
    renderSettings();
    if (state.threads.length > 0) {
      await selectThread(state.threads[0].id);
    }
  } else {
    appendMessageBubble(
      "system",
      "ゲストモードです。モデルは Nemotron 3.5 Super に固定され、ストリーミング制限が適用されます。履歴・メモリ・スキル機能はログイン後に利用できます。"
    );
  }
}

function applyTheme(theme) {
  if (theme === "light" || theme === "dark") {
    document.documentElement.dataset.theme = theme;
  } else {
    delete document.documentElement.dataset.theme;
  }
}

function renderAuthState() {
  if (state.authenticated && state.user) {
    el.guestBadge.textContent = "Signed In";
    el.guestBadge.className = "badge badge-user";
    el.userSummary.classList.remove("hidden");
    el.oauthButtons.classList.add("hidden");
    el.userName.textContent = state.user.displayName || "User";
    el.restrictionNotice.textContent = "";
  } else {
    el.guestBadge.textContent = "Guest Restricted";
    el.guestBadge.className = "badge badge-guest";
    el.userSummary.classList.add("hidden");
    el.oauthButtons.classList.remove("hidden");
    const maxChars = state.limits?.guestMaxChars ?? 1200;
    el.restrictionNotice.textContent = `ゲスト制限: Super固定 / 最大${maxChars}文字 / スキル無効`;
  }
}

function renderGuestLocks() {
  const locked = !state.authenticated;
  for (const box of Object.values(el.guestLocks)) {
    box.classList.toggle("hidden", !locked);
  }

  el.memoryForm.classList.toggle("hidden", locked);
  el.skillEditor.classList.toggle("hidden", locked);
  el.settingThemeSelect.disabled = locked;
  el.settingMemoryEnabled.disabled = locked;
  el.settingSkillsEnabled.disabled = locked;
  el.saveSettingsBtn.disabled = locked;
}

function renderModels() {
  el.modelSelect.innerHTML = "";
  for (const m of state.models) {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = m.selectable ? m.label : `${m.label}（ログイン限定）`;
    opt.disabled = !m.selectable;
    el.modelSelect.appendChild(opt);
  }

  el.modelSelect.disabled = !state.authenticated;
  if (state.settings?.defaultModel) {
    el.modelSelect.value = state.settings.defaultModel;
  }
}

function renderSettings() {
  if (!state.settings) return;
  el.settingThemeSelect.value = state.settings.theme || "system";
  el.settingMemoryEnabled.checked = Boolean(state.settings.memoryEnabled);
  el.settingSkillsEnabled.checked = Boolean(state.settings.skillsEnabled);
}

async function loadThreads() {
  const res = await fetch("/api/threads");
  if (!res.ok) return;
  const data = await res.json();
  state.threads = data.threads || [];
  renderThreads();
}

function renderThreads() {
  el.threadList.innerHTML = "";
  for (const t of state.threads) {
    const li = document.createElement("li");
    li.className = `list-item ${t.id === state.activeThreadId ? "is-selected" : ""}`;

    const main = document.createElement("div");
    main.className = "list-item-main";
    main.innerHTML = `<div class="list-item-title">${escapeHtml(t.title)}</div><div class="list-item-sub">${escapeHtml(t.model)}</div>`;
    main.addEventListener("click", () => selectThread(t.id));

    const delBtn = document.createElement("button");
    delBtn.className = "btn btn-ghost btn-sm";
    delBtn.textContent = "削除";
    delBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const res = await fetch(`/api/threads/${t.id}`, { method: "DELETE" });
      if (res.ok) {
        if (state.activeThreadId === t.id) {
          state.activeThreadId = null;
          el.messageList.innerHTML = "";
        }
        await loadThreads();
      }
    });

    li.append(main, delBtn);
    el.threadList.appendChild(li);
  }
}

async function selectThread(threadId) {
  const res = await fetch(`/api/threads/${threadId}`);
  if (!res.ok) return;
  const data = await res.json();
  state.activeThreadId = data.thread.id;
  el.activeThreadTitle.textContent = data.thread.title;
  if (data.thread.model) {
    el.modelSelect.value = data.thread.model;
  }
  el.messageList.innerHTML = "";
  for (const m of data.messages || []) {
    appendMessageBubble(m.role, m.content);
  }
  renderThreads();
}

async function loadMemories() {
  const res = await fetch("/api/memories");
  if (!res.ok) return;
  const data = await res.json();
  state.memories = data.memories || [];
  renderMemories();
}

function renderMemories() {
  el.memoryList.innerHTML = "";
  for (const m of state.memories) {
    const li = document.createElement("li");
    li.className = "list-item";
    li.innerHTML = `<div class="list-item-main"><div class="list-item-title">${m.pinned ? "★ " : ""}${escapeHtml(m.fact)}</div></div>`;

    const delBtn = document.createElement("button");
    delBtn.className = "btn btn-ghost btn-sm";
    delBtn.textContent = "削除";
    delBtn.addEventListener("click", async () => {
      const res = await fetch(`/api/memories/${m.id}`, { method: "DELETE" });
      if (res.ok) await loadMemories();
    });

    li.appendChild(delBtn);
    el.memoryList.appendChild(li);
  }
}

async function loadSkills() {
  const res = await fetch("/api/skills");
  if (!res.ok) return;
  const data = await res.json();
  state.skills = data.skills || [];
  renderSkills();
}

function renderSkills() {
  el.skillList.innerHTML = "";
  for (const s of state.skills) {
    const li = document.createElement("li");
    li.className = "list-item";

    const main = document.createElement("div");
    main.className = "list-item-main";
    main.innerHTML = `<div class="list-item-title">${escapeHtml(s.name)}</div><div class="list-item-sub">${escapeHtml(s.description || "")}</div>`;

    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.checked = Boolean(s.enabled);
    toggle.addEventListener("change", async () => {
      await fetch(`/api/skills/${s.id}/toggle`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: toggle.checked }),
      });
    });

    li.append(main, toggle);
    el.skillList.appendChild(li);
  }
}

async function sendChat() {
  if (state.streaming) return;
  const prompt = el.promptInput.value.trim();
  if (!prompt) return;

  state.streaming = true;
  el.sendBtn.disabled = true;
  el.promptInput.value = "";
  el.streamStatus.textContent = "応答を生成中...";

  appendMessageBubble("user", prompt);
  const assistantBubble = appendMessageBubble("assistant", "");

  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: prompt,
        threadId: state.authenticated ? state.activeThreadId : null,
        model: state.authenticated ? el.modelSelect.value : undefined,
      }),
    });

    if (!res.ok || !res.body) {
      const err = await res.json().catch(() => ({}));
      assistantBubble.textContent = err.error || `エラー (${res.status})`;
      return;
    }

    const headerThreadId = res.headers.get("X-Nemoted-Thread-Id");
    if (state.authenticated && headerThreadId) {
      state.activeThreadId = headerThreadId;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let fullText = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;

        try {
          const parsed = JSON.parse(payload);
          const delta = parsed?.choices?.[0]?.delta?.content;
          if (typeof delta === "string") {
            fullText += delta;
            assistantBubble.textContent = fullText;
            el.messageList.scrollTop = el.messageList.scrollHeight;
          }
          if (parsed?.truncated && parsed?.message) {
            el.streamStatus.textContent = parsed.message;
          }
        } catch {
          // ignore non-JSON SSE line
        }
      }
    }

    if (state.authenticated) {
      await loadThreads();
    }
  } finally {
    state.streaming = false;
    el.sendBtn.disabled = false;
    if (!el.streamStatus.textContent.includes("制限")) {
      el.streamStatus.textContent = "";
    }
  }
}

function appendMessageBubble(role, text) {
  const wrap = document.createElement("div");
  wrap.className = `message message-${role === "user" ? "user" : "assistant"}`;

  const meta = document.createElement("div");
  meta.className = "message-meta";
  meta.textContent = role === "user" ? "You" : role === "system" ? "Info" : "Nemoted";

  const body = document.createElement("div");
  body.textContent = text;

  wrap.append(meta, body);
  el.messageList.appendChild(wrap);
  el.messageList.scrollTop = el.messageList.scrollHeight;
  return body;
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

init();
