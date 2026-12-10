import { db } from "./firebaseAdmin.js";
import { validateFlowDefinition } from "./chatbotFlow.js";
import { createChatbotRuntime } from "./chatbotRuntime.js";

const FLOW_COLLECTION = "chatbotFlows";
const CATALOG_COLLECTION = "chatbotCatalogs";
const RUNTIME_CONFIG_COLLECTION = "chatbotRuntimeConfigs";
const CONFIRMATION_QUESTION_ID = "chatbot_confirmacion_pedido";
const SIMULATION_PHONE_ID = "100000000000000";
const SIMULATION_CUSTOMER = "5493510000000";
const MAX_RESPONSES = 200;

export const CHATBOT_SIMULATION_ACTIONS = Object.freeze(["chatbot_assistant_simulate"]);
const ACTION_SET = new Set(CHATBOT_SIMULATION_ACTIONS);

function fail(message, statusCode = 400, details = null) {
  const error = Object.assign(new Error(message), { statusCode });
  if (details) error.details = details;
  throw error;
}

function clean(value, max = 500) {
  return String(value ?? "").trim().slice(0, max);
}

function requireAdmin(actor) {
  if (!actor?.isAdmin || !actor?.uid || !actor?.email) fail("Acceso administrativo requerido", 403);
}

function requireId(value, label) {
  const id = clean(value, 160);
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(id)) fail(`${label} inválido`);
  return id;
}

function requireVersion(value) {
  const version = Number(value);
  if (!Number.isSafeInteger(version) || version < 1) fail("Versión publicada inválida");
  return version;
}

function versionDocumentId(version) {
  return `v${String(version).padStart(8, "0")}`;
}

function plainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function serializable(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value?.toDate === "function") return value.toDate().toISOString();
  if (Array.isArray(value)) return value.map(serializable);
  if (typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, serializable(item)]));
  return value;
}

function responseEntry(input) {
  const wrapped = plainObject(input) && Object.hasOwn(input, "value");
  const value = wrapped ? input.value : input;
  const fallback = plainObject(value) ? JSON.stringify(value) : String(value ?? "Omitido");
  return { value, display: clean(wrapped ? input.display ?? fallback : fallback, 500) };
}

function inboundMessage(value, sequence) {
  const base = {
    id: `simulation-${sequence}`,
    from: SIMULATION_CUSTOMER,
    timestamp: String(1_000 + sequence),
  };
  if (plainObject(value) && Number.isFinite(Number(value.latitude)) && Number.isFinite(Number(value.longitude))) {
    return { ...base, type: "location", location: { latitude: value.latitude, longitude: value.longitude, name: value.name || null } };
  }
  if (plainObject(value) && value.phone) {
    return {
      ...base,
      type: "contacts",
      contacts: [{ name: { formatted_name: value.name || "Contacto simulado" }, phones: [{ phone: value.phone }] }],
    };
  }
  return { ...base, type: "text", text: { body: String(value ?? "") } };
}

function catalogSkuReferences(flow) {
  if (flow?.catalogQuote?.enabled !== true) return [];
  const questionsByKey = new Map((flow.questions || []).map((question) => [question.key, question]));
  const lines = Array.isArray(flow.catalogQuote.items) && flow.catalogQuote.items.length
    ? flow.catalogQuote.items
    : [flow.catalogQuote];
  const references = new Set();
  for (const line of lines) {
    const keys = Array.isArray(line.skuAnswerKeys) && line.skuAnswerKeys.length
      ? line.skuAnswerKeys
      : [line.skuAnswerKey].filter(Boolean);
    for (const key of keys) {
      for (const option of questionsByKey.get(key)?.options || []) {
        if (/^[a-zA-Z0-9._-]{1,80}$/.test(option.value || "")) references.add(option.value);
      }
    }
  }
  return [...references].sort();
}

function catalogUsable(catalog, requiredSkus) {
  if (!catalog || catalog.active !== true || catalog.currency !== "ARS" || !Array.isArray(catalog.products)) return false;
  const activeSkus = new Set(catalog.products.filter((product) => product.active !== false).map((product) => product.sku));
  return requiredSkus.every((sku) => activeSkus.has(sku));
}

async function readCatalog(database, catalogId, requiredSkus) {
  if (!catalogId) return null;
  const snapshot = await database.collection(CATALOG_COLLECTION).doc(catalogId).get();
  if (!snapshot.exists) return null;
  const catalog = { ...(snapshot.data() || {}), id: snapshot.id };
  return catalogUsable(catalog, requiredSkus) ? catalog : null;
}

