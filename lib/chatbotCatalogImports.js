import { createHash } from "node:crypto";
import { db, FieldValue } from "./firebaseAdmin.js";
import { CATALOG_IMPORT_LIMITS, catalogImportInternals } from "./catalogImport.js";

const CATALOGS = "chatbotCatalogs";
const IMPORTS = "chatbotCatalogImports";
const EVENTS = "chatbotCatalogEvents";

export const CHATBOT_CATALOG_IMPORT_ACTIONS = Object.freeze([
  "chatbot_catalog_import_confirm",
  "chatbot_catalog_import_revert",
  "chatbot_catalog_imports_list",
]);
const ACTION_SET = new Set(CHATBOT_CATALOG_IMPORT_ACTIONS);

function fail(message, statusCode = 400, details) {
  const error = Object.assign(new Error(message), { statusCode });
  if (details) error.details = details;
  throw error;
}

function adminOnly(actor) {
  if (!actor?.isAdmin || !actor?.uid || !actor?.email) fail("Acceso administrativo requerido", 403);
}

const str = (value, max = 180) => String(value ?? "").trim().slice(0, max);

function validCatalogId(value) {
  const id = str(value, 160);
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(id)) fail("ID de catálogo inválido");
  return id;
}

function validRevision(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail("Revisión inválida");
  return value;
}

function validRequestId(value) {
  const id = str(value, 100);
  if (!/^[a-zA-Z0-9_-]{16,100}$/.test(id)) fail("Identificador de solicitud inválido");
  return id;
}

function importDocumentId(actor, catalogId, requestId) {
  return createHash("sha256").update(`${actor.uid}:${catalogId}:${requestId}`).digest("hex");
}

function normalizedSource(source = {}) {
  const fileHash = str(source.fileHash, 64).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(fileHash)) fail("Huella del PDF inválida");
  return {
    fileHash,
    fileName: str(source.fileName, 180) || "catalogo.pdf",
    pageCount: Math.max(1, Math.min(CATALOG_IMPORT_LIMITS.maxPages, Math.floor(Number(source.pageCount) || 1))),
  };
}

function normalizeProductInput(row, importId, source, existing = null) {
  const sku = existing?.sku || str(row.sku, 80);
  const name = str(row.name, 180);
  const presentation = str(row.presentation, 100);
  const category = str(row.category, 100);
  const variant = str(row.variant, 80);
  const unit = str(row.unit, 30);
  const price = Number(row.price);
  if (!sku || !/^[a-zA-Z0-9._-]{1,80}$/.test(sku)) fail("SKU inválido");
  if (!name) fail("Falta el nombre del producto");
  if (!Number.isSafeInteger(price) || price <= 0 || price > 999_999_999) fail("Precio inválido");
  const comboComponents = Array.isArray(row.comboComponents)
    ? row.comboComponents.map((value) => str(value, 100)).filter(Boolean).slice(0, 12)
    : [];
  return {
    ...(existing || {}),
    sku,
    name,
    presentation,
    price,
    active: existing ? existing.active !== false : row.active !== false,
    ...(category ? { category } : {}),
    ...(variant ? { variant } : {}),
    ...(unit ? { unit } : {}),
    ...(row.isCombo === true ? { isCombo: true } : { isCombo: false }),
    ...(comboComponents.length ? { comboComponents } : { comboComponents: [] }),
    importSource: {
      importId,
      fileHash: source.fileHash,
      fileName: source.fileName,
      page: Number.isSafeInteger(Number(row.origin?.page)) ? Number(row.origin.page) : null,
      line: Number.isSafeInteger(Number(row.origin?.line)) ? Number(row.origin.line) : null,
    },
  };
}

function signature(product) {
  return catalogImportInternals.productSignature(product);
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  }
  return value;
}

function exactlyEqual(left, right) {
  return JSON.stringify(stable(left)) === JSON.stringify(stable(right));
}

