const SESSION_COOKIE = "__Host-digisone_session";
const SESSION_HOURS = 12;
const PBKDF2_ITERATIONS = 120000;
const encoder = new TextEncoder();

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...extraHeaders
    }
  });
}

function cookieOptions(maxAge) {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

function getCookie(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) {
      return part.slice(index + 1).trim();
    }
  }
  return null;
}

function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
}

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return base64url(new Uint8Array(digest));
}

async function passwordHash(password) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    salt,
    iterations: PBKDF2_ITERATIONS,
    hash: "SHA-256"
  }, key, 256);
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${base64url(salt)}$${base64url(new Uint8Array(bits))}`;
}

async function verifyPassword(password, stored) {
  try {
    const [algorithm, rounds, saltText, expected] = stored.split("$");
    if (algorithm !== "pbkdf2-sha256" ||
        Number(rounds) !== PBKDF2_ITERATIONS ||
        !saltText || !expected) return false;

    const decode = (value) => {
      const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
      return Uint8Array.from(atob(normalized), c => c.charCodeAt(0));
    };

    const salt = decode(saltText);
    const expectedBytes = decode(expected);
    const key = await crypto.subtle.importKey(
      "raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]
    );
    const bits = await crypto.subtle.deriveBits({
      name: "PBKDF2",
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256"
    }, key, 256);
    const actual = new Uint8Array(bits);

    if (actual.length !== expectedBytes.length) return false;
    let difference = 0;
    for (let i = 0; i < actual.length; i++) {
      difference |= actual[i] ^ expectedBytes[i];
    }
    return difference === 0;
  } catch {
    return false;
  }
}

async function readBody(request) {
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > 8192) return null;

  const reader = request.body?.getReader();
  if (!reader) return null;

  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 8192) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
}

function sameOrigin(request) {
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) return false;
  if ((request.headers.get("Sec-Fetch-Site") || "").toLowerCase() === "cross-site") {
    return false;
  }
  return true;
}

function validEmail(value) {
  return typeof value === "string" &&
    value.length >= 3 && value.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function validPassword(value) {
  return typeof value === "string" &&
    value.length >= 12 && value.length <= 128;
}

async function rateLimit(request, env, identity) {
  const ip = request.headers.get("CF-Connecting-IP");
  if (!ip) return { error: "unavailable" };

  const keyHash = await sha256(`digisone-auth:${ip}:${identity.toLowerCase()}`);
  const windowStart = Math.floor(Date.now() / 60000) * 60;

  try {
    const result = await env.DB.prepare(`
      INSERT INTO api_rate_limits (key_hash, window_start, request_count)
      VALUES (?, ?, 1)
      ON CONFLICT(key_hash, window_start)
      DO UPDATE SET request_count = request_count + 1
      RETURNING request_count
    `).bind(keyHash, windowStart).first();

    if (!result || typeof result.request_count !== "number") {
      return { error: "unavailable" };
    }
    if (result.request_count > 5) return { error: "limited" };
    return { ok: true };
  } catch {
    return { error: "unavailable" };
  }
}

async function currentUser(request, env) {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token || token.length > 128) return null;

  const tokenHash = await sha256(token);
  return await env.DB.prepare(`
    SELECT u.id, u.email, u.display_name, u.role
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
      AND s.revoked_at IS NULL
      AND s.expires_at > ?
      AND u.status = 'active'
    LIMIT 1
  `).bind(tokenHash, new Date().toISOString()).first();
}

async function createSession(request, env, userId) {
  const token = randomToken();
  const tokenHash = await sha256(token);
  const expiresAt = new Date(Date.now() + SESSION_HOURS * 3600000).toISOString();
  const ip = request.headers.get("CF-Connecting-IP") || "";
  const ipHash = ip ? await sha256(`digisone-session:${ip}`) : null;
  const userAgent = (request.headers.get("User-Agent") || "").slice(0, 300);

  await env.DB.prepare(`
    INSERT INTO sessions (token_hash, user_id, expires_at, ip_hash, user_agent)
    VALUES (?, ?, ?, ?, ?)
  `).bind(tokenHash, userId, expiresAt, ipHash, userAgent).run();

  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}`;
}

