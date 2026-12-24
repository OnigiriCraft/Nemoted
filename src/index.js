import {
  AuthError,
  buildLogoutCookies,
  createAuthAuthorization,
  getProviders,
  getSessionContext,
  handleAuthCallback,
  isOriginAllowed,
} from "./auth.js";
import {
  appendMessage,
  consumeGuestRateLimit,
  createMemory,
  createThread,
  deleteMemory,
  deleteThread,
  getThread,
  getUserProfile,
  getUserSettings,
  listMemories,
  listMessages,
  listSkills,
  listThreads,
  setSkillEnabled,
  updateMemory,
  updateThreadMeta,
  updateUserSettings,
  upsertOAuthUser,
  upsertUserSkill,
} from "./d1-store.js";
import { extractAndSaveMemories } from "./memory-extractor.js";
import { listAvailableModels, NEMOTRON_35_CHAT_MODELS } from "./models.js";
import { streamNemotronChat, UpstreamError } from "./nvidia-client.js";
import { buildChatMessages } from "./prompt-builder.js";

const ALLOWED_MODEL_SET = new Set(Object.keys(NEMOTRON_35_CHAT_MODELS));

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return handleOptions(request, env);
    }

    if (!isOriginAllowed(request, env)) {
      return jsonResponse({ error: "Origin not allowed" }, 403, request, env);
    }

    try {
      if (path === "/api/auth/providers" && request.method === "GET") {
        const providers = getProviders(env);
        return jsonResponse(
          {
            providers: Object.values(providers).map((p) => ({
              id: p.id,
              enabled: p.enabled,
              planned: p.id === "microsoft" && !p.enabled,
            })),
          },
          200,
          request,
          env
        );
      }

      const authStartMatch = path.match(/^\/api\/auth\/([a-z]+)\/start$/);
      if (authStartMatch && request.method === "GET") {
        const providerId = authStartMatch[1];
        const returnTo = url.searchParams.get("returnTo") || "/";
        const { url: authUrl, setCookie } = await createAuthAuthorization(
          providerId,
          env,
          returnTo
        );
        return new Response(null, {
          status: 302,
          headers: {
            Location: authUrl,
            "Set-Cookie": setCookie,
          },
        });
      }

      const authCallbackMatch = path.match(/^\/api\/auth\/([a-z]+)\/callback$/);
      if (authCallbackMatch && request.method === "GET") {
        const providerId = authCallbackMatch[1];
        const result = await handleAuthCallback(providerId, url, request, env);
        const user = await upsertOAuthUser(env.DB, {
          provider: providerId,
          ...result.profile,
        });

        const headers = new Headers({ Location: result.returnTo || "/" });
        for (const cookie of result.setCookies) {
          headers.append("Set-Cookie", cookie);
        }
        headers.set("X-Nemoted-User", user.id);
        return new Response(null, { status: 302, headers });
      }

      if (path === "/api/auth/logout" && request.method === "POST") {
        const headers = withCorsHeaders(
          new Headers({ "Content-Type": "application/json; charset=utf-8" }),
          request,
          env
        );
        for (const cookie of buildLogoutCookies()) {
          headers.append("Set-Cookie", cookie);
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
      }

      const sessionCtx = await getSessionContext(request, env);
      const authenticated = sessionCtx.authenticated;
      let user = null;
      let settings = null;

      if (authenticated) {
        const userId = await resolveDbUserId(env.DB, sessionCtx.session);
        if (userId) {
          user = await getUserProfile(env.DB, userId);
          settings = await getUserSettings(env.DB, userId);
        }
      }

      const activeUserId = user?.id ?? null;

      if (path === "/api/bootstrap" && request.method === "GET") {
        return jsonResponse(
          {
            authenticated,
            role: authenticated ? "user" : "guest",
            user: authenticated
              ? {
                  id: user.id,
                  displayName: user.display_name,
                  avatarUrl: user.avatar_url,
                  accounts: user.accounts,
                }
              : null,
            settings: authenticated
              ? settings
              : {
                  defaultModel: env.GUEST_FIXED_MODEL || "nvidia/nemotron-3.5-super",
                  memoryEnabled: false,
                  skillsEnabled: false,
                  theme: "system",
                },
            limits: {
              modelSelectable: authenticated,
              historyEnabled: authenticated,
              memoryEnabled: authenticated,
              skillsEnabled: authenticated,
              streamRestricted: !authenticated,
              guestMaxChars: Number.parseInt(env.GUEST_STREAM_MAX_CHARS || "1200", 10),
            },
            models: listAvailableModels({ authenticated }),
          },
          200,
          request,
          env
        );
      }

      if (path === "/api/chat" && request.method === "POST") {
        return await handleChatRequest({
          request,
          env,
          ctx,
          authenticated,
          userId: activeUserId,
          settings,
        });
      }

      if (!authenticated || !activeUserId) {
        return jsonResponse(
          {
            error: "Authentication required",
            code: "AUTH_REQUIRED",
            providers: ["github", "bitbucket", "gitlab"],
          },
          401,
          request,
          env
        );
      }

      if (path === "/api/threads" && request.method === "GET") {
        const threads = await listThreads(env.DB, activeUserId);
        return jsonResponse({ threads }, 200, request, env);
      }

      if (path === "/api/threads" && request.method === "POST") {
        const body = await readJsonBody(request);
        const model = ALLOWED_MODEL_SET.has(body.model)
          ? body.model
          : settings.defaultModel;
        const thread = await createThread(env.DB, activeUserId, {
          title: body.title,
          model,
          activeSkillIds: body.activeSkillIds ?? [],
        });
        return jsonResponse({ thread }, 201, request, env);
      }

      const threadMatch = path.match(/^\/api\/threads\/([^/]+)$/);
      if (threadMatch) {
        const threadId = threadMatch[1];
        if (request.method === "GET") {
          const thread = await getThread(env.DB, activeUserId, threadId);
          if (!thread) return jsonResponse({ error: "Not found" }, 404, request, env);
          const messages = await listMessages(env.DB, activeUserId, threadId);
          return jsonResponse({ thread, messages }, 200, request, env);
        }
        if (request.method === "PATCH") {
          const body = await readJsonBody(request);
          const model =
            body.model && ALLOWED_MODEL_SET.has(body.model) ? body.model : undefined;
          const thread = await updateThreadMeta(env.DB, activeUserId, threadId, {
            title: body.title,
            model,
            activeSkillIds: body.activeSkillIds,
          });
          if (!thread) return jsonResponse({ error: "Not found" }, 404, request, env);
          return jsonResponse({ thread }, 200, request, env);
        }
        if (request.method === "DELETE") {
          const deleted = await deleteThread(env.DB, activeUserId, threadId);
          if (!deleted) return jsonResponse({ error: "Not found" }, 404, request, env);
          return jsonResponse({ ok: true }, 200, request, env);
        }
      }

      if (path === "/api/memories" && request.method === "GET") {
        const memories = await listMemories(env.DB, activeUserId);
        return jsonResponse({ memories }, 200, request, env);
      }

      if (path === "/api/memories" && request.method === "POST") {
        const body = await readJsonBody(request);
        const memory = await createMemory(env.DB, activeUserId, {
          fact: body.fact,
          sourceThreadId: body.sourceThreadId ?? null,
          pinned: Boolean(body.pinned),
        });
        return jsonResponse({ memory }, 201, request, env);
      }

      const memoryMatch = path.match(/^\/api\/memories\/([^/]+)$/);
      if (memoryMatch) {
        const memoryId = memoryMatch[1];
        if (request.method === "PATCH") {
          const body = await readJsonBody(request);
          const memory = await updateMemory(env.DB, activeUserId, memoryId, body);
          if (!memory) return jsonResponse({ error: "Not found" }, 404, request, env);
          return jsonResponse({ memory }, 200, request, env);
        }
        if (request.method === "DELETE") {
          const deleted = await deleteMemory(env.DB, activeUserId, memoryId);
          if (!deleted) return jsonResponse({ error: "Not found" }, 404, request, env);
          return jsonResponse({ ok: true }, 200, request, env);
        }
      }

      if (path === "/api/skills" && request.method === "GET") {
        const skills = await listSkills(env.DB, activeUserId);
        return jsonResponse({ skills }, 200, request, env);
      }

      if (path === "/api/skills" && request.method === "POST") {
        const body = await readJsonBody(request);
        const skill = await upsertUserSkill(env.DB, activeUserId, body);
        return jsonResponse({ skill }, 200, request, env);
      }

      const skillToggleMatch = path.match(/^\/api\/skills\/([^/]+)\/toggle$/);
      if (skillToggleMatch && request.method === "PATCH") {
        const skillId = skillToggleMatch[1];
        const body = await readJsonBody(request);
        const skill = await setSkillEnabled(
          env.DB,
          activeUserId,
          skillId,
          Boolean(body.enabled)
        );
        if (!skill) return jsonResponse({ error: "Not found" }, 404, request, env);
        return jsonResponse({ skill }, 200, request, env);
      }

      if (path === "/api/settings" && request.method === "GET") {
        return jsonResponse({ settings }, 200, request, env);
      }

      if (path === "/api/settings" && request.method === "PATCH") {
        const body = await readJsonBody(request);
        const updated = await updateUserSettings(
          env.DB,
          activeUserId,
          body,
          ALLOWED_MODEL_SET
        );
        return jsonResponse({ settings: updated }, 200, request, env);
      }

      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }

      return jsonResponse({ error: "Not found" }, 404, request, env);
    } catch (err) {
      if (err instanceof AuthError) {
        return jsonResponse({ error: err.message }, err.status, request, env);
      }
      if (err instanceof UpstreamError) {
        return jsonResponse({ error: err.message }, err.status, request, env);
      }
      return jsonResponse(
        { error: err?.message || "Internal server error" },
        500,
        request,
        env
      );
    }
  },
};

