import { createHash } from "node:crypto";

export const CATALOG_IMPORT_LIMITS = Object.freeze({
  maxBytes: 10 * 1024 * 1024,
  maxPages: 40,
  maxProducts: 150,
  minTextCharactersPerPage: 35,
});

const PRODUCT_WORDS = /\b(l[aá]tex|membrana|enduido|fijador|entonador|combo|pintura|esmalte|sellador|impermeabilizante|revestimiento)\b/i;
const PRESENTATION_PATTERN = /\b(\d+(?:[.,]\d+)?\s*(?:l(?:itros?)?|lt?s?\.?|kg|g|grs?\.?|ml|cc|m2|m²|unidades?|unid\.?|u)\b|combo\b)/gi;
const PRICE_PATTERN = /(?:\$\s*)?(?<![\d.,])(\d{1,3}(?:\.\d{3})+|\d{4,9})(?:,\d{2})?(?![\d.,])/g;

const CATEGORY_RULES = Object.freeze([
  [/\bcombos?\b/i, "Combos"],
  [/\bmembranas?\b|impermeabil/i, "Membranas e impermeabilizantes"],
  [/\benduido|fijadores?\b/i, "Enduido y fijadores"],
  [/\bentonadores?\b/i, "Entonadores"],
  [/\bl[aá]tex\b|pinturas?\b/i, "Pinturas"],
]);

function clean(value, max = 240) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function fold(value) {
  return clean(value, 500)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function categoryFor(value, fallback = "") {
  const text = clean(value);
  const match = CATEGORY_RULES.find(([pattern]) => pattern.test(text));
  return match?.[1] || fallback;
}

function isLikelyCategoryHeading(line) {
  if (line.length > 80 || /\d/.test(line) || /\$/.test(line)) return false;
  return /^(?:combos?|membranas(?:\s+e\s+impermeabilizantes)?|impermeabilizantes|enduido\s+y\s+fijadores|fijadores|entonadores|l[aá]tex(?:\s+y\s+pinturas)?|pinturas)\s*[:\-]?\s*$/i.test(line);
}

function parsePrice(raw) {
  const normalized = String(raw || "").replace(/\./g, "").replace(/,\d{2}$/, "");
  const value = Number(normalized);
  return Number.isSafeInteger(value) && value > 0 && value <= 999_999_999 ? value : null;
}

function lastPresentation(value) {
  const matches = [...String(value || "").matchAll(new RegExp(PRESENTATION_PATTERN.source, "gi"))];
  const match = matches.at(-1);
  return match ? { value: clean(match[1], 100), index: match.index, length: match[0].length } : null;
}

function cleanProductName(value) {
  return clean(String(value || "")
    .replace(/^[\s:;,.\-–—]+|[\s:;,.\-–—]+$/g, "")
    .replace(/\b(precio|minorista|oferta)\b\s*:? ?/gi, ""), 180);
}

function inferVariant(name) {
  const parenthetical = name.match(/\((?!\s*\d+\s*(?:l|kg|ml)\b)([^)]{2,60})\)/i)?.[1];
  if (parenthetical) return clean(parenthetical, 80);
  const color = name.match(/\bcolor(?:es)?\s*[:\-]\s*([\p{L}\d][\p{L}\d /-]{1,60})$/iu)?.[1];
  return color ? clean(color, 80) : "";
}

function inferUnit(presentation, isCombo, name) {
  if (isCombo) return "combo";
  const normalized = fold(presentation);
  if (/\b(l|lt|lts|litro|litros)\b/.test(normalized)) return "L";
  if (/\bkg\b/.test(normalized)) return "kg";
  if (/\b(g|gr|grs)\b/.test(normalized)) return "g";
  if (/\bml\b/.test(normalized)) return "ml";
  if (/\b(m2|m²)\b/.test(normalized)) return "m²";
  if (/entonador/i.test(name)) return "unidad";
  return presentation ? "" : "unidad";
}

function comboComponents(name) {
  if (!/\bcombo\b/i.test(name)) return [];
  const description = name.replace(/^.*?\bcombo\b\s*/i, "");
  const parts = description.split(/\s*(?:\+|,|\by\b)\s*/i).map((part) => clean(part, 100)).filter(Boolean);
  return parts.length >= 2 ? parts.slice(0, 12) : [];
}

