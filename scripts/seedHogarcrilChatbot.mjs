/**
 * Actualización controlada del único borrador Hogarcril autorizado.
 * No crea documentos, no publica, no asigna números y no cambia runtime.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  HOGARCRIL_TARGET,
  buildHogarcrilDraftUpdate,
  makeHogarcrilFlow,
  reconcileHogarcrilCatalog,
} from "../lib/hogarcrilFlowRepair.js";

export const makeFlow = makeHogarcrilFlow;

const AUTHORIZED_PROJECT_ID = "crmsistem-d3009";
const AUTHORIZED_PROJECT_NUMBER = "484484644506";
const FLOW_COLLECTION = "chatbotFlows";
const CATALOG_COLLECTION = "chatbotCatalogs";
const AUTHORIZED_ADMIN_EMAILS = new Set([
  "alainismael95@gmail.com",
  "federudiero@gmail.com",
  "fede_rudiero@gmail.com",
]);
const args = process.argv.slice(2);
const has = (name) => args.includes(name);
const arg = (name) => {
  const index = args.indexOf(name);
  return index < 0 ? "" : String(args[index + 1] || "");
};
const fail = (message, code = "PREFLIGHT_FAILED") => { throw Object.assign(new Error(message), { code }); };
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");

function serializable(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value?.toDate === "function") return value.toDate().toISOString();
  if (Array.isArray(value)) return value.map(serializable);
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, serializable(item)]));
  }
  return value;
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(serializable(value))).digest("hex");
}

function assertNoSensitiveKeys(value, location = "backup") {
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (/(private.?key|client.?secret|refresh.?token|access.?token|id.?token|password)/i.test(key)) {
      fail(`El respaldo contiene una clave potencialmente sensible en ${location}.${key}`, "BACKUP_SENSITIVE_KEY");
    }
    assertNoSensitiveKeys(item, `${location}.${key}`);
  }
}

function parseCredentialFile(file) {
  if (!file || !fs.existsSync(file)) fail("El archivo de credenciales configurado no existe", "CREDENTIAL_FILE_MISSING");
  let data;
  try { data = readJson(file); } catch { fail("El archivo de credenciales no contiene JSON válido", "CREDENTIAL_FILE_INVALID"); }
  return data;
}

function gcloudConfigProject() {
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  const file = path.join(appData, "gcloud", "configurations", "config_default");
  if (!fs.existsSync(file)) return null;
  const match = fs.readFileSync(file, "utf8").match(/^project\s*=\s*(.+)$/m);
  return match ? match[1].trim() : null;
}

export function resolveCredentialIdentity(expectedProject) {
  if (expectedProject !== AUTHORIZED_PROJECT_ID) fail("El único Project ID autorizado es crmsistem-d3009", "PROJECT_NOT_AUTHORIZED");
  for (const name of ["FIRESTORE_EMULATOR_HOST", "FIREBASE_AUTH_EMULATOR_HOST", "GCLOUD_EMULATOR_HOST"]) {
    if (String(process.env[name] || "").trim()) fail(`${name} está configurado; no se permite redirección a emuladores`, "EMULATOR_REDIRECT_DETECTED");
  }
  for (const name of ["GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT", "FIREBASE_PROJECT_ID"]) {
    const value = String(process.env[name] || "").trim();
    if (value && value !== expectedProject) fail(`${name} apunta a otro proyecto`, "PROJECT_ENV_MISMATCH");
  }
  const configuredProject = gcloudConfigProject();
  if (configuredProject && configuredProject !== expectedProject) fail("La configuración activa de gcloud apunta a otro proyecto", "GCLOUD_CONFIG_MISMATCH");

  const serviceAccountRaw = String(process.env.FIREBASE_SERVICE_ACCOUNT || "").trim();
  if (serviceAccountRaw) {
    let serviceAccount;
    try { serviceAccount = JSON.parse(serviceAccountRaw); } catch { fail("FIREBASE_SERVICE_ACCOUNT no contiene JSON válido", "CREDENTIAL_JSON_INVALID"); }
    if (serviceAccount.project_id !== expectedProject) fail("FIREBASE_SERVICE_ACCOUNT pertenece a otro proyecto", "CREDENTIAL_PROJECT_MISMATCH");
    return { kind: "service_account_env", declaredProjectId: serviceAccount.project_id, serviceAccount };
  }

  const configuredFile = String(process.env.GOOGLE_APPLICATION_CREDENTIALS || "").trim();
  if (configuredFile) {
    const credential = parseCredentialFile(configuredFile);
    if (credential.project_id !== expectedProject) fail("GOOGLE_APPLICATION_CREDENTIALS pertenece a otro proyecto", "CREDENTIAL_PROJECT_MISMATCH");
    return { kind: "service_account_file", declaredProjectId: credential.project_id, credentialFile: configuredFile, credential };
  }

  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  const adcFile = path.join(appData, "gcloud", "application_default_credentials.json");
  const adc = parseCredentialFile(adcFile);
  const declaredProjectId = String(adc.project_id || adc.quota_project_id || "").trim();
  if (declaredProjectId !== expectedProject) fail("ADC no declara inequívocamente el proyecto autorizado", "ADC_PROJECT_MISMATCH");
  return { kind: "application_default", declaredProjectId, credentialFile: adcFile, credentialType: adc.type || "unknown" };
}

export async function createAuthorizedAdminContext(expectedProject) {
  const identity = resolveCredentialIdentity(expectedProject);
  const imported = await import("firebase-admin");
  const admin = imported.default;
  const credential = identity.kind === "service_account_env"
    ? admin.credential.cert(identity.serviceAccount)
    : identity.kind === "service_account_file"
      ? admin.credential.cert(identity.credential)
      : admin.credential.applicationDefault();
  const app = admin.initializeApp({ projectId: expectedProject, credential }, `hogarcril-controlled-${Date.now()}`);
  if (app.options.projectId !== AUTHORIZED_PROJECT_ID) fail("Firebase Admin no quedó asociado al proyecto autorizado", "ADMIN_PROJECT_MISMATCH");
  return {
    admin,
    app,
    db: app.firestore(),
    auth: app.auth(),
    identity: {
      kind: identity.kind,
      credentialType: identity.credentialType || (identity.kind.startsWith("service_account") ? "service_account" : "unknown"),
      declaredProjectId: identity.declaredProjectId,
      effectiveProjectId: app.options.projectId,
    },
  };
}

async function prepare(previewCatalog, realCatalog, expectedRevision) {
  if (realCatalog.id !== HOGARCRIL_TARGET.catalogId || realCatalog.name !== HOGARCRIL_TARGET.catalogName) {
    fail(`Catálogo objetivo inesperado: ${realCatalog.name || "sin nombre"} (${realCatalog.id || "sin ID"})`, "CATALOG_IDENTITY_MISMATCH");
  }
  const skuMapping = reconcileHogarcrilCatalog(previewCatalog, realCatalog);
  const flow = makeHogarcrilFlow(realCatalog);
  const { validateFlowDefinition } = await import(pathToFileURL(path.resolve("lib/chatbotFlow.js")).href);
  const validation = validateFlowDefinition(flow);
  if (!validation.valid) fail(`Flujo inválido: ${JSON.stringify(validation.errors)}`, "FLOW_VALIDATION_FAILED");
  return {
    skuMapping,
    flow: { ...validation.flow, id: HOGARCRIL_TARGET.flowId },
    warnings: validation.warnings,
    updateRequest: buildHogarcrilDraftUpdate(validation.flow, expectedRevision),
  };
}

async function simulatePreparedFlow(flow, catalog) {
  const { advanceSimulation, createSimulation } = await import(pathToFileURL(path.resolve("lib/chatbotFlow.js")).href);
  const { buildChatbotCatalogEstimate } = await import(pathToFileURL(path.resolve("lib/chatbotCommercialQuote.js")).href);
  const playableCatalog = { ...catalog, revision: Number(catalog.revision) || 1 };
  const play = (answers) => answers.reduce((state, answer) => advanceSimulation(flow, state, answer), createSimulation(flow));
  const quote = (state) => buildChatbotCatalogEstimate(flow, state.answers, playableCatalog);

  const one = play(["blancos", "LATEX-PREMIUM-20", 2, "no", "Juan", "Córdoba", "sin aclaraciones"]);
  const two = play(["blancos", "LATEX-PREMIUM-20", 2, "si", "membranas", "MEM-LIQ-10", 1, "no", "Ana", "Córdoba", "sin aclaraciones"]);
  const three = play(["blancos", "LATEX-PREMIUM-20", 2, "si", "membranas", "MEM-LIQ-10", 1, "si", "combos", "COMBO-ECO-RODILLO", 1, "Luis", "Córdoba", "sin aclaraciones"]);
  const advisor = play(["asesor"]);
  const confirmed = advanceSimulation(flow, three, "confirmar_pedido");

  return {
    caseA: quote(one),
    caseB: quote(two),
    caseC: quote(three),
    caseD: { status: advisor.status, transferReason: advisor.transferReason },
    caseE: { status: confirmed.status, orderConfirmed: confirmed.orderConfirmed, transferReason: confirmed.transferReason },
    realMessagesSent: 0,
  };
}

function assertCurrentFlow(current, expectedRevision) {
  if (current.name !== HOGARCRIL_TARGET.flowName) fail("El documento objetivo no tiene el nombre esperado", "FLOW_NAME_MISMATCH");
  if (current.status !== "draft") fail("El flujo ya no está en estado draft", "FLOW_NOT_DRAFT");
  if ((Number(current.revision) || 0) !== expectedRevision) fail(`La revisión actual es ${current.revision}; se esperaba ${expectedRevision}`, "FLOW_REVISION_MISMATCH");
  if (current.businessPhoneId) fail("El flujo ya está asociado a un número empresarial", "FLOW_PHONE_ALREADY_ASSIGNED");
  if (current.runtimeEnabled === true) fail("El runtime del flujo está habilitado", "FLOW_RUNTIME_ENABLED");
  if (current.publishedVersion || (Number(current.versionCount) || 0) > 0 || current.status === "published") {
    fail("El flujo ya tiene una publicación", "FLOW_ALREADY_PUBLISHED");
  }
}

function assertCatalog(catalog) {
  if (catalog.name !== HOGARCRIL_TARGET.catalogName || catalog.active === false) fail("El catálogo objetivo cambió o está inactivo", "CATALOG_STATE_MISMATCH");
  if (catalog.region !== "Córdoba" || catalog.priceType !== "minorista") fail("Región o lista de precios inesperada", "CATALOG_SCOPE_MISMATCH");
  const activeProducts = (catalog.products || []).filter((product) => product.active !== false);
  if (activeProducts.length !== 28) fail(`El catálogo tiene ${activeProducts.length} productos activos; se esperaban 28`, "CATALOG_PRODUCT_COUNT_MISMATCH");
  return activeProducts;
}

async function remotePreflight({ db, auth, identity }, expectedRevision, adminEmail) {
  const flowPath = `${FLOW_COLLECTION}/${HOGARCRIL_TARGET.flowId}`;
  const catalogPath = `${CATALOG_COLLECTION}/${HOGARCRIL_TARGET.catalogId}`;
  const flowRef = db.collection(FLOW_COLLECTION).doc(HOGARCRIL_TARGET.flowId);
  const catalogRef = db.collection(CATALOG_COLLECTION).doc(HOGARCRIL_TARGET.catalogId);
  const [flowSnapshot, catalogSnapshot, flowCollectionSnapshot, adminUser] = await Promise.all([
    flowRef.get(),
    catalogRef.get(),
    db.collection(FLOW_COLLECTION).get(),
    auth.getUserByEmail(adminEmail),
  ]);
  if (!flowSnapshot.exists) fail("El flujo autorizado no existe", "FLOW_NOT_FOUND");
  if (!catalogSnapshot.exists) fail("El catálogo autorizado no existe", "CATALOG_NOT_FOUND");
  const current = flowSnapshot.data() || {};
  const catalog = { id: catalogSnapshot.id, ...(catalogSnapshot.data() || {}) };
  assertCurrentFlow(current, expectedRevision);
  const activeProducts = assertCatalog(catalog);
  if (!adminUser.uid || String(adminUser.email || "").toLowerCase() !== adminEmail) fail("La identidad administrativa de Firebase Auth no coincide", "ADMIN_IDENTITY_MISMATCH");
  const previewCatalog = readJson(path.resolve(arg("--preview-catalog-file") || "data/hogarcril_2026_catalog.json"));
  const prepared = await prepare(previewCatalog, catalog, expectedRevision);
  const simulations = await simulatePreparedFlow(prepared.flow, catalog);
  const flowText = JSON.stringify(prepared.flow);
  const installedFlowText = JSON.stringify(current.draft || {});
  const installedSkuCount = activeProducts.filter((product) => installedFlowText.includes(`\"${product.sku}\"`)).length;
  if (flowText.includes("HOG-")) fail("El flujo preparado todavía contiene SKU HOG-*", "LEGACY_SKU_PRESENT");
  return {
    flowRef,
    catalogRef,
    current,
    catalog,
    prepared,
    adminUser: { uid: adminUser.uid, email: adminEmail },
    flowIds: flowCollectionSnapshot.docs.map((doc) => doc.id).sort(),
    catalogHash: digest(catalog),
    report: {
      projectIdEffective: identity.effectiveProjectId,
      projectIdCredential: identity.declaredProjectId,
      credentialType: identity.credentialType,
      identityValid: identity.effectiveProjectId === AUTHORIZED_PROJECT_ID && identity.declaredProjectId === AUTHORIZED_PROJECT_ID,
      authorizedProjectNumber: AUTHORIZED_PROJECT_NUMBER,
      flowPath,
      flowId: flowSnapshot.id,
      currentRevision: Number(current.revision),
      status: current.status,
      publishedVersion: current.publishedVersion || null,
      currentQuestionCount: current.draft?.questions?.length || 0,
      catalogPath,
      catalogId: catalogSnapshot.id,
      activeProductCount: activeProducts.length,
      matchedSkuCount: prepared.skuMapping.length,
      preparedQuestionCount: prepared.flow.questions.length,
      validationValid: true,
      validationWarnings: prepared.warnings.length,
      installedDraftMatchesPrepared: digest(current.draft) === digest(prepared.flow),
      installedSkuCount,
      installedLegacySkuReferences: installedFlowText.includes("HOG-") ? "present" : 0,
      runtimeEnabled: current.runtimeEnabled === true,
      businessPhoneId: current.businessPhoneId || null,
      simulations,
      adminUid: adminUser.uid,
      adminEmail,
      writeScope: [`UPDATE ${flowPath}`],
    },
  };
}

function saveAndVerifyBackup(current, expectedProject, expectedRevision) {
  assertNoSensitiveKeys(current, "flowDocument");
  const rollbackDirectory = path.resolve(arg("--rollback-dir") || "data/rollback");
  fs.mkdirSync(rollbackDirectory, { recursive: true });
  const rollbackFile = path.join(rollbackDirectory, `${expectedProject}-hogarcril-flow-${HOGARCRIL_TARGET.flowId}-revision-${expectedRevision}.json`);
  const backup = {
    capturedAt: new Date().toISOString(),
    projectId: expectedProject,
    collection: FLOW_COLLECTION,
    documentId: HOGARCRIL_TARGET.flowId,
    revision: expectedRevision,
    documentHash: digest(current),
    data: serializable(current),
  };
  writeJson(rollbackFile, backup);
  const verified = readJson(rollbackFile);
  assertNoSensitiveKeys(verified);
  if (verified.projectId !== expectedProject || verified.documentId !== HOGARCRIL_TARGET.flowId || verified.revision !== expectedRevision) {
    fail("El respaldo local no superó la verificación de identidad", "BACKUP_IDENTITY_INVALID");
  }
  if (verified.documentHash !== digest(verified.data)) fail("El respaldo local no superó la verificación de integridad", "BACKUP_HASH_INVALID");
  return { rollbackFile, documentHash: verified.documentHash };
}

async function preview() {
  const previewCatalogFile = path.resolve(arg("--preview-catalog-file") || "data/hogarcril_2026_catalog.json");
  const realCatalogFile = path.resolve(arg("--catalog-file") || "data/hogarcril_2026_real_catalog_snapshot.json");
  const outputFile = path.resolve(arg("--output") || "hogarcril_flow_update_preview.json");
  const expectedRevision = Number(arg("--expected-revision") || 1);
  const previewCatalog = readJson(previewCatalogFile);
  const realCatalog = readJson(realCatalogFile);
  const prepared = await prepare(previewCatalog, realCatalog, expectedRevision);
  const artifact = {
    generatedAt: new Date().toISOString(), mode: "PREVIEW_ONLY", productionWrites: false,
    target: { ...HOGARCRIL_TARGET, expectedRevision, statusObserved: "draft", runtimeEnabledObserved: false, businessPhoneIdObserved: null },
    catalog: realCatalog, skuMapping: prepared.skuMapping, updateRequest: prepared.updateRequest,
    validation: { valid: true, warnings: prepared.warnings },
    rollback: { requiredBeforeProductionWrite: true, strategy: "--apply guarda y verifica el documento completo antes de la única escritura." },
    runtimeChanges: [], catalogChanges: [], published: false, enabled: false,
  };
  writeJson(outputFile, artifact);
  writeJson(path.resolve("hogarcril_bot_preview.json"), { catalog: realCatalog, flow: prepared.flow, skuMapping: prepared.skuMapping, warnings: prepared.warnings, target: artifact.target, enabled: false });
  console.log(JSON.stringify({ mode: artifact.mode, flowId: HOGARCRIL_TARGET.flowId, catalogId: HOGARCRIL_TARGET.catalogId, skuMapping: prepared.skuMapping.length, questions: prepared.flow.questions.length, warnings: prepared.warnings.length }, null, 2));
}

async function runControlledOperation({ apply }) {
  const expectedProject = arg("--project-id");
  const expectedRevision = Number(arg("--expected-revision"));
  const adminEmail = arg("--admin-email").trim().toLowerCase();
  const suppliedUid = arg("--admin-uid").trim();
  if (expectedProject !== AUTHORIZED_PROJECT_ID) fail("Falta --project-id crmsistem-d3009", "PROJECT_NOT_AUTHORIZED");
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) fail("Falta --expected-revision válido", "EXPECTED_REVISION_INVALID");
  if (!AUTHORIZED_ADMIN_EMAILS.has(adminEmail)) fail("El email no pertenece a la lista administrativa real del CRM", "ADMIN_EMAIL_NOT_AUTHORIZED");
  if (apply && arg("--confirm") !== `UPDATE_EXISTING_DRAFT_${HOGARCRIL_TARGET.flowId}`) {
    fail(`Falta --confirm UPDATE_EXISTING_DRAFT_${HOGARCRIL_TARGET.flowId}`, "CONFIRMATION_MISSING");
  }

  const context = await createAuthorizedAdminContext(expectedProject);
  try {
    const before = await remotePreflight(context, expectedRevision, adminEmail);
    if (suppliedUid && suppliedUid !== before.adminUser.uid) fail("El UID indicado no coincide con Firebase Auth", "ADMIN_UID_MISMATCH");
    console.log("PREFLIGHT");
    console.log(JSON.stringify(before.report, null, 2));
    if (!apply) return;

    const backup = saveAndVerifyBackup(before.current, expectedProject, expectedRevision);
    console.log("BACKUP_VERIFIED");
    console.log(JSON.stringify({ path: backup.rollbackFile, sha256: backup.documentHash, credentialsIncluded: false }, null, 2));

    const nextRevision = expectedRevision + 1;
    await context.db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(before.flowRef);
      if (!snapshot.exists) fail("El flujo desapareció antes de escribir", "FLOW_NOT_FOUND");
      const latest = snapshot.data() || {};
      assertCurrentFlow(latest, expectedRevision);
      transaction.update(before.flowRef, {
        name: before.prepared.flow.name,
        description: before.prepared.flow.description,
        revision: nextRevision,
        hasUnpublishedChanges: true,
        draft: before.prepared.flow,
        validationWarnings: before.prepared.warnings,
        updatedAt: context.admin.firestore.FieldValue.serverTimestamp(),
        updatedByUid: before.adminUser.uid,
        updatedByEmail: before.adminUser.email,
      });
    });

    const [flowAfterSnapshot, catalogAfterSnapshot, flowsAfterSnapshot] = await Promise.all([
      before.flowRef.get(), before.catalogRef.get(), context.db.collection(FLOW_COLLECTION).get(),
    ]);
    if (!flowAfterSnapshot.exists || !catalogAfterSnapshot.exists) fail("No fue posible releer los documentos después de actualizar", "POSTFLIGHT_READ_FAILED");
    const flowAfter = flowAfterSnapshot.data() || {};
    const catalogAfter = { id: catalogAfterSnapshot.id, ...(catalogAfterSnapshot.data() || {}) };
    const flowIdsAfter = flowsAfterSnapshot.docs.map((doc) => doc.id).sort();
    if (flowAfterSnapshot.id !== HOGARCRIL_TARGET.flowId || flowAfter.revision !== nextRevision) fail("ID o revisión final inesperados", "POSTFLIGHT_FLOW_IDENTITY_FAILED");
    if (flowAfter.status !== "draft" || flowAfter.businessPhoneId || flowAfter.runtimeEnabled === true || flowAfter.publishedVersion || (Number(flowAfter.versionCount) || 0) > 0) fail("El estado final de seguridad no coincide", "POSTFLIGHT_SECURITY_STATE_FAILED");
    if (flowAfter.draft?.questions?.length !== 26 || JSON.stringify(flowAfter.draft).includes("HOG-")) fail("El borrador final no contiene las 26 preguntas con SKU reales", "POSTFLIGHT_DRAFT_FAILED");
    if (flowAfter.draft?.confirmation?.enabled !== true || flowAfter.draft?.transfer?.onComplete !== true) fail("Confirmación o derivación final incorrecta", "POSTFLIGHT_FLOW_BEHAVIOR_FAILED");
    if (digest(catalogAfter) !== before.catalogHash) fail("El catálogo cambió durante la operación", "POSTFLIGHT_CATALOG_CHANGED");
    if (JSON.stringify(flowIdsAfter) !== JSON.stringify(before.flowIds)) fail("La colección de flujos cambió de identidad o cantidad", "POSTFLIGHT_FLOW_SET_CHANGED");

    console.log("POSTFLIGHT");
    console.log(JSON.stringify({
      projectId: context.identity.effectiveProjectId,
      flowPath: `${FLOW_COLLECTION}/${flowAfterSnapshot.id}`,
      previousRevision: expectedRevision,
      newRevision: flowAfter.revision,
      status: flowAfter.status,
      publishedVersion: flowAfter.publishedVersion || null,
      runtimeEnabled: flowAfter.runtimeEnabled === true,
      businessPhoneId: flowAfter.businessPhoneId || null,
      questions: flowAfter.draft.questions.length,
      matchedSkuCount: before.prepared.skuMapping.length,
      legacySkuReferences: 0,
      confirmationEnabled: flowAfter.draft.confirmation.enabled,
      humanTransferEnabled: flowAfter.draft.transfer.onComplete,
      catalogUnchanged: true,
      flowSetUnchanged: true,
      writes: [`UPDATE ${FLOW_COLLECTION}/${flowAfterSnapshot.id}`],
      rollbackFile: backup.rollbackFile,
    }, null, 2));
  } finally {
    await context.app.delete();
  }
}

async function main() {
  if (has("--apply")) return runControlledOperation({ apply: true });
  if (has("--preflight")) return runControlledOperation({ apply: false });
  return preview();
}

const entryFile = process.argv[1] && path.resolve(process.argv[1]);
if (entryFile && import.meta.url === pathToFileURL(entryFile).href) {
  main().catch((error) => {
    console.error("ERROR:", error.message);
    if (error.code) console.error("CÓDIGO:", error.code);
    process.exitCode = 1;
  });
}
