import test from "node:test";
import assert from "node:assert/strict";
import {
  authenticateCrmRequest,
  buildInboundCrmPatch,
  crmInternals,
  takeChatbotConversation,
  sendCentralHumanMessage,
  processPendingMetaConversions,
  retryMetaPurchaseConversion,
} from "../lib/crmManagement.js";

test("la API CRM rechaza requests sin Firebase ID token", async () => {
  await assert.rejects(
    authenticateCrmRequest({ headers: {} }),
    (error) => error?.statusCode === 401 && /token/i.test(error.message)
  );
});

test("normaliza estados históricos sin inventar una venta", () => {
  assert.equal(crmInternals.normalizedStatus({}), "nuevo");
  assert.equal(crmInternals.normalizedStatus({ stage: "cerrado" }), "atendido");
  assert.equal(crmInternals.normalizedStatus({ labels: ["vendido"] }), "vendido");
  assert.equal(
    crmInternals.normalizedStatus({ gestionStatus: "en_seguimiento" }),
    "en_seguimiento"
  );
});

test("parsea smb_message_echoes con teléfono y timestamp reales", () => {
  const echo = crmInternals.parseSmbMessageEcho(
    { metadata: { phone_number_id: "123456789" } },
    {
      id: "wamid.TEST",
      to: "5493531234567",
      timestamp: "1788883200",
      type: "text",
      text: { body: "Respuesta" },
    }
  );
  assert.equal(echo.phoneId, "123456789");
  assert.equal(echo.phone, "+5493531234567");
  assert.equal(echo.messageId, "wamid.TEST");
  assert.equal(echo.text, "Respuesta");
  assert.equal(echo.occurredAt.getTime(), 1788883200000);
});

test("acepta smb_message_echoes con BSUID cuando Meta omite el teléfono", () => {
  const echo = crmInternals.parseSmbMessageEcho(
    { metadata: { phone_number_id: "123456789" } },
    { id: "wamid.BSUID", to_user_id: "US.13491208655302741918", timestamp: "1788883200", type: "text" }
  );
  assert.equal(echo.phone, "");
  assert.equal(echo.userId, "US.13491208655302741918");
});

test("rechaza ecos incompletos y calcula mediana", () => {
  assert.equal(crmInternals.parseSmbMessageEcho({}, { id: "x" }), null);
  assert.equal(crmInternals.percentileMedian([60, 10, 30]), 30);
  assert.equal(crmInternals.percentileMedian([10, 20, 30, 40]), 25);
});

test("genera ids de evento compatibles con Firestore", () => {
  assert.equal(crmInternals.sanitizeEventId("meta/in echo?1"), "meta_in_echo_1");
});

test("un nuevo mensaje reabre la espera sin reutilizar una respuesta anterior", () => {
  const { patch, startsPendingCycle } = buildInboundCrmPatch({
    data: {
      gestionStatus: "atendido",
      pendingSinceAt: new Date("2026-09-08T10:00:00Z"),
      lastSellerResponseAt: new Date("2026-09-08T10:01:00Z"),
      currentCycleResponseAt: new Date("2026-09-08T10:01:00Z"),
      responseConfirmation: "webhook",
    },
    isNew: false,
    occurredAt: new Date("2026-09-08T11:00:00Z"),
    message: { id: "wamid.IN" },
    value: {},
  });
  assert.equal(startsPendingCycle, true);
  assert.equal(patch.gestionStatus, "pendiente");
  assert.equal(patch.currentCycleResponseAt, null);
  assert.equal(patch.responseConfirmation, null);
  assert.equal(crmInternals.responseIsConfirmed({ ...patch, firstSellerResponseAt: new Date() }), false);
});

test("un segundo mensaje entrante conserva el inicio del ciclo pendiente", () => {
  const pendingSinceAt = new Date("2026-09-08T10:00:00Z");
  const { patch, startsPendingCycle } = buildInboundCrmPatch({
    data: { gestionStatus: "pendiente", pendingSinceAt },
    isNew: false,
    occurredAt: new Date("2026-09-08T10:03:00Z"),
    message: { id: "wamid.IN2" },
    value: {},
  });
  assert.equal(startsPendingCycle, false);
  assert.equal(patch.gestionStatus, "pendiente");
  assert.equal(Object.hasOwn(patch, "pendingSinceAt"), false);
});

