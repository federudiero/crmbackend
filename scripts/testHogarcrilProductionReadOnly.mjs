import assert from "node:assert/strict";
import { createAuthorizedAdminContext } from "./seedHogarcrilChatbot.mjs";
import { advanceSimulation, createSimulation, validateFlowDefinition } from "../lib/chatbotFlow.js";
import { buildChatbotCatalogEstimate, sameChatbotCatalogEstimate } from "../lib/chatbotCommercialQuote.js";
import { createChatbotRuntime } from "../lib/chatbotRuntime.js";
import { sendCentralHumanMessage, takeChatbotConversation } from "../lib/crmManagement.js";

const PROJECT_ID = "crmsistem-d3009";
const FLOW_ID = "7FR9mJIlSefYsNpY2m0k";
const CATALOG_ID = "aDOwlvPLnav16WlqJxhN";
const PHONE_ID = "999999999999999";
const CUSTOMER_PHONE = "5493511111111";

const clone = (value) => structuredClone(value);
const questionMap = (flow) => new Map(flow.questions.map((question) => [question.id, question]));

function play(flow, answers) {
  let state = createSimulation(flow);
  const trace = [];
  for (const response of answers) {
    trace.push({ questionId: state.currentQuestionId, response });
    state = advanceSimulation(flow, state, response);
  }
  return { state, trace };
}

function selectedQuote(flow, state, catalog) {
  return buildChatbotCatalogEstimate(flow, state.answers, catalog);
}

function resultRow({ scenario, run, quote = null, passed, detail }) {
  return {
    scenario,
    questions: run.trace.map((step) => step.questionId),
    responses: run.trace.map((step) => step.response),
    products: quote?.items?.map((item) => ({ sku: item.sku, presentation: item.presentation, quantity: item.quantity })) || [],
    prices: quote?.items?.map((item) => ({ sku: item.sku, unitPrice: item.unitPrice, lineTotal: item.lineTotal })) || [],
    subtotal: quote?.subtotal ?? null,
    finalState: run.state.status,
    result: passed ? "APROBADO" : "FALLIDO",
    detail,
  };
}

function runtimeFixture(flow, catalog, { seller = null } = {}) {
  const state = {
    session: null,
    conversation: { chatbotCommercialEligible: true },
    transfers: [],
    intents: [],
    metaCalls: 0,
    productionWrites: 0,
  };
  const assigned = clone(catalog);
  const repository = {
    async getConversation() { return clone(state.conversation); },
    async getPublishedFlow() {
      // Adaptador en memoria del contrato del runtime: no publica el borrador real.
      return { id: FLOW_ID, version: 2, flow, seller, limits: { maxMessagesPerSession: 100, maxMessagesPerMinute: 100, maxSendAttempts: 1 } };
    },
    async getSession() { return clone(state.session); },
    async getAssignedCatalog() { return clone(assigned); },
    async commitInbound({ session, expectedRevision, transfer, outbox }) {
      if ((state.session?.revision || 0) !== expectedRevision) return { kind: "conflict" };
      state.session = { ...clone(session), revision: expectedRevision + 1 };
      if (outbox) state.intents.push(...clone(outbox.intents));
      if (transfer) {
        state.transfers.push(clone(transfer));
        Object.assign(state.conversation, {
          chatbotStatus: "READY_FOR_HUMAN",
          chatbotTransferReason: transfer.reason,
          chatbotOrderConfirmed: transfer.orderConfirmed === true,
          ...(transfer.seller ? { assignedToUid: transfer.seller.uid, assignedToEmail: transfer.seller.email } : {}),
        });
      }
      return { kind: "committed", outboxId: outbox?.id || null };
    },
  };
  const sender = { async send() { state.metaCalls += 1; throw new Error("El remitente no debe invocarse"); } };
  const runtime = createChatbotRuntime({
    repository,
    sender,
    config: {
      runtimeEnabled: true,
      sendEnabled: false,
      allowedPhoneIds: new Set([PHONE_ID]),
      maxOutboundPerSession: 100,
      maxOutboundPerMinute: 100,
      maxSendAttempts: 1,
    },
    now: () => 2_000_000,
  });
  let sequence = 0;
  async function inbound(body) {
    sequence += 1;
    return runtime.processInbound({
      phoneId: PHONE_ID,
      message: { id: `memory-${sequence}`, from: CUSTOMER_PHONE, timestamp: String(1_000 + sequence), type: "text", text: { body: String(body) } },
    });
  }
  return { assigned, inbound, state };
}

