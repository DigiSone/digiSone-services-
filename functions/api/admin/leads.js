import { getAuthenticatedUser } from "../auth.js";

const ALL_ROLES = new Set(["owner", "admin", "manager", "staff"]);
const MANAGER_ROLES = new Set(["owner", "admin", "manager"]);
const LEAD_STATUSES = new Set(["new","contacted","qualified","proposal","won","lost","spam"]);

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
  if (length > 8192 || !request.body) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 8192) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch { return null; }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes));
  } catch { return null; }
}

async function authorize(request, env, managerOnly = false) {
  if (!env.DB) return {error:json({success:false,error:"Service unavailable"},503)};
  const user = await getAuthenticatedUser(request, env);
  if (!user) return {error:json({success:false,error:"Authentication required"},401)};
  const roles = managerOnly ? MANAGER_ROLES : ALL_ROLES;
  if (!roles.has(user.role)) {
    return {error:json({success:false,error:"Permission denied"},403)};
  }
  return {user};
}

export async function onRequestGet({request,env}) {
  try {
    const auth = await authorize(request,env);
    if (auth.error) return auth.error;

    const url = new URL(request.url);
    const page = Number(url.searchParams.get("page") || 1);
    const limit = Number(url.searchParams.get("limit") || 25);
    const status = url.searchParams.get("status");
    const q = (url.searchParams.get("q") || "").trim().slice(0,120);

    if (!Number.isInteger(page) || page < 1 || page > 100000 ||
        !Number.isInteger(limit) || limit < 1 || limit > 100) {
      return json({success:false,error:"Invalid pagination"},400);
    }
    if (status && !LEAD_STATUSES.has(status)) {
      return json({success:false,error:"Invalid status"},400);
    }

    const conditions = [];
    const args = [];
    if (status) {
      conditions.push("l.status = ?");
      args.push(status);
    }
    if (q) {
      conditions.push("(l.name LIKE ? OR l.email LIKE ? OR l.service LIKE ? OR l.message LIKE ?)");
      const pattern = `%${q}%`;
      args.push(pattern,pattern,pattern,pattern);
    }
    if (auth.user.role === "staff") {
      conditions.push("a.assigned_user_id = ?");
      args.push(auth.user.id);
    }

    const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";
    const total = await env.DB.prepare(`
      SELECT COUNT(*) AS total
      FROM leads l LEFT JOIN lead_assignments a ON a.lead_id=l.id
      ${where}
    `).bind(...args).first();

    const offset = (page - 1) * limit;
    const result = await env.DB.prepare(`
      SELECT l.id,l.name,l.email,l.service,l.message,l.status,l.created_at,
             a.assigned_user_id,u.display_name AS assigned_user_name
      FROM leads l
      LEFT JOIN lead_assignments a ON a.lead_id=l.id
      LEFT JOIN users u ON u.id=a.assigned_user_id
      ${where}
      ORDER BY l.created_at DESC
      LIMIT ? OFFSET ?
    `).bind(...args,limit,offset).all();

    const count = total?.total || 0;
    return json({
      success:true,
      items:result.results || [],
      pagination:{page,limit,total:count,total_pages:Math.ceil(count/limit)}
    });
  } catch {
    return json({success:false,error:"CRM request failed"},503);
  }
}

