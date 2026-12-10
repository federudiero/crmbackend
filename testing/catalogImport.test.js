import test from "node:test";
import assert from "node:assert/strict";
import { PDFParse } from "pdf-parse";
import {
  buildCatalogImportPreview,
  classifyPdfContent,
  extractCatalogRows,
  normalizeExtractedPages,
  validatePdfBuffer,
} from "../lib/catalogImport.js";
import { applyApprovedCatalogRows, createChatbotCatalogImportService } from "../lib/chatbotCatalogImports.js";

function makePdf(text = "") {
  const safe = String(text).replace(/([\\()])/g, "\\$1");
  const stream = text ? `BT /F1 12 Tf 72 720 Td (${safe}) Tj ET` : "";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let output = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(output));
    output += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(output);
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  output += offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(output, "latin1");
}

test("acepta la firma de un PDF válido y calcula una huella", () => {
  const result = validatePdfBuffer(makePdf("Catalogo"));
  assert.equal(result.sha256.length, 64);
  assert.ok(result.size > 100);
});

test("rechaza archivos inválidos aunque tengan extensión PDF", () => {
  assert.throws(() => validatePdfBuffer(Buffer.from("no es un pdf")), (error) => error.code === "invalid_pdf_signature");
});

test("extrae un PDF con texto sin enviar datos a servicios externos", async () => {
  const parser = new PDFParse({ data: makePdf("Latex Premium 20 L $34000") });
  try {
    const text = await parser.getText();
    const parsed = extractCatalogRows(normalizeExtractedPages(text));
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0].presentation, "20 L");
    assert.equal(parsed.rows[0].price, 34000);
  } finally { await parser.destroy(); }
});

test("marca como visual un PDF sin texto suficiente", async () => {
  const parser = new PDFParse({ data: makePdf("") });
  try {
    const text = await parser.getText();
    assert.equal(classifyPdfContent(normalizeExtractedPages(text)).predominantlyVisual, true);
  } finally { await parser.destroy(); }
});

test("preserva saltos de línea para asociar títulos con precios", () => {
  const pages = normalizeExtractedPages({ pages: [{ num: 1, text: "Membrana Liquida\n20 L $33000" }] });
  assert.match(pages[0].text, /Liquida\n20 L/);
  const result = extractCatalogRows(pages);
  assert.equal(result.rows[0].name, "Membrana Liquida");
  assert.equal(result.rows[0].price, 33000);
});

test("conserva precios separados para variantes por presentación", () => {
  const result = extractCatalogRows([{ page: 1, text: "Latex Economico 20 L $28.000 10 L $16.000" }]);
  assert.deepEqual(result.rows.map((row) => [row.presentation, row.price]), [["20 L", 28000], ["10 L", 16000]]);
});

test("detecta colores como variantes cuando están explícitos", () => {
  const result = extractCatalogRows([{ page: 2, text: "Latex Color: Rojo 4 L $28000" }]);
  assert.equal(result.rows[0].variant, "Rojo");
  assert.equal(result.rows[0].origin.page, 2);
});

test("detecta combos como productos comerciales sin movimientos de stock", () => {
  const result = extractCatalogRows([{ page: 3, text: "Combo Latex Premium + rodillo + enduido Combo $38000" }]);
  assert.equal(result.rows[0].isCombo, true);
  assert.ok(result.rows[0].comboComponents.length >= 2);
  assert.equal("stock" in result.rows[0], false);
});

test("marca Enduido y Fijadores ambiguos para revisión", () => {
  const result = extractCatalogRows([{ page: 4, text: "Enduido y Fijadores\nEnduido y Fijador $15000" }]);
  assert.equal(result.rows[0].requiresReview, true);
  assert.match(result.rows[0].reviewReason, /Enduido y Fijadores/);
});

test("conserva productos sin precio como filas de revisión", () => {
  const result = extractCatalogRows([{ page: 1, text: "Membrana Poliuretanica 20 L" }]);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].price, null);
  assert.equal(result.rows[0].requiresReview, true);
});

test("detecta duplicados por nombre, presentación, variante y unidad", () => {
  const existing = [{ sku: "LATEX-20", name: "Látex Premium", presentation: "20 L", unit: "L", price: 34000 }];
  const same = [{ id: "1", sku: "OTRO", name: "Latex Premium", presentation: "20 L", unit: "L", price: 34000 }];
  const preview = buildCatalogImportPreview(same, existing);
  assert.equal(preview[0].action, "omit");
  assert.equal(preview[0].existingSku, "LATEX-20");
});

test("exige aprobación explícita para actualizar un precio", () => {
  const existing = [{ sku: "LATEX-20", name: "Látex Premium", presentation: "20 L", unit: "L", price: 34000, active: true }];
  const preview = buildCatalogImportPreview([{ id: "1", sku: "NUEVO", name: "Latex Premium", presentation: "20 L", unit: "L", price: 35000 }], existing);
  assert.equal(preview[0].action, "review");
  const plan = applyApprovedCatalogRows(existing, [{ ...preview[0], action: "update", selected: true }], {
    importId: "a".repeat(64), source: { fileHash: "b".repeat(64), fileName: "catalogo.pdf" },
  });
  assert.equal(plan.summary.updated, 1);
  assert.equal(plan.products[0].price, 35000);
  assert.equal(plan.products[0].sku, "LATEX-20");
});

