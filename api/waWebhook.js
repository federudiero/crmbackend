// api/waWebhook.js — webhook WhatsApp con media entrante robusto + replyTo en entrantes + EMAIL AL VENDEDOR
import { db, FieldValue, bucket } from "../lib/firebaseAdmin.js";
import {
  buildContactDocIds,
  buildScopedConversationId,
  digits,
  normalizeE164AR,
  resolveConversationContext,
} from "../lib/conversationScope.js";
import { sendEmail } from "../lib/email.js";
import { randomUUID } from "node:crypto";
import {
  buildInboundCrmPatch,
  buildInboundEvent,
  getCrmEventRef,
  parseSmbMessageEcho,
  recordConfirmedSellerResponse,
} from "../lib/crmManagement.js";
// import crypto from "crypto"; // (opcional) para firma webhook

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
}

function safeParseBody(req) {
  try {
    return typeof req.body === "object" ? req.body : JSON.parse(req.body || "{}");
  } catch {
    return {};
  }
}

function getInboundProfileName(value, m, convId) {
  const contacts = Array.isArray(value?.contacts) ? value.contacts : [];
  if (!contacts.length) return "";

  const targetDigits = digits(convId || m?.from || "");

  for (const c of contacts) {
    const waIdDigits = digits(c?.wa_id || c?.input || "");
    if (targetDigits && waIdDigits && waIdDigits === targetDigits) {
      return String(c?.profile?.name || "").trim();
    }
  }

  return String(contacts[0]?.profile?.name || "").trim();
}

function extractTextFromMessage(m) {
  // Manejo específico para contactos: evita "mensaje vacío" en el chat
  if (m?.type === "contacts") {
    const c = Array.isArray(m.contacts) ? m.contacts[0] : undefined;

    const formatted = c?.name?.formatted_name;
    const first = c?.name?.first_name;
    const last = c?.name?.last_name;
    const name = (formatted || [first, last].filter(Boolean).join(" ")).trim();

    const ph =
      c?.phones?.[0]?.wa_id ||
      c?.phones?.[0]?.phone ||
      c?.phones?.[0]?.value ||
      "";
    const phone = ph ? normalizeE164AR(ph) : "";

    const parts = [name || null, phone || null].filter(Boolean);
    if (parts.length) return `📇 Contacto: ${parts.join(" · ")}`;
    return "📇 Contacto";
  }

  return (
    m.text?.body ||
    m.interactive?.nfm_reply?.body ||
    m.interactive?.button_reply?.title ||
    m.button?.text ||
    m.image?.caption ||
    m.document?.caption ||
    m.video?.caption ||
    ""
  );
}

// ✅ stripUndefined robusto:
// - preserva Date
// - preserva cualquier objeto NO "plain" (ej: FieldValue.serverTimestamp(), Timestamp, GeoPoint, etc.)
// - filtra undefined en arrays
function isPlainObject(o) {
  if (!o || typeof o !== "object") return false;
  return Object.getPrototypeOf(o) === Object.prototype;
}

function stripUndefined(obj) {
  if (obj === undefined) return undefined;
  if (obj === null) return null;

  if (obj instanceof Date) return obj;

  // preserva objetos especiales del SDK (FieldValue, Timestamp, GeoPoint, Buffer, etc.)
  if (typeof obj === "object" && !Array.isArray(obj) && !isPlainObject(obj)) {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map(stripUndefined).filter((v) => v !== undefined);
  }

  if (typeof obj !== "object") return obj;

  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const vv = stripUndefined(v);
    if (vv !== undefined) out[k] = vv;
  }
  return out;
}

// === Helpers media ===
const GRAPH = "https://graph.facebook.com/v23.0";
const WA_TOKEN = process.env.META_WA_TOKEN;

if (!WA_TOKEN) {
  console.warn("[waWebhook] META_WA_TOKEN missing → media download will fail.");
}

/** --- Helper de ruteo automático por área (Villa María y otras) --- */
function pickAreaAssignee({ e164, display }) {
  const s = String(e164 || display || "");
  const raw = process.env.AREA_ROUTING_JSON || "";
  let map = {};
  try {
    map = JSON.parse(raw);
  } catch {}

  if (!s.startsWith("+549")) return null;

  const candidates = [];
  for (const k of Object.keys(map || {})) {
    if (s.startsWith("+549" + String(k))) candidates.push(k);
  }
  if (!candidates.length) return null;

  candidates.sort((a, b) => b.length - a.length);
  const best = candidates[0];
  const out = map[best];
  if (!out || !out.uid) return null;

  return {
    uid: out.uid,
    email: out.email || null,
    name: out.name || out.email || null,
    area: best,
  };
}

/** --- Casillas compartidas con asignación manual --- */
const SHARED_MANUAL_INBOX_PHONE_IDS = new Set([
  // Córdoba
  "807747825759387",
  "729326663073216",
  "834087939786971",

  // Villa María
  "1126748053852551",
  "987669861103912",
]);

function isSharedManualInboxPhone(phoneId) {
  const id = String(phoneId || "").trim();
  return !!id && SHARED_MANUAL_INBOX_PHONE_IDS.has(id);
}

/**
 * Resuelve la conversación entrante sin duplicar legacy + scopeado de la misma línea.
 *
 * Prioridad:
 * 1) Si ya existe el chat scopeado de esa línea, usarlo.
 * 2) Si no existe scopeado pero sí existe legacy del mismo cliente:
 *    - si no tiene línea guardada todavía, reutilizar legacy
 *    - si tiene la misma línea, reutilizar legacy
 * 3) Si no hay nada compatible, crear el scopeado nuevo.
 */
