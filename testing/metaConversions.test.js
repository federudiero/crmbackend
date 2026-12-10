import test from "node:test";
import assert from "node:assert/strict";
import {
  buildMetaPurchasePayload,
  evaluateMetaPurchase,
  metaPurchaseEventId,
  metaConversionsInternals,
} from "../lib/metaConversions.js";

const base = {
  opportunityId: "opp-123",
  wabaPhoneId: "111111111",
  wabaId: "222222222",
  firstReferral: { ctwa_clid: "ARbitrary-Ctwa_Click-ID" },
  crmConfirmedRevenueAmount: 150000.5,
  crmConfirmedRevenueCurrency: "ARS",
  crmConfirmedRevenueAt: "2026-12-04T15:00:00.000Z",
  crmConfirmedRevenueAtIsExplicit: true,
};

test("Purchase exige venta real, facturación confirmada y ctwa_clid", () => {
  const missingSale = evaluateMetaPurchase(base, { conversationId: "c1" });
  assert.equal(missingSale.eligible, false);
  assert.deepEqual(missingSale.missing, ["confirmed_sale"]);

  const missingRevenue = evaluateMetaPurchase({
    ...base,
    sold: true,
    crmConfirmedRevenueAmount: 0,
  }, { conversationId: "c1" });
  assert.equal(missingRevenue.eligible, false);
  assert.ok(missingRevenue.missing.includes("confirmed_revenue"));

  const missingClick = evaluateMetaPurchase({ ...base, sold: true, firstReferral: null }, { conversationId: "c1" });
  assert.equal(missingClick.eligible, false);
  assert.ok(missingClick.missing.includes("ctwa_clid"));

  const missingWaba = evaluateMetaPurchase({ ...base, sold: true, wabaId: null }, { conversationId: "c1" });
  assert.ok(missingWaba.missing.includes("waba_id"));

  const missingSaleTime = evaluateMetaPurchase({ ...base, sold: true, crmConfirmedRevenueAt: null }, { conversationId: "c1" });
  assert.ok(missingSaleTime.missing.includes("sale_event_time"));

  const inferredSaleTime = evaluateMetaPurchase({ ...base, sold: true, crmConfirmedRevenueAtIsExplicit: false }, { conversationId: "c1" });
  assert.ok(inferredSaleTime.missing.includes("sale_event_time"));

  const missingOpportunity = evaluateMetaPurchase({ ...base, sold: true, opportunityId: null }, { conversationId: "c1" });
  assert.ok(missingOpportunity.missing.includes("opportunity_id"));
});

test("la facturación confirmada posterior habilita una oportunidad ya vendida", () => {
  const soldBeforeBilling = evaluateMetaPurchase({
    ...base,
    sold: true,
    crmConfirmedRevenueAmount: null,
    crmConfirmedRevenueAt: null,
  }, { conversationId: "c1" });
  assert.equal(soldBeforeBilling.eligible, false);
  assert.ok(soldBeforeBilling.missing.includes("confirmed_revenue"));
  const billedLater = evaluateMetaPurchase({ ...base, sold: true }, { conversationId: "c1" });
  assert.equal(billedLater.eligible, true);
  assert.equal(billedLater.eventDate.toISOString(), "2026-12-04T15:00:00.000Z");
});

test("sold y crmOutcome Vendido producen el mismo event_id por oportunidad", () => {
  const fromStatus = { ...base, sold: true };
  const fromOutcome = { ...base, crmOutcome: "Vendido" };
  assert.equal(metaPurchaseEventId(fromStatus, "c1"), metaPurchaseEventId(fromOutcome, "c1"));
  assert.equal(evaluateMetaPurchase(fromStatus, { conversationId: "c1" }).eventId,
    evaluateMetaPurchase(fromOutcome, { conversationId: "c1" }).eventId);
  assert.notEqual(metaPurchaseEventId({ ...base, opportunityId: "opp-456" }, "c1"), metaPurchaseEventId(fromStatus, "c1"));
});