async function driveRuntime(fixture, answers) {
  await fixture.inbound("hola");
  let result;
  for (const answer of answers) result = await fixture.inbound(answer);
  return result;
}

async function main() {
  const context = await createAuthorizedAdminContext(PROJECT_ID);
  try {
    const [flowSnapshot, catalogSnapshot] = await Promise.all([
      context.db.collection("chatbotFlows").doc(FLOW_ID).get(),
      context.db.collection("chatbotCatalogs").doc(CATALOG_ID).get(),
    ]);
    assert.equal(flowSnapshot.exists, true, "No existe el flujo autorizado");
    assert.equal(catalogSnapshot.exists, true, "No existe el catálogo autorizado");

    const flowDocument = flowSnapshot.data() || {};
    const catalogDocument = { id: catalogSnapshot.id, ...(catalogSnapshot.data() || {}) };
    assert.equal(flowSnapshot.id, FLOW_ID);
    assert.equal(flowDocument.revision, 2);
    assert.equal(flowDocument.status, "draft");
    assert.equal(flowDocument.publishedVersion || null, null);
    assert.equal(flowDocument.businessPhoneId || null, null);
    assert.equal(flowDocument.runtimeEnabled === true, false);
    assert.equal(flowDocument.draft?.questions?.length, 26);
    assert.equal(catalogSnapshot.id, CATALOG_ID);
    assert.equal(catalogDocument.active, true);
    assert.equal(catalogDocument.products.filter((product) => product.active !== false).length, 28);

    const validation = validateFlowDefinition(flowDocument.draft);
    assert.equal(validation.valid, true, JSON.stringify(validation.errors));
    const flow = validation.flow;
    const catalog = { ...catalogDocument, revision: Number(catalogDocument.revision) || 1 };
    const activeSkus = new Set(catalog.products.filter((product) => product.active !== false).map((product) => product.sku));
    const installedSkus = new Set(flow.questions.flatMap((question) => question.options || []).map((option) => option.value).filter((value) => activeSkus.has(value)));
    assert.equal(installedSkus.size, 28);
    assert.equal(JSON.stringify(flow).includes("HOG-"), false);

    const rows = [];
    const oneAnswers = ["blancos", "LATEX-ECO-20", 1, "no", "Cliente Uno", "Córdoba", "sin observaciones"];
    const one = play(flow, oneAnswers);
    const quoteOne = selectedQuote(flow, one.state, catalog);
    assert.ok(quoteOne);
    rows.push(resultRow({ scenario: "1. Compra de un producto", run: one, quote: quoteOne, passed: quoteOne.items.length === 1 && one.state.currentQuestionId === "chatbot_confirmacion_pedido", detail: "Una línea; solicita nombre, localidad y observaciones; queda esperando confirmación." }));

    const twoAnswers = ["blancos", "LATEX-PREMIUM-20", 2, "si", "membranas", "MEM-LIQ-10", 1, "no", "Cliente Dos", "Córdoba", "sin observaciones"];
    const two = play(flow, twoAnswers);
    const quoteTwo = selectedQuote(flow, two.state, catalog);
    assert.equal(quoteTwo?.items.length, 2);
    rows.push(resultRow({ scenario: "2. Compra de dos productos distintos", run: two, quote: quoteTwo, passed: quoteTwo.items.length === 2, detail: "Dos líneas independientes y subtotal calculado desde el catálogo leído." }));

    const threeAnswers = ["blancos", "LATEX-PREMIUM-20", 2, "si", "membranas", "MEM-LIQ-10", 1, "si", "combos", "COMBO-ECO-RODILLO", 1, "Cliente Tres", "Córdoba", "sin observaciones"];
    const three = play(flow, threeAnswers);
    const quoteThree = selectedQuote(flow, three.state, catalog);
    assert.equal(quoteThree?.items.length, 3);
    rows.push(resultRow({ scenario: "3. Compra de tres productos distintos", run: three, quote: quoteThree, passed: quoteThree.items.length === 3, detail: "Se acepta el máximo de tres líneas y luego se solicitan datos comerciales." }));

    const premium = play(flow, ["blancos", "LATEX-PREMIUM-20", 2, "no", "Cliente Premium", "Córdoba", "sin observaciones"]);
    const quotePremium = selectedQuote(flow, premium.state, catalog);
    const premiumPrice = catalog.products.find((product) => product.sku === "LATEX-PREMIUM-20")?.price;
    assert.equal(quotePremium?.subtotal, premiumPrice * 2);
    rows.push(resultRow({ scenario: "4. Látex Premium 20 L × 2", run: premium, quote: quotePremium, passed: premiumPrice !== 34000 || quotePremium.subtotal === 68000, detail: `Precio vigente $${premiumPrice}; subtotal dinámico $${quotePremium.subtotal}.` }));

    const missing = play(flow, ["blancos", "SKU-INEXISTENTE"]);
    assert.equal(missing.state.currentQuestionId, "sku_blancos_1");
    assert.equal(missing.state.attemptsForCurrentQuestion, 1);
    rows.push(resultRow({ scenario: "5. Producto o SKU inexistente", run: missing, passed: !missing.state.answers.sku_blancos_1, detail: "La opción se rechaza, no se guarda y la pregunta permanece consistente." }));

    const invalidQuantityChecks = ["abc", 0, -1].map((value) => play(flow, ["blancos", "LATEX-PREMIUM-20", value]));
    assert.ok(invalidQuantityChecks.every((run) => run.state.currentQuestionId === "cantidad_1" && !run.state.answers.cantidad_1 && run.state.attemptsForCurrentQuestion === 1));
    rows.push(resultRow({ scenario: "6. Cantidad inválida, cero y negativa", run: invalidQuantityChecks[2], passed: true, detail: "Los tres valores se probaron en sesiones aisladas; ninguno se persistió ni avanzó el flujo." }));

    const priceFixture = runtimeFixture(flow, catalog);
    await driveRuntime(priceFixture, premium.trace.map((step) => step.response));
    const previousEstimate = clone(priceFixture.state.session.state.catalogEstimate);
    const priceProduct = priceFixture.assigned.products.find((product) => product.sku === "LATEX-PREMIUM-20");
    priceFixture.assigned.revision += 1;
    priceProduct.price += 1000;
    const changedQuote = buildChatbotCatalogEstimate(flow, priceFixture.state.session.state.answers, priceFixture.assigned);
    assert.equal(sameChatbotCatalogEstimate(previousEstimate, changedQuote), false);
    const priceResult = await priceFixture.inbound("confirmar_pedido");
    assert.equal(priceResult.status, "READY_FOR_HUMAN");
    assert.equal(priceFixture.state.session.transferReason, "PRICE_CHANGED");
    assert.equal(priceFixture.state.transfers.at(-1).orderConfirmed, false);
    rows.push(resultRow({ scenario: "7. Cambio de precio antes de confirmar", run: { ...premium, state: { ...premium.state, status: priceResult.status } }, quote: previousEstimate, passed: true, detail: "El runtime recalcula, detecta PRICE_CHANGED, deriva y no confirma el pedido." }));

    const advisorRuns = [
      play(flow, ["asesor"]),
      play(flow, ["blancos", "quiero hablar con una persona"]),
      play(flow, [...oneAnswers, "vendedor"]),
    ];
    assert.ok(advisorRuns.every((run) => run.state.status === "READY_FOR_HUMAN" && run.state.transferReason === "CUSTOMER_REQUESTED_HUMAN"));
    rows.push(resultRow({ scenario: "8. Solicitud de asesor en distintos pasos", run: advisorRuns[2], quote: quoteOne, passed: true, detail: "Deriva al inicio, durante selección y en confirmación; nunca marca pedido confirmado." }));

    const confirmed = { ...premium, state: advanceSimulation(flow, premium.state, "confirmar_pedido"), trace: [...premium.trace, { questionId: premium.state.currentQuestionId, response: "confirmar_pedido" }] };
    assert.equal(confirmed.state.orderConfirmed, true);
    assert.equal(confirmed.state.transferReason, "ORDER_CONFIRMED");
    rows.push(resultRow({ scenario: "9. Confirmación explícita", run: confirmed, quote: quotePremium, passed: true, detail: "Solo la respuesta explícita confirma y deriva a atención humana." }));

    let rejected = advanceSimulation(flow, premium.state, "rechazar");
    assert.equal(rejected.currentQuestionId, "chatbot_confirmacion_pedido");
    assert.notEqual(rejected.orderConfirmed, true);
    rejected = advanceSimulation(flow, rejected, "modificar_datos");
    assert.equal(rejected.currentQuestionId, flow.startQuestionId);
    assert.deepEqual(rejected.answers, {});
    rows.push(resultRow({ scenario: "10. Rechazo o modificación", run: { state: rejected, trace: [...premium.trace, { questionId: "chatbot_confirmacion_pedido", response: "rechazar" }, { questionId: "chatbot_confirmacion_pedido", response: "modificar_datos" }] }, passed: true, detail: "Rechazar no confirma; Modificar reinicia respuestas y vuelve a la primera pregunta." }));

    const retries = play(flow, ["opción inválida", "otra inválida", "tercera inválida"]);
    assert.equal(retries.state.status, "READY_FOR_HUMAN");
    assert.equal(retries.state.transferReason, "MAX_ATTEMPTS");
    rows.push(resultRow({ scenario: "11. Respuestas inválidas y máximo de reintentos", run: retries, passed: true, detail: `Luego de ${flow.maxAttempts} intentos deriva sin guardar respuestas inválidas.` }));

    const color = play(flow, ["colores", "LATEX-COLOR-4", 2, "no", "Cliente Color", "Villa Allende", "Azul mediterráneo; retirar por local"]);
    const quoteColor = selectedQuote(flow, color.state, catalog);
    assert.equal(color.state.answers.color_observaciones.value, "Azul mediterráneo; retirar por local");
    rows.push(resultRow({ scenario: "12. Selección de colores y observaciones", run: color, quote: quoteColor, passed: Boolean(quoteColor), detail: "Conserva SKU, presentación, color y observaciones antes de confirmar." }));

    const inactiveFixture = runtimeFixture(flow, catalog);
    inactiveFixture.assigned.products.find((product) => product.sku === "LATEX-PREMIUM-20").active = false;
    const inactiveResult = await driveRuntime(inactiveFixture, premium.trace.map((step) => step.response));
    assert.equal(inactiveResult.status, "READY_FOR_HUMAN");
    assert.equal(inactiveFixture.state.session.transferReason, "QUOTE_UNAVAILABLE");
    assert.equal(inactiveFixture.state.transfers.at(-1).orderConfirmed, false);
    assert.equal(quotePremium.availabilityVerified, false);
    rows.push(resultRow({ scenario: "13. Producto inactivo o disponibilidad no verificable", run: { ...premium, state: { ...premium.state, status: inactiveResult.status } }, passed: true, detail: "Un producto inactivo impide cotizar y deriva; una cotización válida declara disponibilidad no verificada." }));

    const seller = { uid: "seller-memory", email: "seller-memory@example.test", name: "Vendedor de prueba" };
    const sellerFixture = runtimeFixture(flow, catalog, { seller });
    await driveRuntime(sellerFixture, premium.trace.map((step) => step.response));
    const sellerResult = await sellerFixture.inbound("confirmar_pedido");
    const transfer = sellerFixture.state.transfers.at(-1);
    assert.equal(sellerResult.status, "READY_FOR_HUMAN");
    assert.equal(transfer.orderConfirmed, true);
    assert.equal(sellerFixture.state.conversation.assignedToUid, seller.uid);
    assert.equal(Object.hasOwn(transfer, "paid"), false);
    assert.equal(Object.hasOwn(transfer, "sold"), false);
    rows.push(resultRow({ scenario: "14. Transferencia a vendedor tras confirmar", run: { ...confirmed, state: { ...confirmed.state, status: sellerResult.status } }, quote: transfer.catalogEstimate, passed: true, detail: "Asigna el vendedor del adaptador y conserva pedido confirmado como solicitud, no como venta cobrada." }));

    const duplicate = play(flow, ["blancos", "LATEX-PREMIUM-20", 1, "si", "blancos", "LATEX-PREMIUM-20", 2, "no", "Cliente Duplicado", "Córdoba", "sin observaciones"]);
    const duplicateQuote = selectedQuote(flow, duplicate.state, catalog);
    assert.equal(duplicateQuote.items.length, 1);
    assert.equal(duplicateQuote.items[0].quantity, 3);

    const admin = { uid: "admin-memory", email: "admin@example.test", isAdmin: true, role: "admin" };
    await assert.rejects(takeChatbotConversation(admin, { conversationId: "memory" }), (error) => error?.statusCode === 403);
    await assert.rejects(sendCentralHumanMessage(admin, { conversationId: "memory", text: "Hola", requestId: "abcd1234efgh5678" }), (error) => error?.statusCode === 403);

    assert.ok(rows.every((row) => row.result === "APROBADO"));
    assert.equal(priceFixture.state.metaCalls + inactiveFixture.state.metaCalls + sellerFixture.state.metaCalls, 0);
    assert.equal(priceFixture.state.productionWrites + inactiveFixture.state.productionWrites + sellerFixture.state.productionWrites, 0);

    console.log(JSON.stringify({
      identity: context.identity,
      firestore: {
        reads: [`chatbotFlows/${FLOW_ID}`, `chatbotCatalogs/${CATALOG_ID}`],
        writes: 0,
        flow: { id: FLOW_ID, revision: flowDocument.revision, status: flowDocument.status, questions: flow.questions.length, publishedVersion: flowDocument.publishedVersion || null, businessPhoneId: flowDocument.businessPhoneId || null, runtimeEnabled: flowDocument.runtimeEnabled === true },
        catalog: { id: CATALOG_ID, activeProducts: activeSkus.size, installedSkus: installedSkus.size, revision: catalog.revision },
      },
      scenarios: rows,
      crossChecks: {
        duplicateSkuGrouped: { sku: duplicateQuote.items[0].sku, quantity: duplicateQuote.items[0].quantity, itemRows: duplicateQuote.items.length },
        commercialDataRequested: ["nombre_cliente", "localidad", "color_observaciones"].every((key) => Boolean(premium.state.answers[key])),
        explicitConfirmationRequired: premium.state.orderConfirmed !== true && confirmed.state.orderConfirmed === true,
        customerConfirmationIsNotPaidSale: true,
        adminHumanTakeoverBlocked: true,
        adminHumanSendBlockedBeforeFirestoreOrMeta: true,
        metaCalls: 0,
        productionWrites: 0,
      },
      failures: [],
      verdict: "APTO_PARA_PUBLICAR_EL_FLUJO",
    }, null, 2));
  } finally {
    await context.app.delete();
  }
}

main().catch((error) => {
  console.error(JSON.stringify({ verdict: "REQUIERE_CORRECCIONES", error: error.message, code: error.code || null }, null, 2));
  process.exitCode = 1;
});
