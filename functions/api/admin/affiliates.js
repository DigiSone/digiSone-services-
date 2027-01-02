import { getAuthenticatedUser } from "../auth.js";

const MANAGERS = new Set(["owner","admin","manager"]);
const json = (data,status=200) => new Response(JSON.stringify(data),{
  status,
  headers:{
    "Content-Type":"application/json; charset=utf-8",
    "Cache-Control":"no-store",
    "X-Content-Type-Options":"nosniff",
    "Referrer-Policy":"no-referrer"
  }
});

function sameOrigin(request) {
  const origin=request.headers.get("Origin");
  return (!origin || origin===new URL(request.url).origin) &&
    (request.headers.get("Sec-Fetch-Site")||"").toLowerCase()!=="cross-site";
}

async function body(request) {
  if (!(request.headers.get("Content-Type")||"").toLowerCase()
      .startsWith("application/json") || !request.body) return null;
  const reader=request.body.getReader(), chunks=[];
  let total=0;
  try {
    while(true) {
      const {done,value}=await reader.read();
      if(done) break;
      total+=value.byteLength;
      if(total>4096) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } catch { return null; }
  const bytes=new Uint8Array(total);
  let offset=0;
  for(const chunk of chunks) { bytes.set(chunk,offset); offset+=chunk.byteLength; }
  try {
    const data=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
    return data && typeof data==="object" && !Array.isArray(data) ? data : null;
  } catch { return null; }
}

async function authorize(request,env) {
  if(!env.DB) return {error:json({success:false,error:"Service unavailable"},503)};
  const user=await getAuthenticatedUser(request,env);
  if(!user) return {error:json({success:false,error:"Authentication required"},401)};
  if(!MANAGERS.has(user.role))
    return {error:json({success:false,error:"Permission denied"},403)};
  return {user};
}

async function audit(DB,user,action,type,id,metadata={}) {
  await DB.prepare(`
    INSERT INTO audit_logs
      (id,actor_user_id,action,entity_type,entity_id,metadata_json)
    VALUES(?,?,?,?,?,?)
  `).bind(
    crypto.randomUUID(),user.id,action,type,id,JSON.stringify(metadata)
  ).run();
}

export async function onRequestGet({request,env}) {
  try {
    const auth=await authorize(request,env);
    if(auth.error) return auth.error;
    const result=await env.DB.prepare(`
      SELECT a.id,a.user_id,a.referral_code,a.status,
             a.commission_basis_points,a.created_at,
             u.display_name,u.email,
             (SELECT COUNT(*) FROM affiliate_referrals r
              WHERE r.affiliate_id=a.id) AS referral_count,
             (SELECT COUNT(*) FROM affiliate_commissions c
              WHERE c.affiliate_id=a.id) AS commission_count
      FROM affiliates a JOIN users u ON u.id=a.user_id
      ORDER BY a.created_at DESC LIMIT 250
    `).all();
    const [commissions,payouts] = await Promise.all([
      env.DB.prepare(`
        SELECT c.id,c.affiliate_id,c.referral_id,c.invoice_id,
               c.amount_minor,c.currency,c.status,c.created_at,
               a.referral_code,u.display_name AS affiliate_name
        FROM affiliate_commissions c
        JOIN affiliates a ON a.id=c.affiliate_id
        JOIN users u ON u.id=a.user_id
        ORDER BY c.created_at DESC LIMIT 250
      `).all(),
      env.DB.prepare(`
        SELECT p.id,p.affiliate_id,p.amount_minor,p.currency,p.status,
               p.reference,p.created_at,p.processed_at,
               a.referral_code,u.display_name AS affiliate_name
        FROM affiliate_payouts p
        JOIN affiliates a ON a.id=p.affiliate_id
        JOIN users u ON u.id=a.user_id
        ORDER BY p.created_at DESC LIMIT 250
      `).all()
    ]);
    return json({
      success:true,
      items:result.results||[],
      commissions:commissions.results||[],
      payouts:payouts.results||[]
    });
  } catch {
    return json({success:false,error:"Affiliate records unavailable"},503);
  }
}

export async function onRequestPatch({request,env}) {
  if(!sameOrigin(request)) return json({success:false,error:"Request rejected"},403);
  try {
    const auth=await authorize(request,env);
    if(auth.error) return auth.error;
    const data=await body(request);
    if(!data || typeof data.action!=="string" ||
       typeof data.id!=="string" || !data.id || data.id.length>128) {
      return json({success:false,error:"Invalid request"},400);
    }

    const DB=env.DB, user=auth.user, now=new Date().toISOString();

    if(data.action==="affiliate_status") {
      const allowed=new Set(["active","suspended","rejected"]);
      if(!allowed.has(data.status))
        return json({success:false,error:"Invalid affiliate status"},400);
      const result=await DB.prepare(`
        UPDATE affiliates SET status=?,updated_at=? WHERE id=?
      `).bind(data.status,now,data.id).run();
      if(Number(result?.meta?.changes||0)!==1)
        return json({success:false,error:"Affiliate not found"},404);
      await audit(DB,user,"status_change","affiliate",data.id,{status:data.status});
      return json({success:true});
    }

    if(data.action==="commission_status") {
      const allowed=new Set(["approved","reversed"]);
      if(!allowed.has(data.status))
        return json({success:false,error:"Invalid commission status"},400);
      const commission=await DB.prepare(
        "SELECT id,status FROM affiliate_commissions WHERE id=?"
      ).bind(data.id).first();
      if(!commission) return json({success:false,error:"Commission not found"},404);
      if(commission.status==="paid" || commission.status==="reversed")
        return json({success:false,error:"Finalized commission cannot be changed"},409);
      const result=await DB.prepare(`
        UPDATE affiliate_commissions
        SET status=?,approved_at=CASE WHEN ?='approved' THEN ? ELSE approved_at END
        WHERE id=? AND status NOT IN ('paid','reversed')
      `).bind(data.status,data.status,now,data.id).run();
      if(Number(result?.meta?.changes||0)!==1)
        return json({success:false,error:"Commission update conflict"},409);
      await audit(DB,user,"status_change","affiliate_commission",data.id,{status:data.status});
      return json({success:true});
    }

    if(data.action==="payout_status") {
      const allowed=new Set(["processing","paid","failed","cancelled"]);
      if(!allowed.has(data.status))
        return json({success:false,error:"Invalid payout status"},400);
      const reference = typeof data.reference === "string"
        ? data.reference.trim() : "";
      if (data.status === "paid" &&
          (reference.length < 3 || reference.length > 120)) {
        return json({success:false,error:"A valid payment reference is required"},400);
      }
      const payout=await DB.prepare(
        "SELECT id,status FROM affiliate_payouts WHERE id=?"
      ).bind(data.id).first();
      if(!payout) return json({success:false,error:"Payout not found"},404);
      if(["paid","failed","cancelled"].includes(payout.status))
        return json({success:false,error:"Finalized payout cannot be changed"},409);
      const result=await DB.prepare(`
        UPDATE affiliate_payouts
        SET status=?,
            reference=CASE WHEN ?<>'' THEN ? ELSE reference END,
            processed_at=CASE WHEN ? IN ('paid','failed','cancelled') THEN ? ELSE processed_at END
        WHERE id=? AND status NOT IN ('paid','failed','cancelled')
      `).bind(
        data.status,reference,reference,data.status,now,data.id
      ).run();
      if(Number(result?.meta?.changes||0)!==1)
        return json({success:false,error:"Payout update conflict"},409);
      await audit(DB,user,"status_change","affiliate_payout",data.id,{status:data.status});
      return json({success:true});
    }

    return json({success:false,error:"Unsupported admin action"},400);
  } catch {
    return json({success:false,error:"Affiliate update failed"},503);
  }
}
