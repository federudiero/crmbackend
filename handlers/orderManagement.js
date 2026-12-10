import admin, { db, FieldValue } from "../lib/firebaseAdmin.js";
import { authenticateCrmRequest, isConfiguredCrmAdminEmail } from "../lib/crmManagement.js";
import { createOrderManagementService } from "../lib/orderManagement.js";

const orderManagementService = createOrderManagementService({
  database: db,
  fieldValue: FieldValue,
  authService: admin.auth(),
  isProtectedAdminEmail: isConfiguredCrmAdminEmail,
});

function setCors(res) {
  const origin = String(res.req?.headers?.origin || "");
  const allowed = String(process.env.CORS_ORIGIN || "").split(",").map((value) => value.trim()).filter(Boolean);
  if (allowed.includes(origin)) res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
}

function parseBody(req) {
  if (typeof req.body !== "string") return req.body && typeof req.body === "object" ? req.body : {};
  try {
    return JSON.parse(req.body);
  } catch {
    throw Object.assign(new Error("JSON inválido"), { statusCode: 400, code: "INVALID_JSON" });
  }
}

export default async function handler(req, res) {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method === "GET") return res.status(200).json({ ok: true, service: "order-management", version: 1 });
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "method_not_allowed" });
  try {
    const actor = await authenticateCrmRequest(req);
    const body = parseBody(req);
    const data = await orderManagementService.handleAction(actor, String(body.action || "").trim(), body);
    return res.status(200).json({ ok: true, ...data });
  } catch (error) {
    const status = Number(error?.statusCode) || 500;
    console.error("[orderManagement]", error?.code || "INTERNAL_ERROR", error?.message || "Error interno");
    return res.status(status).json({ ok: false, error: error?.message || "Error interno de pedidos", code: error?.code || "INTERNAL_ERROR" });
  }
}