export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ success: false, error: "Service unavailable" }, 503);

  try {
    const user = await currentUser(request, env);
    if (!user) {
      return json({ success: false, authenticated: false }, 401, {
        "Set-Cookie": cookieOptions(0)
      });
    }
    return json({ success: true, authenticated: true, user });
  } catch {
    return json({ success: false, error: "Authentication service unavailable" }, 503);
  }
}

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ success: false, error: "Service unavailable" }, 503);
  if (!sameOrigin(request)) return json({ success: false, error: "Request rejected" }, 403);

  const contentType = request.headers.get("Content-Type") || "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return json({ success: false, error: "Content-Type must be application/json" }, 415);
  }

  const data = await readBody(request);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return json({ success: false, error: "Invalid request body" }, 400);
  }

  if (data.action === "logout") {
    try {
      const token = getCookie(request, SESSION_COOKIE);
      if (token) {
        const tokenHash = await sha256(token);
        await env.DB.prepare(`
          UPDATE sessions SET revoked_at = ?
          WHERE token_hash = ? AND revoked_at IS NULL
        `).bind(new Date().toISOString(), tokenHash).run();
      }
      return json({ success: true }, 200, { "Set-Cookie": cookieOptions(0) });
    } catch {
      return json({ success: false, error: "Logout could not be completed" }, 503);
    }
  }

  if (data.action === "bootstrap") {
    const configured = env.ADMIN_BOOTSTRAP_TOKEN;
    const supplied = request.headers.get("X-Admin-Bootstrap-Token") || "";

    if (typeof configured !== "string" || configured.length < 32 ||
        supplied.length < 32 || supplied.length > 512) {
      return json({ success: false, error: "Bootstrap is not configured" }, 503);
    }

    if (typeof data.email !== "string" || !validEmail(data.email) ||
        typeof data.displayName !== "string" ||
        data.displayName.trim().length < 2 || data.displayName.length > 120 ||
        !validPassword(data.password)) {
      return json({ success: false, error: "Invalid account details" }, 400);
    }

    try {
      const suppliedHash = await sha256(supplied);
      const configuredHash = await sha256(configured);
      if (suppliedHash !== configuredHash) {
        return json({ success: false, error: "Bootstrap authorization failed" }, 403);
      }

      const existing = await env.DB.prepare(
        "SELECT id FROM users LIMIT 1"
      ).first();
      if (existing) {
        return json({ success: false, error: "Initial setup has already been completed" }, 409);
      }

      const lock = await env.DB.prepare(`
        INSERT OR IGNORE INTO system_settings (key, value)
        VALUES ('auth.bootstrap.completed', '1')
      `).run();

      if (!lock?.meta || lock.meta.changes !== 1) {
        return json({ success: false, error: "Initial setup has already been claimed" }, 409);
      }

      const userId = crypto.randomUUID();
      const hash = await passwordHash(data.password);

      try {
        await env.DB.prepare(`
          INSERT INTO users (id, email, password_hash, display_name, role, status, email_verified_at)
          VALUES (?, ?, ?, ?, 'owner', 'active', ?)
        `).bind(
          userId, data.email.trim().toLowerCase(), hash,
          data.displayName.trim(), new Date().toISOString()
        ).run();
      } catch {
        await env.DB.prepare(
          "DELETE FROM system_settings WHERE key = 'auth.bootstrap.completed'"
        ).run();
        return json({ success: false, error: "Account setup failed" }, 503);
      }

      const cookie = await createSession(request, env, userId);
      return json({ success: true, message: "Initial owner account created" }, 201, {
        "Set-Cookie": cookie
      });
    } catch {
      return json({ success: false, error: "Initial setup failed" }, 503);
    }
  }

  if (data.action === "login") {
    if (!validEmail(data.email) || typeof data.password !== "string" ||
        data.password.length > 128) {
      return json({ success: false, error: "Invalid email or password" }, 400);
    }

    const limit = await rateLimit(request, env, data.email);
    if (limit.error === "limited") {
      return json({ success: false, error: "Too many attempts. Try again shortly." }, 429, {
        "Retry-After": "60"
      });
    }
    if (limit.error) {
      return json({ success: false, error: "Authentication temporarily unavailable" }, 503);
    }

    try {
      const user = await env.DB.prepare(`
        SELECT id, email, password_hash, display_name, role, status
        FROM users WHERE email = ? COLLATE NOCASE LIMIT 1
      `).bind(data.email.trim()).first();

      if (!user || user.status !== "active" ||
          !(await verifyPassword(data.password, user.password_hash))) {
        return json({ success: false, error: "Invalid email or password" }, 401);
      }

      await env.DB.prepare(
        "UPDATE users SET last_login_at = ? WHERE id = ?"
      ).bind(new Date().toISOString(), user.id).run();

      const cookie = await createSession(request, env, user.id);
      return json({
        success: true,
        user: {
          id: user.id,
          email: user.email,
          display_name: user.display_name,
          role: user.role
        }
      }, 200, { "Set-Cookie": cookie });
    } catch {
      return json({ success: false, error: "Authentication temporarily unavailable" }, 503);
    }
  }

  return json({ success: false, error: "Unsupported action" }, 400);
}

export async function getAuthenticatedUser(request, env) {
  return await currentUser(request, env);
}