async function resolveCatalog(database, { flow, flowDocument, versionDocument }) {
  const requiredSkus = catalogSkuReferences(flow);
  if (flow.catalogQuote?.enabled !== true) {
    return { catalog: null, method: "not_required", warning: null, requiredSkuCount: 0 };
  }

  const directId = clean(versionDocument?.catalogId || flowDocument?.catalogId || flow?.catalogId, 160);
  if (directId) {
    const catalog = await readCatalog(database, requireId(directId, "Catálogo"), requiredSkus);
    if (catalog) return { catalog, method: "flow_catalog_id", warning: null, requiredSkuCount: requiredSkus.length };
  }

  const phoneId = clean(versionDocument?.businessPhoneId || flowDocument?.businessPhoneId, 25);
  if (phoneId) {
    const configSnapshot = await database.collection(RUNTIME_CONFIG_COLLECTION).doc(phoneId).get();
    const assignedId = clean(configSnapshot.exists ? configSnapshot.get("catalogId") : "", 160);
    if (assignedId) {
      const catalog = await readCatalog(database, requireId(assignedId, "Catálogo asignado"), requiredSkus);
      if (catalog) return { catalog, method: "runtime_assignment", warning: null, requiredSkuCount: requiredSkus.length };
    }
  }

  if (!requiredSkus.length) {
    return {
      catalog: null,
      method: "unresolved",
      warning: "El flujo solicita cotización pero no expone SKU verificables.",
      requiredSkuCount: 0,
    };
  }

  const snapshot = await database.collection(CATALOG_COLLECTION).get();
  const matches = snapshot.docs
    .map((document) => ({ ...(document.data() || {}), id: document.id }))
    .filter((catalog) => catalogUsable(catalog, requiredSkus));
  if (matches.length === 1) {
    return { catalog: matches[0], method: "unique_sku_match", warning: null, requiredSkuCount: requiredSkus.length };
  }
  return {
    catalog: null,
    method: matches.length ? "ambiguous" : "unresolved",
    warning: matches.length
      ? "Más de un catálogo contiene todos los SKU del asistente. Asigná un catálogo mediante la configuración del número."
      : "No se encontró un catálogo activo que contenga todos los SKU del asistente.",
    requiredSkuCount: requiredSkus.length,
  };
}

async function resolveFlow(database, payload) {
  const flowId = requireId(payload.flowId, "Identificador de flujo");
  const flowRef = database.collection(FLOW_COLLECTION).doc(flowId);
  const flowSnapshot = await flowRef.get();
  if (!flowSnapshot.exists) fail("Flujo inexistente", 404);
  const flowDocument = flowSnapshot.data() || {};
  if (flowDocument.status === "deleted" || flowDocument.deletedAt) fail("El flujo fue eliminado", 410);
  const source = payload.source === "published" ? "published" : payload.source === "draft" ? "draft" : null;
  if (!source) fail("Seleccioná borrador o versión publicada");

  if (source === "published") {
    const version = requireVersion(payload.version || flowDocument.publishedVersion);
    const versionRef = flowRef.collection("versions").doc(versionDocumentId(version));
    const versionSnapshot = await versionRef.get();
    if (!versionSnapshot.exists) fail(`La versión publicada v${version} no existe`, 404);
    const versionDocument = versionSnapshot.data() || {};
    if (Number(versionDocument.version) !== version) fail("El snapshot publicado no coincide con la versión solicitada", 409);
    return {
      flowId,
      flowDocument,
      versionDocument,
      source,
      version,
      sourceLabel: `Versión publicada v${version}`,
      rawFlow: versionDocument.flow,
    };
  }

  const rawFlow = plainObject(payload.draft) ? payload.draft : flowDocument.draft;
  return {
    flowId,
    flowDocument,
    versionDocument: null,
    source,
    version: Math.max(1, Number(flowDocument.revision) || 1),
    sourceLabel: `Borrador actual · revisión ${Math.max(1, Number(flowDocument.revision) || 1)}`,
    rawFlow,
  };
}

function createMemoryRepository({ flowId, version, flow, catalog, transcript }) {
  const memory = {
    session: null,
    conversation: { chatbotCommercialEligible: true },
    intentCount: 0,
    transfers: [],
  };
  return {
    memory,
    repository: {
      async getConversation() { return structuredClone(memory.conversation); },
      async getPublishedFlow() { return { id: flowId, version, flow, seller: null, limits: { maxMessagesPerSession: 100, maxMessagesPerMinute: 100, maxSendAttempts: 1 } }; },
      async getSession() { return memory.session ? structuredClone(memory.session) : null; },
      async getAssignedCatalog() { return catalog ? structuredClone(catalog) : null; },
      async commitInbound({ session, expectedRevision, transfer, outbox }) {
        if ((memory.session?.revision || 0) !== expectedRevision) return { kind: "conflict" };
        memory.session = { ...structuredClone(session), revision: expectedRevision + 1 };
        for (const intent of outbox?.intents || []) {
          memory.intentCount += 1;
          transcript.push({
            id: `bot-${memory.intentCount}`,
            kind: "bot",
            type: intent.type,
            body: intent.body,
            options: (intent.options || []).map(({ id, label, value }) => ({ id, label, value })),
          });
        }
        if (transfer) memory.transfers.push(structuredClone(transfer));
        return { kind: "committed", outboxId: outbox?.id || null };
      },
    },
  };
}

