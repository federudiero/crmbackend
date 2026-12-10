import assert from "node:assert/strict";
import { createAuthorizedAdminContext } from "./seedHogarcrilChatbot.mjs";
import { createChatbotSimulationService } from "../lib/chatbotSimulation.js";

const context = await createAuthorizedAdminContext("crmsistem-d3009");
try {
  const service = createChatbotSimulationService({ database: context.db });
  const response = await service.simulate(
    { uid: "X94pCV8vvib7hf98AJIajlNORIx2", email: "alainismael95@gmail.com", isAdmin: true },
    {
      flowId: "7FR9mJIlSefYsNpY2m0k",
      source: "published",
      version: 1,
      responses: ["blancos", "LATEX-PREMIUM-20", "2", "no", "Juan", "Córdoba", "sin observaciones"],
    }
  );
  const simulation = response.simulation;
  assert.equal(simulation.source.type, "published");
  assert.equal(simulation.source.version, 1);
  assert.equal(simulation.catalog.id, "aDOwlvPLnav16WlqJxhN");
  assert.equal(simulation.catalog.activeProductCount, 28);
  assert.equal(simulation.quote.subtotal, 68000);
  assert.equal(simulation.state.currentQuestionId, "chatbot_confirmacion_pedido");
  assert.deepEqual(simulation.effects, { firestoreWrites: 0, metaCalls: 0, ordersCreated: 0, opportunitiesCreated: 0 });
  console.log(JSON.stringify({
    projectId: context.identity.effectiveProjectId,
    flowId: simulation.assistant.id,
    source: simulation.source,
    catalog: simulation.catalog,
    quote: simulation.quote,
    state: { status: simulation.state.status, currentQuestionId: simulation.state.currentQuestionId },
    effects: simulation.effects,
  }, null, 2));
} finally {
  await context.app.delete();
}
