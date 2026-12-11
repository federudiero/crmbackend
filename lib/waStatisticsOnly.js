import { db, FieldValue } from "./firebaseAdmin.js";
import { normalizeE164AR, buildScopedConversationId } from "./conversationScope.js";
import { buildInboundCrmPatch, buildInboundEvent, getCrmEventRef, parseSmbMessageEcho, recordConfirmedSellerResponse } from "./crmManagement.js";
import { resolveOperationalStart } from "./crmOperationalScope.js";
import { planInboundOpportunity } from "./crmOpportunityCycle.js";
import { shouldCaptureCentralInbound, centralInboundRecord } from "./centralInboxPolicy.js";
import { processCoexistenceLifecycle } from "./coexistenceWebhook.js";
import { createHash } from "node:crypto";
import { metaOpportunityDocumentId } from "./metaConversions.js";

const POINTER_COLLECTION = "crmOpportunityPointers";
const CONTACT_IDENTITY_COLLECTION = "crmContactIdentities";

function identityRef(phoneId, userId) {
  const key = createHash("sha256").update(`${phoneId}:${userId}`).digest("hex");
  return db.collection(CONTACT_IDENTITY_COLLECTION).doc(key);
}

// No guarda cuerpos de mensajes, medios ni payloads brutos de Meta.
const asDate = (value) => {
  const number = Number(value);
  const date = Number.isFinite(number) && number > 0 ? new Date(number * 1000) : new Date();
  return Number.isNaN(date.getTime()) ? new Date() : date;
};

function compactReferral(message = {}) {
  if (!message?.referral) return null;
  return {
    source_id: message.referral.source_id || null,
    source_type: message.referral.source_type || null,
    headline: message.referral.headline || null,
    ctwa_clid: message.referral.ctwa_clid || null,
  };
}

function inheritedOperationalIdentity(data = {}) {
  const fields = [
    "chatbotCommercialEligible", "chatbotExcluded", "chatbotPersonal",
    "assignedToUid", "assignedToEmail", "assignedToName",
    "profileName", "displayName", "contactName",
  ];
  return Object.fromEntries(fields
    .filter((field) => data[field] !== undefined && data[field] !== null)
    .map((field) => [field, data[field]]));
}

// El receptor verificado, no el contenido ni el remitente, determina el dueño.
function individualOwner(connection, phoneId, wabaId) {
  if (!connection || phoneId === String(process.env.CRM_CENTRAL_PHONE_ID || "").trim()) return null;
  if (connection.mode !== "coexistence" || connection.status !== "connected" || connection.active !== true) return null;
  if (connection.webhookSubscription?.status !== "subscribed" || String(connection.wabaId || "") !== wabaId) return null;
  const uid = String(connection.ownerUid || "").trim();
  const email = String(connection.owner || "").trim().toLowerCase();
  if (!uid || !email) return null;
  return { assignedToUid: uid, assignedToEmail: email,
    assignedToName: String(connection.ownerName || email).trim(),
    assignedWaPhoneId: phoneId, assignedAt: FieldValue.serverTimestamp() };
}

function inboundPhone(message, value) {
  const direct = normalizeE164AR(message?.from);
  if (direct) return direct;
  const userId = String(message?.from_user_id || "").trim();
  if (!userId || !Array.isArray(value?.contacts)) return "";
  // Nunca asociar el primer contacto del lote sin verificar la identidad.
  const matches = value.contacts.filter(row => String(row?.user_id || "").trim() === userId);
  return matches.length === 1 ? normalizeE164AR(matches[0].wa_id) : "";
}

export const waStatisticsInternals = { individualOwner, inboundPhone };

