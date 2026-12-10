import assert from "node:assert/strict";
import { createAuthorizedAdminContext } from "./seedHogarcrilChatbot.mjs";
import { validateFlowDefinition } from "../lib/chatbotFlow.js";
import { createChatbotRuntime } from "../lib/chatbotRuntime.js";
import { simulateChatbotFlow } from "../lib/crmManagement.js";

const PROJECT_ID = "crmsistem-d3009";
const FLOW_ID = "7FR9mJIlSefYsNpY2m0k";
const VERSION = 1;
const VERSION_DOCUMENT_ID = "v00000001";
const CATALOG_ID = "aDOwlvPLnav16WlqJxhN";
const MEMORY_PHONE_ID = "999999999999999";
const CUSTOMER_PHONE = "5493511111111";
const ADMIN = Object.freeze({ uid: "simulator-memory", email: "simulator@example.test", isAdmin: true });
const SELLER = Object.freeze({ uid: "seller-memory", email: "seller-memory@example.test", name: "Vendedor simulado" });

const clone = (value) => structuredClone(value);

function sameValue(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function runSimulatorContract(flow, responses) {
  const traversed = [];
  let result = simulateChatbotFlow(ADMIN, { flow, responses: [] }).chatbot;
  assert.equal(result.ok, true, JSON.stringify(result.validation?.errors || []));
  for (let index = 0; index < responses.length; index += 1) {
    traversed.push(result.state.currentQuestionId);
    result = simulateChatbotFlow(ADMIN, { flow, responses: responses.slice(0, index + 1) }).chatbot;
    assert.equal(result.ok, true, JSON.stringify(result.validation?.errors || []));
  }
  return { result, traversed };
}

function createMemoryRuntime(flow, catalog) {
  const state = {
    session: null,
    conversation: { chatbotCommercialEligible: true },
    intents: [],
    transfers: [],
    transcript: [],
    metaCalls: 0,
    firestoreWrites: 0,
  };
  const repository = {
    async getConversation() { return clone(state.conversation); },
    async getPublishedFlow() {
      return { id: FLOW_ID, version: VERSION, flow, seller: SELLER, limits: { maxMessagesPerSession: 100, maxMessagesPerMinute: 100, maxSendAttempts: 1 } };
    },
    async getSession() { return clone(state.session); },
    async getAssignedCatalog() { return clone(catalog); },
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
  const sender = { async send() { state.metaCalls += 1; throw new Error("No debe invocarse Meta durante la simulación"); } };
  const runtime = createChatbotRuntime({
    repository,
    sender,
    config: {
      runtimeEnabled: true,
      sendEnabled: false,
      allowedPhoneIds: new Set([MEMORY_PHONE_ID]),
      maxOutboundPerSession: 100,
      maxOutboundPerMinute: 100,
      maxSendAttempts: 1,
    },
    now: () => 2_000_000,
  });
  let sequence = 0;
  async function inbound(answer, display = String(answer)) {
    sequence += 1;
    const before = state.intents.length;
    state.transcript.push({ actor: "CLIENTE", text: display });
    const result = await runtime.processInbound({
      phoneId: MEMORY_PHONE_ID,
      message: { id: `memory-${sequence}`, from: CUSTOMER_PHONE, timestamp: String(1_000 + sequence), type: "text", text: { body: String(answer) } },
    });
    for (const intent of state.intents.slice(before)) {
      state.transcript.push({
        actor: "CHATBOT",
        text: intent.body,
        ...(intent.options?.length ? { options: intent.options.map((option) => option.label) } : {}),
      });
    }
    return result;
  }
  return { inbound, state };
}

async function runConversation(flow, catalog, definition) {
  const core = runSimulatorContract(flow, definition.responses);
  const memory = createMemoryRuntime(flow, catalog);
  let runtimeResult;
  if (definition.firstMessageIsAnswer) {
    runtimeResult = await memory.inbound(definition.responses[0], definition.display?.[0]);
    for (let index = 1; index < definition.responses.length; index += 1) {
      runtimeResult = await memory.inbound(definition.responses[index], definition.display?.[index]);
    }
  } else {
    await memory.inbound("hola", "Hola");
    for (let index = 0; index < definition.responses.length; index += 1) {
      runtimeResult = await memory.inbound(definition.responses[index], definition.display?.[index]);
    }
  }
  assert.equal(memory.state.metaCalls, 0);
  assert.equal(memory.state.firestoreWrites, 0);
  const quote = memory.state.session?.state?.catalogEstimate || memory.state.transfers.at(-1)?.catalogEstimate || null;
  return {
    name: definition.name,
    traversedQuestions: core.traversed,
    customerResponses: definition.responses,
    transcript: memory.state.transcript,
    messageCount: memory.state.transcript.filter((message) => message.actor === "CHATBOT").length,
    products: quote?.items || [],
    subtotal: quote?.subtotal ?? null,
    finalState: memory.state.session?.status || runtimeResult?.status || null,
    transferReason: memory.state.session?.transferReason || null,
    orderConfirmed: memory.state.transfers.at(-1)?.orderConfirmed === true,
    sellerAssigned: memory.state.conversation.assignedToUid === SELLER.uid,
    simulatorState: core.result.state.status,
    simulatorTransferReason: core.result.state.transferReason || null,
    simulatorOrderConfirmed: core.result.state.orderConfirmed === true,
    metaCalls: memory.state.metaCalls,
    firestoreWrites: memory.state.firestoreWrites,
  };
}

async function main() {
  const context = await createAuthorizedAdminContext(PROJECT_ID);
  try {
    const flowRef = context.db.collection("chatbotFlows").doc(FLOW_ID);
    const versionRef = flowRef.collection("versions").doc(VERSION_DOCUMENT_ID);
    const catalogRef = context.db.collection("chatbotCatalogs").doc(CATALOG_ID);
    const [flowSnapshot, versionSnapshot, catalogSnapshot] = await Promise.all([
      flowRef.get(),
      versionRef.get(),
      catalogRef.get(),
    ]);
    assert.equal(flowSnapshot.exists, true, "No existe el flujo autorizado");
    assert.equal(versionSnapshot.exists, true, "No existe la versión publicada v1");
    assert.equal(catalogSnapshot.exists, true, "No existe el catálogo autorizado");

    const flowDocument = flowSnapshot.data() || {};
    const versionDocument = versionSnapshot.data() || {};
    const catalogDocument = { id: catalogSnapshot.id, ...(catalogSnapshot.data() || {}) };
    assert.equal(flowSnapshot.id, FLOW_ID);
    assert.equal(flowDocument.name, "Hogarcril Córdoba 2026 - Asistente comercial");
    assert.equal(flowDocument.revision, 3);
    assert.equal(flowDocument.status, "published");
    assert.equal(flowDocument.publishedVersion, VERSION);
    assert.equal(flowDocument.runtimeEnabled === true, false);
    assert.equal(flowDocument.businessPhoneId || null, null);
    assert.equal(versionSnapshot.id, VERSION_DOCUMENT_ID);
    assert.equal(versionDocument.version, VERSION);
    assert.equal(versionDocument.runtimeEnabled === true, false);
    assert.equal(versionDocument.businessPhoneId || null, null);
    assert.equal(catalogSnapshot.id, CATALOG_ID);
    assert.equal(catalogDocument.products.filter((product) => product.active !== false).length, 28);

    // Fuente exclusiva de las pruebas: snapshot inmutable publicado, nunca flowDocument.draft.
    const validation = validateFlowDefinition(versionDocument.flow);
    assert.equal(validation.valid, true, JSON.stringify(validation.errors));
    const publishedFlow = validation.flow;
    assert.equal(publishedFlow.questions.length, 26);
    const catalog = { ...catalogDocument, revision: Number(catalogDocument.revision) || 1 };

    const optionDiagnostics = publishedFlow.questions
      .filter((question) => ["list", "buttons"].includes(question.type))
      .map((question) => ({
        questionId: question.id,
        labels: question.options.map((option) => option.label),
        unique: new Set(question.options.map((option) => option.label.toLocaleLowerCase("es-AR"))).size === question.options.length,
      }));
    assert.ok(optionDiagnostics.every((item) => item.unique));
    const productSkus = new Set(catalog.products.filter((product) => product.active !== false).map((product) => product.sku));
    const visibleSkus = new Set(publishedFlow.questions.flatMap((question) => question.options || []).map((option) => option.value).filter((value) => productSkus.has(value)));
    assert.equal(visibleSkus.size, 28);

    const premiumBase = ["blancos", "LATEX-PREMIUM-20", "2", "no", "Juan Pérez", "Córdoba", "sin observaciones"];
    const threeProducts = ["blancos", "LATEX-PREMIUM-20", "2", "si", "membranas", "MEM-LIQ-10", "1", "si", "combos", "COMBO-ECO-RODILLO", "1", "María Gómez", "Córdoba", "entrega por la tarde"];
    const scenarios = [
      { name: "1. Dos Látex Premium de 20 L", responses: [...premiumBase, "confirmar_pedido"] },
      { name: "2. Tres productos distintos", responses: [...threeProducts, "confirmar_pedido"] },
      { name: "3. Asesor humano desde el inicio", responses: ["asesor"], firstMessageIsAnswer: true },
      { name: "4. Cambia de opinión durante la compra", responses: [...premiumBase, "modificar_datos", "blancos", "LATEX-ECO-20", "1", "no", "Laura", "Córdoba", "cambió a línea Eco", "confirmar_pedido"] },
      { name: "5. Cantidades incorrectas", responses: ["blancos", "LATEX-PREMIUM-20", "0", "-2", "abc"] },
      { name: "6. Producto inexistente y recuperación", responses: ["blancos", "SKU-INEXISTENTE", "LATEX-PREMIUM-20", "1", "no", "Carlos", "Córdoba", "sin observaciones"] },
      { name: "7. Completa datos y confirma", responses: ["colores", "LATEX-COLOR-4", "2", "no", "Sofía", "Villa Allende", "Azul mediterráneo", "confirmar_pedido"] },
      { name: "8. Modifica antes de confirmar", responses: [...premiumBase, "modificar_datos"] },
    ];

    const results = [];
    for (const scenario of scenarios) results.push(await runConversation(publishedFlow, catalog, scenario));

    const first = results[0];
    assert.equal(first.subtotal, 68000);
    assert.equal(first.finalState, "READY_FOR_HUMAN");
    assert.equal(first.transferReason, "ORDER_CONFIRMED");
    assert.equal(first.orderConfirmed, true);
    assert.equal(first.sellerAssigned, true);
    assert.equal(results[1].products.length, 3);
    assert.equal(results[1].subtotal, 115500);
    assert.equal(results[2].transferReason, "CUSTOMER_REQUESTED_HUMAN");
    assert.equal(results[2].orderConfirmed, false);
    assert.equal(results[3].products[0].sku, "LATEX-ECO-20");
    assert.equal(results[3].subtotal, 28000);
    assert.equal(results[4].transferReason, "MAX_ATTEMPTS");
    assert.equal(results[4].orderConfirmed, false);
    assert.equal(results[5].finalState, "WAITING_FOR_CUSTOMER");
    assert.equal(results[5].simulatorState, "WAITING_FOR_CUSTOMER");
    assert.equal(results[6].subtotal, 56000);
    assert.equal(results[6].orderConfirmed, true);
    assert.equal(results[7].finalState, "WAITING_FOR_CUSTOMER");
    assert.equal(results[7].simulatorState, "WAITING_FOR_CUSTOMER");
    assert.equal(results[7].simulatorOrderConfirmed, false);
    assert.ok(results.every((result) => result.metaCalls === 0 && result.firestoreWrites === 0));

    const finalFlowSnapshot = await flowRef.get();
    const finalFlow = finalFlowSnapshot.data() || {};
    assert.equal(finalFlow.revision, 3);
    assert.equal(finalFlow.status, "published");
    assert.equal(finalFlow.publishedVersion, 1);
    assert.equal(finalFlow.runtimeEnabled === true, false);
    assert.equal(finalFlow.businessPhoneId || null, null);
    assert.equal(sameValue(finalFlow.draft, flowDocument.draft), true);

    console.log(JSON.stringify({
      identity: context.identity,
      source: {
        projectId: PROJECT_ID,
        flowPath: `chatbotFlows/${FLOW_ID}`,
        publishedVersionPath: `chatbotFlows/${FLOW_ID}/versions/${VERSION_DOCUMENT_ID}`,
        usedPublishedSnapshot: true,
        usedDraft: false,
        revision: finalFlow.revision,
        status: finalFlow.status,
        publishedVersion: finalFlow.publishedVersion,
        questions: publishedFlow.questions.length,
        runtimeEnabled: finalFlow.runtimeEnabled === true,
        businessPhoneId: finalFlow.businessPhoneId || null,
        catalogPath: `chatbotCatalogs/${CATALOG_ID}`,
        activeProducts: productSkus.size,
        visibleSkus: visibleSkus.size,
      },
      simulatorContract: "crmManagement.simulateChatbotFlow -> chatbotFlow.simulateFlow",
      runtimeContract: "createChatbotRuntime con repositorio, catálogo, vendedor y remitente en memoria",
      categories: publishedFlow.questions.find((question) => question.id === "categoria_1")?.options.map((option) => option.label) || [],
      optionLabelsUnambiguous: optionDiagnostics.every((item) => item.unique),
      conversationsSimulated: results.length,
      results,
      effects: { firestoreReads: 4, firestoreWrites: 0, metaCalls: 0, productionOrders: 0, opportunitiesCreated: 0 },
      errors: [],
      verdict: "PUBLISHED_FLOW_END_TO_END_OK",
    }, null, 2));
  } finally {
    await context.app.delete();
  }
}

main().catch((error) => {
  console.error(JSON.stringify({ verdict: "PUBLISHED_FLOW_REQUIRES_CORRECTIONS", error: error.message, code: error.code || null }, null, 2));
  process.exitCode = 1;
});
