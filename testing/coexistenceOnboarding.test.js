import test from "node:test";
import assert from "node:assert/strict";
import { createCoexistenceService, coexistenceInternals } from "../lib/coexistenceOnboarding.js";

const actor = { uid: "seller-1", email: "seller@example.com", name: "Seller", isAdmin: false };
const env = {
  META_COEXISTENCE_PILOT_ENABLED: "true",
  META_APP_ID: "12345678",
  META_APP_SECRET: "test-secret",
  META_EMBEDDED_SIGNUP_CONFIG_ID: "87654321",
  META_GRAPH_API_VERSION: "v27.0",
  CRM_CENTRAL_PHONE_ID: "99999999",
};
const sessionId = "abcdefghijklmnopqrstuvwxyzABCDEFGH123456789";

function payload(overrides = {}) {
  return {
    sessionId,
    code: "short-lived-code",
    wabaId: "11111111",
    phoneNumberId: "22222222",
    businessId: "33333333",
    businessNumberAuthorized: true,
    mixedUseNoticeAccepted: true,
    ...overrides,
  };
}

function harness({ metaOverrides = {}, storeOverrides = {} } = {}) {
  const calls = [];
  const store = {
    createSession: async (_actor, hash) => { calls.push(["createSession", hash]); return { expiresAt: "2026-11-24T15:05:00.000Z" }; },
    claimSession: async (_actor, hash) => { calls.push(["claimSession", hash]); },
    markSession: async (_actor, status, code) => { calls.push(["markSession", status, code]); },
    assertConnectionAvailable: async (_actor, phoneId) => { calls.push(["assertAvailable", phoneId]); },
    saveConnection: async (_actor, connection) => { calls.push(["saveConnection", connection]); },
    listConnections: async () => [],
    requestDisconnect: async (_actor, phoneId) => { calls.push(["disconnect", phoneId]); },
    ...storeOverrides,
  };
  const metaClient = {
    exchangeCode: async (code) => { calls.push(["exchange", code]); return "server-only-token"; },
    verifyPhone: async (input) => { calls.push(["verify", input]); return { id: input.phoneId, display_phone_number: "5493534000000", verified_name: "Comercio", quality_rating: "GREEN" }; },
    subscribe: async (input) => { calls.push(["subscribe", input]); return { success: true, confirmed: true }; },
    ...metaOverrides,
  };
  const service = createCoexistenceService({ store, metaClient, env, now: () => Date.parse("2026-11-24T15:00:00Z"), random: () => sessionId });
  return { service, calls };
}

test("crea una sesión efímera y nunca devuelve secretos privados", async () => {
  const { service } = harness();
  const result = await service.createSession(actor);
  assert.equal(result.sessionId, sessionId);
  assert.equal(result.appId, env.META_APP_ID);
  assert.equal(result.configId, env.META_EMBEDDED_SIGNUP_CONFIG_ID);
  assert.equal(Object.hasOwn(result, "secret"), false);
  assert.equal(Object.hasOwn(result, "accessToken"), false);
});

test("vincula solo después de intercambio, verificación y suscripción server-side", async () => {
  const { service, calls } = harness();
  const result = await service.complete(actor, payload());
  assert.equal(result.connected, true);
  assert.equal(result.connection.phoneId, "22222222");
  assert.deepEqual(calls.map((item) => item[0]), ["claimSession", "exchange", "verify", "assertAvailable", "subscribe", "saveConnection", "markSession"]);
  assert.equal(calls.find((item) => item[0] === "saveConnection")[1].verifiedName, "Comercio");
});

test("rechaza consentimiento incompleto, administradores y número central", async () => {
  const { service } = harness();
  await assert.rejects(service.complete(actor, payload({ mixedUseNoticeAccepted: false })), (error) => error.code === "CONSENT_REQUIRED");
  await assert.rejects(service.createSession({ ...actor, isAdmin: true }), (error) => error.code === "SELLER_REQUIRED");
  await assert.rejects(service.complete(actor, payload({ phoneNumberId: env.CRM_CENTRAL_PHONE_ID })), (error) => error.code === "CENTRAL_NUMBER_FORBIDDEN");
});

