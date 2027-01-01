import { getAuthenticatedUser } from "./auth.js";

const CATEGORIES = new Set([
  "general", "project", "billing", "technical", "other"
]);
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

async function readJSON(request) {
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > 16384 || !request.body) return null;

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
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
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const data = JSON.parse(text);
    return data && typeof data === "object" && !Array.isArray(data)
      ? data : null;
  } catch {
    return null;
  }
}

async function customerContext(request, env) {
  if (!env.DB) {
    return { error: json({ success: false, error: "Service unavailable" }, 503) };
  }

  const user = await getAuthenticatedUser(request, env);
  if (!user) {
    return { error: json({ success: false, error: "Authentication required" }, 401) };
  }

  if (user.role !== "customer") {
    return { error: json({ success: false, error: "Customer access required" }, 403) };
  }

  const customer = await env.DB.prepare(`
    SELECT id, company_name, contact_name, email, status
    FROM customers
    WHERE user_id = ?
    LIMIT 1
  `).bind(user.id).first();

  if (!customer || customer.status !== "active") {
    return { error: json({ success: false, error: "Customer account unavailable" }, 403) };
  }

  return { user, customer };
}

export async function onRequestGet({ request, env }) {
  try {
    const context = await customerContext(request, env);
    if (context.error) return context.error;

    const customerId = context.customer.id;

    const [projects, tasks, invoiceItems, tickets, invoices, notifications, messages] =
      await Promise.all([
        env.DB.prepare(`
          SELECT id, name, description, status, start_date, due_date,
                 completed_at, created_at, updated_at
          FROM projects
          WHERE customer_id = ?
          ORDER BY created_at DESC
          LIMIT 100
        `).bind(customerId).all(),

        env.DB.prepare(`
          SELECT t.id, t.project_id, t.title, t.description,
                 t.status, t.priority, t.due_at, t.completed_at,
                 t.created_at, t.updated_at
          FROM project_tasks t
          JOIN projects p ON p.id = t.project_id
          WHERE p.customer_id = ?
          ORDER BY t.created_at ASC
          LIMIT 500
        `).bind(customerId).all(),

        env.DB.prepare(`
          SELECT i.id AS invoice_id, i.invoice_number,
                 ii.id, ii.description, ii.quantity,
                 ii.unit_amount_minor, ii.line_total_minor
          FROM invoice_items ii
          JOIN invoices i ON i.id = ii.invoice_id
          WHERE i.customer_id = ? AND i.status != 'draft'
          ORDER BY i.created_at DESC, ii.rowid ASC
          LIMIT 1000
        `).bind(customerId).all(),

        env.DB.prepare(`
          SELECT id, project_id, subject, category, priority, status,
                 created_at, updated_at, resolved_at
          FROM support_tickets
          WHERE customer_id = ?
          ORDER BY updated_at DESC
          LIMIT 100
        `).bind(customerId).all(),

        env.DB.prepare(`
          SELECT id, project_id, invoice_number, currency,
                 subtotal_minor, tax_minor, total_minor, status,
                 issued_at, due_at, created_at
          FROM invoices
          WHERE customer_id = ? AND status != 'draft'
          ORDER BY created_at DESC
          LIMIT 100
        `).bind(customerId).all(),

        env.DB.prepare(`
          SELECT id, type, title, body, entity_type, entity_id,
                 read_at, created_at
          FROM notifications
          WHERE user_id = ?
          ORDER BY created_at DESC
          LIMIT 50
        `).bind(context.user.id).all(),

        env.DB.prepare(`
          SELECT m.id, m.ticket_id, m.sender_user_id, m.message, m.created_at
          FROM ticket_messages m
          JOIN support_tickets t ON t.id = m.ticket_id
          WHERE t.customer_id = ? AND m.is_internal = 0
          ORDER BY m.created_at ASC
          LIMIT 500
        `).bind(customerId).all()
      ]);

    return json({
      success: true,
      customer: context.customer,
      projects: projects.results || [],
      tasks: tasks.results || [],
      tickets: tickets.results || [],
      invoices: invoices.results || [],
      invoice_items: invoiceItems.results || [],
      notifications: notifications.results || [],
      messages: messages.results || []
    });
  } catch {
    return json({ success: false, error: "Portal data could not be loaded" }, 503);
  }
}

