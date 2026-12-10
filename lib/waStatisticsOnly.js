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

export async function processStatisticsOnly(body) {
  const lifecycle = await processCoexistenceLifecycle(body);
  const changes = (Array.isArray(body?.entry) ? body.entry : [])
    .flatMap((entry) => (Array.isArray(entry?.changes) ? entry.changes : [])
      .map((change) => ({ change, wabaId: String(entry?.id || "").trim() })));
  const operationalStart = resolveOperationalStart();
  let incoming = 0;
  let echoes = 0;
  let unidentified = 0;

  for (const item of changes) {
    const { change, wabaId } = item;
    const value = change?.value || {};
    const phoneId = String(value?.metadata?.phone_number_id || "").trim();
    if (change?.field === "smb_message_echoes") {
      for (const item of (Array.isArray(value?.message_echoes) ? value.message_echoes : [])) {
        const echo = parseSmbMessageEcho(value, item);
        if (!echo) continue;
        let echoPhone = echo.phone;
        if (!echoPhone && echo.userId) {
          const mapped = await identityRef(echo.phoneId, echo.userId).get();
          echoPhone = mapped.exists ? normalizeE164AR(mapped.get("phone")) : "";
        }
        if (!echoPhone) {
          unidentified += 1;
          continue;
        }
        await recordConfirmedSellerResponse({
          phone: echoPhone,
          phoneId: echo.phoneId,
          messageId: echo.messageId,
          occurredAt: echo.occurredAt,
          source: "whatsapp_business_app",
          type: echo.type,
          metadataOnly: true,
        });
        echoes += 1;
      }
      continue;
    }
    if (change?.field !== "messages" || !phoneId) continue;

    for (const message of (Array.isArray(value.messages) ? value.messages : [])) {
      const phone = normalizeE164AR(message?.from);
      const messageId = String(message?.id || "").trim();
      const userId = String(message?.from_user_id || "").trim().slice(0, 180);
      if (!messageId) continue;
      if (!phone) {
        if (!userId) continue;
        const eventRef = getCrmEventRef(`meta_in_${messageId}`);
        await db.runTransaction(async (tx) => {
          const existing = await tx.get(eventRef);
          if (existing.exists) return;
          tx.create(eventRef, {
            type: "inbound_unidentified_contact",
            contactId: `bsuid:${createHash("sha256").update(userId).digest("hex").slice(0, 32)}`,
            messageId,
            wabaPhoneId: phoneId,
            occurredAt: asDate(message?.timestamp),
            createdAt: FieldValue.serverTimestamp(),
            metadata: { webhookField: "messages", metadataOnly: true, reason: "PHONE_UNAVAILABLE" },
          });
        });
        unidentified += 1;
        continue;
      }
      const baseConversationId = buildScopedConversationId(phone, phoneId);
      if (!baseConversationId) continue;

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

      await db.runTransaction(async (tx) => {
        const [baseSnap, pointerSnap, eventSnap] = await Promise.all([
          tx.get(baseRef),
          tx.get(pointerRef),
          tx.get(eventRef),
        ]);
        if (eventSnap.exists) return;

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
          return;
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
          } : {}),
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
        if (shouldCaptureCentralInbound({ phoneId, operational: plan.operational })) {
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
      });
      incoming += 1;
    }
  }
  return { incoming, echoes, unidentified, lifecycle };
}
