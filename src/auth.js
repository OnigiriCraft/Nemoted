const SESSION_COOKIE_NAME = "nemoted_session";
const STATE_COOKIE_NAME = "nemoted_oauth_state";
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7; // 7日
const STATE_MAX_AGE_SECONDS = 60 * 10; // 10分

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * OAuth プロバイダ定義
 * microsoft は将来アップデートで env.OAUTH_MICROSOFT_ENABLED === "true" にして有効化
 */
export function getProviders(env) {
  const origin = getPublicOrigin(env);
  return {
    github: {
      id: "github",
      enabled: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
      clientId: env.GITHUB_CLIENT_ID,
      clientSecret: env.GITHUB_CLIENT_SECRET,
      authorizeUrl: "https://github.com/login/oauth/authorize",
      tokenUrl: "https://github.com/login/oauth/access_token",
      scopes: ["read:user", "user:email"],
      redirectUri: `${origin}/api/auth/github/callback`,
    },
    bitbucket: {
      id: "bitbucket",
      enabled: Boolean(env.BITBUCKET_CLIENT_ID && env.BITBUCKET_CLIENT_SECRET),
      clientId: env.BITBUCKET_CLIENT_ID,
      clientSecret: env.BITBUCKET_CLIENT_SECRET,
      authorizeUrl: "https://bitbucket.org/site/oauth2/authorize",
      tokenUrl: "https://bitbucket.org/site/oauth2/access_token",
      scopes: ["account"],
      redirectUri: `${origin}/api/auth/bitbucket/callback`,
    },
    gitlab: {
      id: "gitlab",
      enabled: Boolean(env.GITLAB_CLIENT_ID && env.GITLAB_CLIENT_SECRET),
      clientId: env.GITLAB_CLIENT_ID,
      clientSecret: env.GITLAB_CLIENT_SECRET,
      authorizeUrl: `${env.GITLAB_BASE_URL || "https://gitlab.com"}/oauth/authorize`,
      tokenUrl: `${env.GITLAB_BASE_URL || "https://gitlab.com"}/oauth/token`,
      scopes: ["read_user"],
      redirectUri: `${origin}/api/auth/gitlab/callback`,
    },
    microsoft: {
      id: "microsoft",
      enabled:
        String(env.OAUTH_MICROSOFT_ENABLED || "false").toLowerCase() === "true" &&
        Boolean(env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET),
      clientId: env.MICROSOFT_CLIENT_ID,
      clientSecret: env.MICROSOFT_CLIENT_SECRET,
      tenant: env.MICROSOFT_TENANT || "common",
      authorizeUrl: `https://login.microsoftonline.com/${env.MICROSOFT_TENANT || "common"}/oauth2/v2.0/authorize`,
      tokenUrl: `https://login.microsoftonline.com/${env.MICROSOFT_TENANT || "common"}/oauth2/v2.0/token`,
      scopes: ["openid", "profile", "email", "User.Read"],
      redirectUri: `${origin}/api/auth/microsoft/callback`,
    },
  };
}

export function getPublicOrigin(env) {
  if (env.PUBLIC_ORIGIN) return env.PUBLIC_ORIGIN.replace(/\/+$/, "");
  const allowed = String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return (allowed[0] || "https://nemoted.example.com").replace(/\/+$/, "");
}

export function isOriginAllowed(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  const allowed = String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return allowed.includes(origin);
}

/**
 * 認証開始 URL と state Cookie を生成
 */