export function applyApprovedCatalogRows(currentProducts = [], submittedRows = [], { importId, source } = {}) {
  const products = structuredClone(Array.isArray(currentProducts) ? currentProducts : []);
  const changes = [];
  const rejected = [];
  let omitted = 0;

  for (let index = 0; index < submittedRows.length; index += 1) {
    const row = submittedRows[index] || {};
    const action = str(row.action, 20).toLowerCase();
    const selected = row.selected !== false;
    if (!selected || action === "omit") { omitted += 1; continue; }
    if (action === "review") {
      rejected.push({ index, sku: str(row.sku, 80), reason: "La fila continúa marcada para revisión" });
      continue;
    }
    if (!['create', 'update'].includes(action)) {
      rejected.push({ index, sku: str(row.sku, 80), reason: "Acción de importación inválida" });
      continue;
    }
    try {
      if (action === "create") {
        const after = normalizeProductInput(row, importId, source);
        const duplicate = products.find((product) =>
          str(product.sku, 80).toLowerCase() === after.sku.toLowerCase() || signature(product) === signature(after));
        if (duplicate) throw new Error(`Ya existe el producto ${duplicate.sku}`);
        if (products.length >= CATALOG_IMPORT_LIMITS.maxProducts) throw new Error("El catálogo alcanzó el máximo de 150 productos");
        products.push(after);
        changes.push({ action: "created", sku: after.sku, before: null, after });
        continue;
      }

      const existingSku = str(row.existingSku, 80).toLowerCase();
      if (!existingSku) throw new Error("Seleccioná el producto existente que se actualizará");
      const productIndex = products.findIndex((product) => str(product.sku, 80).toLowerCase() === existingSku);
      if (productIndex < 0) throw new Error("El producto existente ya no está disponible");
      const before = structuredClone(products[productIndex]);
      const after = normalizeProductInput(row, importId, source, before);
      const collision = products.find((product, candidateIndex) => candidateIndex !== productIndex && signature(product) === signature(after));
      if (collision) throw new Error(`La actualización coincide con ${collision.sku}`);
      if (exactlyEqual(catalogImportInternals.comparableProduct(before), catalogImportInternals.comparableProduct(after))) {
        omitted += 1;
        continue;
      }
      products[productIndex] = after;
      changes.push({ action: "updated", sku: after.sku, before, after });
    } catch (error) {
      rejected.push({ index, sku: str(row.sku, 80), reason: str(error.message, 240) || "Fila rechazada" });
    }
  }

  return {
    products,
    changes,
    summary: {
      created: changes.filter((change) => change.action === "created").length,
      updated: changes.filter((change) => change.action === "updated").length,
      omitted,
      rejected: rejected.length,
    },
    rejected,
  };
}

function publicImport(id, data = {}) {
  return {
    id,
    catalogId: data.catalogId,
    fileName: data.source?.fileName || "catalogo.pdf",
    fileHash: data.source?.fileHash || "",
    pageCount: data.source?.pageCount || 0,
    status: data.status || "unknown",
    beforeRevision: Number(data.beforeRevision) || 0,
    afterRevision: Number(data.afterRevision) || 0,
    summary: data.summary || { created: 0, updated: 0, omitted: 0, rejected: 0 },
    rejected: Array.isArray(data.rejected) ? data.rejected : [],
    createdAt: data.createdAt || null,
    revertedAt: data.revertedAt || null,
    revertSummary: data.revertSummary || null,
  };
}

