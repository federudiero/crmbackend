import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import handler, { waWebhookDiagnosticsInternals } from "../api/waWebhook.js";
import { db } from "../lib/firebaseAdmin.js";

const CENTRAL = "111111111111111";
const INDIVIDUAL = "222222222222222";
const WABA = "333333333333333";
const PRIVATE = "contenido-privado-no-log";
const SECRET = "test-local-secret-not-production";

function change(phoneId, id) {
  return { field: "messages", value: {
    metadata: { phone_number_id: phoneId, display_phone_number: "+5491100000000" },
    messages: [{ id, from: "5491100000001", timestamp: "1797028400", type: "text", text: { body: PRIVATE } }],
  }};
}

function makeResponse() {
  return { statusCode: null, body: null, setHeader() {}, status(code) { this.statusCode = code; return this; },
    send(body) { this.body = body; return this; }, end() { return this; } };
}

function signedRequest(value, signatureValid = true) {
  const rawBody = Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
  return { method: "POST", headers: { "x-hub-signature-256": `sha256=${signatureValid ? createHmac("sha256", SECRET).update(rawBody).digest("hex") : "0".repeat(64)}` }, rawBody };
}

function overrideEnvironment(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  }
}

function logCapture(t) {
  const logs = [];
  for (const method of ["info", "warn", "error"]) t.mock.method(console, method, (line) => {
    if (typeof line === "string" && line.startsWith("[WA_DIAG] ")) logs.push(JSON.parse(line.slice(10)));
  });
  return logs;
}

// Double de Firestore en memoria. Se interceptan las operaciones sin acceder a ningún proyecto.
function memoryDatabase(t) {
  const memory = new Map([[`wabaNumbers/${INDIVIDUAL}`, { mode: "coexistence", isOnBizApp: true, wabaId: WABA, active: true, status: "connected", webhookSubscription: { status: "subscribed" }, ownerUid: "seller-test", owner: "seller@example.com", ownerName: "Juli" }]]);
  function ref(key) {
    return {
      key, id: key.split("/").at(-1),
      collection(name) { return collection(key + "/" + name); },
      async get() {
        const data = memory.get(key);
        return { exists: memory.has(key), id: this.id, data: () => data, get: (field) => data?.[field] };
      },
    };
  }
  function collection(name) { return { doc(id) { return ref(name + "/" + id); } }; }
  t.mock.method(db, "collection", collection);
  t.mock.method(db, "runTransaction", async (work) => {
    const writes = [];
    const result = await work({
      get: (r) => r.get(),
      set: (r, value, opts) => writes.push(() => memory.set(r.key, opts?.merge ? { ...memory.get(r.key), ...value } : value)),
      create: (r, value) => writes.push(() => { assert.equal(memory.has(r.key), false); memory.set(r.key, value); }),
    });
    for (const write of writes) write();
    return result;
  });
  return memory;
}

test("resume el lote mixto sin leer contenidos ni confundir números", () => {
  const summary = waWebhookDiagnosticsInternals.diagnosticChanges(
    { entry: [{ id: WABA, changes: [change(CENTRAL, "wamid.central"), change(INDIVIDUAL, "wamid.individual")] }] },
    { CRM_CENTRAL_PHONE_ID: CENTRAL, CHATBOT_ALLOWED_PHONE_IDS: CENTRAL }
  );
  assert.equal(summary.length, 2);
  assert.equal(summary[0].central, true);
  assert.equal(summary[0].chatbotAllowed, true);
  assert.equal(summary[1].central, false);
  assert.equal(summary[1].chatbotAllowed, false);
  assert.equal(summary[1].incoming, 1);
  assert.ok(!JSON.stringify(summary).includes(PRIVATE));
  assert.ok(!JSON.stringify(summary).includes("5491100000001"));
  assert.ok(!JSON.stringify(summary).includes("wamid."));
});

