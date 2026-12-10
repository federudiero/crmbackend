// Envío individual por número central. No comparte credenciales con el chatbot
// ni habilita las rutas antiguas de mensajería.
const WINDOW_MS = 24 * 60 * 60 * 1000;

export function centralHumanSendConfig(env = process.env) {
  const phoneId = String(env.CRM_CENTRAL_PHONE_ID || '').trim();
  const allowed = String(env.CRM_CENTRAL_HUMAN_ALLOWED_PHONE_IDS || '').split(',').map((v) => v.trim());
  const graphVersion = String(env.META_GRAPH_API_VERSION || '').trim();
  const validPhone = /^\d{8,25}$/.test(phoneId);
  const enabled = validPhone && env.CRM_CENTRAL_HUMAN_SEND_ENABLED === 'true' &&
    env.CRM_CENTRAL_MESSAGE_STORAGE_ENABLED === 'true' && allowed.includes(phoneId) &&
    /^v\d+\.\d+$/.test(graphVersion) && Boolean(String(env.CRM_CENTRAL_HUMAN_META_TOKEN || '').trim());
  return { phoneId: validPhone ? phoneId : null, enabled, graphVersion: /^v\d+\.\d+$/.test(graphVersion) ? graphVersion : null };
}

export function validateCentralHumanDraft({ text, lastInboundAt, now = Date.now() }) {
  const body = typeof text === 'string' ? text.trim() : '';
  if (!body || body.length > 4096) throw Object.assign(new Error('El mensaje debe tener entre 1 y 4096 caracteres'), { statusCode: 422 });
  const ms = lastInboundAt?.toMillis?.() ?? (lastInboundAt?.toDate?.()?.getTime?.()) ?? new Date(lastInboundAt || 0).getTime();
  if (!Number.isFinite(ms) || ms <= 0 || ms > now + 60_000 || now - ms >= WINDOW_MS) {
    throw Object.assign(new Error('Fuera de la ventana de 24 horas. No se puede enviar texto libre.'), { statusCode: 409 });
  }
  return body;
}

export function validateCentralHumanRequestId(value) {
  const id = String(value ?? '').trim();
  if (!/^[a-zA-Z0-9_-]{16,90}$/.test(id)) throw Object.assign(new Error('Identificador de envío inválido'), { statusCode: 422 });
  return id;
}

export async function postCentralHumanText({ phoneId, recipient, text, env = process.env, fetchImpl = globalThis.fetch }) {
  const config = centralHumanSendConfig(env);
  if (!config.enabled || config.phoneId !== phoneId) throw Object.assign(new Error('Envío humano central deshabilitado'), { statusCode: 503 });
  const to = String(recipient || '').replace(/\D/g, '');
  if (!/^\d{8,18}$/.test(to)) throw Object.assign(new Error('Destinatario inválido'), { statusCode: 422 });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetchImpl(`https://graph.facebook.com/${config.graphVersion}/${phoneId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.CRM_CENTRAL_HUMAN_META_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { preview_url: false, body: text } }),
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(`Meta rechazó el mensaje (HTTP ${response.status})`), { statusCode: 502, metaRejected: true });
    const messageId = String(payload?.messages?.[0]?.id || '');
    if (!/^wamid\./.test(messageId)) throw Object.assign(new Error('Meta no devolvió un ID verificable: revisar estado antes de reintentar'), { statusCode: 502 });
    return { messageId };
  } finally {
    clearTimeout(timeout);
  }
}

export const centralHumanSendInternals = { WINDOW_MS };
