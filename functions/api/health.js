export async function onRequestGet({ env }) {
  return Response.json({
    status: "ok",
    service: "DigiSone API",
    database: Boolean(env.DB),
    timestamp: new Date().toISOString()
  });
}