export async function onRequestPost({ request, env }) {
  if (!sameOrigin(request)) {
    return json({ success: false, error: "Request rejected" }, 403);
  }

  if (!(request.headers.get("Content-Type") || "")
      .toLowerCase().startsWith("application/json")) {
    return json({ success: false, error: "JSON required" }, 415);
  }

  try {
    const context = await customerContext(request, env);
    if (context.error) return context.error;

    const data = await readJSON(request);
    if (!data) {
      return json({ success: false, error: "Invalid request body" }, 400);
    }

    const customerId = context.customer.id;
    const userId = context.user.id;
    const now = new Date().toISOString();

    if (data.action === "create_ticket") {
      if (typeof data.subject !== "string" ||
          data.subject.trim().length < 4 ||
          data.subject.trim().length > 180) {
        return json({ success: false, error: "Subject must be 4–180 characters" }, 400);
      }

      if (typeof data.message !== "string" ||
          data.message.trim().length < 10 ||
          data.message.trim().length > 10000) {
        return json({ success: false, error: "Message must be 10–10000 characters" }, 400);
      }

      const category = data.category || "general";
      const priority = data.priority || "normal";

      if (!CATEGORIES.has(category) || !PRIORITIES.has(priority)) {
        return json({ success: false, error: "Invalid ticket category or priority" }, 400);
      }

      let projectId = null;
      if (data.project_id !== undefined && data.project_id !== null &&
          data.project_id !== "") {
        if (typeof data.project_id !== "string" || data.project_id.length > 128) {
          return json({ success: false, error: "Invalid project" }, 400);
        }

        const project = await env.DB.prepare(`
          SELECT id FROM projects
          WHERE id = ? AND customer_id = ?
          LIMIT 1
        `).bind(data.project_id, customerId).first();

        if (!project) {
          return json({ success: false, error: "Project not found" }, 404);
        }
        projectId = project.id;
      }

      const ticketId = crypto.randomUUID();
      const messageId = crypto.randomUUID();
      const auditId = crypto.randomUUID();

      await env.DB.batch([
        env.DB.prepare(`
          INSERT INTO support_tickets
            (id, customer_id, project_id, subject, category, priority, status)
          VALUES (?, ?, ?, ?, ?, ?, 'open')
        `).bind(
          ticketId, customerId, projectId,
          data.subject.trim(), category, priority
        ),

        env.DB.prepare(`
          INSERT INTO ticket_messages
            (id, ticket_id, sender_user_id, message, is_internal)
          VALUES (?, ?, ?, ?, 0)
        `).bind(messageId, ticketId, userId, data.message.trim()),

        env.DB.prepare(`
          INSERT INTO audit_logs
            (id, actor_user_id, action, entity_type, entity_id, metadata_json)
          VALUES (?, ?, 'create', 'support_ticket', ?, ?)
        `).bind(auditId, userId, ticketId, JSON.stringify({ category, priority }))
      ]);

      return json({
        success: true,
        ticket: {
          id: ticketId,
          subject: data.subject.trim(),
          category,
          priority,
          status: "open"
        }
      }, 201);
    }

    if (data.action === "reply_ticket") {
      if (typeof data.ticket_id !== "string" ||
          data.ticket_id.length < 1 || data.ticket_id.length > 128) {
        return json({ success: false, error: "Invalid ticket" }, 400);
      }

      if (typeof data.message !== "string" ||
          data.message.trim().length < 2 ||
          data.message.trim().length > 10000) {
        return json({ success: false, error: "Message must be 2–10000 characters" }, 400);
      }

      const ticket = await env.DB.prepare(`
        SELECT id, status
        FROM support_tickets
        WHERE id = ? AND customer_id = ?
        LIMIT 1
      `).bind(data.ticket_id, customerId).first();

      if (!ticket) {
        return json({ success: false, error: "Ticket not found" }, 404);
      }

      if (ticket.status === "closed") {
        return json({ success: false, error: "Closed tickets cannot receive replies" }, 409);
      }

      const messageId = crypto.randomUUID();
      const auditId = crypto.randomUUID();
      const nextStatus = ticket.status === "resolved" ? "in_progress" : ticket.status;

      await env.DB.batch([
        env.DB.prepare(`
          INSERT INTO ticket_messages
            (id, ticket_id, sender_user_id, message, is_internal)
          VALUES (?, ?, ?, ?, 0)
        `).bind(messageId, ticket.id, userId, data.message.trim()),

        env.DB.prepare(`
          UPDATE support_tickets
          SET status = ?, resolved_at = NULL, updated_at = ?
          WHERE id = ? AND customer_id = ?
        `).bind(nextStatus, now, ticket.id, customerId),

        env.DB.prepare(`
          INSERT INTO audit_logs
            (id, actor_user_id, action, entity_type, entity_id, metadata_json)
          VALUES (?, ?, 'reply', 'support_ticket', ?, '{}')
        `).bind(auditId, userId, ticket.id)
      ]);

      return json({
        success: true,
        message: { id: messageId, ticket_id: ticket.id },
        status: nextStatus
      }, 201);
    }

    if (data.action === "mark_notification_read") {
      if (typeof data.notification_id !== "string" ||
          data.notification_id.length < 1 || data.notification_id.length > 128) {
        return json({ success: false, error: "Invalid notification" }, 400);
      }

      const result = await env.DB.prepare(`
        UPDATE notifications
        SET read_at = ?
        WHERE id = ? AND user_id = ? AND read_at IS NULL
      `).bind(now, data.notification_id, userId).run();

      return json({
        success: true,
        updated: Number(result?.meta?.changes || 0) > 0
      });
    }

    return json({ success: false, error: "Unsupported portal action" }, 400);
  } catch {
    return json({ success: false, error: "Portal request could not be completed" }, 503);
  }
}