test("payload de Business Messaging conserva ctwa_clid sin hash y exige valor/moneda", () => {
  const { evaluation, payload } = buildMetaPurchasePayload({ ...base, crmOutcome: "Vendido" }, { conversationId: "c1" });
  assert.equal(evaluation.eligible, true);
  assert.equal(payload.event_name, "Purchase");
  assert.equal(payload.action_source, "business_messaging");
  assert.equal(payload.messaging_channel, "whatsapp");
  assert.equal(payload.user_data.whatsapp_business_account_id, "222222222");
  assert.equal(payload.user_data.ctwa_clid, "ARbitrary-Ctwa_Click-ID");
  assert.equal(payload.custom_data.value, 150000.5);
  assert.equal(payload.custom_data.currency, "ARS");
  assert.equal(payload.custom_data.order_id, "opp-123");
  assert.equal(payload.event_time, 1796396400);
});

test("configuración enruta datasets por phone_number_id y luego por WABA", () => {
  const env = {
    META_CONVERSIONS_ENABLED: "false",
    META_GRAPH_API_VERSION: "v25.0",
    META_CONVERSIONS_ACCESS_TOKEN: "secret",
    META_CONVERSIONS_DATASETS_JSON: JSON.stringify([
      { datasetId: "123456", wabaId: "waba-a", phoneNumberIds: ["111"] },
      { datasetId: "789012", wabaId: "waba-b", phoneNumberIds: ["222"] },
    ]),
  };
  const config = metaConversionsInternals.conversionConfig(env);
  assert.equal(config.enabled, false);
  assert.equal(metaConversionsInternals.findRoute(config, { wabaPhoneId: "222", wabaId: "waba-a" }).datasetId, "789012");
  assert.equal(metaConversionsInternals.findRoute(config, { wabaPhoneId: "999", wabaId: "waba-a" }).datasetId, "123456");
});

test("clasifica errores temporales de Meta para reintentos seguros", () => {
  const rateLimit = metaConversionsInternals.metaRequestError({ error: { code: 4, message: "rate" } }, 400);
  const invalid = metaConversionsInternals.metaRequestError({ error: { code: 100, message: "invalid" } }, 400);
  assert.equal(rateLimit.retryable, true);
  assert.equal(invalid.retryable, false);
});

test("el lease bloquea envíos concurrentes y el reintento conserva el evento", () => {
  const now = new Date("2026-12-04T15:00:00.000Z").getTime();
  const canClaim = metaConversionsInternals.canClaimConversion;
  assert.equal(canClaim({ status: "sending", leaseUntil: new Date(now + 60_000) }, { now }), false);
  assert.equal(canClaim({ status: "sending", leaseUntil: new Date(now - 1) }, { now }), true);
  assert.equal(canClaim({ status: "retry_pending", nextRetryAt: new Date(now + 60_000) }, { now }), false);
  assert.equal(canClaim({ status: "retry_pending", nextRetryAt: new Date(now + 60_000) }, { now, force: true }), true);
  assert.equal(canClaim({ status: "uncertain" }, { now }), false);
  assert.equal(canClaim({ status: "uncertain" }, { now, force: true }), true);
  assert.equal(canClaim({ status: "sent" }, { now, force: true }), false);
});

test("un error temporal reintenta automáticamente con el mismo event_id", async () => {
  const seenEventIds = [];
  const fetchImpl = async (_url, options) => {
    const request = JSON.parse(options.body);
    seenEventIds.push(request.data[0].event_id);
    if (seenEventIds.length === 1) {
      return { ok: false, status: 503, json: async () => ({ error: { code: 2, message: "temporal" } }) };
    }
    return { ok: true, status: 200, json: async () => ({ events_received: 1 }) };
  };
  const result = await metaConversionsInternals.postToMetaWithRetry({
    config: { apiVersion: "v25.0", partnerAgent: "crm-partner" },
    route: { datasetId: "123456", accessToken: "secret" },
    payload: { event_id: "stable-id" },
    fetchImpl,
  });
  assert.equal(result.events_received, 1);
  assert.deepEqual(seenEventIds, ["stable-id", "stable-id"]);
});

