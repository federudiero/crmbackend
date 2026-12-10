import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  HOGARCRIL_TARGET,
  buildHogarcrilDraftUpdate,
  makeHogarcrilFlow,
  reconcileHogarcrilCatalog,
} from "../lib/hogarcrilFlowRepair.js";
import { advanceSimulation, createSimulation, validateFlowDefinition } from "../lib/chatbotFlow.js";
import { buildChatbotCatalogEstimate, sameChatbotCatalogEstimate } from "../lib/chatbotCommercialQuote.js";

const previewCatalog = JSON.parse(fs.readFileSync(new URL("../data/hogarcril_2026_catalog.json", import.meta.url), "utf8"));
const realCatalog = JSON.parse(fs.readFileSync(new URL("../data/hogarcril_2026_real_catalog_snapshot.json", import.meta.url), "utf8"));

function clone(value) { return structuredClone(value); }
function playableCatalog(catalog = realCatalog) { return { ...catalog, revision: 1 }; }
function play(flow, answers) {
  let state = createSimulation(flow);
  for (const answer of answers) state = advanceSimulation(flow, state, answer);
  return state;
}

test("concilia inequívocamente los 28 SKU de la vista previa con el catálogo real", () => {
  const mapping = reconcileHogarcrilCatalog(previewCatalog, realCatalog);
  assert.equal(mapping.length, 28);
  assert.equal(new Set(mapping.map((row) => row.targetSku)).size, 28);
  assert.deepEqual(mapping.slice(0, 5).map((row) => [row.sourceSku, row.targetSku]), [
    ["HOG-LAT-ECO-20", "LATEX-ECO-20"],
    ["HOG-LAT-ECO-10", "LATEX-ECO-10"],
    ["HOG-LAT-PRE-20", "LATEX-PREMIUM-20"],
    ["HOG-LAT-PRE-10", "LATEX-PREMIUM-10"],
    ["HOG-LAT-LAV-20", "LATEX-LAVABLE-20"],
  ]);
  assert.deepEqual(mapping.at(-1), {
    sourceSku: "HOG-CMB-SUP-ROL-END",
    targetSku: "COMBO-SUPERIOR",
    name: "Combo Látex Superior, rodillo y enduido",
    presentation: "Combo",
    variant: "",
    matchedBy: "normalized_name+presentation+variant",
  });
});

test("detiene coincidencias faltantes, ambiguas o inactivas sin inferir SKU", () => {
  const missing = clone(previewCatalog);
  missing.products[0].name = "Producto inexistente";
  assert.throws(() => reconcileHogarcrilCatalog(missing, realCatalog), (error) => error.code === "SKU_MATCH_MISSING");

  const ambiguous = clone(realCatalog);
  ambiguous.products[27] = { ...ambiguous.products[0], sku: "SKU-DUPLICADO" };
  assert.throws(() => reconcileHogarcrilCatalog(previewCatalog, ambiguous), (error) => error.code === "SKU_MATCH_AMBIGUOUS");

  const inactive = clone(realCatalog);
  inactive.products[0].active = false;
  assert.throws(() => reconcileHogarcrilCatalog(previewCatalog, inactive), (error) => error.code === "SKU_MATCH_INACTIVE");
});

test("genera 26 preguntas válidas, etiquetas inequívocas y solo SKU activos del catálogo real", () => {
  const flow = makeHogarcrilFlow(realCatalog);
  const validation = validateFlowDefinition(flow);
  assert.equal(validation.valid, true, JSON.stringify(validation.errors));
  assert.equal(validation.flow.questions.length, 26);
  const realSkus = new Set(realCatalog.products.filter((product) => product.active !== false).map((product) => product.sku));
  const skuQuestions = validation.flow.questions.filter((question) => question.id.startsWith("sku_"));
  for (const question of skuQuestions) {
    assert.equal(question.options.length <= 10, true);
    assert.equal(new Set(question.options.map((item) => item.label)).size, question.options.length);
    for (const item of question.options) {
      assert.equal(item.label.length <= 24, true, item.label);
      assert.equal(realSkus.has(item.value), true, item.value);
      assert.equal(item.value.startsWith("HOG-"), false);
    }
  }
  const labels = skuQuestions.flatMap((question) => question.options.map((item) => item.label));
  assert.equal(labels.includes("Mem. Poliuretánica 20 L"), true);
  assert.equal(labels.includes("Eco + rodillo"), true);
  assert.equal(labels.includes("Eco + rodillo + enduido"), true);
});

test("cotiza una, dos y tres líneas con precios dinámicos del catálogo", () => {
  const flow = validateFlowDefinition(makeHogarcrilFlow(realCatalog)).flow;
  const one = play(flow, ["blancos", "LATEX-PREMIUM-20", 2, "no", "Juan", "Córdoba", "sin aclaraciones"]);
  const quoteOne = buildChatbotCatalogEstimate(flow, one.answers, playableCatalog());
  assert.equal(quoteOne.subtotal, 68000);
  assert.equal(one.currentQuestionId, "chatbot_confirmacion_pedido");

  const two = play(flow, ["blancos", "LATEX-PREMIUM-20", 2, "si", "membranas", "MEM-LIQ-10", 1, "no", "Ana", "Córdoba", "sin aclaraciones"]);
  assert.equal(buildChatbotCatalogEstimate(flow, two.answers, playableCatalog()).subtotal, 86000);

  const three = play(flow, ["blancos", "LATEX-PREMIUM-20", 2, "si", "membranas", "MEM-LIQ-10", 1, "si", "combos", "COMBO-ECO-RODILLO", 1, "Luis", "Córdoba", "sin aclaraciones"]);
  const quoteThree = buildChatbotCatalogEstimate(flow, three.answers, playableCatalog());
  assert.equal(quoteThree.subtotal, 115500);
  const changedCatalog = playableCatalog({ ...realCatalog, products: realCatalog.products.map((product) => product.sku === "COMBO-ECO-RODILLO" ? { ...product, price: 30000 } : product) });
  assert.equal(sameChatbotCatalogEstimate(quoteThree, buildChatbotCatalogEstimate(flow, three.answers, changedCatalog)), false);

  const confirmed = advanceSimulation(flow, three, "confirmar_pedido");
  assert.equal(confirmed.orderConfirmed, true);
  assert.equal(confirmed.status, "READY_FOR_HUMAN");
  assert.equal(play(flow, ["asesor"]).transferReason, "CUSTOMER_REQUESTED_HUMAN");
});

test("prepara una actualización del mismo borrador sin acción de creación, publicación ni runtime", () => {
  const flow = validateFlowDefinition(makeHogarcrilFlow(realCatalog)).flow;
  const update = buildHogarcrilDraftUpdate(flow, 1);
  assert.equal(update.action, "chatbot_flow_update");
  assert.equal(update.flowId, HOGARCRIL_TARGET.flowId);
  assert.equal(update.expectedRevision, 1);
  assert.equal(update.flow.name, HOGARCRIL_TARGET.flowName);
  assert.equal(Object.hasOwn(update, "catalogId"), false);
  assert.equal(Object.hasOwn(update, "requestedEnabled"), false);
});
