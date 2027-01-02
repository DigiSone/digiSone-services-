import { getAuthenticatedUser } from "./auth.js";

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  }
});

function sameOrigin(request) {
  const origin = request.headers.get("Origin");
  return (!origin || origin === new URL(request.url).origin) &&
    (request.headers.get("Sec-Fetch-Site") || "").toLowerCase() !== "cross-site";
}

async function readBody(request) {
  if (!(request.headers.get("Content-Type") || "").toLowerCase()
      .startsWith("application/json") || !request.body) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 4096) {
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
    const value = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

async function context(request, env) {
  if (!env.DB) return {error:json({success:false,error:"Service unavailable"},503)};
  const user = await getAuthenticatedUser(request, env);
  if (!user) return {error:json({success:false,error:"Authentication required"},401)};
  if (user.role !== "affiliate") {
    return {error:json({success:false,error:"Affiliate access required"},403)};
  }
  const affiliate = await env.DB.prepare(`
    SELECT id, referral_code, status, commission_basis_points, created_at
    FROM affiliates WHERE user_id = ? LIMIT 1
  `).bind(user.id).first();
  if (!affiliate || affiliate.status !== "active") {
    return {error:json({success:false,error:"Affiliate account is not active"},403)};
  }
  return {user, affiliate};
}

export async function onRequestGet({request, env}) {
  try {
    const auth = await context(request, env);
    if (auth.error) return auth.error;
    const a = auth.affiliate;

    const [summary, referrals, commissions, payouts] = await Promise.all([
      env.DB.prepare(`
        SELECT
          COUNT(*) AS total_referrals,
          SUM(CASE WHEN status='qualified' THEN 1 ELSE 0 END) AS qualified,
          SUM(CASE WHEN status='converted' THEN 1 ELSE 0 END) AS converted
        FROM affiliate_referrals WHERE affiliate_id=?
      `).bind(a.id).first(),
      env.DB.prepare(`
        SELECT id, referral_code, source, status, created_at, converted_at
        FROM affiliate_referrals
        WHERE affiliate_id=?
        ORDER BY created_at DESC LIMIT 100
      `).bind(a.id).all(),
      env.DB.prepare(`
        SELECT id, referral_id, invoice_id, amount_minor, currency,
               status, created_at, approved_at, paid_at
        FROM affiliate_commissions
        WHERE affiliate_id=?
        ORDER BY created_at DESC LIMIT 100
      `).bind(a.id).all(),
      env.DB.prepare(`
        SELECT id, amount_minor, currency, status, reference,
               created_at, processed_at
        FROM affiliate_payouts
        WHERE affiliate_id=?
        ORDER BY created_at DESC LIMIT 100
      `).bind(a.id).all()
    ]);

    return json({
      success:true,
      affiliate:a,
      summary:summary || {},
      referrals:referrals.results || [],
      commissions:commissions.results || [],
      payouts:payouts.results || []
    });
  } catch {
    return json({success:false,error:"Affiliate data unavailable"},503);
  }
}

export async function onRequestPost({request, env}) {
  if (!sameOrigin(request)) return json({success:false,error:"Request rejected"},403);
  try {
    const auth = await context(request, env);
    if (auth.error) return auth.error;
    const data = await readBody(request);
    if (!data || data.action !== "request_payout") {
      return json({success:false,error:"Unsupported affiliate action"},400);
    }
    if (!Number.isSafeInteger(data.amount_minor) ||
        data.amount_minor <= 0 || data.amount_minor > 100000000000) {
      return json({success:false,error:"Invalid payout amount"},400);
    }
    const currency = typeof data.currency === "string" ? data.currency : "INR";
    if (!/^[A-Z]{3}$/.test(currency)) {
      return json({success:false,error:"Invalid currency"},400);
    }

    const id = crypto.randomUUID();
    const result = await env.DB.prepare(`
      INSERT INTO affiliate_payouts
        (id, affiliate_id, amount_minor, currency, status)
      SELECT ?, ?, ?, ?, 'pending'
      WHERE ? <= (
        SELECT COALESCE(SUM(amount_minor),0)
        FROM affiliate_commissions
        WHERE affiliate_id=? AND currency=?
          AND status IN ('approved','payable')
      ) - (
        SELECT COALESCE(SUM(amount_minor),0)
        FROM affiliate_payouts
        WHERE affiliate_id=? AND currency=?
          AND status IN ('pending','processing','paid')
      )
    `).bind(
      id, auth.affiliate.id, data.amount_minor, currency,
      data.amount_minor, auth.affiliate.id, currency,
      auth.affiliate.id, currency
    ).run();

    if (Number(result?.meta?.changes || 0) !== 1) {
      return json({success:false,error:"Insufficient available commission balance"},409);
    }

    await env.DB.prepare(`
      INSERT INTO audit_logs
        (id, actor_user_id, action, entity_type, entity_id, metadata_json)
      VALUES (?, ?, 'request', 'affiliate_payout', ?, ?)
    `).bind(
      crypto.randomUUID(), auth.user.id, id,
      JSON.stringify({amount_minor:data.amount_minor,currency})
    ).run();

    return json({success:true,payout_id:id,status:"pending"},201);
  } catch {
    return json({success:false,error:"Payout request could not be completed"},503);
  }
}
