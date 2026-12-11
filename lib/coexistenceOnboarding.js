import { createHash, randomBytes } from "node:crypto";
import { db, FieldValue } from "./firebaseAdmin.js";

const SESSION_TTL_MS = 5 * 60 * 1000;
const SESSION_RATE_LIMIT_MS = 10 * 1000;
const SESSION_COLLECTION = "coexistenceSessions";
const CONNECTION_COLLECTION = "wabaNumbers";
const AUDIT_COLLECTION = "gestionEventos";

function fail(message, statusCode = 400, code = "COEXISTENCE_ERROR") {
  throw Object.assign(new Error(message), { statusCode, code });
}

function numericId(value) {
  const text = String(value || "").trim();
  return /^\d{8,25}$/.test(text) ? text : "";
}

function sha256(value) {
  return createHash("sha256").update(String(value || "")).digest("hex");
}

function normalizedEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function dateIso(value) {
  if (!value) return null;
  const date = typeof value?.toDate === "function" ? value.toDate() : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function publicSettings(env = process.env) {
  const appId = numericId(env.META_APP_ID);
  const configId = numericId(env.META_EMBEDDED_SIGNUP_CONFIG_ID);
  const version = String(env.META_GRAPH_API_VERSION || "").trim();
  if (!appId || !configId || !/^v\d+\.\d+$/.test(version)) {
    fail("Falta configurar Embedded Signup en el backend", 503, "META_CONFIGURATION_MISSING");
  }
  return { appId, configId, version };
}

function privateSettings(env = process.env) {
  const settings = publicSettings(env);
  const secret = String(env.META_APP_SECRET || "").trim();
  if (!secret) fail("Falta configurar Embedded Signup en el backend", 503, "META_CONFIGURATION_MISSING");
  return { ...settings, secret };
}

function requireEnabled(env = process.env) {
  if (env.META_COEXISTENCE_PILOT_ENABLED !== "true") {
    fail("Piloto de coexistencia aún no habilitado por el administrador", 503, "COEXISTENCE_DISABLED");
  }
}

function requireSeller(actor) {
  if (!actor?.uid || !actor?.email || actor.isAdmin) {
    fail("La vinculación debe realizarla un vendedor autenticado", 403, "SELLER_REQUIRED");
  }
}

function connectionView(row = {}) {
  return {
    phoneId: String(row.waPhoneId || row.phoneId || row.id || ""),
    wabaId: String(row.wabaId || ""),
    businessId: String(row.businessId || ""),
    displayPhoneNumber: String(row.displayPhoneNumber || row.phone || ""),
    verifiedName: String(row.verifiedName || row.alias || row.name || ""),
    qualityRating: String(row.qualityRating || ""),
    ownerUid: String(row.ownerUid || ""),
    ownerEmail: normalizedEmail(row.owner || row.ownerEmail),
    status: String(row.status || (row.active === false ? "disconnected" : "legacy")),
    active: row.active !== false,
    connectedAt: dateIso(row.connectedAt || row.createdAt),
    disconnectedAt: dateIso(row.disconnectedAt),
    disconnectRequestedAt: dateIso(row.disconnectRequestedAt),
    lastWebhookAt: dateIso(row.lastWebhookAt),
    lastEventAt: dateIso(row.lastEventAt),
    lastEventType: String(row.lastEventType || row.lastWebhookField || ""),
    sync: {
      contacts: String(row.sync?.contacts || row.contactSyncState || "not_requested_privacy"),
      history: String(row.sync?.history || row.historySyncState || "not_requested_privacy"),
      progress: Number.isFinite(Number(row.sync?.progress ?? row.historySyncProgress))
        ? Number(row.sync?.progress ?? row.historySyncProgress)
        : null,
      updatedAt: dateIso(row.sync?.updatedAt || row.syncUpdatedAt),
      errorCode: String(row.sync?.errorCode || row.syncErrorCode || ""),
    },
    warningCode: String(row.warningCode || ""),
    mode: String(row.mode || ""),
  };
}

function createMetaClient({ fetchImpl = fetch, env = process.env } = {}) {
  async function request(path, token, { method = "GET", body } = {}) {
    const { version } = privateSettings(env);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetchImpl(`https://graph.facebook.com/${version}/${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result?.error) {
        fail("Meta rechazó la autorización o los permisos del número", 502, "META_PERMISSION_REJECTED");
      }
      return result;
    } catch (error) {
      if (error?.code === "META_PERMISSION_REJECTED") throw error;
      fail("No fue posible validar la conexión con Meta", 502, "META_UNAVAILABLE");
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async exchangeCode(code) {
      const { appId, secret, version } = privateSettings(env);
      const params = new URLSearchParams({ client_id: appId, client_secret: secret, code });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const response = await fetchImpl(`https://graph.facebook.com/${version}/oauth/access_token?${params}`, {
          signal: controller.signal,
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.access_token) {
          fail("El código de autorización venció o fue rechazado por Meta", 502, "META_CODE_REJECTED");
        }
        return result.access_token;
      } catch (error) {
        if (error?.code === "META_CODE_REJECTED") throw error;
        fail("No fue posible intercambiar el código con Meta", 502, "META_UNAVAILABLE");
      } finally {
        clearTimeout(timer);
      }
    },

    async verifyPhone({ token, wabaId, phoneId }) {
      const listed = await request(
        `${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating&limit=100`,
        token
      );
      const listedPhone = Array.isArray(listed?.data)
        ? listed.data.find((row) => String(row?.id || "") === phoneId)
        : null;
      if (!listedPhone) {
        fail("El número no pertenece a la cuenta WhatsApp autorizada", 403, "PHONE_NOT_IN_WABA");
      }
      const eligibility = await request(
        `${phoneId}?fields=id,display_phone_number,verified_name,quality_rating,platform_type,is_on_biz_app`,
        token
      );
      if (eligibility?.is_on_biz_app !== true || eligibility?.platform_type !== "CLOUD_API") {
        fail("El número no es elegible para WhatsApp Business App Coexistence", 409, "PHONE_NOT_ELIGIBLE");
      }
      return { ...listedPhone, ...eligibility, id: phoneId };
    },

    async subscribe({ token, wabaId }) {
      const subscription = await request(`${wabaId}/subscribed_apps`, token, { method: "POST", body: {} });
      if (subscription?.success !== true) {
        fail("Meta no confirmó la suscripción del número a los webhooks", 502, "WEBHOOK_SUBSCRIPTION_UNCONFIRMED");
      }
      const { appId } = privateSettings(env);
      const subscribedApps = await request(`${wabaId}/subscribed_apps?limit=100`, token);
      const confirmed = Array.isArray(subscribedApps?.data) &&
        subscribedApps.data.some((app) => {
          const directAppId = String(app?.id || "");
          const whatsappAppId = String(app?.whatsapp_business_api_data?.id || "");
          return directAppId === appId || whatsappAppId === appId;
        });
      if (!confirmed) {
        fail("Meta no confirmó la suscripción del número a los webhooks", 502, "WEBHOOK_SUBSCRIPTION_UNCONFIRMED");
      }
      return { success: true, confirmed: true };
    },
  };
}

