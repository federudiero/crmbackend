// Alcance estricto del canal central. Los números individuales quedan exclusivamente
// en estadísticas y NUNCA almacenan cuerpos por este módulo.
export function centralInboxConfig(env = process.env) {
  const phoneId = String(env.CRM_CENTRAL_PHONE_ID || '').trim();
  const valid = /^\d{8,25}$/.test(phoneId);
  return {
    phoneId: valid ? phoneId : null,
    captureEnabled: valid && env.CRM_CENTRAL_MESSAGE_STORAGE_ENABLED === 'true',
    humanSendEnabled: false, // Esta etapa no habilita el envío humano.
  };
}

export function shouldCaptureCentralInbound({ env = process.env, phoneId, operational = false } = {}) {
  const config = centralInboxConfig(env);
  return Boolean(config.captureEnabled && operational && String(phoneId || '') === config.phoneId);
}

export function centralInboundRecord(message, occurredAt) {
  const rawText = message?.type === 'text' ? message?.text?.body
    : message?.type === 'interactive' ? (message?.interactive?.button_reply?.title || message?.interactive?.list_reply?.title)
    : null;
  const text = typeof rawText === 'string' ? rawText.trim().slice(0, 4096) : '';
  return {
    direction: 'in',
    type: String(message?.type || 'unknown').slice(0, 40),
    ...(text ? { text } : {}),
    timestamp: occurredAt,
    source: 'central_cloud_api',
  };
}
