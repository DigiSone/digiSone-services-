import { getAuthenticatedUser } from "../auth.js";

const MANAGERS=new Set(["owner","admin","manager"]);
const ROLES=new Set(["owner","admin","manager","staff"]);
const STATUSES=new Set(["todo","in_progress","blocked","review","done"]);
const PRIORITIES=new Set(["low","normal","high","urgent"]);

function json(data,status=200) {
  return new Response(JSON.stringify(data),{
    status,
    headers:{
      "Content-Type":"application/json; charset=utf-8",
      "Cache-Control":"no-store",
      "X-Content-Type-Options":"nosniff",
      "Referrer-Policy":"no-referrer"
    }
  });
}
function sameOrigin(request) {
  const origin=request.headers.get("Origin");
  return (!origin || origin===new URL(request.url).origin) &&
    (request.headers.get("Sec-Fetch-Site")||"").toLowerCase()!=="cross-site";
}
async function readBody(request) {
  const length=Number(request.headers.get("Content-Length")||0);
  if(length>12000 || !request.body) return null;
  const reader=request.body.getReader(),chunks=[];
  let total=0;
  try {
    while(true) {
      const {value,done}=await reader.read();
      if(done) break;
      total+=value.byteLength;
      if(total>12000) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } catch { return null; }
  const bytes=new Uint8Array(total);
  let offset=0;
  for(const chunk of chunks) { bytes.set(chunk,offset); offset+=chunk.byteLength; }
  try {
    const data=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
    return data && typeof data==="object" && !Array.isArray(data)?data:null;
  } catch { return null; }
}
async function auth(request,env) {
  if(!env.DB) return {error:json({success:false,error:"Service unavailable"},503)};
  const user=await getAuthenticatedUser(request,env);
  if(!user) return {error:json({success:false,error:"Authentication required"},401)};
  if(!ROLES.has(user.role)) return {error:json({success:false,error:"Permission denied"},403)};
  return {user};
}
function manager(user) { return MANAGERS.has(user.role); }
function validText(value,max) {
  return typeof value==="string" && value.trim().length>0 && value.trim().length<=max;
}
function validDue(value) {
  if(value===null || value==="") return true;
  if(typeof value!=="string") return false;

  const match=/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z)?)?$/.exec(value);
  if(!match) return false;

  const year=Number(match[1]),month=Number(match[2]),day=Number(match[3]);
  const date=new Date(Date.UTC(year,month-1,day));
  if(date.getUTCFullYear()!==year ||
     date.getUTCMonth()!==month-1 ||
     date.getUTCDate()!==day) return false;

  if(match[4]!==undefined) {
    const hour=Number(match[4]),minute=Number(match[5]);
    const second=match[6]===undefined?0:Number(match[6]);
    if(hour>23 || minute>59 || second>59) return false;
    if(Number.isNaN(Date.parse(value))) return false;
  }
  return true;
}
async function audit(DB,user,id,action,metadata={}) {
  await DB.prepare(`
    INSERT INTO audit_logs(id,actor_user_id,action,entity_type,entity_id,metadata_json)
    VALUES(?,?,?,?,?,?)
  `).bind(crypto.randomUUID(),user.id,action,"project_task",id,JSON.stringify(metadata)).run();
}

export async function onRequestGet({request,env}) {
  try {
    const a=await auth(request,env);
    if(a.error) return a.error;
    const result=await env.DB.prepare(`
      SELECT t.id,t.project_id,t.title,t.description,t.status,t.priority,
             t.assigned_user_id,t.due_at,t.completed_at,t.created_at,t.updated_at,
             p.name AS project_name,p.customer_id,
             c.company_name,c.contact_name,
             u.display_name AS assigned_user_name
      FROM project_tasks t
      JOIN projects p ON p.id=t.project_id
      JOIN customers c ON c.id=p.customer_id
      LEFT JOIN users u ON u.id=t.assigned_user_id
      WHERE (?=1 OR t.assigned_user_id=?)
      ORDER BY
        CASE t.status WHEN 'blocked' THEN 0 WHEN 'in_progress' THEN 1
          WHEN 'review' THEN 2 WHEN 'todo' THEN 3 ELSE 4 END,
        CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1
          WHEN 'normal' THEN 2 ELSE 3 END,
        t.due_at ASC,t.updated_at DESC
      LIMIT 500
    `).bind(manager(a.user)?1:0,a.user.id).all();
    return json({success:true,items:result.results||[],can_manage:manager(a.user)});
  } catch {
    return json({success:false,error:"Tasks could not be loaded"},503);
  }
}

