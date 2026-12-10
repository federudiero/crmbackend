import test from "node:test";
import assert from "node:assert/strict";
import {
  customerIdentityId,
  isTerminalOpportunity,
  opportunityIdForMessage,
  planInboundOpportunity,
} from "../lib/crmOpportunityCycle.js";

const start = new Date("2026-11-20T12:00:00-03:00");
const occurredAt = new Date("2026-11-21T12:00:00-03:00");
const base = "10001__5493515550000";
const common = {
  baseConversationId: base,
  phone: "+5493515550000",
  phoneId: "10001",
  occurredAt,
  operationalStart: start,
};

test("un cliente histórico vendido abre una oportunidad independiente", () => {
  const result = planInboundOpportunity({
    ...common,
    messageId: "wamid.returned.1",
    baseExists: true,
    baseData: { gestionStatus: "vendido", sold: true, createdAt: "2025-01-01T00:00:00Z" },
  });
  assert.equal(result.create, true);
  assert.equal(result.returningCustomer, true);
  assert.equal(result.previousConversationId, base);
  assert.notEqual(result.conversationId, base);
  assert.match(result.opportunityId, /^opp_[a-f0-9]{40}$/);
});

test("el mismo wamid produce las mismas identidades idempotentes", () => {
  const first = planInboundOpportunity({ ...common, messageId: "wamid.same", baseExists: true, baseData: {} });
  const retry = planInboundOpportunity({ ...common, messageId: "wamid.same", baseExists: true, baseData: {} });
  assert.equal(first.opportunityId, retry.opportunityId);
  assert.equal(first.conversationId, retry.conversationId);
  assert.equal(opportunityIdForMessage({ phone: common.phone, phoneId: common.phoneId, messageId: "wamid.same" }), first.opportunityId);
});

test("mensajes posteriores continúan la oportunidad activa", () => {
  const active = {
    opportunityId: "opp_active",
    opportunityStartedAt: occurredAt,
    gestionStatus: "pendiente",
    customerIdentityId: customerIdentityId(common.phone),
    cycleNumber: 2,
    isReturningCustomer: true,
  };
  const result = planInboundOpportunity({
    ...common,
    messageId: "wamid.next",
    baseExists: true,
    baseData: {},
    pointerData: { activeConversationId: "current-conversation", activeOpportunityId: "opp_active", cycleNumber: 2 },
    activeData: active,
  });
  assert.equal(result.create, false);
  assert.equal(result.conversationId, "current-conversation");
  assert.equal(result.opportunityId, "opp_active");
  assert.equal(result.cycleNumber, 2);
});

test("adopta una conversación nueva creada después del corte sin duplicarla", () => {
  const result = planInboundOpportunity({
    ...common,
    messageId: "wamid.compatible",
    baseExists: true,
    baseData: {
      createdAt: "2026-11-21T10:00:00-03:00",
      firstInboundAt: "2026-11-21T10:00:00-03:00",
      gestionStatus: "pendiente",
    },
  });
  assert.equal(result.create, false);
  assert.equal(result.conversationId, base);
  assert.equal(result.returningCustomer, false);
  assert.match(result.opportunityId, /^opp_[a-f0-9]{40}$/);
  assert.equal(result.repairPointer, true);
});

test("una oportunidad cerrada inicia un ciclo nuevo", () => {
  const result = planInboundOpportunity({
    ...common,
    messageId: "wamid.new-cycle",
    baseExists: true,
    baseData: {},
    pointerData: { activeConversationId: "closed-conversation", activeOpportunityId: "opp_closed", cycleNumber: 3 },
    activeData: { opportunityId: "opp_closed", gestionStatus: "vendido", sold: true },
  });
  assert.equal(isTerminalOpportunity({ crmOutcome: "Perdido" }), true);
  assert.equal(result.create, true);
  assert.equal(result.cycleNumber, 4);
  assert.equal(result.previousConversationId, "closed-conversation");
});

test("dos números empresariales generan oportunidades distintas", () => {
  const first = opportunityIdForMessage({ phone: common.phone, phoneId: "10001", messageId: "wamid.shared" });
  const second = opportunityIdForMessage({ phone: common.phone, phoneId: "20002", messageId: "wamid.shared" });
  assert.notEqual(first, second);
});

test("sin fecha operativa no se crea una oportunidad por inferencia", () => {
  const result = planInboundOpportunity({ ...common, operationalStart: null, messageId: "wamid.disabled", baseExists: true });
  assert.equal(result.operational, false);
  assert.equal(result.create, false);
  assert.equal(result.opportunityId, null);
});
