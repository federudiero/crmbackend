import { createHash } from "node:crypto";
import { db, FieldValue } from "./firebaseAdmin.js";

const DISCONNECTED_EVENTS = new Set([
  "PARTNER_REMOVED",
  "PARTNER_APP_UNINSTALLED",
  "ACCOUNT_OFFBOARDED",
  "ACCOUNT_DELETED",
  "PERMISSION_REVOKED",
]);
const CONNECTED_EVENTS = new Set([
  "PARTNER_ADDED",
  "PARTNER_APP_INSTALLED",
  "ACCOUNT_RECONNECTED",
]);

function text(value, max = 160) {
  return String(value || "").trim().slice(0, max);
}

function eventDate(entry, value) {
  const seconds = Number(entry?.time || value?.timestamp || 0);
  const date = seconds > 0 ? new Date(seconds * 1000) : new Date();
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

function maxNumber(values) {
  const numbers = values.map(Number).filter(Number.isFinite);
  return numbers.length ? Math.max(...numbers) : null;
}

function lifecycleDescriptor(entry = {}, change = {}) {
  const value = change?.value || {};
  const field = text(change?.field, 80);
  const phoneId = text(value?.metadata?.phone_number_id, 120);
  const wabaId = text(value?.waba_info?.waba_id || entry?.id, 120);
  const occurredAt = eventDate(entry, value);
  const messageIds = [
    ...(Array.isArray(value?.messages) ? value.messages : []),
    ...(Array.isArray(value?.message_echoes) ? value.message_echoes : []),
  ].map((item) => text(item?.id || item?.message_id, 700)).filter(Boolean).sort();

  const descriptor = {
    field,
    phoneId,
    wabaId,
    occurredAt,
    eventType: field,
    sourceIds: messageIds,
    patch: {
      lastWebhookAt: FieldValue.serverTimestamp(),
      lastEventAt: occurredAt,
      lastEventType: field,
      lastWebhookField: field,
      updatedAt: FieldValue.serverTimestamp(),
    },
    auditMetadata: { webhookField: field },
  };

  if (field === "history") {
    const history = Array.isArray(value?.history) ? value.history : [];
    const metadata = history.map((item) => item?.metadata || {});
    const errors = history.flatMap((item) => Array.isArray(item?.errors) ? item.errors : []);
    const progress = maxNumber(metadata.map((item) => item.progress));
    const phase = maxNumber(metadata.map((item) => item.phase));
    const chunkOrder = maxNumber(metadata.map((item) => item.chunk_order));
    const errorCode = text(errors[0]?.code, 80);
    descriptor.eventType = errorCode ? "history_sync_failed" : progress === 100 ? "history_sync_completed" : "history_sync_progress";
    descriptor.patch.sync = {
      history: errorCode ? "declined_or_failed" : progress === 100 ? "completed" : "in_progress",
      progress,
      phase,
      chunkOrder,
      errorCode: errorCode || null,
      updatedAt: FieldValue.serverTimestamp(),
    };
    descriptor.auditMetadata = { webhookField: field, progress, phase, chunkOrder, errorCode: errorCode || null };
    descriptor.sourceIds = [`${phase ?? "x"}:${chunkOrder ?? "x"}:${progress ?? "x"}:${errorCode || "ok"}`];
  } else if (field === "smb_app_state_sync") {
    const stateRows = Array.isArray(value?.state_sync) ? value.state_sync : [];
    descriptor.eventType = "contacts_sync_observed";
    descriptor.patch.sync = {
      contacts: "observed",
      updatedAt: FieldValue.serverTimestamp(),
    };
    descriptor.auditMetadata = { webhookField: field, itemCount: stateRows.length };
    descriptor.sourceIds = [text(value?.request_id, 160) || createHash("sha256").update(JSON.stringify(
      stateRows.map((item) => ({
        userId: text(item?.contact?.user_id || item?.user_id, 180),
        phone: text(item?.contact?.phone_number || item?.phone_number, 80),
        action: text(item?.action, 40),
        timestamp: text(item?.metadata?.timestamp || item?.timestamp, 40),
      }))
    )).digest("hex").slice(0, 32)];
  } else if (field === "account_update") {
    const event = text(value?.event, 120).toUpperCase();
    descriptor.eventType = event ? `account_${event.toLowerCase()}` : "account_update";
    descriptor.auditMetadata = {
      webhookField: field,
      accountEvent: event || null,
      disconnectionReason: text(value?.disconnection_info?.reason, 160) || null,
      initiatedBy: text(value?.disconnection_info?.initiated_by, 120) || null,
    };
    descriptor.sourceIds = [event || "account_update"];
    if (DISCONNECTED_EVENTS.has(event)) {
      descriptor.patch.status = "disconnected";
      descriptor.patch.active = false;
      descriptor.patch.disconnectedAt = occurredAt;
      descriptor.patch.warningCode = event;
    } else if (CONNECTED_EVENTS.has(event)) {
      descriptor.patch.status = "connected";
      descriptor.patch.active = true;
      descriptor.patch.reconnectedAt = occurredAt;
      descriptor.patch.warningCode = FieldValue.delete();
    } else if (/RESTRICTION|VIOLATION|DISABLED/.test(event)) {
      descriptor.patch.status = "warning";
      descriptor.patch.warningCode = event;
    }
  }

  const identity = JSON.stringify({
    entryId: text(entry?.id, 120),
    entryTime: field === "account_update" ? Number(entry?.time || 0) : 0,
    field,
    phoneId,
    wabaId,
    eventType: descriptor.eventType,
    sourceIds: descriptor.sourceIds,
  });
  descriptor.eventId = `coexistence_${createHash("sha256").update(identity).digest("hex").slice(0, 48)}`;
  return descriptor;
}

async function targetRefs(database, descriptor) {
  if (descriptor.phoneId) {
    const ref = database.collection("wabaNumbers").doc(descriptor.phoneId);
    const snapshot = await ref.get();
    const data = snapshot.exists ? snapshot.data() || {} : {};
    return snapshot.exists && (data.mode === "coexistence" || data.isOnBizApp === true) ? [ref] : [];
  }
  if (!descriptor.wabaId) return [];
  const snapshot = await database.collection("wabaNumbers").where("wabaId", "==", descriptor.wabaId).get();
  return snapshot.docs
    .filter((item) => item.get("mode") === "coexistence" || item.get("isOnBizApp") === true)
    .map((item) => item.ref);
}

export async function processCoexistenceLifecycle(body, { database = db, env = process.env, trace = () => {} } = {}) {
  let processed = 0;
  let duplicates = 0;
  let unidentified = 0;
  const entries = Array.isArray(body?.entry) ? body.entry : [];
  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      if (!["messages", "smb_message_echoes", "history", "smb_app_state_sync", "account_update"].includes(change?.field)) continue;
      const descriptor = lifecycleDescriptor(entry, change);
      const diagnostic = {
        field: descriptor.field,
        phoneId: /^\d{8,25}$/.test(descriptor.phoneId) ? descriptor.phoneId : null,
        wabaId: /^\d{8,25}$/.test(descriptor.wabaId) ? descriptor.wabaId : null,
      };
      if (descriptor.phoneId && descriptor.phoneId === String(env.CRM_CENTRAL_PHONE_ID || "").trim()) {
        trace("lifecycle_skipped", { ...diagnostic, reason: "CENTRAL_PHONE" });
        continue;
      }
      trace("lifecycle_lookup", diagnostic);
      const refs = await targetRefs(database, descriptor);
      trace("lifecycle_matched", { ...diagnostic, matchedConnections: refs.length });
      if (change?.field === "account_update" && refs.length === 0) {
        trace("lifecycle_skipped", { ...diagnostic, reason: "ACCOUNT_UPDATE_UNMATCHED" });
        continue;
      }
      const eventRef = database.collection("gestionEventos").doc(descriptor.eventId);
      trace("lifecycle_transaction_started", diagnostic);
      const result = await database.runTransaction(async (tx) => {
        const existing = await tx.get(eventRef);
        if (existing.exists) return "duplicate";
        for (const ref of refs) tx.set(ref, descriptor.patch, { merge: true });
        tx.create(eventRef, {
          type: refs.length ? `coexistence_${descriptor.eventType}` : "coexistence_unidentified_webhook",
          occurredAt: descriptor.occurredAt,
          createdAt: FieldValue.serverTimestamp(),
          wabaPhoneId: descriptor.phoneId || null,
          wabaId: descriptor.wabaId || null,
          metadata: { ...descriptor.auditMetadata, metadataOnly: true, identifiedConnection: refs.length > 0 },
        });
        return refs.length ? "processed" : "unidentified";
      });
      trace("lifecycle_result", { ...diagnostic, outcome: result, matchedConnections: refs.length });
      if (result === "duplicate") duplicates += 1;
      else if (result === "unidentified") unidentified += 1;
      else processed += 1;
    }
  }
  return { processed, duplicates, unidentified };
}

export const coexistenceWebhookInternals = Object.freeze({ lifecycleDescriptor });
