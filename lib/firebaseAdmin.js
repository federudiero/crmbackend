// lib/firebaseAdmin.js  (ESM)
import admin from "firebase-admin";

const emulatorOnly = String(process.env.CRM_FIREBASE_EMULATOR_ONLY || "").trim().toLowerCase() === "true";
const emulatorProjectId = String(process.env.CRM_FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || "").trim();
const isLocalEmulatorHost = (value) => /^(?:127\.0\.0\.1|localhost):\d+$/.test(String(value || "").trim());

if (emulatorOnly) {
  if (emulatorProjectId !== "crmsistem-d3009") throw new Error("Proyecto Firebase no autorizado para la prueba aislada");
  if (!isLocalEmulatorHost(process.env.FIRESTORE_EMULATOR_HOST) || !isLocalEmulatorHost(process.env.FIREBASE_AUTH_EMULATOR_HOST)) {
    throw new Error("Los emuladores de Auth y Firestore son obligatorios; se bloqueó cualquier fallback a Production");
  }
}

const storageBucket = String(
  process.env.FIREBASE_STORAGE_BUCKET || "crmsistem-d3009.firebasestorage.app"
)
  .trim()
  .replace(/^gs:\/\//, "")
  .replace(/\/+$/, "");

if (!globalThis.__ADMIN_APP__) {
  const saRaw = process.env.FIREBASE_SERVICE_ACCOUNT || "";
  let sa = null;

  if (saRaw) {
    try {
      sa = JSON.parse(saRaw);
    } catch (e) {
      throw new Error(`FIREBASE_SERVICE_ACCOUNT inválido: ${e?.message || e}`);
    }
  }

  const init = {
    storageBucket,
    ...(emulatorOnly ? { projectId: emulatorProjectId } : {}),
  };

  if (sa) {
    init.credential = admin.credential.cert(sa);
  }

  if (!admin.apps.length) {
    admin.initializeApp(init);
  }

  globalThis.__ADMIN_APP__ = admin.app();
}

export const adminApp = globalThis.__ADMIN_APP__;
export const firestore = admin.firestore();
export const db = admin.firestore();
export const FieldValue = admin.firestore.FieldValue;
export const bucket = admin.storage().bucket(storageBucket);
export default admin;
