import assert from "node:assert/strict";
import fs from "node:fs";
import { makeHogarcrilFlow, reconcileHogarcrilCatalog } from "../lib/hogarcrilFlowRepair.js";
import { validateFlowDefinition, createSimulation, advanceSimulation } from "../lib/chatbotFlow.js";
import { buildChatbotCatalogEstimate } from "../lib/chatbotCommercialQuote.js";

const previewCatalog = JSON.parse(fs.readFileSync("data/hogarcril_2026_catalog.json", "utf8"));
const realCatalog = JSON.parse(fs.readFileSync("data/hogarcril_2026_real_catalog_snapshot.json", "utf8"));
assert.equal(reconcileHogarcrilCatalog(previewCatalog, realCatalog).length, 28);
const flow = makeHogarcrilFlow(realCatalog);
const validation = validateFlowDefinition(flow);
assert.equal(validation.valid, true, JSON.stringify(validation.errors));

function play(answers) {
  let state = createSimulation(validation.flow);
  for (const answer of answers) state = advanceSimulation(validation.flow, state, answer);
  return state;
}

const state = play(["blancos", "LATEX-PREMIUM-20", 2, "no", "Juan", "Córdoba", "sin aclaraciones"]);
const quote = buildChatbotCatalogEstimate(validation.flow, state.answers, { ...realCatalog, revision: 1 });
assert.equal(quote.subtotal, 68000);
assert.equal(state.currentQuestionId, "chatbot_confirmacion_pedido");
assert.equal(advanceSimulation(validation.flow, state, "confirmar_pedido").status, "READY_FOR_HUMAN");
console.log("OK: 28 SKU reales, flujo válido, cotización dinámica y confirmación explícita.");
