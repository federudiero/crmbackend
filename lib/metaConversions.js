import { createHash, randomUUID } from "node:crypto";
import admin, { db, FieldValue } from "./firebaseAdmin.js";

const COLLECTION = "metaConversionEvents";
const ATTRIBUTION_COLLECTION = "crmOpportunityAttributionEvidence";
const CONFIRMATION_COLLECTION = "crmSaleConfirmations";
const LEASE_MS = 60_000;
const MANUAL_BATCH_LIMIT = 10;
const RETRYABLE_META_CODES = new Set([1, 2, 4, 17, 32, 613, 80004]);
const BATCH_RETRY_STATUSES = new Set(["pending", "retry_pending", "sending", "ready_disabled", "configuration_required", "test_sent"]);

const clean = (value, max = 500) => String(value ?? "").trim().slice(0, max);

function asDate(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value?.toDate === "function") {
    try { return value.toDate(); } catch { return null; }
  }
  if (typeof value?.toMillis === "function") {
    try { return new Date(value.toMillis()); } catch { return null; }
  }
  if (typeof value === "object" && Number.isFinite(value?._seconds)) return new Date(value._seconds * 1000);
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function conversionConfig(env = process.env) {
  const enabled = String(env.META_CONVERSIONS_ENABLED || "").toLowerCase() === "true";
  const apiVersion = clean(env.META_GRAPH_API_VERSION || "v27.0", 20);
  const defaultToken = clean(env.META_CONVERSIONS_ACCESS_TOKEN, 10_000);
  const partnerAgent = clean(env.META_CONVERSIONS_PARTNER_AGENT, 200);
  const testEventCode = clean(env.META_CONVERSIONS_TEST_EVENT_CODE, 200);
  let routes = [];
  let configError = null;
  try {
    const parsed = JSON.parse(env.META_CONVERSIONS_DATASETS_JSON || "[]");
    if (!Array.isArray(parsed)) throw new Error("debe ser un arreglo JSON");
    routes = parsed.map((item) => ({
      datasetId: clean(item?.datasetId, 100),
      wabaId: clean(item?.wabaId, 100),
      phoneNumberIds: Array.isArray(item?.phoneNumberIds)
        ? item.phoneNumberIds.map((value) => clean(value, 100)).filter(Boolean)
        : [clean(item?.phoneNumberId, 100)].filter(Boolean),
      tokenEnv: /^META_CONVERSIONS_[A-Z0-9_]+$/.test(clean(item?.tokenEnv, 120))
        ? clean(item.tokenEnv, 120)
        : null,
    })).filter((item) => /^\d{5,40}$/.test(item.datasetId));
  } catch (error) {
    configError = clean(error?.message || error, 300);
  }
  return { enabled, apiVersion, defaultToken, partnerAgent, testEventCode, routes, configError, env };
}

function findRoute(config, data = {}) {
  const phoneNumberId = clean(data.wabaPhoneId || data.businessPhoneId || data.phoneNumberId, 100);
  const wabaId = clean(data.wabaId || data.whatsappBusinessAccountId, 100);
  const route = config.routes.find((item) => phoneNumberId && item.phoneNumberIds.includes(phoneNumberId))
    || config.routes.find((item) => wabaId && item.wabaId === wabaId)
    || null;
  if (!route) return null;
  const accessToken = route.tokenEnv ? clean(config.env[route.tokenEnv], 10_000) : config.defaultToken;
  return { ...route, accessToken };
}

export function metaPurchaseEventId(data = {}, conversationId = "") {
  const opportunityId = clean(data.opportunityId || data.operationalCycleId || conversationId, 500);
  return `crm_purchase_${createHash("sha256").update(opportunityId).digest("hex").slice(0, 40)}`;
}

export function metaOpportunityDocumentId(data = {}, conversationId = "") {
  const opportunityId = clean(data.opportunityId || data.operationalCycleId || conversationId, 500);
  return `opp_${createHash("sha256").update(opportunityId).digest("hex").slice(0, 40)}`;
}

