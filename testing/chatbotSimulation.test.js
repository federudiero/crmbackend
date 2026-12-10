import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createChatbotSimulationService } from "../lib/chatbotSimulation.js";
import { makeHogarcrilFlow } from "../lib/hogarcrilFlowRepair.js";
import { validateFlowDefinition } from "../lib/chatbotFlow.js";

const clone = (value) => structuredClone(value);

class Snapshot {
  constructor(path, value) {
    this.id = path.split("/").at(-1);
    this.exists = value !== undefined;
    this.value = value;
  }
  data() { return this.exists ? clone(this.value) : undefined; }
  get(key) { return this.exists ? clone(this.value?.[key]) : undefined; }
}

class DocumentReference {
  constructor(database, path) { this.database = database; this.path = path; }
  async get() {
    this.database.reads.push(this.path);
    return new Snapshot(this.path, this.database.rows.get(this.path));
  }
  collection(name) { return new CollectionReference(this.database, `${this.path}/${name}`); }
}

class CollectionReference {
  constructor(database, path) { this.database = database; this.path = path; }
  doc(id) { return new DocumentReference(this.database, `${this.path}/${id}`); }
  async get() {
    this.database.reads.push(this.path);
    const prefix = `${this.path}/`;
    const docs = [...this.database.rows.entries()]
      .filter(([path]) => path.startsWith(prefix) && !path.slice(prefix.length).includes("/"))
      .map(([path, value]) => new Snapshot(path, value));
    return { docs };
  }
}

class MemoryDatabase {
  constructor(entries) {
    this.rows = new Map(entries.map(([path, value]) => [path, clone(value)]));
    this.reads = [];
  }
  collection(name) { return new CollectionReference(this, name); }
}

const admin = { uid: "admin", email: "admin@example.test", isAdmin: true };
const rawCatalog = JSON.parse(fs.readFileSync(new URL("../data/hogarcril_2026_real_catalog_snapshot.json", import.meta.url), "utf8"));
const catalog = { ...rawCatalog, revision: 1 };
const publishedFlow = validateFlowDefinition(makeHogarcrilFlow(catalog)).flow;

function fixture(extra = []) {
  const flowDocument = {
    name: publishedFlow.name,
    status: "published",
    revision: 3,
    publishedVersion: 1,
    versionCount: 1,
    runtimeEnabled: false,
    businessPhoneId: null,
    draft: { ...publishedFlow, welcomeMessage: "Bienvenida del borrador" },
  };
  const database = new MemoryDatabase([
    ["chatbotFlows/flow_hogarcril", flowDocument],
    ["chatbotFlows/flow_hogarcril/versions/v00000001", { version: 1, sourceRevision: 2, flow: publishedFlow, runtimeEnabled: false, businessPhoneId: null }],
    ["chatbotCatalogs/catalog_hogarcril", catalog],
    ...extra,
  ]);
  return { database, service: createChatbotSimulationService({ database }) };
}

const premiumResponses = ["blancos", "LATEX-PREMIUM-20", "2", "no", "Juan", "Córdoba", "sin observaciones"];

test("simula el snapshot publicado y resuelve un único catálogo por sus SKU", async () => {
  const { database, service } = fixture();
  const { simulation } = await service.simulate(admin, { flowId: "flow_hogarcril", source: "published", version: 1, responses: [] });
  assert.equal(simulation.source.type, "published");
  assert.equal(simulation.source.version, 1);
  assert.equal(simulation.assistant.name, publishedFlow.name);
  assert.equal(simulation.catalog.id, "catalog_hogarcril");
  assert.equal(simulation.catalog.resolutionMethod, "unique_sku_match");
  assert.equal(simulation.catalog.requiredSkuCount, 28);
  assert.equal(simulation.currentQuestion.id, "categoria_1");
  assert.match(simulation.transcript[0].body, /Hogarcril Córdoba/);
  assert.equal(database.reads.some((path) => path.includes("v00000001")), true);
  assert.deepEqual(simulation.effects, { firestoreWrites: 0, metaCalls: 0, ordersCreated: 0, opportunitiesCreated: 0 });
});

test("cotiza con precios vigentes, confirma y deriva sin persistir efectos", async () => {
  const { service } = fixture();
  const { simulation } = await service.simulate(admin, {
    flowId: "flow_hogarcril",
    source: "published",
    version: 1,
    responses: [...premiumResponses, "confirmar_pedido"],
  });
  assert.equal(simulation.quote.subtotal, 68000);
  assert.deepEqual(simulation.quote.items.map((item) => [item.sku, item.quantity, item.unitPrice]), [["LATEX-PREMIUM-20", 2, 34000]]);
  assert.equal(simulation.state.status, "READY_FOR_HUMAN");
  assert.equal(simulation.state.transferReason, "ORDER_CONFIRMED");
  assert.equal(simulation.state.orderConfirmed, true);
  assert.equal(simulation.transfer.orderConfirmed, true);
  assert.equal(simulation.effects.firestoreWrites, 0);
  assert.equal(simulation.effects.metaCalls, 0);
});

