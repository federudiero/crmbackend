import Busboy from "busboy";
import { PDFParse, PasswordException } from "pdf-parse";
import { authenticateCrmRequest } from "../lib/crmManagement.js";
import { db } from "../lib/firebaseAdmin.js";
import {
  CATALOG_IMPORT_LIMITS,
  buildCatalogImportPreview,
  classifyPdfContent,
  extractCatalogRows,
  normalizeExtractedPages,
  validatePdfBuffer,
} from "../lib/catalogImport.js";

function fail(message, statusCode = 400, code = "bad_request", details = null) {
  const error = Object.assign(new Error(message), { statusCode, code });
  if (details) error.details = details;
  return error;
}

function setCors(req, res) {
  const origin = String(req.headers?.origin || "");
  const allowed = String(process.env.CORS_ORIGIN || "").split(",").map((value) => value.trim()).filter(Boolean);
  if (allowed.includes(origin)) res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization,Content-Type");
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
}

function safeFileName(value) {
  return String(value || "catalogo.pdf").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").slice(0, 180) || "catalogo.pdf";
}

function readMultipart(req) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      callback(value);
    };
    let busboy;
    try {
      busboy = Busboy({
        headers: req.headers,
        limits: { files: 1, fields: 3, fileSize: CATALOG_IMPORT_LIMITS.maxBytes, fieldSize: 500 },
      });
    } catch {
      reject(fail("La solicitud multipart es inválida", 400, "invalid_multipart"));
      return;
    }
    let catalogId = "";
    let fileName = "catalogo.pdf";
    let gotFile = false;
    let exceeded = false;
    const chunks = [];

    busboy.on("field", (name, value) => {
      if (name === "catalogId") catalogId = String(value || "").trim();
    });
    busboy.on("file", (_name, stream, info) => {
      if (gotFile) { stream.resume(); return; }
      gotFile = true;
      fileName = safeFileName(info?.filename);
      stream.on("data", (chunk) => chunks.push(chunk));
      stream.on("limit", () => { exceeded = true; });
    });
    busboy.on("error", (error) => finish(reject, fail(error.message || "No se pudo leer el archivo", 400, "invalid_multipart")));
    busboy.on("finish", () => {
      if (exceeded) return finish(reject, fail("El PDF supera el máximo de 10 MB", 413, "file_too_large"));
      if (!gotFile) return finish(reject, fail("Falta seleccionar el archivo PDF", 400, "missing_file"));
      finish(resolve, { catalogId, fileName, buffer: Buffer.concat(chunks) });
    });
    req.pipe(busboy);
  });
}

async function extractPdf(buffer) {
  const parser = new PDFParse({ data: buffer });
  try {
    const info = await parser.getInfo({ parsePageInfo: false });
    const pageCount = Number(info.total) || 0;
    if (pageCount < 1) throw fail("El PDF no contiene páginas", 422, "empty_pdf");
    if (pageCount > CATALOG_IMPORT_LIMITS.maxPages) {
      throw fail(`El PDF tiene ${pageCount} páginas; el máximo permitido es ${CATALOG_IMPORT_LIMITS.maxPages}`, 413, "too_many_pages");
    }
    const textResult = await parser.getText();
    return {
      pageCount,
      pages: normalizeExtractedPages(textResult),
      metadata: {
        title: String(info.infoData?.Title || "").slice(0, 180),
        author: String(info.infoData?.Author || "").slice(0, 180),
      },
    };
  } catch (error) {
    if (error?.statusCode) throw error;
    if (error instanceof PasswordException) throw fail("El PDF está protegido con contraseña", 422, "password_protected_pdf");
    throw fail("No se pudo interpretar el PDF. Verificá que no esté dañado o protegido", 422, "unreadable_pdf");
  } finally {
    await parser.destroy().catch(() => {});
  }
}

export default async function handler(req, res) {
  setCors(req, res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Método no permitido" });

  try {
    const actor = await authenticateCrmRequest(req);
    if (!actor.isAdmin) throw fail("Acceso administrativo requerido", 403, "admin_required");
    const upload = await readMultipart(req);
    if (!/^[a-zA-Z0-9_-]{1,160}$/.test(upload.catalogId)) throw fail("Seleccioná un catálogo válido", 400, "invalid_catalog");
    const file = validatePdfBuffer(upload.buffer);
    const catalogSnapshot = await db.collection("chatbotCatalogs").doc(upload.catalogId).get();
    if (!catalogSnapshot.exists) throw fail("Catálogo inexistente", 404, "catalog_not_found");
    const catalog = catalogSnapshot.data() || {};
    const extracted = await extractPdf(upload.buffer);
    const content = classifyPdfContent(extracted.pages);
    const warnings = [];
    let rows = [];

    if (content.predominantlyVisual) {
      warnings.push("El PDF es predominantemente visual y no contiene texto suficiente para una extracción confiable.");
      warnings.push("No se usó OCR ni IA externa. Cargá los datos manualmente o autorizá primero un proveedor de análisis visual.");
    } else {
      const parsed = extractCatalogRows(extracted.pages);
      rows = buildCatalogImportPreview(parsed.rows, catalog.products || []);
      warnings.push(...parsed.warnings);
    }

    return res.status(200).json({
      ok: true,
      preview: {
        catalogId: upload.catalogId,
        catalogRevision: Number(catalog.revision) || 0,
        source: { fileName: upload.fileName, fileHash: file.sha256, size: file.size, pageCount: extracted.pageCount },
        document: { kind: content.predominantlyVisual ? "visual" : "text", ...content, metadata: extracted.metadata },
        rows,
        warnings,
        externalAiUsed: false,
        estimatedExternalCost: 0,
      },
    });
  } catch (error) {
    console.error("[catalogImport]", error);
    return res.status(Number(error?.statusCode) || 500).json({
      ok: false,
      error: error?.statusCode ? error.message : "No se pudo analizar el catálogo PDF",
      code: error?.code || "catalog_import_failed",
      ...(error?.details ? { details: error.details } : {}),
    });
  }
}

export const config = { api: { bodyParser: false } };
