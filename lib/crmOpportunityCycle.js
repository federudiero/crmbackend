import { createHash } from "node:crypto";
import { toMillisMaybe } from "./conversationScope.js";

const TERMINAL_STATUSES = new Set(["vendido", "no_interesa", "numero_incorrecto"]);
const TERMINAL_OUTCOMES = new Set(["Vendido", "Perdido", "Congelado", "Fantasma"]);

function digest(value, length = 32) {
  return createHash("sha256").update(String(value || "")).digest("hex").slice(0, length);
}

export function customerIdentityId(phone) {
  return phone ? `customer_${digest(phone, 40)}` : null;
}

export function opportunityIdForMessage({ phone, phoneId, messageId }) {
  if (!phone || !phoneId || !messageId) return null;
  return `opp_${digest(`${phoneId}:${phone}:${messageId}`, 40)}`;
}

export function opportunityConversationId(baseConversationId, opportunityId) {
  if (!baseConversationId || !opportunityId) return null;
  return `${baseConversationId}__${opportunityId}`;
}

export function isTerminalOpportunity(data = {}) {
  return TERMINAL_STATUSES.has(String(data.gestionStatus || "")) ||
    TERMINAL_OUTCOMES.has(String(data.crmOutcome || "")) ||
    data.sold === true;
}

function isOperationalDocument(data, start) {
  if (!data?.opportunityId || !(start instanceof Date)) return false;
  const startedAt = toMillisMaybe(data.opportunityStartedAt || data.operationStartedAt || data.firstInboundAt);
  return startedAt >= start.getTime();
}

export function planInboundOpportunity({
  baseConversationId,
  baseExists = false,
  baseData = {},
  pointerData = {},
  activeData = null,
  phone,
  phoneId,
  messageId,
  occurredAt,
  operationalStart,
} = {}) {
  const occurredAtMs = toMillisMaybe(occurredAt);
  const operational = operationalStart instanceof Date &&
    Number.isFinite(operationalStart.getTime()) &&
    occurredAtMs >= operationalStart.getTime();

  if (!operational) {
    return {
      operational: false,
      create: false,
      conversationId: baseConversationId,
      opportunityId: null,
      customerIdentityId: customerIdentityId(phone),
    };
  }

  const pointerConversationId = String(pointerData.activeConversationId || "").trim();
  const pointerOpportunityId = String(pointerData.activeOpportunityId || "").trim();
  const activeIsUsable = Boolean(
    pointerConversationId &&
    pointerOpportunityId &&
    activeData &&
    activeData.opportunityId === pointerOpportunityId &&
    !isTerminalOpportunity(activeData)
  );
  if (activeIsUsable) {
    return {
      operational: true,
      create: false,
      conversationId: pointerConversationId,
      opportunityId: pointerOpportunityId,
      customerIdentityId: activeData.customerIdentityId || customerIdentityId(phone),
      cycleNumber: Math.max(1, Number(pointerData.cycleNumber) || Number(activeData.cycleNumber) || 1),
      returningCustomer: activeData.isReturningCustomer === true,
    };
  }

  if (!pointerConversationId && isOperationalDocument(baseData, operationalStart) && !isTerminalOpportunity(baseData)) {
    return {
      operational: true,
      create: false,
      conversationId: baseConversationId,
      opportunityId: baseData.opportunityId,
      customerIdentityId: baseData.customerIdentityId || customerIdentityId(phone),
      cycleNumber: Math.max(1, Number(baseData.cycleNumber) || 1),
      returningCustomer: baseData.isReturningCustomer === true,
      repairPointer: true,
    };
  }

  const baseFirstInboundMs = toMillisMaybe(baseData.firstInboundAt);
  const baseCreatedMs = toMillisMaybe(baseData.createdAt);
  const compatibleCurrentBase = baseExists &&
    !pointerConversationId &&
    !baseData.opportunityId &&
    baseFirstInboundMs >= operationalStart.getTime() &&
    baseCreatedMs >= operationalStart.getTime() &&
    !isTerminalOpportunity(baseData);
  if (compatibleCurrentBase) {
    return {
      operational: true,
      create: false,
      conversationId: baseConversationId,
      opportunityId: opportunityIdForMessage({ phone, phoneId, messageId }),
      customerIdentityId: customerIdentityId(phone),
      cycleNumber: 1,
      returningCustomer: false,
      opportunityStartedAt: baseData.firstInboundAt,
      repairPointer: true,
    };
  }

  const opportunityId = opportunityIdForMessage({ phone, phoneId, messageId });
  const baseCanHostFirstOpportunity = !baseExists;
  const conversationId = baseCanHostFirstOpportunity
    ? baseConversationId
    : opportunityConversationId(baseConversationId, opportunityId);
  const priorCycles = Math.max(0, Number(pointerData.cycleNumber) || 0);

  return {
    operational: true,
    create: true,
    conversationId,
    opportunityId,
    customerIdentityId: customerIdentityId(phone),
    cycleNumber: priorCycles + 1,
    returningCustomer: baseExists || priorCycles > 0,
    previousConversationId: pointerConversationId || (baseExists ? baseConversationId : null),
  };
}

export const crmOpportunityCycleInternals = Object.freeze({
  isOperationalDocument,
});
