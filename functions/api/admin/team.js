import { getAuthenticatedUser } from "../auth.js";

const MANAGER_ROLES = new Set(["owner", "admin", "manager"]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer"
    }
  });
}

export async function onRequestGet({ request, env }) {
  if (!env.DB) {
    return json({ success: false, error: "Service unavailable" }, 503);
  }

  try {
    const user = await getAuthenticatedUser(request, env);

    if (!user) {
      return json({ success: false, error: "Authentication required" }, 401);
    }

    if (!MANAGER_ROLES.has(user.role)) {
      return json({ success: false, error: "Permission denied" }, 403);
    }

    const result = await env.DB.prepare(`
      SELECT id, display_name, email, role
      FROM users
      WHERE status = 'active'
        AND role IN ('owner', 'admin', 'manager', 'staff')
      ORDER BY
        CASE role
          WHEN 'owner' THEN 1
          WHEN 'admin' THEN 2
          WHEN 'manager' THEN 3
          ELSE 4
        END,
        display_name COLLATE NOCASE ASC
      LIMIT 200
    `).all();

    return json({
      success: true,
      items: result.results || []
    });
  } catch {
    return json({
      success: false,
      error: "Team directory unavailable"
    }, 503);
  }
}