function skuPart(value) {
  return fold(value).toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function buildSuggestedSku({ name, presentation, variant, isCombo } = {}) {
  const parts = [isCombo ? "COMBO" : "", name, variant, presentation]
    .map(skuPart)
    .filter(Boolean)
    .join("-")
    .replace(/-+/g, "-");
  return (parts || "PRODUCTO").slice(0, 80).replace(/-+$/g, "");
}

export function validatePdfBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw Object.assign(new Error("El archivo PDF está vacío"), { statusCode: 400, code: "empty_file" });
  }
  if (buffer.length > CATALOG_IMPORT_LIMITS.maxBytes) {
    throw Object.assign(new Error("El PDF supera el máximo de 10 MB"), { statusCode: 413, code: "file_too_large" });
  }
  if (buffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw Object.assign(new Error("El contenido del archivo no corresponde a un PDF válido"), { statusCode: 415, code: "invalid_pdf_signature" });
  }
  return {
    size: buffer.length,
    sha256: createHash("sha256").update(buffer).digest("hex"),
  };
}

export function normalizeExtractedPages(textResult = {}) {
  const pageText = (value) => String(value || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => clean(line, 2_000))
    .join("\n")
    .trim()
    .slice(0, 200_000);
  if (Array.isArray(textResult.pages) && textResult.pages.length) {
    return textResult.pages.map((page, index) => ({
      page: Number(page?.num || page?.pageNumber) || index + 1,
      text: pageText(page?.text || page?.content || ""),
    }));
  }
  const text = String(textResult.text || "");
  const chunks = text.split(/\n\s*--\s*\d+\s+of\s+\d+\s*--\s*\n/gi);
  return (chunks.length ? chunks : [text]).map((value, index) => ({ page: index + 1, text: pageText(value) }));
}

export function classifyPdfContent(pages = []) {
  const characters = pages.reduce((sum, page) => sum + String(page?.text || "").replace(/\s/g, "").length, 0);
  const pageCount = Math.max(1, pages.length);
  const averageCharactersPerPage = Math.round(characters / pageCount);
  const predominantlyVisual = averageCharactersPerPage < CATALOG_IMPORT_LIMITS.minTextCharactersPerPage;
  return { characters, averageCharactersPerPage, predominantlyVisual };
}

function rowFromParts({ name, presentation, price, category, page, lineNumber, sourceText }) {
  const finalName = cleanProductName(name);
  const isCombo = /\bcombo\b/i.test(finalName) || /^combo$/i.test(presentation);
  const variant = inferVariant(finalName);
  const unit = inferUnit(presentation, isCombo, finalName);
  const ambiguousEnduido = /enduido/i.test(sourceText) && /fijador/i.test(sourceText);
  const requiresReview = !finalName || !Number.isSafeInteger(price) ||
    (PRODUCT_WORDS.test(finalName) && !presentation && !isCombo && !/entonador/i.test(finalName)) ||
    ambiguousEnduido;
  return {
    id: "",
    sku: buildSuggestedSku({ name: finalName, presentation, variant, isCombo }),
    name: finalName || "Producto sin identificar",
    category: categoryFor(finalName, category),
    variant,
    presentation: clean(presentation, 100),
    unit,
    price,
    isCombo,
    comboComponents: comboComponents(finalName),
    active: true,
    requiresReview,
    reviewReason: ambiguousEnduido
      ? "La sección Enduido y Fijadores no permite asociar el precio inequívocamente."
      : !Number.isSafeInteger(price)
        ? "No se detectó un precio confiable."
        : requiresReview
          ? "La presentación o el producto requieren confirmación manual."
          : "",
    origin: { page, line: lineNumber, text: clean(sourceText, 300) },
  };
}