async function resolveInboundConversationId({ db, contactPhone, phoneId }) {
  const normalizedPhone = normalizeE164AR(contactPhone);
  const normalizedPhoneId = String(phoneId || "").trim() || null;

  if (!normalizedPhone) return null;

  const scopedId = buildScopedConversationId(normalizedPhone, normalizedPhoneId);
  const legacyId = normalizedPhone;

  // 1) Si ya existe el scopeado exacto, usarlo.
  if (scopedId) {
    const scopedSnap = await db.collection("conversations").doc(scopedId).get();
    if (scopedSnap.exists) {
      return scopedId;
    }
  }

  // 2) Si existe legacy del mismo cliente, reutilizarlo si pertenece a la misma línea
  //    o si todavía no tenía línea guardada.
  const legacySnap = await db.collection("conversations").doc(legacyId).get();
  if (legacySnap.exists) {
    const legacyLineId =
      String(
        legacySnap.get("scopedPhoneNumberId") ||
          legacySnap.get("lastInboundPhoneId") ||
          legacySnap.get("businessPhoneId") ||
          ""
      ).trim() || null;

    if (!legacyLineId || legacyLineId === normalizedPhoneId) {
      return legacyId;
    }
  }

  // 3) Fallback: usar el resolver general por si encuentra algún contexto ya existente.
  try {
    const resolved = await resolveConversationContext(db, {
      rawPhone: normalizedPhone,
      phoneId: normalizedPhoneId,
      preferScopedId: true,
    });

    const resolvedId = String(resolved?.conversationId || "").trim();
    if (resolvedId) {
      if (resolvedId === scopedId || resolvedId === legacyId) {
        return resolvedId;
      }

      const resolvedSnap = await db
        .collection("conversations")
        .doc(resolvedId)
        .get();

      if (resolvedSnap.exists) {
        const resolvedContactPhone = normalizeE164AR(
          resolvedSnap.get("contactId") || resolvedSnap.get("clientPhone") || ""
        );

        const resolvedLineId =
          String(
            resolvedSnap.get("scopedPhoneNumberId") ||
              resolvedSnap.get("lastInboundPhoneId") ||
              resolvedSnap.get("businessPhoneId") ||
              ""
          ).trim() || null;

        const sameContact =
          !resolvedContactPhone || resolvedContactPhone === normalizedPhone;
        const sameLine =
          !resolvedLineId ||
          !normalizedPhoneId ||
          resolvedLineId === normalizedPhoneId;

        if (sameContact && sameLine) {
          return resolvedId;
        }
      }
    }
  } catch (err) {
    console.error("[waWebhook] resolveInboundConversationId fallback error:", err);
  }

  // 4) Si no hay nada compatible, crear el nuevo scopeado.
  return scopedId || legacyId;
}

/** Descarga metadata + binario del media de WhatsApp (con reintentos rápidos) */
async function fetchMedia(mediaId, retryCount = 0) {
  if (!WA_TOKEN) return null;

  const MAX_RETRIES = 2;
  const TIMEOUT_MS = 5000;

  console.log(
    `🔍 [fetchMedia] mediaId=${mediaId} intento ${retryCount + 1}/${MAX_RETRIES + 1}`
  );

  try {
    // 1) Metadata
    const metaController = new AbortController();
    const metaTimeout = setTimeout(() => metaController.abort(), TIMEOUT_MS);

    const metaRes = await fetch(`${GRAPH}/${mediaId}`, {
      headers: { Authorization: `Bearer ${WA_TOKEN}` },
      signal: metaController.signal,
    });

    clearTimeout(metaTimeout);
    console.log(`📊 [fetchMedia] Metadata status=${metaRes.status}`);

    if (!metaRes.ok) {
      const t = await metaRes.text();
      console.error(`❌ [fetchMedia] Metadata error ${metaRes.status}: ${t}`);

      if (metaRes.status === 400 && retryCount < MAX_RETRIES) {
        await new Promise((r) => setTimeout(r, 120));
        return fetchMedia(mediaId, retryCount + 1);
      }
      return null;
    }

    const meta = await metaRes.json();
    if (!meta?.url) return null;

    // 2) Binario
    const binController = new AbortController();
    const binTimeout = setTimeout(() => binController.abort(), TIMEOUT_MS);

    const binRes = await fetch(meta.url, {
      headers: { Authorization: `Bearer ${WA_TOKEN}` },
      signal: binController.signal,
    });

    clearTimeout(binTimeout);
    console.log(`📊 [fetchMedia] Binario status=${binRes.status}`);

    if (!binRes.ok) {
      const t = await binRes.text();
      console.error(`❌ [fetchMedia] Binario error ${binRes.status}: ${t}`);

      if (retryCount < MAX_RETRIES) {
        await new Promise((r) => setTimeout(r, 120));
        return fetchMedia(mediaId, retryCount + 1);
      }
      return null;
    }

    const arr = await binRes.arrayBuffer();
    const buf = Buffer.from(arr);
    const mime = meta.mime_type || "application/octet-stream";

    console.log(`✅ [fetchMedia] OK size=${buf.length} mime=${mime}`);
    return { buf, mime };
  } catch (err) {
    console.error(`💥 [fetchMedia] Error:`, err?.message || err);

    if (
      retryCount < MAX_RETRIES &&
      (err?.name === "AbortError" || err?.code === "ECONNRESET")
    ) {
      await new Promise((r) => setTimeout(r, 200));
      return fetchMedia(mediaId, retryCount + 1);
    }
    return null;
  }
}

/** (NUEVO) Descarga binario desde URL (referral Ads: image_url / thumbnail_url / video_url) */
async function fetchUrlMedia(url, retryCount = 0) {
  if (!url) return null;

  const MAX_RETRIES = 2;
  const TIMEOUT_MS = 6000;

  // límite para no matar serverless con videos enormes
  const MAX_BYTES = Number(process.env.MAX_AD_MEDIA_BYTES || 25 * 1024 * 1024); // 25MB default
  const TRY_VIDEO =
    String(process.env.DOWNLOAD_AD_VIDEO || "").toLowerCase() === "true" ||
    String(process.env.DOWNLOAD_AD_VIDEO || "") === "1";

  console.log(
    `🔍 [fetchUrlMedia] url=${String(url).slice(0, 120)}... intento ${
      retryCount + 1
    }/${MAX_RETRIES + 1}`
  );

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

    // intento 1 sin auth
    let res = await fetch(url, { signal: controller.signal });

    // si no deja, intento 2 con bearer (a veces sirve)
    if ((res.status === 401 || res.status === 403) && WA_TOKEN) {
      res = await fetch(url, {
        signal: controller.signal,
        headers: { Authorization: `Bearer ${WA_TOKEN}` },
      });
    }

    clearTimeout(timeout);

    if (!res.ok) {
      const t = await res.text().catch(() => "");
      console.error(
        `❌ [fetchUrlMedia] error ${res.status}: ${t.slice(0, 200)}`
      );
      if (retryCount < MAX_RETRIES) {
        await new Promise((r) => setTimeout(r, 150));
        return fetchUrlMedia(url, retryCount + 1);
      }
      return null;
    }

    const mime =
      res.headers.get("content-type") || "application/octet-stream";
    const len = Number(res.headers.get("content-length") || 0);

    if (len && len > MAX_BYTES) {
      console.warn(
        `⚠️ [fetchUrlMedia] omitido por tamaño: ${len} > ${MAX_BYTES}`
      );
      return { tooLarge: true, mime, size: len };
    }

    const arr = await res.arrayBuffer();
    const buf = Buffer.from(arr);

    if (buf.length > MAX_BYTES) {
      console.warn(
        `⚠️ [fetchUrlMedia] descargado pero supera MAX_BYTES: ${buf.length} > ${MAX_BYTES}`
      );
      return { tooLarge: true, mime, size: buf.length, TRY_VIDEO };
    }

    return { buf, mime, size: buf.length, TRY_VIDEO };
  } catch (err) {
    console.error(`💥 [fetchUrlMedia] Error:`, err?.message || err);

    if (
      retryCount < MAX_RETRIES &&
      (err?.name === "AbortError" || err?.code === "ECONNRESET")
    ) {
      await new Promise((r) => setTimeout(r, 200));
      return fetchUrlMedia(url, retryCount + 1);
    }
    return null;
  }
}