test("una respuesta confirmada calcula el tiempo desde el mensaje entrante", () => {
  const result = crmInternals.buildSellerResponseMutation({
    data: {
      gestionStatus: "pendiente",
      pendingSinceAt: new Date("2026-09-08T10:00:00Z"),
    },
    eventDate: new Date("2026-09-08T10:04:30Z"),
    sourceValue: "whatsapp_business_app",
  });
  assert.equal(result.hasOpenPendingCycle, true);
  assert.equal(result.responseSeconds, 270);
  assert.equal(result.patch.gestionStatus, "atendido");
  assert.equal(result.patch.responseConfirmation, "webhook");
  assert.equal(result.patch.firstResponseTimeSeconds, 270);
});

test("un envío proactivo no inventa atención ni tiempo de respuesta", () => {
  const result = crmInternals.buildSellerResponseMutation({
    data: { gestionStatus: "nuevo" },
    eventDate: new Date("2026-09-08T10:04:30Z"),
    sourceValue: "cloud_api",
    actorEmail: "seller@example.com",
  });
  assert.equal(result.hasOpenPendingCycle, false);
  assert.equal(result.responseSeconds, null);
  assert.equal(Object.hasOwn(result.patch, "gestionStatus"), false);
  assert.equal(Object.hasOwn(result.patch, "firstResponseTimeSeconds"), false);
});

test("las métricas usan la misma muestra y excluyen aperturas de WhatsApp", () => {
  const rows = [
    {
      id: "a",
      phone: "+5493510000001",
      gestionStatus: "vendido",
      sold: true,
      hasConfirmedResponse: true,
      firstInboundAt: new Date("2026-09-08T10:00:00Z"),
      firstSellerResponseAt: new Date("2026-09-08T10:04:00Z"),
      firstResponseTimeSeconds: 240,
      inboundMessageCount: 1,
    },
    {
      id: "b",
      phone: "+5493510000002",
      gestionStatus: "pendiente",
      sold: false,
      hasConfirmedResponse: false,
      firstInboundAt: new Date("2026-09-08T11:00:00Z"),
      inboundMessageCount: 1,
    },
  ];
  const events = [
    { type: "seller_response", conversationId: "a", responseTimeSeconds: 240, responseSource: "whatsapp_business_app" },
    { type: "whatsapp_opened", conversationId: "b" },
  ];
  const metrics = crmInternals.buildMetrics(rows, events, { start: null, end: null });
  assert.equal(metrics.contactsInPeriod, 2);
  assert.equal(metrics.sold, 1);
  assert.equal(metrics.confirmedResponses, 1);
  assert.equal(metrics.withoutResponse, 1);
  assert.equal(metrics.responseSamples, 1);
  assert.equal(metrics.responseUnder5Percent, 100);
});

test("las métricas del chatbot miden desde la transferencia hasta la primera respuesta humana", () => {
  const rows = [{
    id: "bot-a",
    phone: "+5493510000003",
    gestionStatus: "vendido",
    sold: true,
    chatbotStatus: "HUMAN_ACTIVE",
    chatbotFlowId: "flow",
    chatbotFormCompleted: true,
    chatbotTransferReason: "FLOW_COMPLETED",
    chatbotTransferredAt: new Date("2026-09-08T10:00:00Z"),
    firstSellerResponseAt: new Date("2026-09-08T10:05:00Z"),
    firstInboundAt: new Date("2026-09-08T09:55:00Z"),
    inboundMessageCount: 2,
  }];
  const metrics = crmInternals.buildMetrics(rows, [], { start: null, end: null });
  assert.equal(metrics.chatbot.contacts, 1);
  assert.equal(metrics.chatbot.formsCompleted, 1);
  assert.equal(metrics.chatbot.transfers, 1);
  assert.equal(metrics.chatbot.pendingHuman, 0);
  assert.equal(metrics.chatbot.averageTimeToHumanSeconds, 300);
  assert.equal(metrics.chatbot.sold, 1);
});

test("un vendedor no puede leer ni gestionar una conversación asignada a otro", () => {
  const sellerA = { uid: "a", email: "a@example.com", isAdmin: false };
  const sellerB = { uid: "b", email: "b@example.com", isAdmin: false };
  const conversation = { assignedToUid: "a", assignedToEmail: "a@example.com", wabaPhoneId: "123" };
  assert.equal(crmInternals.canReadConversation(sellerA, conversation, new Set(["123"])), true);
  assert.equal(crmInternals.canManageConversation(sellerA, conversation), true);
  assert.equal(crmInternals.canReadConversation(sellerB, conversation, new Set(["123"])), false);
  assert.equal(crmInternals.canManageConversation(sellerB, conversation), false);
});