async function handleChatRequest({
  request,
  env,
  ctx,
  authenticated,
  userId,
  settings,
}) {
  const body = await readJsonBody(request);
  const prompt = String(body.message ?? body.prompt ?? "").trim();
  if (!prompt) {
    return jsonResponse({ error: "Message is required" }, 400, request, env);
  }

  let thread = null;
  let historyMessages = [];
  let skills = [];
  let memories = [];

  if (!authenticated) {
    const clientIp =
      request.headers.get("CF-Connecting-IP") ||
      request.headers.get("X-Forwarded-For") ||
      "unknown";
    const maxRequests = Number.parseInt(env.GUEST_MAX_REQUESTS_PER_WINDOW || "5", 10);
    const windowSeconds = Number.parseInt(env.GUEST_WINDOW_SECONDS || "600", 10);
    const rate = await consumeGuestRateLimit(env.DB, `guest:${clientIp}`, {
      maxRequests,
      windowSeconds,
    });
    if (!rate.allowed) {
      return jsonResponse(
        {
          error: "Guest rate limit exceeded. Sign in with GitHub, Bitbucket, or GitLab.",
          code: "GUEST_RATE_LIMITED",
          resetAt: rate.resetAt,
        },
        429,
        request,
        env
      );
    }
  } else {
    if (body.threadId) {
      thread = await getThread(env.DB, userId, body.threadId);
      if (!thread) {
        return jsonResponse({ error: "Thread not found" }, 404, request, env);
      }
      historyMessages = await listMessages(env.DB, userId, thread.id, 40);
    } else {
      const initialModel = ALLOWED_MODEL_SET.has(body.model)
        ? body.model
        : settings?.defaultModel;
      thread = await createThread(env.DB, userId, {
        title: prompt.slice(0, 48),
        model: initialModel,
      });
    }

    await appendMessage(env.DB, userId, {
      threadId: thread.id,
      role: "user",
      content: prompt,
    });

    if (settings?.skillsEnabled !== false) {
      skills = await listSkills(env.DB, userId, { enabledOnly: true });
    }
    if (settings?.memoryEnabled !== false) {
      memories = await listMemories(env.DB, userId, 30);
    }
  }

  const messages = buildChatMessages({
    authenticated,
    userSettings: settings,
    skills,
    memories,
    historyMessages,
    userInput: prompt,
  });

  const requestedModel = authenticated
    ? body.model || thread?.model || settings?.defaultModel
    : undefined;

  const { stream } = await streamNemotronChat({
    env,
    authenticated,
    requestedModel,
    messages,
    temperature: typeof body.temperature === "number" ? body.temperature : 0.6,
    maxTokens: typeof body.maxTokens === "number" ? body.maxTokens : 2048,
    signal: request.signal,
  });

  let responseStream = stream;
  if (authenticated && thread) {
    const [clientStream, saveStream] = stream.tee();
    responseStream = clientStream;
    ctx.waitUntil(
      persistAndExtractMemories({
        env,
        userId,
        threadId: thread.id,
        userPrompt: prompt,
        saveStream,
        memoryEnabled: settings?.memoryEnabled !== false,
      })
    );
  }

  const headers = withCorsHeaders(
    new Headers({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Nemoted-Guest-Restricted": authenticated ? "0" : "1",
    }),
    request,
    env
  );
  if (authenticated && thread) {
    headers.set("X-Nemoted-Thread-Id", thread.id);
  }

  return new Response(responseStream, { status: 200, headers });
}