test("aísla asistentes y permite probar un borrador local sin reemplazar el publicado", async () => {
  const { service } = fixture();
  const localDraft = { ...publishedFlow, name: "Borrador local aislado", welcomeMessage: "Solo borrador local" };
  const first = await service.simulate(admin, { flowId: "flow_hogarcril", source: "draft", draft: localDraft, responses: ["asesor"] });
  const second = await service.simulate(admin, { flowId: "flow_hogarcril", source: "published", version: 1, responses: [] });
  assert.equal(first.simulation.source.type, "draft");
  assert.equal(first.simulation.assistant.name, "Borrador local aislado");
  assert.equal(first.simulation.state.transferReason, "CUSTOMER_REQUESTED_HUMAN");
  assert.equal(second.simulation.source.type, "published");
  assert.equal(second.simulation.transcript.some((message) => message.body === "Solo borrador local"), false);
  assert.equal(second.simulation.state.currentQuestionId, "categoria_1");
});

test("maneja varias líneas, SKU inexistente, cantidades inválidas y solicitud humana", async () => {
  const { service } = fixture();
  const three = await service.simulate(admin, { flowId: "flow_hogarcril", source: "published", version: 1, responses: [
    "blancos", "LATEX-PREMIUM-20", "2", "si", "membranas", "MEM-LIQ-10", "1", "si", "combos", "COMBO-ECO-RODILLO", "1", "Ana", "Córdoba", "sin observaciones",
  ] });
  assert.equal(three.simulation.quote.items.length, 3);
  assert.equal(three.simulation.quote.subtotal, 115500);

  const missing = await service.simulate(admin, { flowId: "flow_hogarcril", source: "published", version: 1, responses: ["blancos", "SKU-INEXISTENTE"] });
  assert.equal(missing.simulation.state.currentQuestionId, "sku_blancos_1");
  assert.equal(missing.simulation.state.attemptsForCurrentQuestion, 1);

  const invalid = await service.simulate(admin, { flowId: "flow_hogarcril", source: "published", version: 1, responses: ["blancos", "LATEX-PREMIUM-20", "0", "-1", "abc"] });
  assert.equal(invalid.simulation.state.transferReason, "MAX_ATTEMPTS");
  assert.equal(invalid.simulation.state.orderConfirmed, undefined);

  const human = await service.simulate(admin, { flowId: "flow_hogarcril", source: "published", version: 1, responses: ["asesor"] });
  assert.equal(human.simulation.state.transferReason, "CUSTOMER_REQUESTED_HUMAN");
  assert.equal(human.simulation.transfer.orderConfirmed, false);
});

test("modificar reinicia respuestas y elimina la cotización anterior", async () => {
  const { service } = fixture();
  const before = await service.simulate(admin, { flowId: "flow_hogarcril", source: "published", version: 1, responses: premiumResponses });
  assert.equal(before.simulation.quote.subtotal, 68000);
  const modified = await service.simulate(admin, { flowId: "flow_hogarcril", source: "published", version: 1, responses: [...premiumResponses, "modificar_datos"] });
  assert.equal(modified.simulation.state.currentQuestionId, "categoria_1");
  assert.deepEqual(modified.simulation.state.answers, {});
  assert.equal(modified.simulation.quote, null);
  assert.equal(modified.simulation.state.orderConfirmed, false);
});

test("no adivina entre catálogos ambiguos y exige permisos administrativos", async () => {
  const duplicateCatalog = { ...catalog, name: "Otro catálogo compatible" };
  const { database, service } = fixture([["chatbotCatalogs/catalog_compatible", duplicateCatalog]]);
  const deniedReads = database.reads.length;
  await assert.rejects(
    service.simulate({ uid: "seller", email: "seller@example.test", isAdmin: false }, { flowId: "flow_hogarcril", source: "published", version: 1 }),
    (error) => error?.statusCode === 403
  );
  assert.equal(database.reads.length, deniedReads);
  const { simulation } = await service.simulate(admin, { flowId: "flow_hogarcril", source: "published", version: 1, responses: premiumResponses });
  assert.equal(simulation.catalog.id, null);
  assert.equal(simulation.catalog.resolutionMethod, "ambiguous");
  assert.match(simulation.warnings[0], /Más de un catálogo/);
  assert.equal(simulation.state.transferReason, "QUOTE_UNAVAILABLE");
  assert.equal(simulation.effects.firestoreWrites, 0);
});