test("solo vendedores autenticados pueden ejecutar atención humana del chat central", () => {
  const can = crmInternals.canPerformHumanChatAction;
  assert.equal(can({ uid: "admin-1", email: "admin@example.com", isAdmin: true, role: "admin" }), false);
  assert.equal(can({ uid: "admin-1", email: "admin@example.com", isAdmin: false, role: "admin" }), false);
  assert.equal(can({ uid: "seller-1", email: "seller@example.com", isAdmin: false, role: "seller" }), true);
  assert.equal(can({ uid: "driver-1", email: "driver@example.com", isAdmin: false, role: "repartidor" }), false);
  assert.equal(can({ uid: "seller-1", email: "seller@example.com", isAdmin: false }), true);
  assert.equal(can({ uid: "seller-1", isAdmin: false, role: "seller" }), false);
  assert.equal(can(null), false);
});

test("las métricas individuales solo incluyen conexiones verificadas y autorizadas", () => {
  const actor = { uid: "seller-1", email: "seller@example.com", isAdmin: false };
  const rows = [
    { waPhoneId: "11111111", mode: "coexistence", isOnBizApp: true, status: "connected", active: true, verifiedAt: "2026-12-01", ownerUid: "seller-1", owner: "seller@example.com" },
    { waPhoneId: "22222222", mode: "coexistence", isOnBizApp: true, status: "connected", active: true, verifiedAt: "2026-12-01", ownerUid: "seller-2", owner: "other@example.com" },
    { waPhoneId: "33333333", mode: "coexistence", isOnBizApp: true, status: "connected", active: true, verifiedAt: "2026-12-01", ownerUid: "seller-2", allowedUids: ["seller-1"] },
    { waPhoneId: "44444444", mode: "coexistence", isOnBizApp: true, status: "disconnected", active: false, verifiedAt: "2026-12-01", ownerUid: "seller-1" },
    { waPhoneId: "55555555", mode: "coexistence", isOnBizApp: true, status: "connected", active: true, ownerUid: "seller-1" },
  ];
  assert.deepEqual(crmInternals.getAuthorizedIndividualPhoneIds(actor, rows), ["11111111", "33333333"]);
  assert.deepEqual(crmInternals.getAuthorizedIndividualPhoneIds({ ...actor, isAdmin: true }, rows), ["11111111", "22222222", "33333333"]);
});

test("el número central nunca se reutiliza como canal individual", () => {
  const actor = { uid: "seller-1", email: "seller@example.com", isAdmin: false };
  const rows = [{ waPhoneId: "11111111", mode: "coexistence", status: "connected", active: true, verifiedAt: "2026-12-01", ownerUid: "seller-1" }];
  assert.deepEqual(crmInternals.getAuthorizedIndividualPhoneIds(actor, rows, "11111111"), []);
});

test("resuelve repartidor sin modificar la precedencia de administrador o vendedor", () => {
  const resolve = crmInternals.resolveCrmRole;
  assert.equal(resolve({ isAdmin: true, claimRole: "repartidor", profileRole: "repartidor" }), "admin");
  assert.equal(resolve({ isAdmin: false, claimRole: "repartidor", profileRole: "seller" }), "repartidor");
  assert.equal(resolve({ isAdmin: false, claimRole: "", profileRole: "repartidor" }), "seller");
  assert.equal(resolve({ isAdmin: false, claimRole: "seller", profileRole: "seller" }), "seller");
});


test("el backend rechaza takeover y envío central del administrador antes de acceder a Firestore o Meta", async () => {
  const admin = { uid: "admin-1", email: "admin@example.com", isAdmin: true, role: "admin" };
  await assert.rejects(takeChatbotConversation(admin, { conversationId: "c1" }), (error) => error?.statusCode === 403);
  await assert.rejects(sendCentralHumanMessage(admin, { conversationId: "c1", text: "Hola", requestId: "abcd1234efgh5678" }), (error) => error?.statusCode === 403);
});

test("solo el administrador puede operar reintentos de Conversiones Meta", async () => {
  const seller = { uid: "seller-1", email: "seller@example.com", isAdmin: false, role: "seller" };
  await assert.rejects(retryMetaPurchaseConversion(seller, { conversationId: "c1" }), (error) => error?.statusCode === 403);
  await assert.rejects(processPendingMetaConversions(seller, { limit: 10 }), (error) => error?.statusCode === 403);
});