export async function onRequestPost({request,env}) {
  try {
    if(!sameOrigin(request)) return json({success:false,error:"Cross-origin request rejected"},403);
    const a=await auth(request,env);
    if(a.error) return a.error;
    if(!manager(a.user)) return json({success:false,error:"Permission denied"},403);
    const body=await readBody(request);
    if(!body) return json({success:false,error:"Invalid request body"},400);

    const projectId=typeof body.project_id==="string"?body.project_id.trim():"";
    const title=typeof body.title==="string"?body.title.trim():"";
    const description=typeof body.description==="string"?body.description.trim():"";
    const status=body.status||"todo",priority=body.priority||"normal";
    const assignee=body.assigned_user_id||null,due=body.due_at||null;

    if(!projectId || !validText(title,180) ||
       typeof description!=="string" || description.length>5000 ||
       !STATUSES.has(status) || !PRIORITIES.has(priority) || !validDue(due))
      return json({success:false,error:"Invalid task details"},400);

    const project=await env.DB.prepare(
      "SELECT id FROM projects WHERE id=? AND status!='cancelled'"
    ).bind(projectId).first();
    if(!project) return json({success:false,error:"Project not found or cancelled"},404);

    if(assignee!==null) {
      if(typeof assignee!=="string" || assignee.length>128)
        return json({success:false,error:"Invalid assignee"},400);
      const person=await env.DB.prepare(`
        SELECT id FROM users WHERE id=? AND status='active'
          AND role IN ('owner','admin','manager','staff') LIMIT 1
      `).bind(assignee).first();
      if(!person) return json({success:false,error:"Active team member not found"},404);
    }

    const id=crypto.randomUUID(),now=new Date().toISOString();
    await env.DB.prepare(`
      INSERT INTO project_tasks(id,project_id,title,description,status,priority,
        assigned_user_id,due_at,completed_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
    `).bind(id,projectId,title,description,status,priority,assignee,due,
      status==="done"?now:null,now,now).run();
    await audit(env.DB,a.user,id,"task.created",{project_id:projectId,assigned_user_id:assignee});
    return json({success:true,id},201);
  } catch {
    return json({success:false,error:"Task could not be created"},503);
  }
}

export async function onRequestPatch({request,env}) {
  try {
    if(!sameOrigin(request)) return json({success:false,error:"Cross-origin request rejected"},403);
    const a=await auth(request,env);
    if(a.error) return a.error;
    const body=await readBody(request);
    if(!body) return json({success:false,error:"Invalid request body"},400);
    const id=typeof body.id==="string"?body.id.trim():"";
    if(!id || id.length>128) return json({success:false,error:"Invalid task ID"},400);

    const current=await env.DB.prepare(`
      SELECT id,status,assigned_user_id FROM project_tasks WHERE id=?
    `).bind(id).first();
    if(!current) return json({success:false,error:"Task not found"},404);

    const isManager=manager(a.user);
    if(!isManager && current.assigned_user_id!==a.user.id)
      return json({success:false,error:"Permission denied"},403);

    const allowed=isManager
      ? ["status","priority","assigned_user_id","title","description","due_at"]
      : ["status"];
    const supplied=Object.keys(body).filter(k=>k!=="id");
    if(!supplied.length || supplied.some(k=>!allowed.includes(k)))
      return json({success:false,error:"You may only update permitted task fields"},403);

    const fields=[],values=[];
    if(Object.hasOwn(body,"status")) {
      if(!STATUSES.has(body.status)) return json({success:false,error:"Invalid task status"},400);
      fields.push("status=?"); values.push(body.status);
      fields.push("completed_at=?");
      values.push(body.status==="done"?new Date().toISOString():null);
    }
    if(Object.hasOwn(body,"priority")) {
      if(!PRIORITIES.has(body.priority)) return json({success:false,error:"Invalid task priority"},400);
      fields.push("priority=?"); values.push(body.priority);
    }
    if(Object.hasOwn(body,"title")) {
      if(!validText(body.title,180)) return json({success:false,error:"Invalid task title"},400);
      fields.push("title=?"); values.push(body.title.trim());
    }
    if(Object.hasOwn(body,"description")) {
      if(typeof body.description!=="string" || body.description.length>5000)
        return json({success:false,error:"Invalid description"},400);
      fields.push("description=?"); values.push(body.description.trim());
    }
    if(Object.hasOwn(body,"due_at")) {
      if(!validDue(body.due_at)) return json({success:false,error:"Invalid due date"},400);
      fields.push("due_at=?"); values.push(body.due_at||null);
    }
    if(Object.hasOwn(body,"assigned_user_id")) {
      const assignee=body.assigned_user_id||null;
      if(assignee!==null) {
        if(typeof assignee!=="string" || assignee.length>128)
          return json({success:false,error:"Invalid assignee"},400);
        const person=await env.DB.prepare(`
          SELECT id FROM users WHERE id=? AND status='active'
            AND role IN ('owner','admin','manager','staff') LIMIT 1
        `).bind(assignee).first();
        if(!person) return json({success:false,error:"Active team member not found"},404);
      }
      fields.push("assigned_user_id=?"); values.push(assignee);
    }

    fields.push("updated_at=?"); values.push(new Date().toISOString());
    values.push(id);
    await env.DB.prepare(`UPDATE project_tasks SET ${fields.join(",")} WHERE id=?`).bind(...values).run();
    await audit(env.DB,a.user,id,"task.updated",{fields:supplied});
    return json({success:true});
  } catch {
    return json({success:false,error:"Task could not be updated"},503);
  }
}