test("propaga código vencido y número ya asociado sin guardar una conexión", async () => {
  const expired = harness({ metaOverrides: { exchangeCode: async () => { throw Object.assign(new Error("expired"), { code: "META_CODE_REJECTED", statusCode: 502 }); } } });
  await assert.rejects(expired.service.complete(actor, payload()), (error) => error.code === "META_CODE_REJECTED");
  assert.equal(expired.calls.some((item) => item[0] === "saveConnection"), false);

  const linked = harness({ storeOverrides: { assertConnectionAvailable: async () => { throw Object.assign(new Error("linked"), { code: "PHONE_ALREADY_LINKED", statusCode: 409 }); } } });
  await assert.rejects(linked.service.complete(actor, payload()), (error) => error.code === "PHONE_ALREADY_LINKED");
  assert.equal(linked.calls.some((item) => item[0] === "subscribe"), false);
});

test("no guarda la conexión si Meta no confirma la suscripción a webhooks", async () => {
  const unconfirmed = harness({
    metaOverrides: {
      subscribe: async () => ({ success: true, confirmed: false }),
    },
  });
  await assert.rejects(
    unconfirmed.service.complete(actor, payload()),
    (error) => error.code === "WEBHOOK_SUBSCRIPTION_UNCONFIRMED"
  );
  assert.equal(unconfirmed.calls.some((item) => item[0] === "saveConnection"), false);
});

test("confirma por lectura el formato directo de subscribed_apps", async () => {
  const requests = [];
  const metaClient = coexistenceInternals.createMetaClient({
    env,
    fetchImpl: async (url, options = {}) => {
      requests.push({ url: String(url), method: options.method || "GET" });
      return {
        ok: true,
        json: async () => options.method === "POST"
          ? { success: true }
          : { data: [{ id: env.META_APP_ID }] },
      };
    },
  });
  const result = await metaClient.subscribe({ token: "ephemeral-token", wabaId: "11111111" });
  assert.deepEqual(result, { success: true, confirmed: true });
  assert.deepEqual(requests.map((item) => item.method), ["POST", "GET"]);
  assert.match(requests[1].url, /subscribed_apps\?limit=100$/);
  assert.doesNotMatch(requests[1].url, /fields=/);
});

test("confirma por lectura el formato anidado de subscribed_apps", async () => {
  const metaClient = coexistenceInternals.createMetaClient({
    env,
    fetchImpl: async (_url, options = {}) => ({
      ok: true,
      json: async () => options.method === "POST"
        ? { success: true }
        : { data: [{ whatsapp_business_api_data: { id: env.META_APP_ID } }] },
    }),
  });
  const result = await metaClient.subscribe({ token: "ephemeral-token", wabaId: "11111111" });
  assert.deepEqual(result, { success: true, confirmed: true });
});

test("rechaza subscribed_apps cuando el ID pertenece a otra aplicación", async () => {
  const metaClient = coexistenceInternals.createMetaClient({
    env,
    fetchImpl: async (_url, options = {}) => ({
      ok: true,
      json: async () => options.method === "POST"
        ? { success: true }
        : {
            data: [
              { id: "99999999" },
              { whatsapp_business_api_data: { id: "88888888" } },
            ],
          },
    }),
  });
  await assert.rejects(
    metaClient.subscribe({ token: "ephemeral-token", wabaId: "11111111" }),
    (error) => error.code === "WEBHOOK_SUBSCRIPTION_UNCONFIRMED"
  );
});

test("la baja queda pendiente de la acción oficial en WhatsApp Business", async () => {
  const { service, calls } = harness();
  const result = await service.disconnect(actor, { phoneId: "22222222" });
  assert.equal(result.pending, true);
  assert.match(result.instructions, /WhatsApp Business/);
  assert.deepEqual(calls.at(-1), ["disconnect", "22222222"]);
});

test("sanitiza el estado público sin exponer credenciales", () => {
  const view = coexistenceInternals.connectionView({ id: "22222222", ownerUid: "seller-1", owner: "SELLER@example.com", status: "connected", accessToken: "secret" });
  assert.equal(view.ownerEmail, "seller@example.com");
  assert.equal(Object.hasOwn(view, "accessToken"), false);
});