test("el webhook firmado mixto procesa estadísticas de ambos números y entrega solo el central al filtro chatbot", async (t) => {
  overrideEnvironment(t, { META_APP_SECRET: SECRET, CRM_OPERATION_START_AT: "2026-01-01T00:00:00Z", CRM_CENTRAL_PHONE_ID: CENTRAL, CRM_CENTRAL_MESSAGE_STORAGE_ENABLED: "true", CHATBOT_ALLOWED_PHONE_IDS: CENTRAL, CHATBOT_RUNTIME_ENABLED: "false", CHATBOT_SEND_ENABLED: "false" });
  const memory = memoryDatabase(t);
  const logs = logCapture(t);
  const req = signedRequest({ object: "whatsapp_business_account", entry: [{ id: WABA, changes: [change(CENTRAL, "wamid.central"), change(INDIVIDUAL, "wamid.individual")] }] });
  const res = makeResponse();
  await handler(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, "EVENT_RECEIVED");
  assert.equal(logs.filter((x) => x.event === "change_received").length, 2);
  assert.equal(logs.find((x) => x.event === "lifecycle_result" && x.phoneId === INDIVIDUAL)?.outcome, "processed");
  assert.equal(logs.find((x) => x.event === "inbound_result" && x.phoneId === INDIVIDUAL)?.outcome, "opportunity_created");
  assert.equal(logs.find((x) => x.event === "inbound_result" && x.phoneId === CENTRAL)?.centralMessageStored, true);
  assert.equal(logs.find((x) => x.event === "inbound_result" && x.phoneId === INDIVIDUAL)?.centralMessageStored, false);
  assert.equal(logs.find((x) => x.event === "chatbot_route")?.selectedChanges, 1);
  assert.equal(logs.find((x) => x.event === "chatbot_route")?.excludedChanges, 1);
  assert.equal(logs.find((x) => x.event === "chatbot_completed")?.results, 1);
  assert.equal(memory.get(`wabaNumbers/${INDIVIDUAL}`).lastEventType, "messages");
  const individual = [...memory.entries()].find(([key]) => key.startsWith(`conversations/${INDIVIDUAL}__`) && !key.includes("/messages/"))?.[1];
  const central = [...memory.entries()].find(([key]) => key.startsWith(`conversations/${CENTRAL}__`) && !key.includes("/messages/"))?.[1];
  assert.equal(individual.assignedToUid, "seller-test");
  assert.equal(individual.crmQualification, "Sin calificar");
  assert.equal(individual.crmStage, "Nuevo");
  assert.equal(individual.crmOutcome, "Activo");
  assert.equal(central.assignedToUid, undefined);
  assert.equal(logs.find(x => x.event === "inbound_result" && x.phoneId === INDIVIDUAL)?.ownerAssigned, true);

  assert.equal([...memory.keys()].filter((k) => k.startsWith(`conversations/${INDIVIDUAL}__`) && k.includes("/messages/")).length, 0);
  assert.equal([...memory.keys()].filter((k) => k.startsWith(`conversations/${CENTRAL}__`) && k.includes("/messages/")).length, 1);
  assert.equal(logs.filter((x) => x.event === "request_failed").length, 0);
  assert.equal(new Set(logs.map((x) => x.requestId)).size, 1);
  assert.ok(!JSON.stringify(logs).includes(PRIVATE));
  assert.ok(!JSON.stringify(logs).includes(SECRET));
  assert.ok(!JSON.stringify(logs).includes("5491100000001"));
  assert.ok(!JSON.stringify(logs).includes("wamid."));
  // Reentrega: no crea una segunda oportunidad ni un segundo mensaje.
  const replay = makeResponse();
  await handler(req, replay);
  assert.equal(replay.statusCode, 200);
  assert.equal(logs.filter((x) => x.event === "inbound_result" && x.outcome === "duplicate").length, 2);
  // Una reasignación administrativa existente no se pisa en cada mensaje.
  const key = [...memory.keys()].find(k => k.startsWith(`conversations/${INDIVIDUAL}__`) && !k.includes("/messages/"));
  memory.set(key, {...memory.get(key), assignedToUid: "other-seller", assignedToEmail: "other@example.com"});
  const next = makeResponse();
  await handler(signedRequest({entry:[{id:WABA,changes:[change(INDIVIDUAL, "wamid.second")]}]}), next);
  assert.equal(next.statusCode,200);
  assert.equal(memory.get(key).assignedToUid,"other-seller");
  assert.equal([...memory.keys()].filter(k => k.startsWith(`conversations/${INDIVIDUAL}__`) && !k.includes("/messages/")).length,1);

});