function createFirestoreStore({ database = db, fieldValue = FieldValue, now = () => Date.now() } = {}) {
  const sessionRef = (actor) => database.collection(SESSION_COLLECTION).doc(sha256(actor.uid).slice(0, 48));

  return {
    async createSession(actor, sessionHash) {
      const ref = sessionRef(actor);
      const nowMs = now();
      await database.runTransaction(async (tx) => {
        const current = await tx.get(ref);
        const previous = current.exists ? current.data() || {} : {};
        if (Number(previous.createdAtMs || 0) > nowMs - SESSION_RATE_LIMIT_MS) {
          fail("Esperá unos segundos antes de iniciar otra vinculación", 429, "RATE_LIMITED");
        }
        tx.set(ref, {
          actorUid: actor.uid,
          actorEmail: normalizedEmail(actor.email),
          sessionHash,
          status: "pending",
          createdAtMs: nowMs,
          expiresAtMs: nowMs + SESSION_TTL_MS,
          expiresAt: new Date(nowMs + SESSION_TTL_MS),
          createdAt: fieldValue.serverTimestamp(),
          updatedAt: fieldValue.serverTimestamp(),
        });
      });
      return { expiresAt: new Date(nowMs + SESSION_TTL_MS).toISOString() };
    },

    async claimSession(actor, sessionHash) {
      const ref = sessionRef(actor);
      await database.runTransaction(async (tx) => {
        const snapshot = await tx.get(ref);
        const data = snapshot.exists ? snapshot.data() || {} : {};
        if (
          !snapshot.exists || data.status !== "pending" || data.actorUid !== actor.uid ||
          data.actorEmail !== normalizedEmail(actor.email) || data.sessionHash !== sessionHash ||
          Number(data.expiresAtMs || 0) < now()
        ) {
          fail("La sesión de vinculación venció o ya fue utilizada", 409, "SESSION_INVALID");
        }
        tx.set(ref, {
          status: "processing",
          consumedAt: fieldValue.serverTimestamp(),
          updatedAt: fieldValue.serverTimestamp(),
        }, { merge: true });
      });
    },

    async markSession(actor, status, errorCode = "") {
      await sessionRef(actor).set({
        status,
        ...(errorCode ? { errorCode } : {}),
        updatedAt: fieldValue.serverTimestamp(),
      }, { merge: true });
    },

    async assertConnectionAvailable(actor, phoneId) {
      const snapshot = await database.collection(CONNECTION_COLLECTION).doc(phoneId).get();
      if (!snapshot.exists) return;
      const existing = snapshot.data() || {};
      const existingUid = String(existing.ownerUid || "").trim();
      const existingEmail = normalizedEmail(existing.owner || existing.ownerEmail);
      if ((existingUid && existingUid !== actor.uid) || (existingEmail && existingEmail !== normalizedEmail(actor.email))) {
        fail("El número ya está asociado a otro vendedor", 409, "PHONE_ALREADY_LINKED");
      }
    },

    async saveConnection(actor, connection) {
      const ref = database.collection(CONNECTION_COLLECTION).doc(connection.phoneId);
      const auditRef = database.collection(AUDIT_COLLECTION).doc();
      await database.runTransaction(async (tx) => {
        const current = await tx.get(ref);
        const existing = current.exists ? current.data() || {} : {};
        const existingUid = String(existing.ownerUid || "").trim();
        const existingEmail = normalizedEmail(existing.owner || existing.ownerEmail);
        if ((existingUid && existingUid !== actor.uid) || (existingEmail && existingEmail !== normalizedEmail(actor.email))) {
          fail("El número ya está asociado a otro vendedor", 409, "PHONE_ALREADY_LINKED");
        }
        tx.set(ref, {
          waPhoneId: connection.phoneId,
          phoneId: connection.phoneId,
          wabaId: connection.wabaId,
          businessId: connection.businessId || null,
          ownerUid: actor.uid,
          owner: normalizedEmail(actor.email),
          ownerName: String(actor.name || actor.email || ""),
          displayPhoneNumber: String(connection.displayPhoneNumber || ""),
          verifiedName: String(connection.verifiedName || ""),
          qualityRating: String(connection.qualityRating || ""),
          platformType: "CLOUD_API",
          isOnBizApp: true,
          mode: "coexistence",
          status: "connected",
          active: true,
          chatbotEligible: false,
          connectedAt: fieldValue.serverTimestamp(),
          verifiedAt: fieldValue.serverTimestamp(),
          updatedAt: fieldValue.serverTimestamp(),
          webhookSubscription: { status: "subscribed", verifiedAt: fieldValue.serverTimestamp() },
          sync: {
            contacts: "not_requested_privacy",
            history: "not_requested_privacy",
            progress: null,
            updatedAt: fieldValue.serverTimestamp(),
          },
          privacy: { metadataOnly: true, historyImportEnabled: false, mixedUseNoticeAccepted: true },
          ...(!current.exists ? { createdAt: fieldValue.serverTimestamp() } : {}),
        }, { merge: true });
        tx.create(auditRef, {
          type: "coexistence_connected",
          actorUid: actor.uid,
          actorEmail: normalizedEmail(actor.email),
          sellerUid: actor.uid,
          sellerEmail: normalizedEmail(actor.email),
          wabaPhoneId: connection.phoneId,
          wabaId: connection.wabaId,
          occurredAt: fieldValue.serverTimestamp(),
          createdAt: fieldValue.serverTimestamp(),
          metadata: { mode: "coexistence", metadataOnly: true },
        });
      });
    },

    async listConnections(actor) {
      let docs;
      if (actor.isAdmin) {
        docs = (await database.collection(CONNECTION_COLLECTION).get()).docs;
      } else {
        const [byUid, byEmail] = await Promise.all([
          database.collection(CONNECTION_COLLECTION).where("ownerUid", "==", actor.uid).get(),
          database.collection(CONNECTION_COLLECTION).where("owner", "==", normalizedEmail(actor.email)).get(),
        ]);
        docs = [...byUid.docs, ...byEmail.docs];
      }
      const unique = new Map(docs.map((item) => [item.id, { id: item.id, ...(item.data() || {}) }]));
      return [...unique.values()];
    },

    async requestDisconnect(actor, phoneId) {
      const ref = database.collection(CONNECTION_COLLECTION).doc(phoneId);
      const auditRef = database.collection(AUDIT_COLLECTION).doc();
      await database.runTransaction(async (tx) => {
        const snapshot = await tx.get(ref);
        const data = snapshot.exists ? snapshot.data() || {} : {};
        if (!snapshot.exists || data.ownerUid !== actor.uid || normalizedEmail(data.owner) !== normalizedEmail(actor.email)) {
          fail("No podés desconectar un número de otro vendedor", 403, "CONNECTION_FORBIDDEN");
        }
        if (data.mode !== "coexistence" && data.isOnBizApp !== true) {
          fail("El número no tiene una conexión de Coexistence verificable", 409, "CONNECTION_NOT_COEXISTENCE");
        }
        if (data.status === "disconnected") return;
        tx.set(ref, {
          status: "disconnect_pending",
          disconnectRequestedAt: fieldValue.serverTimestamp(),
          disconnectRequestedByUid: actor.uid,
          updatedAt: fieldValue.serverTimestamp(),
        }, { merge: true });
        tx.create(auditRef, {
          type: "coexistence_disconnect_requested",
          actorUid: actor.uid,
          actorEmail: normalizedEmail(actor.email),
          sellerUid: actor.uid,
          sellerEmail: normalizedEmail(actor.email),
          wabaPhoneId: phoneId,
          occurredAt: fieldValue.serverTimestamp(),
          createdAt: fieldValue.serverTimestamp(),
          metadata: { externalActionRequired: true },
        });
      });
    },
  };
}

