import { getAuthenticatedUser } from "../auth.js";

const ALL_ROLES = new Set(["owner", "admin", "manager", "staff"]);
const MANAGER_ROLES = new Set(["owner", "admin", "manager"]);
const STATUSES = new Set(["open", "in_progress", "waiting_customer", "resolved", "closed"]);
const PRIORITIES = new Set(["low", "normal", "high", "urgent"]);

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

function sameOrigin(request) {
  const origin = request.headers.get("Origin");
  return (!origin || origin === new URL(request.url).origin) &&
    (request.headers.get("Sec-Fetch-Site") || "").toLowerCase() !== "cross-site";
}

async function bodyJSON(request) {
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > 16384 || !request.body) return null;

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 16384) {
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
    const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

async function authorize(request, env) {
  if (!env.DB) return { error: json({ success: false, error: "Service unavailable" }, 503) };

  const user = await getAuthenticatedUser(request, env);
  if (!user) return { error: json({ success: false, error: "Authentication required" }, 401) };

  if (!ALL_ROLES.has(user.role)) {
    return { error: json({ success: false, error: "Permission denied" }, 403) };
  }

  return { user };
}

function canManage(user) {
  return MANAGER_ROLES.has(user.role);
}

async function accessibleTicket(DB, ticketId, user) {
  const ticket = await DB.prepare(`
    SELECT t.id, t.customer_id, t.project_id, t.subject, t.category,
           t.priority, t.status, t.assigned_user_id, t.created_at,
           t.updated_at, t.resolved_at,
           c.contact_name, c.company_name, c.email,
           p.name AS project_name,
           u.display_name AS assigned_user_name
    FROM support_tickets t
    JOIN customers c ON c.id = t.customer_id
    LEFT JOIN projects p ON p.id = t.project_id
    LEFT JOIN users u ON u.id = t.assigned_user_id
    WHERE t.id = ?
      AND (? = 1 OR t.assigned_user_id = ?)
    LIMIT 1
  `).bind(ticketId, canManage(user) ? 1 : 0, user.id).first();

  return ticket || null;
}

export async function onRequestGet({ request, env }) {
  try {
    const auth = await authorize(request, env);
    if (auth.error) return auth.error;

    const url = new URL(request.url);
    const ticketId = (url.searchParams.get("id") || "").trim();

    if (ticketId) {
      if (ticketId.length > 128) {
        return json({ success: false, error: "Invalid ticket id" }, 400);
      }

      const ticket = await accessibleTicket(env.DB, ticketId, auth.user);
      if (!ticket) return json({ success: false, error: "Ticket not found" }, 404);

      const messages = await env.DB.prepare(`
        SELECT m.id, m.sender_user_id, m.message, m.is_internal, m.created_at,
               u.display_name AS sender_name, u.role AS sender_role
        FROM ticket_messages m
        LEFT JOIN users u ON u.id = m.sender_user_id
        WHERE m.ticket_id = ?
        ORDER BY m.created_at ASC, m.id ASC
      `).bind(ticketId).all();

      return json({
        success: true,
        ticket,
        messages: messages.results || []
      });
    }

    const page = Number(url.searchParams.get("page") || 1);
    const limit = Number(url.searchParams.get("limit") || 25);
    const status = url.searchParams.get("status") || "";
    const priority = url.searchParams.get("priority") || "";
    const q = (url.searchParams.get("q") || "").trim().slice(0, 120);

    if (!Number.isInteger(page) || page < 1 || page > 100000 ||
        !Number.isInteger(limit) || limit < 1 || limit > 100) {
      return json({ success: false, error: "Invalid pagination" }, 400);
    }
    if (status && !STATUSES.has(status)) {
      return json({ success: false, error: "Invalid status" }, 400);
    }
    if (priority && !PRIORITIES.has(priority)) {
      return json({ success: false, error: "Invalid priority" }, 400);
    }

    const conditions = [];
    const args = [];

    if (status) {
      conditions.push("t.status = ?");
      args.push(status);
    }
    if (priority) {
      conditions.push("t.priority = ?");
      args.push(priority);
    }
    if (q) {
      conditions.push("(t.subject LIKE ? OR c.contact_name LIKE ? OR c.company_name LIKE ? OR c.email LIKE ? OR t.id LIKE ?)");
      const pattern = `%${q}%`;
      args.push(pattern, pattern, pattern, pattern, pattern);
    }
    if (auth.user.role === "staff") {
      conditions.push("t.assigned_user_id = ?");
      args.push(auth.user.id);
    }

    const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";

    const total = await env.DB.prepare(`
      SELECT COUNT(*) AS total
      FROM support_tickets t
      JOIN customers c ON c.id = t.customer_id
      ${where}
    `).bind(...args).first();

    const offset = (page - 1) * limit;
    const result = await env.DB.prepare(`
      SELECT t.id, t.subject, t.category, t.priority, t.status,
             t.customer_id, t.project_id, t.assigned_user_id,
             t.created_at, t.updated_at, t.resolved_at,
             c.contact_name, c.company_name, c.email,
             p.name AS project_name,
             u.display_name AS assigned_user_name,
             (SELECT COUNT(*) FROM ticket_messages m
               WHERE m.ticket_id = t.id) AS message_count,
             (SELECT MAX(m.created_at) FROM ticket_messages m
               WHERE m.ticket_id = t.id) AS last_message_at
      FROM support_tickets t
      JOIN customers c ON c.id = t.customer_id
      LEFT JOIN projects p ON p.id = t.project_id
      LEFT JOIN users u ON u.id = t.assigned_user_id
      ${where}
      ORDER BY
        CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1
          WHEN 'normal' THEN 2 ELSE 3 END,
        t.updated_at DESC
      LIMIT ? OFFSET ?
    `).bind(...args, limit, offset).all();

    const count = total?.total || 0;
    return json({
      success: true,
      items: result.results || [],
      pagination: {
        page, limit, total: count,
        total_pages: Math.ceil(count / limit)
      }
    });
  } catch {
    return json({ success: false, error: "Support request failed" }, 503);
  }
}

export async function onRequestPatch({ request, env }) {
  if (!sameOrigin(request)) {
    return json({ success: false, error: "Request rejected" }, 403);
  }
  if (!(request.headers.get("Content-Type") || "").toLowerCase().startsWith("application/json")) {
    return json({ success: false, error: "JSON required" }, 415);
  }

  try {
    const auth = await authorize(request, env);
    if (auth.error) return auth.error;

    const data = await bodyJSON(request);
    if (!data) return json({ success: false, error: "Invalid request body" }, 400);

    const ticketId = (new URL(request.url).searchParams.get("id") || "").trim();
    if (!ticketId || ticketId.length > 128) {
      return json({ success: false, error: "Valid ticket id required" }, 400);
    }

    const hasStatus = Object.prototype.hasOwnProperty.call(data, "status");
    const hasPriority = Object.prototype.hasOwnProperty.call(data, "priority");
    const hasAssignment = Object.prototype.hasOwnProperty.call(data, "assigned_user_id");

    if (!hasStatus && !hasPriority && !hasAssignment) {
      return json({ success: false, error: "No changes supplied" }, 400);
    }
    if (hasStatus && !STATUSES.has(data.status)) {
      return json({ success: false, error: "Invalid status" }, 400);
    }
    if (hasPriority && !PRIORITIES.has(data.priority)) {
      return json({ success: false, error: "Invalid priority" }, 400);
    }
    if (hasAssignment && !canManage(auth.user)) {
      return json({ success: false, error: "Only managers can assign tickets" }, 403);
    }
    if (hasAssignment && data.assigned_user_id !== null &&
        (typeof data.assigned_user_id !== "string" ||
         !data.assigned_user_id.trim() || data.assigned_user_id.length > 128)) {
      return json({ success: false, error: "Invalid assignee" }, 400);
    }

    const ticket = await accessibleTicket(env.DB, ticketId, auth.user);
    if (!ticket) return json({ success: false, error: "Ticket not found" }, 404);

    const statements = [];
    const now = new Date().toISOString();
    const changes = {};

    if (hasStatus && data.status !== ticket.status) {
      statements.push(env.DB.prepare(`
        UPDATE support_tickets
        SET status = ?, resolved_at = ?, updated_at = ?
        WHERE id = ?
      `).bind(
        data.status,
        data.status === "resolved" ? now : null,
        now,
        ticketId
      ));
      changes.status = { from: ticket.status, to: data.status };
    }

    if (hasPriority && data.priority !== ticket.priority) {
      statements.push(env.DB.prepare(`
        UPDATE support_tickets SET priority = ?, updated_at = ? WHERE id = ?
      `).bind(data.priority, now, ticketId));
      changes.priority = { from: ticket.priority, to: data.priority };
    }

    if (hasAssignment && data.assigned_user_id !== ticket.assigned_user_id) {
      if (data.assigned_user_id !== null) {
        const assignee = await env.DB.prepare(`
          SELECT id FROM users
          WHERE id = ? AND status = 'active'
            AND role IN ('owner','admin','manager','staff')
          LIMIT 1
        `).bind(data.assigned_user_id).first();

        if (!assignee) {
          return json({ success: false, error: "Assignee not found or inactive" }, 400);
        }
      }

      statements.push(env.DB.prepare(`
        UPDATE support_tickets
        SET assigned_user_id = ?, updated_at = ?
        WHERE id = ?
      `).bind(data.assigned_user_id, now, ticketId));

      changes.assignment = {
        from: ticket.assigned_user_id,
        to: data.assigned_user_id
      };
    }

    if (statements.length) {
      statements.push(env.DB.prepare(`
        INSERT INTO audit_logs
          (id, actor_user_id, action, entity_type, entity_id, metadata_json)
        VALUES (?, ?, 'update', 'support_ticket', ?, ?)
      `).bind(
        crypto.randomUUID(), auth.user.id, ticketId,
        JSON.stringify(changes)
      ));
      await env.DB.batch(statements);
    }

    const updated = await accessibleTicket(env.DB, ticketId, auth.user);
    return json({ success: true, ticket: updated });
  } catch {
    return json({ success: false, error: "Ticket update failed" }, 503);
  }
}

export async function onRequestPost({ request, env }) {
  if (!sameOrigin(request)) {
    return json({ success: false, error: "Request rejected" }, 403);
  }
  if (!(request.headers.get("Content-Type") || "").toLowerCase().startsWith("application/json")) {
    return json({ success: false, error: "JSON required" }, 415);
  }

  try {
    const auth = await authorize(request, env);
    if (auth.error) return auth.error;

    const ticketId = (new URL(request.url).searchParams.get("id") || "").trim();
    if (!ticketId || ticketId.length > 128) {
      return json({ success: false, error: "Valid ticket id required" }, 400);
    }

    const data = await bodyJSON(request);
    if (!data) return json({ success: false, error: "Invalid request body" }, 400);

    const message = typeof data.message === "string" ? data.message.trim() : "";
    const isInternal = data.is_internal === true;

    if (message.length < 1 || message.length > 10000) {
      return json({ success: false, error: "Message must be 1–10000 characters" }, 400);
    }

    const ticket = await accessibleTicket(env.DB, ticketId, auth.user);
    if (!ticket) return json({ success: false, error: "Ticket not found" }, 404);
    if (ticket.status === "closed") {
      return json({ success: false, error: "Closed tickets cannot receive messages" }, 409);
    }

    const now = new Date().toISOString();
    const messageId = crypto.randomUUID();
    const statements = [
      env.DB.prepare(`
        INSERT INTO ticket_messages
          (id, ticket_id, sender_user_id, message, is_internal, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).bind(messageId, ticketId, auth.user.id, message, isInternal ? 1 : 0, now)
    ];

    if (!isInternal) {
      statements.push(env.DB.prepare(`
        UPDATE support_tickets
        SET status = CASE WHEN status = 'resolved' THEN 'in_progress' ELSE status END,
            resolved_at = CASE WHEN status = 'resolved' THEN NULL ELSE resolved_at END,
            updated_at = ?
        WHERE id = ?
      `).bind(now, ticketId));

      statements.push(env.DB.prepare(`
        INSERT INTO notifications
          (id, user_id, type, title, body, entity_type, entity_id, created_at)
        SELECT ?, c.user_id, 'ticket_reply', 'New support reply', ?, 'support_ticket', ?, ?
        FROM customers c
        WHERE c.id = ? AND c.user_id IS NOT NULL
      `).bind(
        crypto.randomUUID(),
        `There is a new reply on your support ticket: ${ticket.subject}`,
        ticketId, now, ticket.customer_id
      ));
    } else {
      statements.push(env.DB.prepare(`
        UPDATE support_tickets SET updated_at = ? WHERE id = ?
      `).bind(now, ticketId));
    }

    statements.push(env.DB.prepare(`
      INSERT INTO audit_logs
        (id, actor_user_id, action, entity_type, entity_id, metadata_json)
      VALUES (?, ?, ?, 'support_ticket', ?, ?)
    `).bind(
      crypto.randomUUID(),
      auth.user.id,
      isInternal ? "internal_note_added" : "public_reply_added",
      ticketId,
      JSON.stringify({ message_id: messageId })
    ));

    await env.DB.batch(statements);

    return json({
      success: true,
      message: {
        id: messageId,
        ticket_id: ticketId,
        sender_user_id: auth.user.id,
        message,
        is_internal: isInternal ? 1 : 0,
        created_at: now
      }
    }, 201);
  } catch {
    return json({ success: false, error: "Ticket message could not be saved" }, 503);
  }
}