function currentQuestion(flow, state) {
  if (!state?.currentQuestionId) return null;
  if (state.currentQuestionId === CONFIRMATION_QUESTION_ID) {
    return {
      id: CONFIRMATION_QUESTION_ID,
      key: CONFIRMATION_QUESTION_ID,
      prompt: flow.confirmation.prompt,
      type: "buttons",
      required: true,
      options: [
        { id: "confirmar_pedido", label: flow.confirmation.confirmLabel, value: "confirmar_pedido" },
        { id: "modificar_datos", label: flow.confirmation.editLabel, value: "modificar_datos" },
      ],
    };
  }
  return flow.questions.find((question) => question.id === state.currentQuestionId) || null;
}

async function simulateWithRuntime({ flowId, version, flow, catalog, responses }) {
  const transcript = [];
  const { memory, repository } = createMemoryRepository({ flowId, version, flow, catalog, transcript });
  let transportCalls = 0;
  const runtime = createChatbotRuntime({
    repository,
    sender: { async send() { transportCalls += 1; fail("El transporte no debe ejecutarse en modo simulación", 500); } },
    config: {
      runtimeEnabled: true,
      sendEnabled: false,
      allowedPhoneIds: new Set([SIMULATION_PHONE_ID]),
      maxOutboundPerSession: 100,
      maxOutboundPerMinute: 100,
      maxSendAttempts: 1,
    },
    now: () => 2_000_000,
  });

  let sequence = 1;
  await runtime.processInbound({ phoneId: SIMULATION_PHONE_ID, message: inboundMessage("__iniciar_simulacion__", sequence) });
  for (const input of responses) {
    const response = responseEntry(input);
    transcript.push({ id: `customer-${sequence}`, kind: "customer", type: "text", body: response.display, options: [] });
    sequence += 1;
    await runtime.processInbound({ phoneId: SIMULATION_PHONE_ID, message: inboundMessage(response.value, sequence) });
  }

  const compact = memory.session?.state || null;
  const state = compact ? {
    ...compact,
    status: memory.session.status,
    transferReason: memory.session.transferReason || compact.transferReason || null,
  } : null;
  return {
    transcript,
    state,
    currentQuestion: currentQuestion(flow, state),
    quote: state?.catalogEstimate || memory.transfers.at(-1)?.catalogEstimate || null,
    transfer: memory.transfers.at(-1) || null,
    effects: {
      firestoreWrites: 0,
      metaCalls: transportCalls,
      ordersCreated: 0,
      opportunitiesCreated: 0,
    },
  };
}

export function createChatbotSimulationService({ database = db } = {}) {
  async function simulate(actor, payload = {}) {
    requireAdmin(actor);
    const responses = Array.isArray(payload.responses) ? payload.responses : [];
    if (responses.length > MAX_RESPONSES) fail(`La simulación admite hasta ${MAX_RESPONSES} respuestas`);
    const resolved = await resolveFlow(database, payload);
    const validation = validateFlowDefinition(resolved.rawFlow);
    if (!validation.valid) {
      fail("El flujo contiene errores y no puede simularse", 422, { errors: validation.errors, warnings: validation.warnings });
    }
    const flow = { ...validation.flow, id: resolved.flowId };
    const catalogResolution = await resolveCatalog(database, { flow, flowDocument: resolved.flowDocument, versionDocument: resolved.versionDocument });
    const runtime = await simulateWithRuntime({
      flowId: resolved.flowId,
      version: resolved.version,
      flow,
      catalog: catalogResolution.catalog,
      responses,
    });
    return {
      simulation: serializable({
        ok: true,
        assistant: { id: resolved.flowId, name: flow.name },
        source: { type: resolved.source, label: resolved.sourceLabel, version: resolved.source === "published" ? resolved.version : null, revision: Number(resolved.flowDocument.revision) || null },
        catalog: catalogResolution.catalog ? {
          id: catalogResolution.catalog.id,
          name: catalogResolution.catalog.name,
          revision: Number(catalogResolution.catalog.revision) || null,
          currency: catalogResolution.catalog.currency,
          activeProductCount: catalogResolution.catalog.products.filter((product) => product.active !== false).length,
          resolutionMethod: catalogResolution.method,
          requiredSkuCount: catalogResolution.requiredSkuCount,
        } : {
          id: null,
          name: null,
          revision: null,
          currency: null,
          activeProductCount: 0,
          resolutionMethod: catalogResolution.method,
          requiredSkuCount: catalogResolution.requiredSkuCount,
        },
        warnings: [catalogResolution.warning].filter(Boolean),
        humanKeyword: flow.transfer.humanKeywords[0] || null,
        validation: { valid: true, warnings: validation.warnings },
        ...runtime,
      }),
    };
  }

  async function handleAction(actor, action, payload) {
    if (action === "chatbot_assistant_simulate") return simulate(actor, payload);
    fail("Acción de simulación inválida");
  }

  return Object.freeze({ simulate, handleAction });
}

export function isChatbotSimulationAction(action) {
  return ACTION_SET.has(action);
}

export const chatbotSimulation = createChatbotSimulationService();

export const chatbotSimulationInternals = Object.freeze({
  catalogSkuReferences,
  catalogUsable,
  responseEntry,
  versionDocumentId,
});