export function evaluateMetaPurchase(data = {}, { conversationId = "", now = new Date() } = {}) {
  const sold = data.sold === true || data.crmOutcome === "Vendido" || clean(data.gestionStatus, 80).toLowerCase() === "vendido";
  const amount = Number(data.crmConfirmedRevenueAmount);
  const currency = clean(data.crmConfirmedRevenueCurrency, 12).toUpperCase();
  const referral = data.firstReferral || data.referral || {};
  const ctwaClid = clean(referral.ctwa_clid || referral.ctwaClid, 500);
  const wabaId = clean(data.wabaId || data.whatsappBusinessAccountId, 100);
  const opportunityId = clean(data.opportunityId || data.operationalCycleId, 500);
  const eventDate = asDate(data.crmConfirmedRevenueAt);
  const eventDateIsExplicit = data.crmConfirmedRevenueAtIsExplicit === true;
  const missing = [];
  if (!sold) missing.push("confirmed_sale");
  if (!(Number.isFinite(amount) && amount > 0)) missing.push("confirmed_revenue");
  if (!/^[A-Z]{3}$/.test(currency)) missing.push("currency");
  if (!ctwaClid) missing.push("ctwa_clid");
  if (!wabaId) missing.push("waba_id");
  if (!opportunityId) missing.push("opportunity_id");
  if (!eventDate || !eventDateIsExplicit || eventDate.getTime() > now.getTime() + 60_000) missing.push("sale_event_time");
  return {
    eligible: missing.length === 0,
    missing,
    sold,
    amount: Number.isFinite(amount) ? amount : null,
    currency: currency || null,
    ctwaClid: ctwaClid || null,
    wabaId: wabaId || null,
    opportunityId: opportunityId || null,
    eventDate,
    eventId: opportunityId ? metaPurchaseEventId(data, conversationId) : null,
  };
}

export function buildMetaPurchasePayload(data, options = {}) {
  const evaluation = evaluateMetaPurchase(data, options);
  if (!evaluation.eligible) return { evaluation, payload: null };
  return {
    evaluation,
    payload: {
      event_name: "Purchase",
      event_time: Math.floor(evaluation.eventDate.getTime() / 1000),
      event_id: evaluation.eventId,
      action_source: "business_messaging",
      messaging_channel: "whatsapp",
      user_data: {
        whatsapp_business_account_id: evaluation.wabaId,
        ctwa_clid: evaluation.ctwaClid,
      },
      custom_data: {
        value: evaluation.amount,
        currency: evaluation.currency,
        order_id: evaluation.opportunityId,
      },
    },
  };
}

function publicState(record, evaluation, config, route) {
  if (record) {
    return {
      status: record.status || "pending",
      eventId: record.eventId || evaluation.eventId,
      attempts: Number(record.attempts) || 0,
      sentAt: record.sentAt || null,
      testSentAt: record.testSentAt || null,
      deliveryMode: record.deliveryMode || null,
      lastAttemptAt: record.lastAttemptAt || null,
      nextRetryAt: record.nextRetryAt || null,
      errorCode: record.errorCode || null,
      errorMessage: record.errorMessage || null,
      featureEnabled: config.enabled,
      canRetry: ["failed", "retry_pending", "uncertain"].includes(record.status),
    };
  }
  return {
    status: !evaluation.eligible ? "not_eligible"
      : !route?.datasetId || !config.partnerAgent ? "configuration_required"
      : !config.enabled ? "ready_disabled"
      : !route.accessToken ? "configuration_required"
      : "ready",
    missing: evaluation.missing,
    eventId: evaluation.eventId,
    featureEnabled: config.enabled,
    canRetry: false,
  };
}

function summaryPatch(state) {
  return {
    metaPurchaseConversion: {
      status: state.status,
      eventId: state.eventId || null,
      attempts: Number(state.attempts) || 0,
      sentAt: state.sentAt || null,
      testSentAt: state.testSentAt || null,
      deliveryMode: state.deliveryMode || null,
      lastAttemptAt: state.lastAttemptAt || null,
      nextRetryAt: state.nextRetryAt || null,
      errorCode: state.errorCode || null,
      errorMessage: state.errorMessage || null,
      updatedAt: FieldValue.serverTimestamp(),
    },
  };
}