export async function onRequestPatch({request,env}) {
  if (!sameOrigin(request)) return json({success:false,error:"Request rejected"},403);
  if (!(request.headers.get("Content-Type") || "").toLowerCase().startsWith("application/json")) {
    return json({success:false,error:"JSON required"},415);
  }

  try {
    const auth = await authorize(request,env,true);
    if (auth.error) return auth.error;

    const data = await bodyJSON(request);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return json({success:false,error:"Invalid request body"},400);
    }

    const leadId = (new URL(request.url).searchParams.get("id") || "").trim();
    if (!leadId || leadId.length > 128) {
      return json({success:false,error:"Valid lead id required"},400);
    }

    const hasStatus = Object.prototype.hasOwnProperty.call(data,"status");
    const hasAssignment = Object.prototype.hasOwnProperty.call(data,"assigned_user_id");
    if (!hasStatus && !hasAssignment) {
      return json({success:false,error:"No changes supplied"},400);
    }
    if (hasStatus && !LEAD_STATUSES.has(data.status)) {
      return json({success:false,error:"Invalid status"},400);
    }
    if (hasAssignment && data.assigned_user_id !== null &&
        (typeof data.assigned_user_id !== "string" || data.assigned_user_id.length > 128)) {
      return json({success:false,error:"Invalid assignee"},400);
    }

    const lead = await env.DB.prepare(
      "SELECT id,status FROM leads WHERE id=? LIMIT 1"
    ).bind(leadId).first();
    if (!lead) return json({success:false,error:"Lead not found"},404);

    const statements = [];
    const now = new Date().toISOString();

    if (hasStatus && data.status !== lead.status) {
      statements.push(env.DB.prepare(
        "UPDATE leads SET status=? WHERE id=?"
      ).bind(data.status,leadId));

      statements.push(env.DB.prepare(`
        INSERT INTO lead_activity(id,lead_id,actor_user_id,action,old_value,new_value)
        VALUES(?,?,?,'status_changed',?,?)
      `).bind(crypto.randomUUID(),leadId,auth.user.id,lead.status,data.status));
    }

    if (hasAssignment) {
      const current = await env.DB.prepare(
        "SELECT assigned_user_id FROM lead_assignments WHERE lead_id=?"
      ).bind(leadId).first();
      const oldId = current?.assigned_user_id || null;
      const newId = data.assigned_user_id;

      if (oldId !== newId) {
        if (newId === null) {
          statements.push(env.DB.prepare(
            "DELETE FROM lead_assignments WHERE lead_id=?"
          ).bind(leadId));
        } else {
          const assignee = await env.DB.prepare(`
            SELECT id FROM users
            WHERE id=? AND status='active'
              AND role IN ('owner','admin','manager','staff')
            LIMIT 1
          `).bind(newId).first();
          if (!assignee) return json({success:false,error:"Assignee not found or inactive"},400);

          statements.push(env.DB.prepare(`
            INSERT INTO lead_assignments
              (lead_id,assigned_user_id,assigned_by_user_id,assigned_at)
            VALUES(?,?,?,?)
            ON CONFLICT(lead_id) DO UPDATE SET
              assigned_user_id=excluded.assigned_user_id,
              assigned_by_user_id=excluded.assigned_by_user_id,
              assigned_at=excluded.assigned_at
          `).bind(leadId,newId,auth.user.id,now));
        }

        statements.push(env.DB.prepare(`
          INSERT INTO lead_activity(id,lead_id,actor_user_id,action,old_value,new_value)
          VALUES(?,?,?,'assignment_changed',?,?)
        `).bind(crypto.randomUUID(),leadId,auth.user.id,oldId,newId));
      }
    }

    if (statements.length) {
      statements.push(env.DB.prepare(`
        INSERT INTO audit_logs(id,actor_user_id,action,entity_type,entity_id,metadata_json)
        VALUES(?,?,'update','lead',?,?)
      `).bind(
        crypto.randomUUID(),auth.user.id,leadId,
        JSON.stringify({status_changed:hasStatus,assignment_changed:hasAssignment})
      ));
      await env.DB.batch(statements);
    }

    const updated = await env.DB.prepare(`
      SELECT l.id,l.name,l.email,l.service,l.message,l.status,l.created_at,
             a.assigned_user_id,u.display_name AS assigned_user_name
      FROM leads l
      LEFT JOIN lead_assignments a ON a.lead_id=l.id
      LEFT JOIN users u ON u.id=a.assigned_user_id
      WHERE l.id=? LIMIT 1
    `).bind(leadId).first();

    return json({success:true,lead:updated});
  } catch {
    return json({success:false,error:"CRM update failed"},503);
  }
}
