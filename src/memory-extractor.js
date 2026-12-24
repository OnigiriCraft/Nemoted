import { GUEST_DEFAULT_MODEL } from "./models.js";
import { fetchWithRetry } from "./nvidia-client.js";
import { createMemory, listMemories, updateMemory } from "./d1-store.js";

const DEFAULT_BASE_URL = "https://integrate.api.nvidia.com/v1";

/**
 * 会話ターンから保存すべきユーザーメモリを抽出し、D1 へ反映する
 */
export async function extractAndSaveMemories({
  env,
  userId,
  threadId,
  userPrompt,
  assistantReply,
}) {
  if (!env?.NVIDIA_API_KEY || !userId) return [];

  const cleanUser = String(userPrompt || "").trim();
  const cleanAssistant = String(assistantReply || "").trim();
  if (!cleanUser || !cleanAssistant) return [];

  const existingMemories = await listMemories(env.DB, userId, 40);
  const existingFacts = existingMemories.map((m) => `- (${m.id}) ${m.fact}`).join("\n");

  const baseUrl = (env.NVIDIA_API_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const model = env.MEMORY_EXTRACTOR_MODEL || GUEST_DEFAULT_MODEL;

  const extractionMessages = [
    {
      role: "system",
      content: [
        "You extract durable, user-specific facts worth remembering across future chats.",
        "Return ONLY valid JSON matching: {\"memories\":[{\"action\":\"create|update\",\"id\":\"optional_id\",\"fact\":\"concise fact\",\"pinned\":false}]}",
        "Rules:",
        "- Save preferences, ongoing projects, environment specs, conventions, or explicit 'remember this' requests.",
        "- Do NOT save one-off questions, secrets, tokens, passwords, or transient errors.",
        "- Deduplicate against existing memories; use action=\"update\" with the existing id only when refining an existing fact.",
        "- At most 3 items. If nothing qualifies, return {\"memories\":[]}.",
      ].join("\n"),
    },
    {
      role: "user",
      content: [
        "Existing memories:",
        existingFacts || "(none)",
        "",
        "Latest conversation turn:",
        `User: ${cleanUser.slice(0, 1500)}`,
        `Assistant: ${cleanAssistant.slice(0, 1500)}`,
      ].join("\n"),
    },
  ];

  const res = await fetchWithRetry(
    `${baseUrl}/chat/completions`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.NVIDIA_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: extractionMessages,
        temperature: 0.1,
        max_tokens: 400,
        stream: false,
      }),
    },
    { maxRetries: 2, baseDelayMs: 500 }
  );

  if (!res.ok) return [];

  const data = await res.json().catch(() => null);
  const rawContent = data?.choices?.[0]?.message?.content;
  if (typeof rawContent !== "string") return [];

  const candidates = parseMemoryCandidates(rawContent).slice(0, 3);
  const saved = [];

  for (const item of candidates) {
    const fact = normalizeFact(item.fact);
    if (!fact) continue;

    if (item.action === "update" && item.id) {
      const updated = await updateMemory(env.DB, userId, String(item.id), {
        fact,
        pinned: item.pinned,
      });
      if (updated) {
        saved.push({ ...updated, action: "updated" });
        continue;
      }
    }

    const isDuplicate = existingMemories.some(
      (m) => normalizeFact(m.fact).toLowerCase() === fact.toLowerCase()
    );
    if (isDuplicate) continue;

    const created = await createMemory(env.DB, userId, {
      fact,
      sourceThreadId: threadId ?? null,
      pinned: Boolean(item.pinned),
    });
    saved.push({ ...created, action: "created" });
  }

  return saved;
}

function parseMemoryCandidates(raw) {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const jsonText = (fenced ? fenced[1] : raw).trim();

  const start = jsonText.indexOf("{");
  const end = jsonText.lastIndexOf("}");
  if (start === -1 || end === -1) return [];

  try {
    const parsed = JSON.parse(jsonText.slice(start, end + 1));
    return Array.isArray(parsed?.memories) ? parsed.memories : [];
  } catch {
    return [];
  }
}

function normalizeFact(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, 240);
}