test("firma inválida se rechaza antes de procesar metadatos", async (t) => {
  overrideEnvironment(t, { META_APP_SECRET: SECRET });
  t.mock.method(db, "collection", () => { assert.fail("No debe acceder a Firestore"); });
  const logs = logCapture(t);
  const res = makeResponse();
  await handler(signedRequest({ entry: [{ id: WABA, changes: [change(INDIVIDUAL, "wamid.private")] }] }, false), res);
  assert.equal(res.statusCode, 403);
  assert.ok(logs.some((x) => x.event === "signature_rejected"));
  assert.ok(!logs.some((x) => x.event === "change_received"));
  assert.ok(!JSON.stringify(logs).includes(PRIVATE));
});

test("fallo interno queda visible sin exponer el error bruto y mantiene el ACK actual", async (t) => {
  overrideEnvironment(t, { META_APP_SECRET: SECRET, CRM_CENTRAL_PHONE_ID: CENTRAL });
  t.mock.method(db, "collection", () => { throw Object.assign(new Error(PRIVATE), { code: 7 }); });
  const logs = logCapture(t);
  const res = makeResponse();
  await handler(signedRequest({ entry: [{ id: WABA, changes: [change(INDIVIDUAL, "wamid.private")] }] }), res);
  assert.equal(res.statusCode, 200);
  const error = logs.find((x) => x.event === "request_failed");
  assert.equal(error?.stage, "statistics");
  assert.equal(error?.errorCode, "7");
  assert.equal(error?.acknowledgedDespiteError, true);
  assert.equal(logs.some((x) => x.event === "chatbot_route"), false);
  assert.ok(!JSON.stringify(logs).includes(PRIVATE));
});

test("verifica el stream original con JSON no canónico y secret con salto de línea, sin tocar req.body", async (t) => {
  overrideEnvironment(t,{META_APP_SECRET:"  "+SECRET+"\n"});
  const logs=logCapture(t);
  const raw=Buffer.from('{ "entry" : [ ], "object" : "whatsapp_business_account" }\n');
  const req={
    method:"POST",
    headers:{"x-hub-signature-256":"sha256="+createHmac("sha256",SECRET).update(raw).digest("hex"),"content-length":String(raw.length)},
    get body(){throw new Error("No se debe leer el cuerpo parseado");},
    async *[Symbol.asyncIterator](){yield raw.subarray(0,10);yield raw.subarray(10);}
  };
  const res=makeResponse();await handler(req,res);
  assert.equal(res.statusCode,200);
  const verified=logs.find(x=>x.event==="signature_verified");
  assert.equal(verified?.rawSource,"stream");
  assert.equal(verified?.secretHadOuterWhitespace,true);
  assert.equal(logs.find(x=>x.event==="raw_body_read")?.contentLengthMatches,true);
  assert.ok(!JSON.stringify(logs).includes(SECRET));
});
test("no reconstruye el cuerpo original usando JSON.stringify del objeto ya parseado", async (t) => {
  overrideEnvironment(t,{META_APP_SECRET:SECRET});
  const logs=logCapture(t);
  const body={entry:[]};
  const req={method:"POST",headers:{"x-hub-signature-256":"sha256="+createHmac("sha256",SECRET).update(JSON.stringify(body)).digest("hex")},body};
  const res=makeResponse();await handler(req,res);
  assert.equal(res.statusCode,503);
  assert.equal(logs.find(x=>x.event==="body_missing")?.rawSource,"unavailable");
  assert.ok(!logs.some(x=>x.event==="signature_verified"));
});
test("un secreto distinto continúa siendo rechazado aunque el cuerpo y la cabecera sean válidos", async (t) => {
  overrideEnvironment(t,{META_APP_SECRET:"otro-secreto"});
  const logs=logCapture(t);
  const res=makeResponse();await handler(signedRequest({entry:[]}),res);
  assert.equal(res.statusCode,403);
  assert.equal(logs.find(x=>x.event==="signature_rejected")?.reason,"HMAC_MISMATCH");
  assert.ok(!logs.some(x=>x.event==="statistics_started"));
});