export function createChatbotCatalogImportService({ database = db, fieldValue = FieldValue } = {}) {
  const stamp = () => fieldValue.serverTimestamp();

  async function confirm(actor, payload = {}) {
    adminOnly(actor);
    const catalogId = validCatalogId(payload.catalogId);
    const expectedRevision = validRevision(payload.expectedRevision);
    const requestId = validRequestId(payload.requestId);
    const source = normalizedSource(payload.source);
    if (!Array.isArray(payload.rows) || payload.rows.length < 1 || payload.rows.length > CATALOG_IMPORT_LIMITS.maxProducts) {
      fail("La importación requiere entre 1 y 150 filas");
    }
    const importId = importDocumentId(actor, catalogId, requestId);
    const importRef = database.collection(IMPORTS).doc(importId);
    const catalogRef = database.collection(CATALOGS).doc(catalogId);
    const eventRef = database.collection(EVENTS).doc();
    let result;

    await database.runTransaction(async (tx) => {
      const [existingImport, catalogSnapshot] = await Promise.all([tx.get(importRef), tx.get(catalogRef)]);
      if (existingImport.exists) {
        result = publicImport(importId, existingImport.data() || {});
        return;
      }
      if (!catalogSnapshot.exists) fail("Catálogo inexistente", 404);
      const catalog = catalogSnapshot.data() || {};
      const currentRevision = Number(catalog.revision) || 0;
      if (currentRevision !== expectedRevision) fail("El catálogo fue modificado en otra sesión", 409, { currentRevision });
      const plan = applyApprovedCatalogRows(catalog.products || [], payload.rows, { importId, source });
      const nextRevision = plan.changes.length ? currentRevision + 1 : currentRevision;
      const now = stamp();
      if (plan.changes.length) {
        tx.set(catalogRef, { products: plan.products, revision: nextRevision, updatedAt: now, updatedByUid: actor.uid }, { merge: true });
      }
      const audit = {
        catalogId,
        source,
        status: "applied",
        beforeRevision: currentRevision,
        afterRevision: nextRevision,
        summary: plan.summary,
        rejected: plan.rejected,
        changes: plan.changes,
        actorUid: actor.uid,
        actorEmail: actor.email,
        createdAt: now,
      };
      tx.create(importRef, audit);
      tx.create(eventRef, {
        catalogId,
        importId,
        action: "pdf_imported",
        actorUid: actor.uid,
        revision: nextRevision,
        summary: plan.summary,
        createdAt: now,
      });
      result = publicImport(importId, audit);
    });
    return { import: result };
  }

  async function revert(actor, payload = {}) {
    adminOnly(actor);
    const importId = str(payload.importId, 64).toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(importId)) fail("ID de importación inválido");
    const expectedRevision = validRevision(payload.expectedRevision);
    const importRef = database.collection(IMPORTS).doc(importId);
    const eventRef = database.collection(EVENTS).doc();
    let result;

    await database.runTransaction(async (tx) => {
      const importSnapshot = await tx.get(importRef);
      if (!importSnapshot.exists) fail("Importación inexistente", 404);
      const audit = importSnapshot.data() || {};
      if (audit.status !== "applied") fail("La importación ya fue revertida o no puede revertirse", 409);
      const catalogId = validCatalogId(audit.catalogId);
      const catalogRef = database.collection(CATALOGS).doc(catalogId);
      const catalogSnapshot = await tx.get(catalogRef);
      if (!catalogSnapshot.exists) fail("Catálogo inexistente", 404);
      const catalog = catalogSnapshot.data() || {};
      const currentRevision = Number(catalog.revision) || 0;
      if (currentRevision !== expectedRevision) fail("El catálogo fue modificado en otra sesión", 409, { currentRevision });

      const products = structuredClone(catalog.products || []);
      let reverted = 0;
      const skipped = [];
      for (const change of audit.changes || []) {
        const index = products.findIndex((product) => str(product.sku, 80) === str(change.sku, 80));
        if (index < 0 || !exactlyEqual(products[index], change.after)) {
          skipped.push({ sku: change.sku, reason: "El producto fue modificado o eliminado después de la importación" });
          continue;
        }
        if (change.action === "created") products.splice(index, 1);
        else if (change.action === "updated" && change.before) products[index] = change.before;
        else { skipped.push({ sku: change.sku, reason: "Cambio no reversible" }); continue; }
        reverted += 1;
      }
      const nextRevision = reverted ? currentRevision + 1 : currentRevision;
      const now = stamp();
      if (reverted) tx.set(catalogRef, { products, revision: nextRevision, updatedAt: now, updatedByUid: actor.uid }, { merge: true });
      const revertSummary = { reverted, skipped: skipped.length, skippedRows: skipped };
      tx.set(importRef, { status: skipped.length ? "partially_reverted" : "reverted", revertedAt: now, revertedByUid: actor.uid, revertSummary, revertRevision: nextRevision }, { merge: true });
      tx.create(eventRef, { catalogId, importId, action: "pdf_import_reverted", actorUid: actor.uid, revision: nextRevision, revertSummary, createdAt: now });
      result = { importId, catalogId, revision: nextRevision, ...revertSummary };
    });
    return { revert: result };
  }

  async function list(actor, payload = {}) {
    adminOnly(actor);
    const catalogId = validCatalogId(payload.catalogId);
    const snapshot = await database.collection(IMPORTS).where("catalogId", "==", catalogId).limit(50).get();
    const imports = snapshot.docs.map((doc) => publicImport(doc.id, doc.data()))
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
      .slice(0, 20);
    return { imports };
  }

  async function handleAction(actor, action, payload) {
    if (action === "chatbot_catalog_import_confirm") return confirm(actor, payload);
    if (action === "chatbot_catalog_import_revert") return revert(actor, payload);
    if (action === "chatbot_catalog_imports_list") return list(actor, payload);
    fail("Acción de importación inválida");
  }

  return Object.freeze({ confirm, revert, list, handleAction });
}

export const chatbotCatalogImports = createChatbotCatalogImportService();
export function isChatbotCatalogImportAction(action) { return ACTION_SET.has(String(action || "")); }