/** Sube a Storage y devuelve URL firmada larga */
async function saveToStorageAndSign(convId, waMessageId, mime, buf) {
  const ext = (mime.split("/")[1] || "bin").split(";")[0];
  const path = `public/conversations/${convId}/${waMessageId}.${ext}`;
  await bucket.file(path).save(buf, { contentType: mime });
  const [url] = await bucket.file(path).getSignedUrl({
    action: "read",
    expires: "3025-01-01",
  });
  return { path, url };
}

// Diagnóstico temporal: únicamente metadatos técnicos, nunca contenido ni credenciales.
const DIAG_EVENT_FIELDS = new Set(["messages", "smb_message_echoes", "history", "smb_app_state_sync", "account_update", "message_template_status_update", "phone_number_quality_update", "phone_number_name_update"]);
function diagnosticId(value) {
  const id = String(value ?? "").trim();
  return /^\d{8,25}$/.test(id) ? id : null;
}
function diagnosticField(value) {
  return DIAG_EVENT_FIELDS.has(value) ? value : "other";
}
function diagnosticError(error) {
  const code = error?.code;
  const knownCodes = new Set(["permission-denied", "failed-precondition", "unavailable", "deadline-exceeded", "resource-exhausted", "invalid-argument", "not-found", "already-exists", "aborted", "unauthenticated", "internal", "cancelled", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "ERR_MODULE_NOT_FOUND"]);
  const numericCode = (typeof code === "number" || typeof code === "string") && /^\d{1,3}$/.test(String(code));
  return {
    errorName: ["Error", "TypeError", "SyntaxError", "RangeError", "FirebaseError", "GoogleError", "AbortError"].includes(error?.name) ? error.name : "OtherError",
    errorCode: numericCode || knownCodes.has(code) ? String(code) : null,
  };
}
function diagnosticChanges(body, env = process.env) {
  const allowed = new Set(String(env.CHATBOT_ALLOWED_PHONE_IDS || "").split(",").map((id) => id.trim()).filter(Boolean));
  const central = String(env.CRM_CENTRAL_PHONE_ID || "").trim();
  const entries = Array.isArray(body?.entry) ? body.entry : [];
  return entries.flatMap((entry) =>
    (Array.isArray(entry?.changes) ? entry.changes : []).map((change) => {
      const value = change?.value || {};
      const phoneId = String(value?.metadata?.phone_number_id || "").trim();
      return {
        field: diagnosticField(change?.field),
        wabaId: diagnosticId(entry?.id),
        phoneId: diagnosticId(phoneId),
        hasEchoPhoneId: Array.isArray(value.message_echoes) && value.message_echoes.some((echo) => Boolean(diagnosticId(echo?.phone_number_id))),
        incoming: Array.isArray(value.messages) ? value.messages.length : 0,
        echoes: Array.isArray(value.message_echoes) ? value.message_echoes.length : 0,
        statuses: Array.isArray(value.statuses) ? value.statuses.length : 0,
        central: Boolean(central && phoneId === central),
        chatbotAllowed: allowed.has(phoneId),
      };
    })
  );
}
function createWebhookTrace(requestId) {
  let lines = 0;
  let suppressed = 0;
  const always = new Set(["request_received", "signature_rejected", "secret_missing", "body_missing", "body_too_large", "batch_received", "statistics_completed", "chatbot_failed", "request_completed", "request_failed"]);
  return (event, data = {}) => {
    try {
      if (lines >= 100 && !always.has(event)) { suppressed += 1; return; }
      lines += 1;
      // Los llamadores entregan solo contadores, booleanos, estados y IDs empresariales.
      const line = "[WA_DIAG] " + JSON.stringify({ requestId, event, ...data, ...((event === "request_completed" || event === "request_failed") ? { suppressed } : {}) });
      if (event === "request_failed" || event === "chatbot_failed" || event === "secret_missing") console.error(line);
      else if (event === "signature_rejected" || event === "body_missing" || event === "body_too_large") console.warn(line);
      else console.info(line);
    } catch {
      // La instrumentación nunca altera el resultado del procesamiento.
    }
  };
}
const MAX_WEBHOOK_BYTES = 1024 * 1024;
function isRawBody(value) {
  return Buffer.isBuffer(value) || typeof value === "string" || value instanceof Uint8Array;
}

async function readWebhookRawBody(req) {
  if (isRawBody(req.rawBody)) return { raw: Buffer.from(req.rawBody), source: "rawBody" };
  // No acceder a req.body antes de leer el stream: algunos runtimes lo parsean de forma diferida.
  if (typeof req[Symbol.asyncIterator] === "function") {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > MAX_WEBHOOK_BYTES) return { tooLarge: true, source: "stream" };
      chunks.push(buffer);
    }
    if (bytes > 0) return { raw: Buffer.concat(chunks, bytes), source: "stream" };
  }
  // Compatibilidad solo con bytes/texto. Nunca reconstruir JSON desde un objeto parseado.
  const body = req.body;
  if (isRawBody(body)) return { raw: Buffer.from(body), source: "body_bytes" };
  return { raw: null, source: "unavailable" };
}
function safeContentLength(value) {
  if (typeof value !== "string" || !/^\d{1,10}$/.test(value)) return null;
  return Number(value);
}

export const waWebhookDiagnosticsInternals = Object.freeze({ diagnosticChanges, diagnosticError, readWebhookRawBody });

