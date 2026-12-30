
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

export async function onRequestPost({ request, env }) {
  if (!env.DB) {
    return json({
      success: false,
      error: "Database is not configured yet."
    }, 503);
  }

  let data;
  try {
    data = await request.json();
  } catch {
    return json({ success: false, error: "Invalid request." }, 400);
  }

  // Honeypot: silently reject automated spam.
  if (String(data.website || "").trim()) {
    return json({ success: true });
  }

  const name = String(data.name || "").trim();
  const email = String(data.email || "").trim().toLowerCase();
  const service = String(data.service || "").trim();
  const message = String(data.message || "").trim();

  if (
    name.length < 2 || name.length > 120 ||
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    service.length < 2 || service.length > 120 ||
    message.length < 10 || message.length > 10000
  ) {
    return json({
      success: false,
      error: "Please check the submitted information."
    }, 400);
  }

  const id = crypto.randomUUID();

  try {
    await env.DB.prepare(`
      INSERT INTO leads
      (id, name, email, service, message)
      VALUES (?, ?, ?, ?, ?)
    `).bind(id, name, email, service, message).run();

    return json({
      success: true,
      message: "Your enquiry has been received.",
      reference: id
    }, 201);

  } catch {
    return json({
      success: false,
      error: "Unable to save your enquiry. Please try again."
    }, 500);
  }
}