export function extractCatalogRows(pages = []) {
  const rows = [];
  const warnings = [];
  const missingPriceCandidates = [];
  let currentCategory = "";
  let activeProductName = "";

  for (const page of pages) {
    const lines = String(page?.text || "").split(/\r?\n/).map((line) => clean(line, 600)).filter(Boolean);
    lines.forEach((line, lineIndex) => {
      if (/^--\s*\d+\s+of\s+\d+\s*--$/i.test(line)) return;
      if (isLikelyCategoryHeading(line)) {
        currentCategory = categoryFor(line, currentCategory);
        activeProductName = "";
        return;
      }
      const prices = [...line.matchAll(new RegExp(PRICE_PATTERN.source, "g"))];
      if (!prices.length) {
        if (PRODUCT_WORDS.test(line) && line.length <= 180) {
          activeProductName = cleanProductName(line);
          missingPriceCandidates.push({ name: activeProductName, category: currentCategory, page: page.page, line: lineIndex + 1, text: line });
        }
        return;
      }

      let cursor = 0;
      let lineProductName = "";
      for (const priceMatch of prices) {
        const segment = line.slice(cursor, priceMatch.index).replace(/\$/g, "");
        const presentationMatch = lastPresentation(segment);
        const beforePresentation = presentationMatch ? segment.slice(0, presentationMatch.index) : segment;
        const candidateName = cleanProductName(beforePresentation);
        if (candidateName && !/^\d/.test(candidateName)) lineProductName = candidateName;
        const name = lineProductName || activeProductName;
        const presentation = presentationMatch?.value || (/\bcombo\b/i.test(name) ? "Combo" : "");
        const price = parsePrice(priceMatch[1]);
        rows.push(rowFromParts({
          name,
          presentation,
          price,
          category: currentCategory,
          page: Number(page.page) || 1,
          lineNumber: lineIndex + 1,
          sourceText: line,
        }));
        if (name) activeProductName = name;
        cursor = (priceMatch.index || 0) + priceMatch[0].length;
      }
    });
  }

  const representedNames = new Set(rows.map((row) => fold(row.name)));
  for (const candidate of missingPriceCandidates) {
    if (!candidate.name || representedNames.has(fold(candidate.name)) || isLikelyCategoryHeading(candidate.name)) continue;
    rows.push(rowFromParts({
      name: candidate.name,
      presentation: "",
      price: null,
      category: candidate.category,
      page: candidate.page,
      lineNumber: candidate.line,
      sourceText: candidate.text,
    }));
  }

  if (!rows.length) warnings.push("No se detectaron productos con precios confiables.");
  if (rows.some((row) => row.requiresReview)) warnings.push("Hay filas que requieren revisión manual antes de importar.");

  const usedSkus = new Map();
  const dedupedRows = rows.slice(0, CATALOG_IMPORT_LIMITS.maxProducts).map((row, index) => {
    const base = row.sku || "PRODUCTO";
    const seen = (usedSkus.get(base) || 0) + 1;
    usedSkus.set(base, seen);
    return { ...row, id: `pdf-${row.origin.page}-${row.origin.line}-${index + 1}`, sku: seen === 1 ? base : `${base.slice(0, 74)}-${seen}` };
  });
  if (rows.length > CATALOG_IMPORT_LIMITS.maxProducts) warnings.push("Se detectaron más de 150 filas; solo se devolvieron las primeras 150.");
  return { rows: dedupedRows, warnings };
}

function productSignature(product) {
  return [product?.name, product?.presentation, product?.variant, product?.unit].map(fold).join("|");
}

function productNameKey(product) {
  return fold(product?.name);
}

export function buildCatalogImportPreview(extractedRows = [], existingProducts = []) {
  const bySignature = new Map();
  const byName = new Map();
  const bySku = new Map();
  for (const product of existingProducts) {
    const signature = productSignature(product);
    if (!bySignature.has(signature)) bySignature.set(signature, []);
    bySignature.get(signature).push(product);
    const name = productNameKey(product);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(product);
    bySku.set(fold(product.sku), product);
  }

  return extractedRows.map((row) => {
    const exact = bySignature.get(productSignature(row)) || [];
    const skuMatch = bySku.get(fold(row.sku));
    const nameMatches = byName.get(productNameKey(row)) || [];
    const candidates = exact.length ? exact : skuMatch ? [skuMatch] : nameMatches;
    if (row.requiresReview || !Number.isSafeInteger(row.price)) {
      return { ...row, selected: false, action: "review", existingSku: candidates.length === 1 ? candidates[0].sku : "", duplicateStatus: candidates.length > 1 ? "ambiguous" : "review" };
    }
    if (exact.length === 1) {
      const existing = exact[0];
      const samePrice = Number(existing.price) === row.price;
      return { ...row, selected: !samePrice, action: samePrice ? "omit" : "review", existingSku: existing.sku, duplicateStatus: samePrice ? "exact" : "price_changed", reviewReason: samePrice ? "El producto y el precio ya existen." : "El producto existe con otro precio; elegí actualizar explícitamente." };
    }
    if (candidates.length) {
      return { ...row, selected: false, action: "review", existingSku: candidates.length === 1 ? candidates[0].sku : "", duplicateStatus: candidates.length === 1 ? "possible" : "ambiguous", reviewReason: candidates.length === 1 ? "Existe un producto parecido; confirmá si corresponde actualizarlo." : "Hay varias coincidencias posibles." };
    }
    return { ...row, selected: true, action: "create", existingSku: "", duplicateStatus: "new" };
  });
}

function comparableProduct(product = {}) {
  return {
    sku: clean(product.sku, 80),
    name: clean(product.name, 180),
    category: clean(product.category, 100),
    variant: clean(product.variant, 80),
    presentation: clean(product.presentation, 100),
    unit: clean(product.unit, 30),
    price: Number(product.price),
    isCombo: product.isCombo === true,
    comboComponents: Array.isArray(product.comboComponents) ? product.comboComponents.map((value) => clean(value, 100)).filter(Boolean).slice(0, 12) : [],
    active: product.active !== false,
  };
}

export function sameImportProduct(left, right) {
  return JSON.stringify(comparableProduct(left)) === JSON.stringify(comparableProduct(right));
}

export const catalogImportInternals = Object.freeze({
  clean,
  fold,
  parsePrice,
  productSignature,
  comparableProduct,
});
