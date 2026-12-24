import { resolveAllowedModel } from "./models.js";

const DEFAULT_BASE_URL = "https://integrate.api.nvidia.com/v1";
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

/**
 * 429 / 一時的エラーに対する指数バックオフ＋ジッター付きリトライ
 */
export async function fetchWithRetry(url, init, options = {}) {
  const maxRetries = options.maxRetries ?? 4;
  const baseDelayMs = options.baseDelayMs ?? 600;
  const maxDelayMs = options.maxDelayMs ?? 8000;

  let lastResponse = null;
  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(url, init);
      if (!RETRYABLE_STATUS.has(response.status) || attempt === maxRetries) {
        return response;
      }

      lastResponse = response;
      const retryAfterMs = parseRetryAfterMs(response.headers.get("Retry-After"));
      const expDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const jitter = Math.floor(Math.random() * 250);
      const delayMs = retryAfterMs ?? expDelay + jitter;

      await sleep(delayMs);
    } catch (err) {
      lastError = err;
      if (attempt === maxRetries) break;
      const expDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      await sleep(expDelay + Math.floor(Math.random() * 250));
    }
  }

  if (lastResponse) return lastResponse;
  throw lastError ?? new Error("Upstream NVIDIA request failed after retries");
}

/**
 * SSE ストリーミング呼び出し（ゲスト時はスロットリング＋文字数上限を強制）
 */
export async function streamNemotronChat({
  env,
  authenticated,
  requestedModel,
  messages,
  temperature = 0.6,
  maxTokens = 2048,
  signal,
}) {
  if (!env.NVIDIA_API_KEY) {
    throw new UpstreamError("NVIDIA_API_KEY is not configured", 500);
  }

  const resolved = resolveAllowedModel({ requestedModel, authenticated, env });
  const baseUrl = (env.NVIDIA_API_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");

  const guestMaxChars = toPositiveInt(env.GUEST_STREAM_MAX_CHARS, 1200);
  const guestDelayMs = toNonNegativeInt(env.GUEST_STREAM_CHUNK_DELAY_MS, 60);
  const effectiveMaxTokens = authenticated ? maxTokens : Math.min(maxTokens, 512);

  const upstreamRes = await fetchWithRetry(
    `${baseUrl}/chat/completions`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.NVIDIA_API_KEY}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify({
        model: resolved.model,
        messages,
        temperature,
        max_tokens: effectiveMaxTokens,
        stream: true,
      }),
      signal,
    },
    { maxRetries: authenticated ? 4 : 2 }
  );

  if (!upstreamRes.ok || !upstreamRes.body) {
    const detail = await safeReadText(upstreamRes);
    throw new UpstreamError(
      `NVIDIA API error (${upstreamRes.status}): ${detail.slice(0, 300)}`,
      upstreamRes.status === 429 ? 429 : 502
    );
  }

  const sseStream = createControlledSseStream({
    upstreamBody: upstreamRes.body,
    authenticated,
    model: resolved.model,
    enforcedGuestLock: resolved.enforcedGuestLock,
    guestMaxChars,
    guestDelayMs,
  });

  return {
    model: resolved.model,
    enforcedGuestLock: resolved.enforcedGuestLock,
    stream: sseStream,
  };
}

function createControlledSseStream({
  upstreamBody,
  authenticated,
  model,
  enforcedGuestLock,
  guestMaxChars,
  guestDelayMs,
}) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  return new ReadableStream({
    async start(controller) {
      const reader = upstreamBody.getReader();
      let buffer = "";
      let emittedChars = 0;
      let truncated = false;

      const sendMeta = (payload) => {
        controller.enqueue(encoder.encode(`event: meta\ndata: ${JSON.stringify(payload)}\n\n`));
      };

      sendMeta({
        model,
        authenticated,
        enforcedGuestLock,
        streamRestricted: !authenticated,
        guestMaxChars: authenticated ? null : guestMaxChars,
      });

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue;

            const dataStr = line.slice(5).trim();
            if (dataStr === "[DONE]") {
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
              return;
            }

            let parsed;
            try {
              parsed = JSON.parse(dataStr);
            } catch {
              continue;
            }

            const delta = parsed?.choices?.[0]?.delta?.content;
            if (typeof delta !== "string" || delta.length === 0) continue;

            if (!authenticated) {
              const remaining = guestMaxChars - emittedChars;
              if (remaining <= 0) {
                truncated = true;
                break;
              }

              const slice = delta.slice(0, remaining);
              emittedChars += slice.length;

              const limitedChunk = {
                ...parsed,
                choices: [
                  {
                    ...(parsed.choices?.[0] ?? {}),
                    delta: { content: slice },
                  },
                ],
              };
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(limitedChunk)}\n\n`));

              if (guestDelayMs > 0) {
                await sleep(guestDelayMs);
              }

              if (emittedChars >= guestMaxChars) {
                truncated = true;
                break;
              }
            } else {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(parsed)}\n\n`));
            }
          }

          if (truncated) {
            sendMeta({
              truncated: true,
              reason: "guest_stream_limit_reached",
              message: "ゲスト利用のためストリーミング出力を制限しました。続きや長文出力はログイン後に利用できます。",
            });
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            await reader.cancel().catch(() => {});
            controller.close();
            return;
          }
        }

        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      } catch (err) {
        controller.enqueue(
          encoder.encode(
            `event: error\ndata: ${JSON.stringify({ message: err?.message || "Stream interrupted" })}\n\n`
          )
        );
        controller.close();
      } finally {
        reader.releaseLock();
      }
    },
  });
}

function parseRetryAfterMs(headerValue) {
  if (!headerValue) return null;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(15000, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(headerValue);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, Math.min(15000, dateMs - Date.now()));
  }
  return null;
}

function toPositiveInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function toNonNegativeInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

async function safeReadText(response) {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class UpstreamError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}