export async function createAuthAuthorization(providerId, env, returnTo = "/") {
  const providers = getProviders(env);
  const provider = providers[providerId];
  if (!provider || !provider.enabled) {
    throw new AuthError(`Unsupported or disabled provider: ${providerId}`, 400);
  }

  const nonce = randomBase64Url(24);
  const safeReturnTo = sanitizeReturnTo(returnTo);
  const payload = {
    provider: providerId,
    nonce,
    returnTo: safeReturnTo,
    exp: Math.floor(Date.now() / 1000) + STATE_MAX_AGE_SECONDS,
  };
  const signedState = await signPayload(payload, env.SESSION_SECRET);

  const params = new URLSearchParams({
    client_id: provider.clientId,
    redirect_uri: provider.redirectUri,
    response_type: "code",
    scope: provider.scopes.join(" "),
    state: signedState,
  });

  if (providerId === "bitbucket") {
    // Bitbucket は response_type=code と client_id のみで問題なし
  }

  const cookie = buildCookie(STATE_COOKIE_NAME, signedState, {
    maxAge: STATE_MAX_AGE_SECONDS,
    path: "/api/auth",
  });

  return {
    url: `${provider.authorizeUrl}?${params.toString()}`,
    setCookie: cookie,
  };
}

/**
 * OAuth コールバック検証・トークン交換・プロフィール取得
 */
export async function handleAuthCallback(providerId, url, request, env) {
  const providers = getProviders(env);
  const provider = providers[providerId];
  if (!provider || !provider.enabled) {
    throw new AuthError(`Unsupported or disabled provider: ${providerId}`, 400);
  }

  const code = url.searchParams.get("code");
  const stateParam = url.searchParams.get("state");
  if (!code || !stateParam) {
    throw new AuthError("Missing code or state parameter", 400);
  }

  const cookies = parseCookies(request.headers.get("Cookie") || "");
  const stateCookie = cookies[STATE_COOKIE_NAME];
  if (!stateCookie || stateCookie !== stateParam) {
    throw new AuthError("OAuth state mismatch", 403);
  }

  const statePayload = await verifyPayload(stateParam, env.SESSION_SECRET);
  if (
    !statePayload ||
    statePayload.provider !== providerId ||
    statePayload.exp < Math.floor(Date.now() / 1000)
  ) {
    throw new AuthError("Invalid or expired OAuth state", 403);
  }

  const accessToken = await exchangeCodeForToken(provider, code);
  const profile = await fetchProviderProfile(provider, accessToken, env);

  const sessionPayload = {
    sub: `${providerId}:${profile.providerUserId}`,
    provider: providerId,
    providerUserId: String(profile.providerUserId),
    login: profile.login || null,
    displayName: profile.displayName || profile.login || "User",
    email: profile.email || null,
    avatarUrl: profile.avatarUrl || null,
    exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SECONDS,
  };

  const sessionCookie = buildCookie(
    SESSION_COOKIE_NAME,
    await signPayload(sessionPayload, env.SESSION_SECRET),
    {
      maxAge: SESSION_MAX_AGE_SECONDS,
      path: "/",
    }
  );
  const clearStateCookie = buildCookie(STATE_COOKIE_NAME, "", {
    maxAge: 0,
    path: "/api/auth",
  });

  return {
    profile,
    sessionPayload,
    returnTo: sanitizeReturnTo(statePayload.returnTo),
    setCookies: [sessionCookie, clearStateCookie],
  };
}

/**
 * リクエストからセッションを検証（未認証時は guest 扱い）
 */
export async function getSessionContext(request, env) {
  const cookies = parseCookies(request.headers.get("Cookie") || "");
  const token = cookies[SESSION_COOKIE_NAME];
  if (!token) {
    return guestContext();
  }

  const payload = await verifyPayload(token, env.SESSION_SECRET);
  if (!payload || payload.exp < Math.floor(Date.now() / 1000)) {
    return guestContext();
  }

  return {
    authenticated: true,
    role: "user",
    session: payload,
  };
}

export function buildLogoutCookies() {
  return [
    buildCookie(SESSION_COOKIE_NAME, "", { maxAge: 0, path: "/" }),
    buildCookie(STATE_COOKIE_NAME, "", { maxAge: 0, path: "/api/auth" }),
  ];
}

function guestContext() {
  return {
    authenticated: false,
    role: "guest",
    session: null,
  };
}