test("un fallo parcial no impide importar las filas válidas", () => {
  const plan = applyApprovedCatalogRows([], [
    { selected: true, action: "create", sku: "OK-1", name: "Producto", price: 1000 },
    { selected: true, action: "create", sku: "BAD", name: "Sin precio", price: null },
  ], { importId: "a".repeat(64), source: { fileHash: "b".repeat(64), fileName: "catalogo.pdf" } });
  assert.equal(plan.summary.created, 1);
  assert.equal(plan.summary.rejected, 1);
  assert.equal(plan.products.length, 1);
});

const clone = (value) => value === undefined ? undefined : structuredClone(value);
class Snapshot {
  constructor(ref, value) { this.id = ref.id; this.exists = value !== undefined; this.value = value; }
  data() { return clone(this.value); }
  get(field) { return clone(this.value?.[field]); }
}
class Document {
  constructor(database, path) { this.database = database; this.path = path; this.id = path.split("/").at(-1); }
  get() { return Promise.resolve(new Snapshot(this, this.database.docs.get(this.path))); }
}
class Collection {
  constructor(database, path) { this.database = database; this.path = path; }
  doc(id = `new_${++this.database.sequence}`) { return new Document(this.database, `${this.path}/${id}`); }
}
class Transaction {
  constructor(database) { this.database = database; this.writes = []; }
  get(ref) { return ref.get(); }
  set(ref, data, options) { this.writes.push({ ref, data: clone(data), merge: options?.merge }); }
  create(ref, data) { this.writes.push({ ref, data: clone(data), create: true }); }
  commit() {
    for (const write of this.writes) {
      if (write.create && this.database.docs.has(write.ref.path)) throw new Error("exists");
      const before = this.database.docs.get(write.ref.path) || {};
      this.database.docs.set(write.ref.path, write.merge ? { ...before, ...write.data } : write.data);
    }
  }
}
class FakeFirestore {
  constructor() { this.docs = new Map(); this.sequence = 0; }
  collection(name) { return new Collection(this, name); }
  async runTransaction(callback) { const transaction = new Transaction(this); const result = await callback(transaction); transaction.commit(); return result; }
}

const admin = { isAdmin: true, uid: "admin", email: "admin@example.com" };
const seller = { isAdmin: false, uid: "seller", email: "seller@example.com" };
const source = { fileHash: "c".repeat(64), fileName: "catalogo.pdf", pageCount: 1 };
const row = { selected: true, action: "create", sku: "PDF-1", name: "Producto PDF", price: 2500 };

function setupService() {
  const database = new FakeFirestore();
  database.docs.set("chatbotCatalogs/catalog-a", { name: "A", revision: 1, products: [] });
  database.docs.set("chatbotCatalogs/catalog-b", { name: "B", revision: 1, products: [] });
  const service = createChatbotCatalogImportService({ database, fieldValue: { serverTimestamp: () => "NOW" } });
  return { database, service };
}

test("rechaza usuarios sin permisos administrativos", async () => {
  const { service } = setupService();
  await assert.rejects(service.confirm(seller, { catalogId: "catalog-a", expectedRevision: 1, requestId: "request_123456789", source, rows: [row] }), (error) => error.statusCode === 403);
});

test("la confirmación repetida es idempotente y aísla catálogos", async () => {
  const { database, service } = setupService();
  const payload = { catalogId: "catalog-a", expectedRevision: 1, requestId: "request_123456789", source, rows: [row] };
  const first = await service.confirm(admin, payload);
  const second = await service.confirm(admin, payload);
  assert.equal(first.import.id, second.import.id);
  assert.equal(database.docs.get("chatbotCatalogs/catalog-a").products.length, 1);
  assert.equal(database.docs.get("chatbotCatalogs/catalog-a").revision, 2);
  assert.equal(database.docs.get("chatbotCatalogs/catalog-b").products.length, 0);
});

test("la reversión preserva modificaciones posteriores de terceros", async () => {
  const { database, service } = setupService();
  const imported = await service.confirm(admin, { catalogId: "catalog-a", expectedRevision: 1, requestId: "request_987654321", source, rows: [row] });
  const catalog = database.docs.get("chatbotCatalogs/catalog-a");
  catalog.products[0].price = 9999;
  database.docs.set("chatbotCatalogs/catalog-a", catalog);
  const result = await service.revert(admin, { importId: imported.import.id, expectedRevision: 2 });
  assert.equal(result.revert.reverted, 0);
  assert.equal(result.revert.skipped, 1);
  assert.equal(database.docs.get("chatbotCatalogs/catalog-a").products[0].price, 9999);
});