async function stageConversion({ conversationId, trigger, actor }) {
  const conversationRef = db.collection("conversations").doc(conversationId);
  const config = conversionConfig();
  return db.runTransaction(async (tx) => {
    const conversationSnap = await tx.get(conversationRef);
    if (!conversationSnap.exists) throw Object.assign(new Error("Conversación inexistente"), { statusCode: 404 });
    const data = conversationSnap.data() || {};
    const secureId = metaOpportunityDocumentId(data, conversationId);
    const [confirmationSnap, attributionSnap] = await Promise.all([
      tx.get(db.collection(CONFIRMATION_COLLECTION).doc(secureId)),
      tx.get(db.collection(ATTRIBUTION_COLLECTION).doc(secureId)),
    ]);
    const confirmation = confirmationSnap.exists && confirmationSnap.get("conversationId") === conversationId
      ? confirmationSnap.data() || {}
      : {};
    const attribution = attributionSnap.exists && attributionSnap.get("conversationId") === conversationId
      ? attributionSnap.data() || {}
      : {};
    const secureOpportunityId = confirmation.opportunityId
      && confirmation.opportunityId === attribution.opportunityId
      ? clean(confirmation.opportunityId, 500)
      : "";
    const trustedData = {
      sold: confirmation.saleByStatus === true,
      gestionStatus: confirmation.saleByStatus === true ? "vendido" : "",
      crmOutcome: confirmation.saleByOutcome === true ? "Vendido" : "",
      opportunityId: secureOpportunityId,
      crmConfirmedRevenueAmount: confirmation.revenueAmount,
      crmConfirmedRevenueCurrency: confirmation.revenueCurrency,
      crmConfirmedRevenueAt: confirmation.revenueAt,
      crmConfirmedRevenueAtIsExplicit: confirmation.revenueAtIsExplicit === true,
      wabaId: attribution.wabaId,
      wabaPhoneId: attribution.wabaPhoneId,
      firstReferral: attribution.ctwaClid ? {
        source_id: attribution.sourceId || null,
        ctwa_clid: attribution.ctwaClid,
      } : null,
    };
    const { evaluation, payload } = buildMetaPurchasePayload(trustedData, { conversationId });
    const route = findRoute(config, trustedData);
    const eventRef = evaluation.eventId ? db.collection(COLLECTION).doc(evaluation.eventId) : null;
    const eventSnap = eventRef ? await tx.get(eventRef) : null;
    const existing = eventSnap?.exists ? eventSnap.data() || {} : null;
    if (existing?.status === "sent") {
      return { state: publicState(existing, evaluation, config, route), config, route, payload: existing.payload || payload };
    }
    if (!evaluation.eligible) {
      const state = publicState(null, evaluation, config, route);
      tx.set(conversationRef, summaryPatch(state), { merge: true });
      return { state, config, route: null, payload: null };
    }

    if (!existing) {
      const status = !route?.datasetId || !config.partnerAgent ? "configuration_required"
        : !config.enabled ? "ready_disabled"
        : !route.accessToken ? "configuration_required"
        : "pending";
      const record = {
        eventId: evaluation.eventId,
        eventName: "Purchase",
        opportunityId: evaluation.opportunityId,
        conversationId,
        wabaPhoneId: clean(attribution.wabaPhoneId, 100) || null,
        wabaId: clean(attribution.wabaId, 100) || null,
        datasetId: route?.datasetId || null,
        status,
        attempts: 0,
        trigger: clean(trigger, 80),
        triggerActorUid: clean(actor?.uid, 200) || null,
        triggerActorEmail: clean(actor?.email, 320).toLowerCase() || null,
        payload,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };
      tx.create(eventRef, record);
      const state = publicState(record, evaluation, config, route);
      tx.set(conversationRef, summaryPatch(state), { merge: true });
      return { state, config, route, payload };
    }
    tx.set(eventRef, {
      payload,
      datasetId: route?.datasetId || existing.datasetId || null,
      wabaPhoneId: clean(attribution.wabaPhoneId, 100) || null,
      wabaId: clean(attribution.wabaId, 100) || null,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    return { state: publicState(existing, evaluation, config, route), config, route, payload };
  });
}

function metaRequestError(payload, status) {
  const source = payload?.error || {};
  const metaCode = Number(source.code) || null;
  const error = new Error(clean(source.message, 800) || `Meta respondió HTTP ${status}`);
  error.code = metaCode ? `META_${metaCode}` : `HTTP_${status || 0}`;
  error.retryable = status === 429 || status >= 500 || RETRYABLE_META_CODES.has(metaCode);
  return error;
}

function deliveryMode(config = {}) {
  if (!config.testEventCode) return "production";
  return `test:${createHash("sha256").update(config.testEventCode).digest("hex").slice(0, 12)}`;
}

function payloadForDelivery(payload = {}, config = {}) {
  if (!config.testEventCode) return payload;
  return {
    ...payload,
    event_id: `${payload.event_id}_test_${createHash("sha256").update(config.testEventCode).digest("hex").slice(0, 12)}`,
  };
}

function canClaimConversion(record = {}, { now = Date.now(), force = false, mode = "production" } = {}) {
  if (record.status === "sent") return false;
  if (record.status === "uncertain" && !force) return false;
  if (record.status === "test_sent" && record.deliveryMode === mode) return false;
  const leaseUntil = asDate(record.leaseUntil);
  if (leaseUntil && leaseUntil.getTime() > now) return false;
  const nextRetryAt = asDate(record.nextRetryAt);
  if (!force && nextRetryAt && nextRetryAt.getTime() > now) return false;
  return true;
}

async function postToMeta({ config, route, payload, fetchImpl = fetch }) {
  const url = `https://graph.facebook.com/${config.apiVersion}/${route.datasetId}/events`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const body = {
      data: [payloadForDelivery(payload, config)],
      partner_agent: config.partnerAgent,
    };
    if (config.testEventCode) body.test_event_code = config.testEventCode;
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${route.accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const responsePayload = await response.json().catch(() => ({}));
    if (!response.ok || responsePayload?.error) throw metaRequestError(responsePayload, response.status);
    return responsePayload;
  } catch (error) {
    if (error?.name === "AbortError") {
      const timeoutError = new Error("Meta Conversions API superó el tiempo de espera; la recepción no puede confirmarse");
      timeoutError.code = "TIMEOUT_UNCERTAIN";
      timeoutError.retryable = true;
      timeoutError.uncertain = true;
      throw timeoutError;
    }
    if (error instanceof TypeError) {
      const networkError = new Error("No se pudo confirmar la respuesta de Meta por un error de red");
      networkError.code = "NETWORK_UNCERTAIN";
      networkError.retryable = true;
      networkError.uncertain = true;
      throw networkError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function postToMetaWithRetry(options) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await postToMeta(options);
    } catch (error) {
      lastError = error;
      if (error?.uncertain === true || error?.retryable !== true || attempt === 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw lastError;
}

async function deliverConversion({ conversationId, eventId, config, route, payload, force = false, fetchImpl = fetch }) {
  if (!config.enabled || !config.partnerAgent || !route?.datasetId || !route?.accessToken) return null;
  const eventRef = db.collection(COLLECTION).doc(eventId);
  const conversationRef = db.collection("conversations").doc(conversationId);
  const leaseToken = randomUUID();
  const mode = deliveryMode(config);
  const claimed = await db.runTransaction(async (tx) => {
    const snap = await tx.get(eventRef);
    if (!snap.exists) return false;
    const record = snap.data() || {};
    if (!canClaimConversion(record, { force, mode })) return false;
    tx.set(eventRef, {
      status: "sending",
      leaseToken,
      leaseUntil: new Date(Date.now() + LEASE_MS),
      attempts: FieldValue.increment(1),
      lastAttemptAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    return true;
  });
  if (!claimed) return null;

  try {
    const response = await postToMetaWithRetry({ config, route, payload, fetchImpl });
    const isTest = mode.startsWith("test:");
    const state = {
      status: isTest ? "test_sent" : "sent",
      eventId,
      sentAt: isTest ? null : admin.firestore.Timestamp.now(),
      testSentAt: isTest ? admin.firestore.Timestamp.now() : null,
      deliveryMode: mode,
      lastAttemptAt: admin.firestore.Timestamp.now(),
      nextRetryAt: null,
      errorCode: null,
      errorMessage: null,
    };
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(eventRef);
      if (!snap.exists || snap.get("leaseToken") !== leaseToken) return;
      const attempts = Number(snap.get("attempts")) || 1;
      const finalState = { ...state, attempts };
      tx.set(eventRef, {
        ...finalState,
        response: {
          eventsReceived: Number(response?.events_received) || null,
          fbtraceId: clean(response?.fbtrace_id, 200) || null,
        },
        leaseToken: FieldValue.delete(),
        leaseUntil: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      tx.set(conversationRef, summaryPatch(finalState), { merge: true });
    });
    return state;
  } catch (error) {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(eventRef);
      if (!snap.exists || snap.get("leaseToken") !== leaseToken) return;
      const attempts = Number(snap.get("attempts")) || 1;
      const uncertain = error?.uncertain === true;
      const retryable = !uncertain && error?.retryable === true;
      const delayMinutes = Math.min(360, 2 ** Math.min(attempts, 8));
      const state = {
        status: uncertain ? "uncertain" : retryable ? "retry_pending" : "failed",
        eventId,
        attempts,
        sentAt: null,
        lastAttemptAt: admin.firestore.Timestamp.now(),
        nextRetryAt: retryable ? new Date(Date.now() + delayMinutes * 60_000) : null,
        errorCode: clean(error?.code || "META_REQUEST_FAILED", 120),
        errorMessage: sanitizeConversionError(error?.message),
      };
      tx.set(eventRef, {
        ...state,
        retryable,
        leaseToken: FieldValue.delete(),
        leaseUntil: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      tx.set(conversationRef, summaryPatch(state), { merge: true });
    });
    return null;
  }
}

export async function reconcileMetaPurchaseConversion({ conversationId, trigger, actor, force = false, fetchImpl = fetch }) {
  const staged = await stageConversion({ conversationId, trigger, actor });
  if (staged.state.status === "sent" || !staged.payload || !staged.route) return staged.state;
  if (!staged.config.enabled) return staged.state;
  if (!staged.config.partnerAgent || !staged.route.accessToken) return { ...staged.state, status: "configuration_required" };
  await deliverConversion({
    conversationId,
    eventId: staged.state.eventId,
    config: staged.config,
    route: staged.route,
    payload: staged.payload,
    force,
    fetchImpl,
  });
  const snap = await db.collection(COLLECTION).doc(staged.state.eventId).get();
  return publicState(snap.exists ? snap.data() : null, evaluateMetaPurchase({}, { conversationId }), staged.config, staged.route);
}

function isBatchRetryCandidate(record = {}, { now = Date.now(), mode = "production" } = {}) {
  return BATCH_RETRY_STATUSES.has(record.status) && canClaimConversion(record, { now, mode });
}

function sanitizeConversionError(value) {
  return clean(value, 500)
    .replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]")
    .replace(/([?&](?:access_token|token)=)[^&\s]+/gi, "$1[redacted]");
}

function conversionHistoryRow(doc, mode) {
  const record = doc.data() || {};
  const eventTime = Number(record.payload?.event_time);
  const currency = clean(record.payload?.custom_data?.currency, 12).toUpperCase();
  return {
    eventId: clean(record.eventId || doc.id, 200),
    conversationId: clean(record.conversationId, 500),
    opportunityId: clean(record.opportunityId, 500),
    eventTime: Number.isFinite(eventTime) && eventTime > 0 ? new Date(eventTime * 1000) : null,
    amount: Number.isFinite(Number(record.payload?.custom_data?.value)) ? Number(record.payload.custom_data.value) : null,
    currency: /^[A-Z]{3}$/.test(currency) ? currency : null,
    status: clean(record.status, 80) || "pending",
    attempts: Math.max(0, Number(record.attempts) || 0),
    sentAt: record.sentAt || null,
    testSentAt: record.testSentAt || null,
    lastAttemptAt: record.lastAttemptAt || null,
    nextRetryAt: record.nextRetryAt || null,
    errorCode: clean(record.errorCode, 120) || null,
    errorMessage: sanitizeConversionError(record.errorMessage) || null,
    deliveryMode: record.deliveryMode || null,
    canRetry: ["failed", "retry_pending", "uncertain"].includes(record.status)
      && canClaimConversion(record, { force: true, mode }),
  };
}

function summarizeConversionCounts(counts = {}) {
  return {
    sent: Number(counts.sent) || 0,
    pending: ["pending", "retry_pending", "sending", "ready_disabled", "configuration_required"]
      .reduce((total, status) => total + (Number(counts[status]) || 0), 0),
    failed: Number(counts.failed) || 0,
    uncertain: Number(counts.uncertain) || 0,
    testSent: Number(counts.test_sent) || 0,
  };
}

export async function getMetaConversionsDashboard({ limit = 50 } = {}) {
  const config = conversionConfig();
  const historyLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 50)));
  const statuses = ["sent", "pending", "retry_pending", "sending", "ready_disabled", "configuration_required", "test_sent", "failed", "uncertain"];
  const [historySnap, ...countSnaps] = await Promise.all([
    db.collection(COLLECTION).orderBy("createdAt", "desc").limit(historyLimit).get(),
    ...statuses.map((status) => db.collection(COLLECTION).where("status", "==", status).count().get()),
  ]);
  const counts = Object.fromEntries(statuses.map((status, index) => [status, Number(countSnaps[index].data().count) || 0]));
  const mode = deliveryMode(config);
  return {
    featureEnabled: config.enabled,
    mode: mode === "production" ? "production" : "test",
    summary: summarizeConversionCounts(counts),
    history: historySnap.docs.map((doc) => conversionHistoryRow(doc, mode)),
    batchLimit: MANUAL_BATCH_LIMIT,
  };
}

export async function processPendingMetaConversions({ limit = MANUAL_BATCH_LIMIT, actor, fetchImpl = fetch } = {}) {
  const config = conversionConfig();
  if (!config.enabled) return { enabled: false, processed: 0, candidates: 0 };
  const batchLimit = Math.max(1, Math.min(MANUAL_BATCH_LIMIT, Math.floor(Number(limit) || MANUAL_BATCH_LIMIT)));
  const statuses = [...BATCH_RETRY_STATUSES];
  const snapshots = await Promise.all(statuses.map((status) => db.collection(COLLECTION)
    .where("status", "==", status)
    .limit(batchLimit)
    .get()));
  const mode = deliveryMode(config);
  const candidates = [];
  const seen = new Set();
  for (const snapshot of snapshots) {
    for (const doc of snapshot.docs) {
      if (seen.has(doc.id)) continue;
      const record = doc.data() || {};
      if (!isBatchRetryCandidate(record, { mode })) continue;
      seen.add(doc.id);
      candidates.push(record);
      if (candidates.length >= batchLimit) break;
    }
    if (candidates.length >= batchLimit) break;
  }
  const results = await Promise.allSettled(candidates.map((record) => reconcileMetaPurchaseConversion({
    conversationId: clean(record.conversationId, 500),
    trigger: "admin_batch_retry",
    actor,
    fetchImpl,
  })));
  return {
    enabled: true,
    candidates: candidates.length,
    processed: results.filter((result) => result.status === "fulfilled").length,
    failed: results.filter((result) => result.status === "rejected").length,
  };
}

export function getMetaPurchasePublicState(data = {}, conversationId = "") {
  const config = conversionConfig();
  const evaluation = evaluateMetaPurchase(data, { conversationId });
  const route = findRoute(config, data);
  const stored = data.metaPurchaseConversion && typeof data.metaPurchaseConversion === "object"
    ? data.metaPurchaseConversion
    : null;
  if (stored) return publicState(stored, evaluation, config, route);
  return {
    status: "not_eligible",
    missing: [...new Set([...evaluation.missing, "server_confirmation"])],
    eventId: evaluation.eventId,
    featureEnabled: config.enabled,
    canRetry: false,
  };
}

export const metaConversionsInternals = Object.freeze({
  asDate,
  canClaimConversion,
  conversionConfig,
  conversionHistoryRow,
  deliveryMode,
  findRoute,
  metaRequestError,
  postToMetaWithRetry,
  payloadForDelivery,
  publicState,
  isBatchRetryCandidate,
  sanitizeConversionError,
  summarizeConversionCounts,
});