async function exchangeCodeForToken(provider, code) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: provider.redirectUri,
    client_id: provider.clientId,
    client_secret: provider.clientSecret,
  });

  const headers = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };

  if (provider.id === "bitbucket") {
    const basic = btoa(`${provider.clientId}:${provider.clientSecret}`);
    headers.Authorization = `Basic ${basic}`;
    body.delete("client_id");
    body.delete("client_secret");
  }

  const res = await fetch(provider.tokenUrl, {
    method: "POST",
    headers,
    body: body.toString(),
  });

  if (!res.ok) {
    throw new AuthError(`Token exchange failed (${provider.id}): ${res.status}`, 502);
  }

  const data = await res.json();
  if (!data.access_token) {
    throw new AuthError(`No access_token returned by ${provider.id}`, 502);
  }
  return data.access_token;
}

async function fetchProviderProfile(provider, accessToken, env) {
  const authHeaders = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "User-Agent": "Nemoted-Worker",
  };

  switch (provider.id) {
    case "github": {
      const res = await fetch("https://api.github.com/user", { headers: authHeaders });
      if (!res.ok) throw new AuthError("Failed to fetch GitHub user", 502);
      const u = await res.json();
      return {
        providerUserId: String(u.id),
        login: u.login,
        displayName: u.name || u.login,
        email: u.email || null,
        avatarUrl: u.avatar_url || null,
      };
    }

    case "bitbucket": {
      const res = await fetch("https://api.bitbucket.org/2.0/user", { headers: authHeaders });
      if (!res.ok) throw new AuthError("Failed to fetch Bitbucket user", 502);
      const u = await res.json();
      return {
        providerUserId: String(u.uuid || u.account_id),
        login: u.username || u.nickname,
        displayName: u.display_name || u.nickname || "Bitbucket User",
        email: null,
        avatarUrl: u.links?.avatar?.href || null,
      };
    }

    case "gitlab": {
      const base = env.GITLAB_BASE_URL || "https://gitlab.com";
      const res = await fetch(`${base}/api/v4/user`, { headers: authHeaders });
      if (!res.ok) throw new AuthError("Failed to fetch GitLab user", 502);
      const u = await res.json();
      return {
        providerUserId: String(u.id),
        login: u.username,
        displayName: u.name || u.username,
        email: u.email || null,
        avatarUrl: u.avatar_url || null,
      };
    }

    case "microsoft": {
      // 将来アップデートで OAUTH_MICROSOFT_ENABLED=true 時に有効化
      const res = await fetch("https://graph.microsoft.com/v1.0/me", { headers: authHeaders });
      if (!res.ok) throw new AuthError("Failed to fetch Microsoft user", 502);
      const u = await res.json();
      return {
        providerUserId: String(u.id),
        login: u.userPrincipalName || u.mail || u.id,
        displayName: u.displayName || "Microsoft User",
        email: u.mail || u.userPrincipalName || null,
        avatarUrl: null,
      };
    }

    default:
      throw new AuthError(`Unsupported provider: ${provider.id}`, 400);
  }
}

async function signPayload(payload, secret) {
  if (!secret) throw new AuthError("SESSION_SECRET is not configured", 500);
  const encoded = base64UrlEncode(textEncoder.encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, textEncoder.encode(encoded));
  return `${encoded}.${base64UrlEncode(new Uint8Array(sig))}`;
}

async function verifyPayload(token, secret) {
  if (!secret || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sigB64] = parts;

  const key = await importHmacKey(secret);
  const sigBytes = base64UrlDecode(sigB64);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes,
    textEncoder.encode(encoded)
  );
  if (!valid) return null;

  try {
    return JSON.parse(textDecoder.decode(base64UrlDecode(encoded)));
  } catch {
    return null;
  }
}

async function importHmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

function randomBase64Url(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

function base64UrlEncode(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(str) {
  const normalized = str.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function parseCookies(header) {
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function buildCookie(name, value, { maxAge, path = "/" }) {
  const attrs = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${path}`,
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
  ];
  return attrs.join("; ");
}

function sanitizeReturnTo(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) {
    return "/";
  }
  return value;
}

export class AuthError extends Error {
  constructor(message, status = 401) {
    super(message);
    this.status = status;
  }
}