export async function processStatisticsOnly(body, { trace = () => {} } = {}) {
  const lifecycle = await processCoexistenceLifecycle(body, { trace });
  trace("lifecycle_completed", lifecycle);
  const changes = (Array.isArray(body?.entry) ? body.entry : [])
    .flatMap((entry) => (Array.isArray(entry?.changes) ? entry.changes : [])
      .map((change) => ({ change, wabaId: String(entry?.id || "").trim() })));
  const operationalStart = resolveOperationalStart();
  trace("operation_cutoff", { configured: Boolean(operationalStart), startsInFuture: Boolean(operationalStart && operationalStart.getTime() > Date.now()) });
  let incoming = 0;
  let echoes = 0;
  let unidentified = 0;

  for (const item of changes) {
    const { change, wabaId } = item;
    const value = change?.value || {};
    const phoneId = String(value?.metadata?.phone_number_id || "").trim();
    const diagnosticPhoneId = /^\d{8,25}$/.test(phoneId) ? phoneId : null;
    if (change?.field === "smb_message_echoes") {
      for (const item of (Array.isArray(value?.message_echoes) ? value.message_echoes : [])) {
        const echo = parseSmbMessageEcho(value, item);
        if (!echo) { trace("echo_ignored", { phoneId: diagnosticPhoneId, reason: "INVALID_ECHO" }); continue; }
        const echoPhoneId = /^\d{8,25}$/.test(echo.phoneId) ? echo.phoneId : null;
        let echoPhone = echo.phone;
        if (!echoPhone && echo.userId) {
          const mapped = await identityRef(echo.phoneId, echo.userId).get();
          echoPhone = mapped.exists ? normalizeE164AR(mapped.get("phone")) : "";
        }
        if (!echoPhone) {
          unidentified += 1;
          trace("echo_ignored", { phoneId: echoPhoneId, reason: "CONTACT_UNRESOLVED" });
          continue;
        }
        trace("echo_started", { phoneId: echoPhoneId });
        const response = await recordConfirmedSellerResponse({
          phone: echoPhone,
          phoneId: echo.phoneId,
          messageId: echo.messageId,
          occurredAt: echo.occurredAt,
          source: "whatsapp_business_app",
          type: echo.type,
          metadataOnly: true,
        });
        const reason = ["conversation_or_message_missing", "conversation_not_found", "historical_read_only"].includes(response?.reason) ? response.reason : null;
        trace("echo_result", { phoneId: echoPhoneId, ignored: response?.ignored === true, duplicate: response?.duplicate === true, verifiedResponse: response?.hasOpenPendingCycle === true, reason });
        echoes += 1;
      }
      continue;
    }
    if (change?.field !== "messages") continue;
    if (!phoneId) { trace("inbound_ignored", { phoneId: null, reason: "PHONE_ID_MISSING" }); continue; }
    if (!Array.isArray(value.messages) || value.messages.length === 0) trace("inbound_empty", { phoneId: diagnosticPhoneId, statuses: Array.isArray(value.statuses) ? value.statuses.length : 0 });

    for (const message of (Array.isArray(value.messages) ? value.messages : [])) {
      const phone = inboundPhone(message, value);
      const messageId = String(message?.id || "").trim();
      const userId = String(message?.from_user_id || "").trim().slice(0, 180);
      if (!messageId) { trace("inbound_ignored", { phoneId: diagnosticPhoneId, reason: "MESSAGE_ID_MISSING" }); continue; }
      if (!phone) {
        if (!userId) { trace("inbound_ignored", { phoneId: diagnosticPhoneId, reason: "CONTACT_UNAVAILABLE" }); continue; }
        const eventRef = getCrmEventRef(`meta_in_${messageId}`);
        trace("inbound_unidentified_started", { phoneId: diagnosticPhoneId });
        const unidentifiedResult = await db.runTransaction(async (tx) => {
          const existing = await tx.get(eventRef);
          if (existing.exists) return "duplicate";
          tx.create(eventRef, {
            type: "inbound_unidentified_contact",
            contactId: `bsuid:${createHash("sha256").update(userId).digest("hex").slice(0, 32)}`,
            messageId,
            wabaPhoneId: phoneId,
            occurredAt: asDate(message?.timestamp),
            createdAt: FieldValue.serverTimestamp(),
            metadata: { webhookField: "messages", metadataOnly: true, reason: "PHONE_UNAVAILABLE" },
          });
          return "unidentified_recorded";
        });
        trace("inbound_result", { phoneId: diagnosticPhoneId, outcome: unidentifiedResult });
        unidentified += 1;
        continue;
      }
      const baseConversationId = buildScopedConversationId(phone, phoneId);
      if (!baseConversationId) { trace("inbound_ignored", { phoneId: diagnosticPhoneId, reason: "CONVERSATION_ID_MISSING" }); continue; }

      const occurredAt = asDate(message?.timestamp);
      const baseRef = db.collection("conversations").doc(baseConversationId);
      const pointerRef = db.collection(POINTER_COLLECTION).doc(baseConversationId);
      const eventRef = getCrmEventRef(`meta_in_${messageId}`);
      const contactRef = db.collection("contacts").doc(phone);
      const contactIdentityRef = userId ? identityRef(phoneId, userId) : null;
      const referral = compactReferral(message);
      const minimalMessage = {
        id: messageId,
        type: message?.type || "unknown",
        ...(referral ? { referral } : {}),
      };

      trace("inbound_started", { phoneId: diagnosticPhoneId, hasReferral: Boolean(referral) });
      const outcome = await db.runTransaction(async (tx) => {
        const [baseSnap, pointerSnap, eventSnap] = await Promise.all([
          tx.get(baseRef),
          tx.get(pointerRef),
          tx.get(eventRef),
        ]);
        if (eventSnap.exists) return "duplicate";

        const baseData = baseSnap.exists ? baseSnap.data() || {} : {};
        const pointerData = pointerSnap.exists ? pointerSnap.data() || {} : {};
        const pointedId = String(pointerData.activeConversationId || "").trim();
        let activeSnap = pointedId === baseConversationId ? baseSnap : null;
        if (pointedId && pointedId !== baseConversationId) {
          activeSnap = await tx.get(db.collection("conversations").doc(pointedId));
        }
        const activeData = activeSnap?.exists ? activeSnap.data() || {} : null;
        const plan = planInboundOpportunity({
          baseConversationId,
          baseExists: baseSnap.exists,
          baseData,
          pointerData,
          activeData,
          phone,
          phoneId,
          messageId,
          occurredAt,
          operationalStart,
        });

        if (!plan.operational) {
          tx.create(eventRef, buildInboundEvent({
            eventKey: `meta_in_${messageId}`,
            conversationId: baseConversationId,
            contactPhone: phone,
            message: minimalMessage,
            value,
            isNew: false,
            assignedToUid: null,
            assignedToEmail: null,
            occurredAt,
            eventType: "inbound_ignored_before_operation",
            metadata: { operationalStartConfigured: Boolean(operationalStart) },
          }));
          return operationalStart ? "before_operational_start" : "operation_start_missing";
        }

        const targetRef = db.collection("conversations").doc(plan.conversationId);
        const targetData = plan.create ? {} : (activeData || (plan.conversationId === baseConversationId ? baseData : {}));
        const attributionRef = referral?.ctwa_clid
          ? db.collection("crmOpportunityAttributionEvidence").doc(metaOpportunityDocumentId({ opportunityId: plan.opportunityId }, plan.conversationId))
          : null;
        const attributionSnap = attributionRef ? await tx.get(attributionRef) : null;
        const sourceIdentity = activeData || baseData;
        const { patch } = buildInboundCrmPatch({
          data: targetData,
          isNew: plan.create,
          occurredAt,
          message: minimalMessage,
          value,
        });
        if (!referral && !targetData.leadSource) patch.leadSource = "sin_identificar";

        const needsOwner = phoneId !== String(process.env.CRM_CENTRAL_PHONE_ID || "").trim() &&
          (plan.create || (!targetData.assignedToUid && !targetData.assignedToEmail));
        const connectionSnap = needsOwner ? await tx.get(db.collection("wabaNumbers").doc(phoneId)) : null;
        const owner = individualOwner(connectionSnap?.exists ? connectionSnap.data() : null, phoneId, wabaId);
        const assignOwner = Boolean(owner && (plan.create || (!targetData.assignedToUid && !targetData.assignedToEmail)));
        const opportunityFields = {
          opportunityId: plan.opportunityId,
          operationalCycleId: plan.opportunityId,
          opportunityStartedAt: plan.opportunityStartedAt || (plan.create ? occurredAt : (targetData.opportunityStartedAt || occurredAt)),
          customerIdentityId: plan.customerIdentityId,
          baseConversationId,
          cycleNumber: plan.cycleNumber,
          isReturningCustomer: plan.returningCustomer === true,
          contactId: phone,
          phone,
          contactPhone: phone,
          businessPhoneId: phoneId,
          wabaId: wabaId || null,
          scopedPhoneNumberId: phoneId,
          lastInboundPhoneId: phoneId,
          lastInboundWabaId: wabaId || null,
          updatedAt: FieldValue.serverTimestamp(),
          ...(plan.create ? {
            schemaVersion: 2,
            createdAt: FieldValue.serverTimestamp(),
            previousConversationId: plan.previousConversationId || null,
            ...inheritedOperationalIdentity(sourceIdentity),
            crmQualification: "Sin calificar",
            crmStage: "Nuevo",
            crmOutcome: "Activo",
          } : {}),
          ...(assignOwner ? owner : {}),
        };
        tx.set(targetRef, { ...patch, ...opportunityFields }, { merge: true });

        if (attributionRef && !attributionSnap.exists) tx.create(attributionRef, {
          opportunityId: plan.opportunityId,
          conversationId: plan.conversationId,
          ctwaClid: String(referral.ctwa_clid).trim().slice(0, 500),
          sourceId: String(referral.source_id || "").trim().slice(0, 200) || null,
          wabaPhoneId: phoneId,
          wabaId: wabaId || null,
          occurredAt,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });

        tx.set(pointerRef, {
          baseConversationId,
          activeConversationId: plan.conversationId,
          activeOpportunityId: plan.opportunityId,
          customerIdentityId: plan.customerIdentityId,
          phone,
          businessPhoneId: phoneId,
          cycleNumber: plan.cycleNumber,
          updatedAt: FieldValue.serverTimestamp(),
          ...(plan.create ? { activatedAt: FieldValue.serverTimestamp() } : {}),
        }, { merge: true });

        tx.set(contactRef, {
          phone,
          waId: phone.replace(/\D+/g, ""),
          customerIdentityId: plan.customerIdentityId,
          activeConversationId: plan.conversationId,
          activeOpportunityId: plan.opportunityId,
          lastInboundAt: occurredAt,
          lastInboundPhoneId: phoneId,
          businessPhoneIds: FieldValue.arrayUnion(phoneId),
          updatedAt: FieldValue.serverTimestamp(),
          ...(plan.create ? { opportunityCount: FieldValue.increment(1) } : {}),
        }, { merge: true });

        if (contactIdentityRef) tx.set(contactIdentityRef, {
          phone,
          phoneId,
          expiresAt: new Date(Date.now() + (180 * 24 * 60 * 60 * 1000)),
          updatedAt: FieldValue.serverTimestamp(),
          ...(!baseSnap.exists ? { createdAt: FieldValue.serverTimestamp() } : {}),
        }, { merge: true });

        // Solo mensajes comerciales del número central expresamente autorizado.
        // El id de evento ya se consultó en la transacción: reintentos no duplican el mensaje.
        const captureCentral = shouldCaptureCentralInbound({ phoneId, operational: plan.operational });
        if (captureCentral) {
          tx.create(targetRef.collection("messages").doc(messageId), centralInboundRecord(message, occurredAt));
        }

        tx.create(eventRef, buildInboundEvent({
          eventKey: `meta_in_${messageId}`,
          conversationId: plan.conversationId,
          contactPhone: phone,
          message: minimalMessage,
          value,
          isNew: plan.create && !plan.returningCustomer,
          assignedToUid: opportunityFields.assignedToUid || targetData.assignedToUid || null,
          assignedToEmail: opportunityFields.assignedToEmail || targetData.assignedToEmail || null,
          occurredAt,
          eventType: plan.create
            ? (plan.returningCustomer ? "opportunity_created" : "contact_created")
            : "inbound_message",
          opportunityId: plan.opportunityId,
          baseConversationId,
          metadata: {
            cycleNumber: plan.cycleNumber,
            returningCustomer: plan.returningCustomer === true,
          },
        }));
        return { outcome: plan.create ? "opportunity_created" : "opportunity_updated", centralMessageStored: captureCentral, ownerAssigned: assignOwner };
      });
      trace("inbound_result", { phoneId: diagnosticPhoneId, ...(typeof outcome === "string" ? { outcome } : outcome) });
      incoming += 1;
    }
  }
  return { incoming, echoes, unidentified, lifecycle };
}
