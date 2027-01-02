import { getAuthenticatedUser } from "../auth.js";

const MANAGERS = new Set(["owner","admin","manager"]);
const ROLES = new Set(["owner","admin","manager","staff"]);
const STATUSES = new Set(["pending","active","on_hold","review","completed","cancelled"]);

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
  const reader=request.body.getReader(), chunks=[];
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
    const value=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
    return value && typeof value==="object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}
async function auth(request,env,managerOnly=false) {
  if(!env.DB) return {error:json({success:false,error:"Service unavailable"},503)};
  const user=await getAuthenticatedUser(request,env);
  if(!user) return {error:json({success:false,error:"Authentication required"},401)};
  if(!ROLES.has(user.role) || (managerOnly && !MANAGERS.has(user.role)))
    return {error:json({success:false,error:"Permission denied"},403)};
  return {user};
}
function validText(value,max) {
  return typeof value==="string" && value.trim().length>0 && value.trim().length<=max;
}
function validDate(value) {
  if(value===null || value==="") return true;
  if(typeof value!=="string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year,month,day]=value.split("-").map(Number);
  const date=new Date(Date.UTC(year,month-1,day));
  return date.getUTCFullYear()===year &&
    date.getUTCMonth()===month-1 &&
    date.getUTCDate()===day;
}
async function audit(DB,user,action,id,metadata={}) {
  await DB.prepare(`
    INSERT INTO audit_logs(id,actor_user_id,action,entity_type,entity_id,metadata_json)
    VALUES(?,?,?,?,?,?)
  `).bind(crypto.randomUUID(),user.id,action,"project",id,JSON.stringify(metadata)).run();
}

export async function onRequestGet({request,env}) {
  try {
    const a=await auth(request,env);
    if(a.error) return a.error;
    const manager=MANAGERS.has(a.user.role);
    const items=await env.DB.prepare(`
      SELECT p.id,p.customer_id,p.name,p.description,p.status,p.start_date,p.due_date,
             p.completed_at,p.created_at,p.updated_at,
             c.company_name,c.contact_name,c.email,
             COUNT(t.id) AS task_count,
             SUM(CASE WHEN t.status='done' THEN 1 ELSE 0 END) AS completed_tasks
      FROM projects p
      JOIN customers c ON c.id=p.customer_id
      LEFT JOIN project_tasks t ON t.project_id=p.id
      WHERE (?=1 OR EXISTS(
        SELECT 1 FROM project_tasks own
        WHERE own.project_id=p.id AND own.assigned_user_id=?
      ))
      GROUP BY p.id
      ORDER BY p.updated_at DESC
      LIMIT 500
    `).bind(manager?1:0,a.user.id).all();

    let customers=[];
    if(manager) {
      const result=await env.DB.prepare(`
        SELECT id,company_name,contact_name,email
        FROM customers WHERE status='active'
        ORDER BY COALESCE(company_name,contact_name) COLLATE NOCASE LIMIT 500
      `).all();
      customers=result.results||[];
    }
    return json({success:true,items:items.results||[],customers,can_manage:manager});
  } catch {
    return json({success:false,error:"Projects could not be loaded"},503);
  }
}

export async function onRequestPost({request,env}) {
  try {
    if(!sameOrigin(request)) return json({success:false,error:"Cross-origin request rejected"},403);
    const a=await auth(request,env,true);
    if(a.error) return a.error;
    const body=await readBody(request);
    if(!body) return json({success:false,error:"Invalid request body"},400);

    const customerId=typeof body.customer_id==="string"?body.customer_id.trim():"";
    const name=typeof body.name==="string"?body.name.trim():"";
    const description=typeof body.description==="string"?body.description.trim():"";
    const status=body.status||"pending";
    const start=body.start_date||null, due=body.due_date||null;

    if(!customerId || !validText(name,160) ||
       typeof description!=="string" || description.length>5000 ||
       !STATUSES.has(status) || !validDate(start) || !validDate(due))
      return json({success:false,error:"Invalid project details"},400);
    if(start && due && due<start)
      return json({success:false,error:"Due date cannot be before start date"},400);

    const customer=await env.DB.prepare(
      "SELECT id FROM customers WHERE id=? AND status='active' LIMIT 1"
    ).bind(customerId).first();
    if(!customer) return json({success:false,error:"Active customer not found"},404);

    const id=crypto.randomUUID(), now=new Date().toISOString();
    await env.DB.prepare(`
      INSERT INTO projects(id,customer_id,name,description,status,start_date,due_date,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)
    `).bind(id,customerId,name,description,status,start,due,a.user.id,now,now).run();
    await audit(env.DB,a.user,"project.created",id,{customer_id:customerId,status});
    return json({success:true,id},201);
  } catch {
    return json({success:false,error:"Project could not be created"},503);
  }
}

export async function onRequestPatch({request,env}) {
  try {
    if(!sameOrigin(request)) return json({success:false,error:"Cross-origin request rejected"},403);
    const a=await auth(request,env,true);
    if(a.error) return a.error;
    const body=await readBody(request);
    if(!body) return json({success:false,error:"Invalid request body"},400);
    const id=typeof body.id==="string"?body.id.trim():"";
    if(!id || id.length>128) return json({success:false,error:"Invalid project ID"},400);

    const current=await env.DB.prepare("SELECT id,status,start_date,due_date FROM projects WHERE id=?").bind(id).first();
    if(!current) return json({success:false,error:"Project not found"},404);

    const fields=[], values=[];
    if(Object.hasOwn(body,"name")) {
      if(!validText(body.name,160)) return json({success:false,error:"Invalid project name"},400);
      fields.push("name=?"); values.push(body.name.trim());
    }
    if(Object.hasOwn(body,"description")) {
      if(typeof body.description!=="string" || body.description.length>5000)
        return json({success:false,error:"Invalid description"},400);
      fields.push("description=?"); values.push(body.description.trim());
    }
    if(Object.hasOwn(body,"status")) {
      if(!STATUSES.has(body.status)) return json({success:false,error:"Invalid project status"},400);
      fields.push("status=?"); values.push(body.status);
      fields.push("completed_at=?");
      values.push(body.status==="completed"?new Date().toISOString():null);
    }
    for(const key of ["start_date","due_date"]) {
      if(Object.hasOwn(body,key)) {
        if(!validDate(body[key])) return json({success:false,error:"Invalid project date"},400);
        fields.push(key+"=?"); values.push(body[key]||null);
      }
    }
    if(!fields.length) return json({success:false,error:"No changes supplied"},400);

    const start=Object.hasOwn(body,"start_date")?body.start_date:current.start_date;
    const due=Object.hasOwn(body,"due_date")?body.due_date:current.due_date;
    if(start && due && due<start)
      return json({success:false,error:"Due date cannot be before start date"},400);

    fields.push("updated_at=?"); values.push(new Date().toISOString());
    values.push(id);
    await env.DB.prepare(`UPDATE projects SET ${fields.join(",")} WHERE id=?`).bind(...values).run();
    await audit(env.DB,a.user,"project.updated",id,{fields:Object.keys(body).filter(k=>k!=="id")});
    return json({success:true});
  } catch {
    return json({success:false,error:"Project could not be updated"},503);
  }
}
