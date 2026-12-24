/**
 * 認証状態・ユーザー設定に応じて NIM へ渡す messages 配列を合成
 */
export function buildChatMessages({
  authenticated,
  userSettings = null,
  skills = [],
  memories = [],
  historyMessages = [],
  userInput,
  systemOverride = null,
}) {
  const sections = [];

  sections.push(
    systemOverride ||
      [
        "You are Nemoted, a concise and practical AI assistant powered by NVIDIA Nemotron 3.5.",
        "Respond clearly and accurately in the user's language.",
      ].join("\n")
  );

  if (!authenticated) {
    sections.push(
      "Guest mode is active: do not assume persistent memory, custom skills, or prior thread context."
    );
  } else {
    const skillsEnabled = userSettings?.skillsEnabled !== false;
    const memoryEnabled = userSettings?.memoryEnabled !== false;

    if (skillsEnabled && Array.isArray(skills) && skills.length > 0) {
      const enabledSkills = skills.filter((s) => s && s.enabled && s.promptBody);
      if (enabledSkills.length > 0) {
        const skillLines = enabledSkills
          .slice(0, 12)
          .map((s) => `- [${s.name}]: ${String(s.promptBody).trim()}`);
        sections.push(["Active Skills:", ...skillLines].join("\n"));
      }
    }

    if (memoryEnabled && Array.isArray(memories) && memories.length > 0) {
      const memoryLines = memories
        .slice(0, 20)
        .map((m) => `- ${m.pinned ? "(pinned) " : ""}${String(m.fact).trim()}`);
      sections.push(["User Memories:", ...memoryLines].join("\n"));
    }
  }

  const messages = [{ role: "system", content: sections.join("\n\n") }];

  // ゲスト時は履歴を注入しない（ログイン済みのみ直近履歴を付与）
  if (authenticated && Array.isArray(historyMessages) && historyMessages.length > 0) {
    const trimmed = historyMessages
      .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
      .slice(-20);

    for (const msg of trimmed) {
      messages.push({ role: msg.role, content: msg.content });
    }
  }

  const last = messages[messages.length - 1];
  const cleanInput = String(userInput ?? "").trim();
  if (cleanInput && (!last || last.role !== "user" || last.content !== cleanInput)) {
    messages.push({ role: "user", content: cleanInput });
  }

  return messages;
}