test("test_event_code usa otro event_id y no bloquea el envío productivo", async () => {
  const requests = [];
  const fetchImpl = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return { ok: true, status: 200, json: async () => ({ events_received: 1 }) };
  };
  const route = { datasetId: "123456", accessToken: "secret" };
  const payload = { event_id: "stable-production-id" };
  await metaConversionsInternals.postToMetaWithRetry({
    config: { apiVersion: "v27.0", partnerAgent: "crm-partner", testEventCode: "TEST123" },
    route,
    payload,
    fetchImpl,
  });
  await metaConversionsInternals.postToMetaWithRetry({
    config: { apiVersion: "v27.0", partnerAgent: "crm-partner", testEventCode: "" },
    route,
    payload,
    fetchImpl,
  });
  assert.match(requests[0].data[0].event_id, /^stable-production-id_test_/);
  assert.equal(requests[0].test_event_code, "TEST123");
  assert.equal(requests[0].partner_agent, "crm-partner");
  assert.equal(requests[1].data[0].event_id, "stable-production-id");
  assert.equal("test_event_code" in requests[1], false);
  const testMode = metaConversionsInternals.deliveryMode({ testEventCode: "TEST123" });
  assert.equal(metaConversionsInternals.canClaimConversion({ status: "test_sent", deliveryMode: testMode }, { mode: testMode }), false);
  assert.equal(metaConversionsInternals.canClaimConversion({ status: "test_sent", deliveryMode: testMode }, { mode: "production" }), true);
});

test("el lote manual excluye enviados, inciertos y reintentos que aún no vencieron", () => {
  const now = new Date("2026-12-04T15:00:00.000Z").getTime();
  const candidate = metaConversionsInternals.isBatchRetryCandidate;
  assert.equal(candidate({ status: "pending" }, { now }), true);
  assert.equal(candidate({ status: "retry_pending", nextRetryAt: new Date(now - 1) }, { now }), true);
  assert.equal(candidate({ status: "retry_pending", nextRetryAt: new Date(now + 60_000) }, { now }), false);
  assert.equal(candidate({ status: "uncertain" }, { now }), false);
  assert.equal(candidate({ status: "failed" }, { now }), false);
  assert.equal(candidate({ status: "sent" }, { now }), false);
});

test("una respuesta de red incierta no se reintenta automáticamente", async () => {
  let calls = 0;
  await assert.rejects(metaConversionsInternals.postToMetaWithRetry({
    config: { apiVersion: "v27.0", partnerAgent: "crm-partner" },
    route: { datasetId: "123456", accessToken: "secret" },
    payload: { event_id: "uncertain-id" },
    fetchImpl: async () => { calls += 1; throw new TypeError("network"); },
  }), (error) => error?.uncertain === true && error?.code === "NETWORK_UNCERTAIN");
  assert.equal(calls, 1);
});

test("el historial sanitiza secretos y no expone el payload de atribución", () => {
  const row = metaConversionsInternals.conversionHistoryRow({
    id: "event-1",
    data: () => ({
      status: "failed",
      conversationId: "conversation-1",
      attempts: 2,
      errorMessage: "Bearer private-token https://x.test/?access_token=secret",
      payload: {
        event_time: 1796396400,
        user_data: { ctwa_clid: "private-click" },
        custom_data: { value: 2500, currency: "ARS" },
      },
    }),
  }, "production");
  assert.equal(row.amount, 2500);
  assert.equal(row.currency, "ARS");
  assert.match(row.errorMessage, /\[redacted\]/);
  assert.equal(JSON.stringify(row).includes("private-click"), false);
});

test("el resumen separa enviadas, pendientes, fallidas, inciertas y pruebas", () => {
  const summary = metaConversionsInternals.summarizeConversionCounts({
    sent: 3,
    pending: 1,
    retry_pending: 2,
    sending: 1,
    ready_disabled: 1,
    configuration_required: 1,
    failed: 4,
    uncertain: 2,
    test_sent: 5,
  });
  assert.deepEqual(summary, { sent: 3, pending: 6, failed: 4, uncertain: 2, testSent: 5 });
});

