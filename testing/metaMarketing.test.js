import test from "node:test";
import assert from "node:assert/strict";
import { getMetaMarketingSnapshot, metaMarketingInternals } from "../lib/metaMarketing.js";

const MARKETING_ENV_KEYS = [
  "META_MARKETING_ENABLED",
  "META_MARKETING_ACCESS_TOKEN",
  "META_APP_ID",
  "META_APP_SECRET",
  "META_GRAPH_API_VERSION",
  "META_AD_ACCOUNT_IDS",
];

async function withMarketingEnv(values, callback) {
  const previous = Object.fromEntries(MARKETING_ENV_KEYS.map((key) => [key, process.env[key]]));
  try {
    for (const key of MARKETING_ENV_KEYS) delete process.env[key];
    Object.assign(process.env, values);
    return await callback();
  } finally {
    for (const key of MARKETING_ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

test("Marketing API queda deshabilitada sin credenciales y no realiza solicitudes", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    throw new Error("No debería consultar Meta");
  };
  try {
    await withMarketingEnv({}, async () => {
      const result = await getMetaMarketingSnapshot({ since: "2026-12-01", until: "2026-12-10" });
      assert.equal(result.configured, false);
      assert.equal(requests, 0);
      assert.ok(result.missingEnvironment.includes("META_MARKETING_ACCESS_TOKEN"));
      assert.ok(result.missingEnvironment.includes("META_AD_ACCOUNT_IDS_SCOPE"));
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Marketing API rechaza cualquier alcance distinto de Nueva EPICO Pinturas", async () => {
  await withMarketingEnv({
    META_MARKETING_ENABLED: "true",
    META_MARKETING_ACCESS_TOKEN: "token-simulado",
    META_APP_ID: "2402827836778762",
    META_APP_SECRET: "secreto-simulado",
    META_GRAPH_API_VERSION: "v27.0",
    META_AD_ACCOUNT_IDS: "999999999999999",
  }, async () => {
    const settings = metaMarketingInternals.config();
    assert.ok(settings.missing.includes("META_AD_ACCOUNT_IDS_SCOPE"));
  });
});

test("las consultas de Marketing usan GET y sólo la cuenta autorizada", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), method: options?.method });
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ id: "act_1081795644599968", account_id: "1081795644599968", name: "Nueva EPICO Pinturas" }),
    };
  };
  try {
    await withMarketingEnv({
      META_MARKETING_ENABLED: "true",
      META_MARKETING_ACCESS_TOKEN: "token-simulado",
      META_APP_ID: "2402827836778762",
      META_APP_SECRET: "secreto-simulado",
      META_GRAPH_API_VERSION: "v27.0",
      META_AD_ACCOUNT_IDS: "1081795644599968",
    }, async () => {
      const settings = metaMarketingInternals.config();
      assert.deepEqual(settings.missing, []);
      const accounts = await metaMarketingInternals.listAccounts(settings);
      assert.equal(accounts.length, 1);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.match(calls[0].url, /\/act_1081795644599968\?/);
  assert.doesNotMatch(calls[0].url, /me\/adaccounts/);
});