async function persistAndExtractMemories({
  env,
  userId,
  threadId,
  userPrompt,
  saveStream,
  memoryEnabled,
}) {
  const decoder = new TextDecoder();
  const reader = saveStream.getReader();
  let buffer = "";
  let fullText = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const parsed = JSON.parse(payload);
          const delta = parsed?.choices?.[0]?.delta?.content;
          if (typeof delta === "string") fullText += delta;
        } catch {
          // ignore non-JSON chunk
        }
      }
    }

    if (!fullText.trim()) return;

    await appendMessage(env.DB, userId, {
      threadId,
      role: "assistant",
      content: fullText,
    });

    if (memoryEnabled) {
      await extractAndSaveMemories({
        env,
        userId,
        threadId,
        userPrompt,
        assistantReply: fullText,
      });
    }
  } catch {
    // ストリーム中断時は保存をスキップ
  } finally {
    reader.releaseLock();
  }
}

async function resolveDbUserId(db, session) {
  if (!session?.provider || !session?.providerUserId) return null;
  const row = await db
    .prepare(
      `SELECT user_id
       FROM oauth_accounts
       WHERE provider = ?1 AND provider_user_id = ?2`
    )
    .bind(String(session.provider), String(session.providerUserId))
    .first();
  return row?.user_id ?? null;
}

function handleOptions(request, env) {
  const headers = withCorsHeaders(new Headers(), request, env);
  headers.set("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  headers.set("Access-Control-Max-Age", "86400");
  return new Response(null, { status: 204, headers });
}

function withCorsHeaders(headers, request, env) {
  const origin = request.headers.get("Origin");
  const allowed = String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (origin && allowed.includes(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Credentials", "true");
    headers.set("Vary", "Origin");
  }
  return headers;
}

function jsonResponse(data, status, request, env) {
  const headers = withCorsHeaders(
    new Headers({ "Content-Type": "application/json; charset=utf-8" }),
    request,
    env
  );
  return new Response(JSON.stringify(data), { status, headers });
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}