export default async function handler(req, res) {
  cors(res);

  // Verificación de webhook (challenge)
  if (req.method === "GET") {
    const mode = req.query["hub.mode"];
    const token = req.query["hub.verify_token"];
    const challenge = req.query["hub.challenge"];
    if (mode === "subscribe" && token === process.env.META_WA_VERIFY_TOKEN) {
      return res.status(200).send(challenge);
    }
    return res.status(403).send("Forbidden");
  }

  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).send("Method Not Allowed");

  const trace = createWebhookTrace(randomUUID());
  let stage = "signature";
  trace("request_received", {
    hasSignature: Boolean(req.headers?.["x-hub-signature-256"]),
    hasRawBody: Boolean(req.rawBody),
    hasStream: typeof req[Symbol.asyncIterator] === "function",
    contentLength: safeContentLength(req.headers?.["content-length"]),
  });
  try {
    // Rechaza payloads sin firma válida. Solo se puede comprobar si conservamos bytes originales.
    const { createHmac, timingSafeEqual } = await import('node:crypto');
    // Misma normalización que Embedded Signup. Un App Secret de Meta no contiene espacios.
    const configuredSecret = String(process.env.META_APP_SECRET || "");
    const secret = configuredSecret.trim();
    if (!secret) { trace('secret_missing', { httpStatus: 503 }); return res.status(503).send('Meta app secret no configurado'); }
    const sig = req.headers?.['x-hub-signature-256'];
    const formatValid = typeof sig === "string" && /^sha256=[0-9a-f]{64}$/i.test(sig);
    if (!formatValid) {
      trace('signature_rejected', { httpStatus: 403, signaturePresent: Boolean(sig), signatureFormatValid: false, reason: "INVALID_HEADER" });
      return res.status(403).send('Invalid Meta signature');
    }
    const { raw, source, tooLarge } = await readWebhookRawBody(req);
    if (tooLarge || (raw && raw.length > MAX_WEBHOOK_BYTES)) {
      trace('body_too_large', { httpStatus: 413, rawSource: source }); return res.status(413).send('Webhook body too large');
    }
    if (!raw || !raw.length) {
      trace('body_missing', { httpStatus: 503, rawSource: source }); return res.status(503).send('Raw webhook body required to verify signature');
    }
    const declaredLength = safeContentLength(req.headers?.["content-length"]);
    const diagnostics = { bytes: raw.length, rawSource: source, contentLength: declaredLength,
      contentLengthMatches: declaredLength === null ? null : declaredLength === raw.length,
      secretHadOuterWhitespace: configuredSecret !== secret, signatureFormatValid: true };
    trace('raw_body_read', diagnostics);
    const provided = sig.slice(7);
    const expected = createHmac('sha256', secret).update(raw).digest('hex');
    if (!timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(expected, 'hex'))) {
      trace('signature_rejected', { httpStatus: 403, signaturePresent: true, reason: "HMAC_MISMATCH", ...diagnostics });
      return res.status(403).send('Invalid Meta signature');
    }
    trace("signature_verified", { rawSource: source, secretHadOuterWhitespace: configuredSecret !== secret });
    stage = "parse";
    const body = JSON.parse(raw.toString('utf8'));
    const batch = diagnosticChanges(body);
    trace("batch_received", {
      signatureValid: true,
      entryCount: Array.isArray(body?.entry) ? body.entry.length : 0,
      changeCount: batch.length,
      incoming: batch.reduce((sum, item) => sum + item.incoming, 0),
      echoes: batch.reduce((sum, item) => sum + item.echoes, 0),
      statuses: batch.reduce((sum, item) => sum + item.statuses, 0),
      centralConfigured: Boolean(diagnosticId(process.env.CRM_CENTRAL_PHONE_ID)),
      chatbotAllowedCount: batch.filter((item) => item.chatbotAllowed).length,
    });
    for (const item of batch) trace("change_received", item);
    stage = "statistics";
    trace("statistics_started");
    const { processStatisticsOnly } = await import('../lib/waStatisticsOnly.js');
    const statistics = await processStatisticsOnly(body, { trace });
    trace("statistics_completed", {
      inboundIterations: statistics.incoming,
      echoIterations: statistics.echoes,
      unidentified: statistics.unidentified,
      lifecycle: statistics.lifecycle,
    });
    stage = "chatbot";
    try {
      // El filtro aplica exclusivamente a la copia entregada al chatbot. El body
      // completo ya fue procesado por estadísticas y conserva los demás canales.
      const { filterChatbotWebhook } = await import('../lib/chatbotWebhookFilter.js');
      const chatbotBody = filterChatbotWebhook(body, process.env.CHATBOT_ALLOWED_PHONE_IDS);
      const selectedChanges = chatbotBody.entry.reduce((sum, entry) => sum + entry.changes.length, 0);
      trace("chatbot_route", { selectedChanges, excludedChanges: batch.length - selectedChanges });
      if (chatbotBody.entry.length > 0) {
        const { processChatbotWebhook } = await import('../lib/chatbotRuntime.js');
        const chatbotResult = await processChatbotWebhook(chatbotBody);
        trace("chatbot_completed", { processed: chatbotResult?.processed ?? 0, results: Array.isArray(chatbotResult?.results) ? chatbotResult.results.length : 0 });
      } else {
        trace("chatbot_skipped", { reason: "NO_ALLOWED_PHONE" });
      }
    } catch (chatbotError) {
      // El runtime está aislado de estadísticas: un fallo nunca fuerza reintentos
      // del webhook ni duplica atribución comercial.
      trace("chatbot_failed", diagnosticError(chatbotError));
    }
    trace("request_completed", { httpStatus: 200 });
    return res.status(200).send('EVENT_RECEIVED');

    const changes = (Array.isArray(body?.entry) ? body.entry : []).flatMap((entry) =>
      Array.isArray(entry?.changes) ? entry.changes : []
    );

    // Coexistence: Meta publica los mensajes enviados desde WhatsApp Business
    // en el campo smb_message_echoes. Se procesan aparte para no alterar el
    // flujo actual de messages/statuses ni contar dos veces un reintento.
    for (const change of changes) {
      if (change?.field !== "smb_message_echoes") continue;
      const echoValue = change?.value || {};
      const echoes = Array.isArray(echoValue?.message_echoes)
        ? echoValue.message_echoes
        : [];
      for (const rawEcho of echoes) {
        const echo = parseSmbMessageEcho(echoValue, rawEcho);
        if (!echo) {
          console.warn("[waWebhook] smb_message_echoes inválido", {
            hasPhoneId: Boolean(echoValue?.metadata?.phone_number_id || rawEcho?.phone_number_id),
            hasMessageId: Boolean(rawEcho?.id || rawEcho?.message_id),
          });
          continue;
        }
        const result = await recordConfirmedSellerResponse({
          phone: echo.phone,
          phoneId: echo.phoneId,
          messageId: echo.messageId,
          occurredAt: echo.occurredAt,
          source: "whatsapp_business_app",
          type: echo.type,
          text: echo.text,
          raw: echo.raw,
        });
        console.log("[waWebhook] smb_message_echoes procesado", result);
      }
    }

    const standardChange = changes.find(
      (change) =>
        change?.field !== "smb_message_echoes" &&
        (Array.isArray(change?.value?.messages) || Array.isArray(change?.value?.statuses))
    );
    const value = standardChange?.value;
    if (!value) return res.status(200).send("EVENT_RECEIVED");

    const meta = value.metadata || {};
    const phoneId = meta.phone_number_id || null;
    const phoneDisplay = meta.display_phone_number || null;
    const phoneDisplayE164 = normalizeE164AR(phoneDisplay);

    // ===== MENSAJES ENTRANTES =====
    for (const m of value.messages || []) {
      const contactPhone = normalizeE164AR(m.from);
      const convId = await resolveInboundConversationId({
        db,
        contactPhone,
        phoneId,
      });

      const waMessageId = m.id;
      const tsSec = Number(m.timestamp || Math.floor(Date.now() / 1000));
      const eventTsMs = Number.isFinite(tsSec) ? tsSec * 1000 : Date.now();
      const text = extractTextFromMessage(m);
      const inboundProfileName = getInboundProfileName(value, m, contactPhone);

      if (!contactPhone || !convId || !waMessageId) {
        console.warn("[waWebhook] skip message missing convId/waMessageId", {
          convId,
          contactPhone,
          waMessageId,
        });
        continue;
      }

      const convRef = db.collection("conversations").doc(convId);

      // contact
      const contactDocIds = buildContactDocIds({
        conversationId: convId,
        normalizedPhone: contactPhone,
      });
      const contactSnap = await db.collection("contacts").doc(convId).get();

      const contactData = {
        phone: contactPhone,
        waId: digits(contactPhone),
        conversationId: convId,
        scopedPhoneNumberId: phoneId || null,
        updatedAt: FieldValue.serverTimestamp(),
        optIn: true,
        optInAt: FieldValue.serverTimestamp(),
        lastInboundPhoneId: phoneId || null,
        ...(inboundProfileName
          ? {
              profileName: inboundProfileName,
              name: inboundProfileName,
              displayName: inboundProfileName,
              lastInboundContactName: inboundProfileName,
            }
          : {}),
      };

      if (!contactSnap.exists) {
        contactData.createdAt = FieldValue.serverTimestamp();
      }

      for (const contactDocId of contactDocIds) {
        await db
          .collection("contacts")
          .doc(contactDocId)
          .set(stripUndefined(contactData), { merge: true });
      }

      // conversation + auto-assign: ✅ transaction (evita carreras)
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(convRef);
        const crmEventRef = getCrmEventRef(`meta_in_${waMessageId}`);
        const crmEventSnap = await tx.get(crmEventRef);
        const isNew = !snap.exists;

        const currentAssignedUid = String(snap.get("assignedToUid") || "").trim();
        const currentAssignedEmail = String(snap.get("assignedToEmail") || "")
          .trim()
          .toLowerCase();
        const hasOwner = !!currentAssignedUid || !!currentAssignedEmail;

        const now = FieldValue.serverTimestamp();
        const eventDate = new Date(eventTsMs);
        let eventAssignedUid = currentAssignedUid || null;
        let eventAssignedEmail = currentAssignedEmail || null;

        const prevLastMsgTs = Number(snap.get("lastMessageTsMs") || 0);
        const prevLastInboundTs = Number(snap.get("lastInboundTsMs") || 0);

        const shouldUpdateLastMessage = eventTsMs >= prevLastMsgTs;
        const shouldUpdateLastInbound = eventTsMs >= prevLastInboundTs;

        const baseConv = {
          contactId: contactPhone,
          clientPhone: contactPhone,
          conversationId: convId,
          scopedPhoneNumberId: phoneId || null,

          // inbound meta
          lastInboundPhoneId: phoneId || null,
          ...(phoneDisplay ? { lastInboundDisplayRaw: String(phoneDisplay) } : {}),
          ...(phoneDisplayE164 ? { lastInboundDisplay: phoneDisplayE164 } : {}),
          ...(inboundProfileName
            ? {
                profileName: inboundProfileName,
                displayName: inboundProfileName,
                contactName: inboundProfileName,
                lastInboundContactName: inboundProfileName,
              }
            : {}),

          // opt-in
          optIn: true,
          optInAt: now,

          updatedAt: now,
        };

        if (isNew) {
          baseConv.createdAt = now;
          baseConv.firstInboundAt = eventDate;
        }

        if (shouldUpdateLastInbound) {
          baseConv.lastInboundAt = eventDate;
          baseConv.lastInboundTsMs = eventTsMs;
        }

        if (shouldUpdateLastMessage) {
          baseConv.lastMessageAt = eventDate;
          baseConv.lastMessageText = text || "";
          baseConv.lastMessageDirection = "in";
          baseConv.lastMessageType = m.type || "text";
          baseConv.lastMessageId = waMessageId;
          baseConv.lastMessageTsMs = eventTsMs;
        }

        tx.set(convRef, stripUndefined(baseConv), { merge: true });

        // 1) Casillas compartidas (Córdoba / Villa María): no auto-asignar.
        if (isSharedManualInboxPhone(phoneId)) {
          if (isNew || !hasOwner) {
            console.log("Inbox compartida con asignación manual", {
              convId,
              contactPhone,
              phoneId,
              reason: isNew ? "new-conversation" : "unassigned-conversation",
            });
          } else {
            console.log("Inbox compartida conservó asignación existente", {
              convId,
              contactPhone,
              phoneId,
              currentAssignedToUid: currentAssignedUid || null,
              currentAssignedToEmail: currentAssignedEmail || null,
            });
          }
        }
        // 2) Resto: mantener lógica actual de auto-ruteo por área
        else if (!hasOwner) {
          const route = pickAreaAssignee({
            e164: contactPhone,
            display: phoneDisplay || null,
          });

          if (route?.uid) {
            const assignPayload = {
              assignedToUid: route.uid,
              ...(route.name ? { assignedToName: route.name } : {}),
              ...(route.email ? { assignedToEmail: route.email } : {}),
              assignedAt: now,
            };
            tx.set(convRef, stripUndefined(assignPayload), { merge: true });
            eventAssignedUid = route.uid;
            eventAssignedEmail = route.email || null;

            console.log("Auto-asignada por área", {
              convId,
              contactPhone,
              area: route.area,
              to: route.uid,
            });
          }
        }

        if (!crmEventSnap.exists) {
          const { patch: crmPatch } = buildInboundCrmPatch({
            data: snap.exists ? snap.data() || {} : {},
            isNew,
            occurredAt: eventDate,
            message: m,
            value,
          });
          tx.set(convRef, stripUndefined(crmPatch), { merge: true });
          tx.create(
            crmEventRef,
            stripUndefined(
              buildInboundEvent({
                eventKey: `meta_in_${waMessageId}`,
                conversationId: convId,
                contactPhone,
                message: m,
                value,
                isNew,
                assignedToUid: eventAssignedUid,
                assignedToEmail: eventAssignedEmail,
                occurredAt: eventDate,
              })
            )
          );
        }
      });

      // message base
      const messageData = {
        direction: "in",
        type: m.type || "text",
        text,
        ...(inboundProfileName ? { profileName: inboundProfileName } : {}),
        timestamp: new Date(eventTsMs),
        businessPhoneId: phoneId,
        businessDisplay: phoneDisplay,
        raw: m,
        rawWebhookSnapshot: {
          contacts: Array.isArray(value?.contacts) ? value.contacts : [],
          metadata: value?.metadata || null,
        },
      };

      // =========================
      // (NUEVO) REFERRAL ADS (click-to-whatsapp)
      // =========================
      if (m.referral) {
        const r = m.referral;

        // guardo metadata del anuncio
        messageData.referral = stripUndefined({
          sourceUrl: r.source_url || null,
          sourceType: r.source_type || null, // "ad" | "post"
          sourceId: r.source_id || null,
          headline: r.headline || null,
          body: r.body || null,
          mediaType: r.media_type || null, // "image" | "video"
          imageUrl: r.image_url || null,
          videoUrl: r.video_url || null,
          thumbnailUrl: r.thumbnail_url || null,
        });

        // para preview/listado si el texto viene vacío
        if (
          (!messageData.text || String(messageData.text).trim() === "") &&
          (r.headline || r.body)
        ) {
          messageData.text = r.body || r.headline || messageData.text;
          messageData.textPreview = `📣 Anuncio: ${r.headline || r.body}`.slice(
            0,
            200
          );
        }

        // descarga best-effort a Storage (imagen o thumbnail del video)
        try {
          const mediaType = String(r.media_type || "").toLowerCase();
          const wantsVideoDownload =
            String(process.env.DOWNLOAD_AD_VIDEO || "").toLowerCase() ===
              "true" || String(process.env.DOWNLOAD_AD_VIDEO || "") === "1";

          let savedImage = null;
          let savedThumb = null;
          let savedVideo = null;

          // 1) Imagen del anuncio
          if (mediaType === "image" && r.image_url) {
            const file = await fetchUrlMedia(r.image_url);
            if (file?.tooLarge) {
              messageData.referralMediaError = "AD_IMAGE_TOO_LARGE";
            } else if (file?.buf) {
              savedImage = await saveToStorageAndSign(
                convId,
                `${waMessageId}_ad_image`,
                file.mime,
                file.buf
              );
            }
          }

          // 2) Video: siempre intento thumbnail (para mostrar en UI)
          if (mediaType === "video") {
            const thumbUrl = r.thumbnail_url || null;
            if (thumbUrl) {
              const file = await fetchUrlMedia(thumbUrl);
              if (file?.tooLarge) {
                messageData.referralMediaError = "AD_THUMB_TOO_LARGE";
              } else if (file?.buf) {
                savedThumb = await saveToStorageAndSign(
                  convId,
                  `${waMessageId}_ad_thumb`,
                  file.mime,
                  file.buf
                );
              }
            }

            // 3) Video completo (OPCIONAL, puede ser grande)
            if (wantsVideoDownload && r.video_url) {
              const file = await fetchUrlMedia(r.video_url);
              if (file?.tooLarge) {
                messageData.referralMediaError = "AD_VIDEO_TOO_LARGE";
              } else if (file?.buf) {
                savedVideo = await saveToStorageAndSign(
                  convId,
                  `${waMessageId}_ad_video`,
                  file.mime,
                  file.buf
                );
              }
            }
          }

          // guardo lo almacenado (si hubo)
          const stored = stripUndefined({
            image: savedImage
              ? { path: savedImage.path, url: savedImage.url }
              : undefined,
            thumbnail: savedThumb
              ? { path: savedThumb.path, url: savedThumb.url }
              : undefined,
            video: savedVideo
              ? { path: savedVideo.path, url: savedVideo.url }
              : undefined,
          });

          if (stored && Object.keys(stored).length) {
            messageData.referralStored = stored;

            // helper para UI: un "previewUrl" directo
            const previewUrl = stored.image?.url || stored.thumbnail?.url || null;

            if (previewUrl) {
              messageData.referralPreviewUrl = previewUrl;
            }
          } else {
            // si no guardé nada, igual puedo mostrar el link original en UI
            const previewUrl = r.image_url || r.thumbnail_url || null;
            if (previewUrl) messageData.referralPreviewUrl = previewUrl;
          }
        } catch (e) {
          console.error("[referral] error descargando media del anuncio:", e);
          messageData.referralMediaError = "AD_MEDIA_DOWNLOAD_FAILED";
        }
      }

      // === CONTACTS ===
      if (m.type === "contacts") {
        const c = Array.isArray(m.contacts) ? m.contacts[0] : undefined;

        const formatted = c?.name?.formatted_name;
        const first = c?.name?.first_name;
        const last = c?.name?.last_name;
        const name =
          (formatted || [first, last].filter(Boolean).join(" ")).trim() || null;

        const ph =
          c?.phones?.[0]?.wa_id ||
          c?.phones?.[0]?.phone ||
          c?.phones?.[0]?.value ||
          "";
        const phone = ph ? normalizeE164AR(ph) : null;

        messageData.contact = stripUndefined({ name, phone, raw: c });

        if (!messageData.text || messageData.text.trim() === "") {
          const parts = [name, phone].filter(Boolean);
          messageData.text = parts.length
            ? `📇 Contacto: ${parts.join(" · ")}`
            : "📇 Contacto";
        }
        messageData.textPreview = messageData.text;
      }

      // === IMAGEN ===
      if (m.type === "image") {
        const imgId = m.image?.id || null;
        const imgLink = m.image?.link || null;

        let saved = null;
        if (imgId) {
          try {
            const file = await fetchMedia(imgId);
            if (file) {
              saved = await saveToStorageAndSign(
                convId,
                waMessageId,
                file.mime,
                file.buf
              );
            }
          } catch (error) {
            console.error("🖼️ ERROR downloading/saving image:", error);
          }
        }

        const media = {
          kind: "image",
          ...(saved?.path ? { path: saved.path } : {}),
          ...((saved?.url || imgLink) ? { url: saved?.url || imgLink } : {}),
          ...(m.image?.mime_type ? { mime: m.image.mime_type } : {}),
        };

        if (!media.url) {
          messageData.media = { kind: "image" };
          messageData.hasMedia = true;
          messageData.mediaError = "DOWNLOAD_FAILED_EXPIRED";
        } else {
          messageData.media = media;
          messageData.mediaUrl = media.url;
        }
      }

      // === AUDIO ===
      if (m.type === "audio") {
        const audId = m.audio?.id || null;
        const audLink = m.audio?.link || null;

        let saved = null;
        if (audId) {
          try {
            const file = await fetchMedia(audId);
            if (file) {
              saved = await saveToStorageAndSign(
                convId,
                waMessageId,
                file.mime,
                file.buf
              );
            }
          } catch (e) {
            console.error("audio error:", e);
          }
        }

        const media = {
          kind: "audio",
          ...(Boolean(m.audio?.voice) ? { voice: true } : {}),
          ...(Number.isFinite(m.audio?.duration)
            ? { duration: Number(m.audio.duration) }
            : {}),
          ...(m.audio?.mime_type ? { mime: m.audio.mime_type } : {}),
          ...(saved?.path ? { path: saved.path } : {}),
          ...((saved?.url || audLink) ? { url: saved?.url || audLink } : {}),
        };

        messageData.media = Object.keys(media).length ? media : { kind: "audio" };
        if (media.url) messageData.mediaUrl = media.url;
      }

      // === DOCUMENT ===
      if (m.type === "document") {
        const docId = m.document?.id || null;
        const docLink = m.document?.link || null;

        let saved = null;
        if (docId) {
          try {
            const file = await fetchMedia(docId);
            if (file) {
              saved = await saveToStorageAndSign(
                convId,
                waMessageId,
                file.mime,
                file.buf
              );
            }
          } catch (error) {
            console.error("📄 ERROR downloading/saving document:", error);
          }
        }

        const media = {
          kind: "document",
          ...(m.document?.filename ? { filename: m.document.filename } : {}),
          ...(saved?.path ? { path: saved.path } : {}),
          ...((saved?.url || docLink) ? { url: saved?.url || docLink } : {}),
          ...(m.document?.mime_type ? { mime: m.document.mime_type } : {}),
        };

        if (!media.url) {
          messageData.media = {
            kind: "document",
            ...(media.filename ? { filename: media.filename } : {}),
          };
          messageData.hasMedia = true;
          messageData.mediaError = "DOWNLOAD_FAILED_EXPIRED";
        } else {
          messageData.media = media;
          messageData.mediaUrl = media.url;
        }
      }

      // === VIDEO ===
      if (m.type === "video") {
        const vidId = m.video?.id || null;
        const vidLink = m.video?.link || null;

        let saved = null;
        if (vidId) {
          try {
            const file = await fetchMedia(vidId);
            if (file) {
              saved = await saveToStorageAndSign(
                convId,
                waMessageId,
                file.mime,
                file.buf
              );
            }
          } catch (e) {
            console.error("video error:", e);
          }
        }

        const media = {
          kind: "video",
          ...(m.video?.filename ? { filename: m.video.filename } : {}),
          ...(m.video?.mime_type ? { mime: m.video.mime_type } : {}),
          ...(Number.isFinite(m.video?.duration)
            ? { duration: Number(m.video.duration) }
            : {}),
          ...(saved?.path ? { path: saved.path } : {}),
          ...((saved?.url || vidLink) ? { url: saved?.url || vidLink } : {}),
        };

        messageData.media = Object.keys(media).length ? media : { kind: "video" };
        if (media.url) messageData.mediaUrl = media.url;
      }

      // === LOCATION ===
      if (m.type === "location") {
        const lat = Number(m?.location?.latitude);
        const lng = Number(m?.location?.longitude);
        const name = m?.location?.name || null;
        const address = m?.location?.address || null;
        const gmaps =
          Number.isFinite(lat) && Number.isFinite(lng)
            ? `https://www.google.com/maps?q=${lat},${lng}`
            : null;

        messageData.location = stripUndefined({
          lat,
          lng,
          ...(name ? { name } : {}),
          ...(address ? { address } : {}),
          ...(gmaps ? { url: gmaps } : {}),
        });

        messageData.type = "location";
        messageData.textPreview = address || name || "Ubicación";
        messageData.media = { kind: "location" };
      }

      // === STICKER ===
      if (m.type === "sticker") {
        const stkId = m.sticker?.id || null;
        let saved = null;

        if (stkId) {
          try {
            const file = await fetchMedia(stkId);
            if (file) {
              saved = await saveToStorageAndSign(
                convId,
                waMessageId,
                file.mime,
                file.buf
              );
            }
          } catch (e) {
            console.error("sticker error:", e);
          }
        }

        const media = {
          kind: "sticker",
          ...(saved?.path ? { path: saved.path } : {}),
          ...(saved?.url ? { url: saved.url } : {}),
        };

        messageData.media = Object.keys(media).length ? media : { kind: "sticker" };
      }

      // === REACTION ===
      if (m.type === "reaction") {
        messageData.type = "reaction";
        messageData.reaction = stripUndefined({
          emoji: m.reaction?.emoji || null,
          toMessageId: m.reaction?.message_id || null,
        });
        messageData.textPreview = `❤️ reacción: ${m.reaction?.emoji || ""}`.trim();
      }

      // === reply del CLIENTE (context.id → replyTo) ===
      try {
        const ctxWamid = m?.context?.id || null;
        if (ctxWamid) {
          const replyTo = {
            id: ctxWamid,
            wamid: ctxWamid,
            type: "text",
            text: "",
            snippet: "",
            from: null,
            createdAt: null,
          };

          try {
            const ref = convRef.collection("messages").doc(ctxWamid);
            const snap = await ref.get();
            if (snap.exists) {
              const orig = snap.data() || {};
              replyTo.type =
                orig?.media?.kind ||
                orig?.type ||
                (orig?.image ? "image" : orig?.audio ? "audio" : "text");

              const visible = (
                orig?.textPreview ||
                orig?.text ||
                orig?.body ||
                orig?.caption ||
                ""
              ).toString();

              replyTo.text = visible.slice(0, 200);
              replyTo.snippet = replyTo.text;
              replyTo.from =
                orig?.from || (orig?.direction === "out" ? "agent" : "client");
              replyTo.createdAt = orig?.timestamp || null;
            }
          } catch {}

          messageData.replyTo = stripUndefined(replyTo);
        }
      } catch (e) {
        console.error("replyTo mapping error:", e);
      }

      // Limpieza mime vacío
      if (
        messageData?.media &&
        "mime" in (messageData.media || {}) &&
        (messageData.media.mime == null || messageData.media.mime === "")
      ) {
        delete messageData.media.mime;
      }

      // ✅ guardar mensaje (SIN stringify)
      const cleanMessage = stripUndefined(messageData);

      await convRef
        .collection("messages")
        .doc(waMessageId)
        .set(cleanMessage, { merge: true });

      // 🔔 PUSH FCM + ✉️ EMAIL (si hay asignado)
      try {
        const snap2 = await convRef.get();
        const assignedToUid = snap2.get("assignedToUid");
        const assignedToEmailInConv = snap2.get("assignedToEmail") || null;

        if (assignedToUid) {
          const pushDoc = await db.doc(`users/${assignedToUid}/meta/push`).get();
          const tokens = pushDoc.exists ? pushDoc.get("tokens") || [] : [];

          const FRONTEND_BASE =
            process.env.FRONTEND_BASE_URL ||
            (process.env.VERCEL_ENV === "production"
              ? "https://crmhogarcril.com"
              : "http://localhost:5174");

          const url = `${FRONTEND_BASE}/home/${encodeURIComponent(convId)}`;

          // PUSH
          if (tokens.length) {
            const admin = (await import("firebase-admin")).default;

            const pushBody =
              text ||
              cleanMessage?.textPreview ||
              cleanMessage?.referral?.headline ||
              (cleanMessage?.media?.kind
                ? `[${cleanMessage.media.kind}]`
                : "Toca para abrir la conversación");

            const resp = await admin.messaging().sendEachForMulticast({
              tokens,
              notification: {
                title: "Nuevo mensaje",
                body: String(pushBody).slice(0, 120),
              },
              data: { url, conversationId: convId },
              webpush: { fcmOptions: { link: url } },
            });

            const invalid = [];
            resp.responses.forEach((r, i) => {
              if (!r.success) invalid.push(tokens[i]);
            });

            if (invalid.length) {
              await db.doc(`users/${assignedToUid}/meta/push`).set(
                { tokens: tokens.filter((t) => !invalid.includes(t)) },
                { merge: true }
              );
            }
          }

          // EMAIL (best-effort)
          try {
            let to = assignedToEmailInConv;
            if (!to) {
              const u = await db.collection("users").doc(String(assignedToUid)).get();
              to = u.exists
                ? (u.get("email") || u.get("assignedToEmail") || null)
                : null;
            }

            if (to) {
              const who = convId;

              const preview =
                text ||
                cleanMessage?.textPreview ||
                cleanMessage?.referral?.headline ||
                (cleanMessage?.media?.kind
                  ? `[${cleanMessage.media.kind}]`
                  : "Nuevo mensaje");

              // Si viene referral, agrego una mini-sección con la imagen/thumbnail del anuncio (si la tengo)
              const adImg =
                cleanMessage?.referralStored?.image?.url ||
                cleanMessage?.referralStored?.thumbnail?.url ||
                cleanMessage?.referralPreviewUrl ||
                null;

              const adBlock = cleanMessage?.referral
                ? `
                  <hr style="border:none;border-top:1px solid #e5e7eb;margin:14px 0" />
                  <p><strong>Origen: Anuncio</strong></p>
                  ${
                    cleanMessage.referral.headline
                      ? `<p><b>Título:</b> ${String(cleanMessage.referral.headline).replace(/</g, "&lt;")}</p>`
                      : ""
                  }
                  ${
                    cleanMessage.referral.body
                      ? `<p><b>Texto:</b> ${String(cleanMessage.referral.body).replace(/</g, "&lt;")}</p>`
                      : ""
                  }
                  ${adImg ? `<p><img src="${adImg}" alt="Anuncio" style="max-width:420px;border-radius:10px" /></p>` : ""}
                `
                : "";

              await sendEmail({
                to,
                subject: `Nuevo mensaje de ${who}`,
                html: `
                  <div style="font-family:system-ui,Segoe UI,Roboto,Arial,sans-serif;line-height:1.45">
                    <p><strong>Nuevo mensaje entrante</strong></p>
                    <p><b>Conversación:</b> ${who}</p>
                    <p><b>Texto:</b> ${String(preview).replace(/</g, "&lt;")}</p>
                    ${adBlock}
                    <p>
                      <a href="${url}" style="display:inline-block;padding:10px 14px;background:#2E7D32;color:#fff;text-decoration:none;border-radius:6px">
                        Abrir conversación
                      </a>
                    </p>
                    <p style="color:#6b7280;font-size:12px">Si el botón no funciona, copia y pega:<br>${url}</p>
                  </div>
                `.trim(),
              });
            } else {
              console.log("[email] omitido: no hay email para assignedToUid=", assignedToUid);
            }
          } catch (e) {
            console.error("[email] error enviando mail al vendedor:", e);
          }
        }
      } catch (err) {
        console.error("🔔 notify/email error:", err);
      }
    }

    // ===== ESTADOS =====
    for (const s of value.statuses || []) {
      const contactPhone = normalizeE164AR(s.recipient_id);
      if (!contactPhone || !s?.id) continue;

      const statusAt = s.timestamp ? new Date(Number(s.timestamp) * 1000) : null;
      const resolved = await resolveConversationContext(db, {
        rawPhone: contactPhone,
        phoneId,
        preferScopedId: true,
      });

      const targetConversationId =
        resolved?.conversationId ||
        buildScopedConversationId(contactPhone, phoneId);

      if (!targetConversationId) continue;

      await db
        .collection("conversations")
        .doc(targetConversationId)
        .collection("messages")
        .doc(s.id)
        .set(
          stripUndefined({
            status: s.status,
            statusTimestamp: FieldValue.serverTimestamp(),
            ...(statusAt ? { statusAt } : {}),
            rawStatus: s,
          }),
          { merge: true }
        );
    }

    return res.status(200).send("EVENT_RECEIVED");
  } catch (e) {
    if (stage === "signature") {
      trace("request_failed", { stage, httpStatus: 503, ...diagnosticError(e) });
      return res.status(503).send("Webhook signature verification unavailable");
    }
    // Se conserva el ACK actual después de validar firma, sin cambiar reintentos en producción.
    trace("request_failed", { stage, httpStatus: 200, acknowledgedDespiteError: true, ...diagnosticError(e) });
    return res.status(200).send("EVENT_RECEIVED");
  }
}

// El cuerpo debe preservarse byte a byte para verificar X-Hub-Signature-256.
export const config = { api: { bodyParser: false } };