export function createCoexistenceService({ store, metaClient, env = process.env, now = () => Date.now(), random = () => randomBytes(32).toString("base64url") } = {}) {
  const persistence = store || createFirestoreStore({ now });
  const meta = metaClient || createMetaClient({ env });

  async function createSession(actor) {
    requireEnabled(env);
    requireSeller(actor);
    const settings = publicSettings(env);
    const sessionId = random();
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(sessionId)) fail("No se pudo crear una sesión segura", 500);
    const stored = await persistence.createSession(actor, sha256(sessionId));
    return { ...settings, sessionId, expiresAt: stored.expiresAt, mode: "whatsapp_business_app_onboarding", sessionInfoVersion: "3" };
  }

  async function complete(actor, payload = {}) {
    requireEnabled(env);
    requireSeller(actor);
    if (payload.businessNumberAuthorized !== true || payload.mixedUseNoticeAccepted !== true) {
      fail("Falta confirmar autorización y privacidad del número", 400, "CONSENT_REQUIRED");
    }
    const sessionId = String(payload.sessionId || "").trim();
    const code = String(payload.code || "").trim();
    const wabaId = numericId(payload.wabaId);
    const phoneId = numericId(payload.phoneNumberId);
    const businessId = numericId(payload.businessId) || "";
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(sessionId) || !code || code.length > 4096 || !wabaId || !phoneId) {
      fail("Faltan los datos del alta confirmada por Meta", 400, "ONBOARDING_DATA_INVALID");
    }
    await persistence.claimSession(actor, sha256(sessionId));
    let token;
    try {
      token = await meta.exchangeCode(code);
      const phone = await meta.verifyPhone({ token, wabaId, phoneId });
      const centralPhoneId = numericId(env.CRM_CENTRAL_PHONE_ID);
      if (centralPhoneId && phoneId === centralPhoneId) {
        fail("El número central no puede vincularse como WhatsApp individual", 409, "CENTRAL_NUMBER_FORBIDDEN");
      }
      await persistence.assertConnectionAvailable(actor, phoneId);
      const subscription = await meta.subscribe({ token, wabaId });
      if (subscription?.success !== true || subscription?.confirmed !== true) {
        fail("Meta no confirmó la suscripción del número a los webhooks", 502, "WEBHOOK_SUBSCRIPTION_UNCONFIRMED");
      }
      await persistence.saveConnection(actor, {
        phoneId, wabaId, businessId,
        displayPhoneNumber: phone.display_phone_number,
        verifiedName: phone.verified_name,
        qualityRating: phone.quality_rating,
      });
      await persistence.markSession(actor, "completed");
      return {
        connected: true,
        connection: connectionView({
          phoneId, wabaId, businessId,
          displayPhoneNumber: phone.display_phone_number,
          verifiedName: phone.verified_name,
          qualityRating: phone.quality_rating,
          ownerUid: actor.uid, owner: actor.email, status: "connected", active: true,
          mode: "coexistence", connectedAt: new Date(now()),
        }),
      };
    } catch (error) {
      await persistence.markSession(actor, "failed", error?.code || "COEXISTENCE_ERROR").catch(() => {});
      throw error;
    } finally {
      token = undefined;
    }
  }

  async function status(actor) {
    const rows = await persistence.listConnections(actor);
    return { connections: rows
      .filter((row) => row.mode === "coexistence" || row.isOnBizApp === true)
      .map(connectionView) };
  }

  async function disconnect(actor, payload = {}) {
    requireSeller(actor);
    const phoneId = numericId(payload.phoneId);
    if (!phoneId) fail("Número inválido", 400, "PHONE_INVALID");
    if (phoneId === numericId(env.CRM_CENTRAL_PHONE_ID)) {
      fail("El número central no puede desconectarse desde este módulo", 409, "CENTRAL_NUMBER_FORBIDDEN");
    }
    await persistence.requestDisconnect(actor, phoneId);
    return {
      pending: true,
      phoneId,
      instructions: "En WhatsApp Business abrí Configuración > Cuenta > Plataforma para empresas y elegí Desconectar cuenta.",
    };
  }

  return Object.freeze({ createSession, complete, status, disconnect });
}

function service() {
  return createCoexistenceService();
}

export function getCoexistenceConfig() {
  requireEnabled();
  return { ...publicSettings(), mode: "whatsapp_business_app_onboarding", sessionInfoVersion: "3" };
}

export const createCoexistenceSession = (actor) => service().createSession(actor);
export const completeCoexistence = (actor, payload) => service().complete(actor, payload);
export const getCoexistenceStatus = (actor) => service().status(actor);
export const requestCoexistenceDisconnect = (actor, payload) => service().disconnect(actor, payload);

export const coexistenceInternals = Object.freeze({ connectionView, createMetaClient, numericId, publicSettings, sha256 });
