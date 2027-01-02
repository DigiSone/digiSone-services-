const MAX_BODY_BYTES = 16 * 1024;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "Strict-Transport-Security": "max-age=31536000"
    }
  });

const error = (message, status) =>
  json({ success: false, error: message }, status);

async function readLimitedBody(request) {
  const declaredLength = request.headers.get("content-length");

  if (declaredLength !== null) {
    if (!/^\d+$/.test(declaredLength)) {
      return { error: 400 };
    }
    if (Number(declaredLength) > MAX_BODY_BYTES) {
      return { error: 413 };
    }
  }

  if (!request.body) return { error: 400 };

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        try { await reader.cancel(); } catch {}
        return { error: 413 };
      }
      chunks.push(value);
    }
  } catch {
    return { error: 400 };
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return {
      text: new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    };
  } catch {
    return { error: 400 };
  }
}

export async function onRequestPost({ request, env }) {
  const contentType = request.headers.get("content-type") || "";
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    return error("Content-Type must be application/json.", 415);
  }

  const origin = request.headers.get("origin");
  if (origin) {
    try {
      if (new URL(origin).origin !== new URL(request.url).origin) {
        return error("Cross-origin request rejected.", 403);
      }
    } catch {
      return error("Invalid request origin.", 403);
    }
  }

  if ((request.headers.get("sec-fetch-site") || "").toLowerCase() === "cross-site") {
    return error("Cross-site request rejected.", 403);
  }

  const body = await readLimitedBody(request);
  if (body.error) {
    return error(
      body.error === 413 ? "Request body is too large." : "Invalid request body.",
      body.error
    );
  }

  let data;
  try {
    data = JSON.parse(body.text);
  } catch {
    return error("Invalid JSON request.", 400);
  }

  if (
    data === null ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    Object.getPrototypeOf(data) !== Object.prototype
  ) {
    return error("Invalid request data.", 400);
  }

  // All submitted fields must have the expected primitive types.
  for (const key of ["name", "email", "service", "message", "website", "referral_code"]) {
    if (data[key] !== undefined && typeof data[key] !== "string") {
      return error("Please check the submitted information.", 400);
    }
  }

  // Honeypot: silently accept without storing automated submissions.
  if ((data.website || "").trim()) {
    return json({ success: true });
  }

  const name = (data.name || "").trim();
  const email = (data.email || "").trim().toLowerCase();
  const service = (data.service || "").trim();
  const message = (data.message || "").trim();
  const submittedReferralCode = (data.referral_code || "").trim();

  if (
    name.length < 2 || name.length > 120 ||
    email.length < 3 || email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    service.length < 2 || service.length > 120 ||
    message.length < 10 || message.length > 10000
  ) {
    return error("Please check the submitted information.", 400);
  }

  if (!env?.DB) {
    return error("Database is not configured yet.", 503);
  }


  // D1-backed atomic fixed-window rate limiter.
  // The raw client IP is never stored; only its SHA-256 fingerprint is used.
  const clientIp = request.headers.get("cf-connecting-ip");

  if (!clientIp) {
    return error("Request protection is temporarily unavailable.", 503);
  }

  try {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode("digisone-contact:" + clientIp)
    );

    const fingerprint = Array.from(new Uint8Array(digest))
      .map(byte => byte.toString(16).padStart(2, "0"))
      .join("");

    const windowStart = Math.floor(Date.now() / 60000) * 60;

    const rateRow = await env.DB.prepare(`
      INSERT INTO api_rate_limits (key_hash, window_start, request_count)
      VALUES (?, ?, 1)
      ON CONFLICT(key_hash, window_start)
      DO UPDATE SET request_count = request_count + 1
      RETURNING request_count
    `).bind(fingerprint, windowStart).first();

    if (!rateRow || typeof rateRow.request_count !== "number") {
      return error("Request protection is temporarily unavailable.", 503);
    }

    if (rateRow.request_count > 5) {
      const response = json({
        success: false,
        error: "Too many enquiries. Please wait before trying again."
      }, 429);

      const headers = new Headers(response.headers);
      headers.set("Retry-After", String(60 - (Math.floor(Date.now() / 1000) % 60)));

      return new Response(response.body, {
        status: 429,
        headers
      });
    }
  } catch {
    // Fail closed if the rate-limit counter cannot be updated.
    return error("Request protection is temporarily unavailable.", 503);
  }

  const id = crypto.randomUUID();

  try {
    const leadInsert = env.DB.prepare(`
      INSERT INTO leads
      (id, name, email, service, message)
      VALUES (?, ?, ?, ?, ?)
    `).bind(id, name, email, service, message);

    // Referral codes are resolved server-side. Never accept an affiliate ID
    // from the browser. Invalid/unknown codes do not block a genuine enquiry.
    let affiliate = null;
    const referralCode = /^[A-Za-z0-9_-]{3,64}$/.test(submittedReferralCode)
      ? submittedReferralCode.toUpperCase()
      : "";

    if (referralCode) {
      affiliate = await env.DB.prepare(`
        SELECT a.id, a.referral_code
        FROM affiliates a
        JOIN users u ON u.id = a.user_id
        WHERE upper(a.referral_code) = ?
          AND a.status = 'active'
          AND u.status = 'active'
          AND u.role = 'affiliate'
        LIMIT 1
      `).bind(referralCode).first();
    }

    if (affiliate) {
      const referralInsert = env.DB.prepare(`
        INSERT INTO affiliate_referrals
          (id, affiliate_id, lead_id, referral_code, source, status)
        VALUES (?, ?, ?, ?, 'website', 'recorded')
      `).bind(
        crypto.randomUUID(),
        affiliate.id,
        id,
        affiliate.referral_code
      );

      // D1 batch executes the lead and referral inserts atomically.
      await env.DB.batch([leadInsert, referralInsert]);
    } else {
      await leadInsert.run();
    }

    return json({
      success: true,
      message: "Your enquiry has been received.",
      reference: id,
      referral_attributed: Boolean(affiliate)
    }, 201);
  } catch {
    return error("Unable to save your enquiry. Please try again.", 500);
  }
}
