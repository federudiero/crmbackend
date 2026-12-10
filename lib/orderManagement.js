import { createHash } from "node:crypto";

const ADMIN = "admin";
const SELLER = "seller";
const DRIVER = "repartidor";
const TIME_ZONE = "America/Argentina/Buenos_Aires";
const DEFAULT_MAX_TRANSACTION_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_TRANSACTION_READ_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_CLOSURE_DOCUMENT_BYTES = 900 * 1024;
const PAYMENT_SETTINGS_ID = "paymentMethods";
const DEFAULT_PAYMENT_METHODS = Object.freeze({
  cash: Object.freeze({ id: "cash", label: "Efectivo", surchargeBasisPoints: 0, configurable: false }),
  bank_transfer: Object.freeze({ id: "bank_transfer", label: "Transferencia", surchargeBasisPoints: 0, configurable: false }),
  bank_transfer_surcharge: Object.freeze({ id: "bank_transfer_surcharge", label: "Transferencia con recargo", surchargeBasisPoints: 1000, configurable: true }),
  card: Object.freeze({ id: "card", label: "Tarjeta", surchargeBasisPoints: 1000, configurable: true }),
});
const PAYMENT_METHOD_IDS = Object.freeze(Object.keys(DEFAULT_PAYMENT_METHODS));

const fail = (message, statusCode = 400, code = "INVALID_REQUEST") =>
  Object.assign(new Error(message), { statusCode, code });
const clean = (value, max = 200) => String(value ?? "").trim().slice(0, max);
const required = (value, name, max = 200) => {
  const result = clean(value, max);
  if (!result) throw fail(`${name} es obligatorio`);
  return result;
};
const docId = (value, name = "ID") => {
  const result = clean(value, 180);
  if (!result || result.includes("/") || result === "." || result === "..") throw fail(`${name} inválido`);
  return result;
};
const expectedRevision = (value) => {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 1) throw fail("expectedRevision inválida");
  return result;
};
const nonNegativeRevision = (value, name = "expectedDayRevision") => {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0) throw fail(`${name} inválida`);
  return result;
};

function idempotencyKey(value) {
  const result = clean(value, 120);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{11,119}$/.test(result)) throw fail("requestId inválido");
  return result;
}

function operationalDate(value, name = "deliveryDateKey") {
  const result = clean(value, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(result);
  if (!match) throw fail(`${name} debe tener formato YYYY-MM-DD`);
  const date = new Date(Date.UTC(+match[1], +match[2] - 1, +match[3]));
  if (date.getUTCFullYear() !== +match[1] || date.getUTCMonth() !== +match[2] - 1 || date.getUTCDate() !== +match[3]) {
    throw fail(`${name} no es una fecha válida`);
  }
  return result;
}

function argentinaToday(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function normalizePhone(value) {
  let raw = required(value, "El teléfono", 40).replace(/[\s().-]/g, "");
  if (raw.startsWith("00")) raw = `+${raw.slice(2)}`;
  const digits = raw.replace(/^\+/, "");
  if (!/^\d{8,15}$/.test(digits)) throw fail("El teléfono es inválido");
  return `+${digits}`;
}

function moneyToCents(value) {
  const raw = String(value ?? "").trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) throw fail("El producto tiene un precio inválido", 422, "INVALID_PRODUCT_PRICE");
  const [whole, decimals = ""] = raw.split(".");
  const result = Number(whole) * 100 + Number(decimals.padEnd(2, "0"));
  if (!Number.isSafeInteger(result) || result <= 0 || result > 100_000_000_000_000) {
    throw fail("El producto tiene un precio inválido", 422, "INVALID_PRODUCT_PRICE");
  }
  return result;
}

function customer(value) {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    name: required(input.name, "El cliente", 160),
    phoneE164: normalizePhone(input.phone ?? input.phoneE164),
    address: required(input.address, "La dirección", 300),
    notes: clean(input.notes, 1000) || null,
  };
}

function requestedItems(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
    throw fail("El pedido debe tener entre 1 y 100 productos");
  }
  const seen = new Set();
  return value.map((item) => {
    const productId = docId(item?.productId, "ID de producto");
    const quantity = Number(item?.quantity);
    if (seen.has(productId)) throw fail("No se permiten productos duplicados en el pedido");
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1_000_000) {
      throw fail("La cantidad debe ser un entero entre 1 y 1.000.000");
    }
    seen.add(productId);
    return { productId, quantity };
  });
}

function roleOf(actor) {
  if (actor?.isAdmin === true || actor?.role === ADMIN) return ADMIN;
  if (actor?.role === DRIVER) return DRIVER;
  return SELLER;
}
function requireUser(actor) {
  const role = roleOf(actor);
  if (!actor?.uid || !actor?.email) throw fail("Usuario sin acceso a pedidos", 403, "FORBIDDEN");
  return role;
}
function requireAdmin(actor) {
  if (roleOf(actor) !== ADMIN) throw fail("Acceso administrativo requerido", 403, "FORBIDDEN");
}
function requireWriter(actor) {
  const role = requireUser(actor);
  if (![ADMIN, SELLER].includes(role)) throw fail("El repartidor no puede modificar pedidos", 403, "FORBIDDEN");
  return role;
}
function owns(actor, order) {
  const role = roleOf(actor);
  return role === ADMIN || (role === DRIVER ? order.delivery?.uid === actor.uid : order.seller?.uid === actor.uid);
}
function canRead(actor, order) {
  requireUser(actor);
  if (!owns(actor, order)) throw fail("El pedido no pertenece al usuario", 403, "FORBIDDEN");
}
function canEdit(actor, order) {
  requireWriter(actor);
  if (!owns(actor, order)) throw fail("El pedido no pertenece al vendedor", 403, "FORBIDDEN");
  if (order.locked === true || order.cashStatus !== "open") throw fail("El pedido está cerrado", 409, "ORDER_LOCKED");
  if (["delivered", "not_delivered"].includes(order.fulfillmentStatus)) {
    throw fail("El pedido ya tiene un resultado de entrega", 409, "DELIVERY_RESULT_RECORDED");
  }
}
function dayOpen(day) {
  if (day?.status === "closed") throw fail("El día operativo está cerrado", 409, "DAY_CLOSED");
}

const iso = (value) => value?.toDate?.()?.toISOString?.() || (value instanceof Date ? value.toISOString() : typeof value === "string" ? value : null);
function publicOrder(id, data = {}) {
  const { requestFingerprint: _hidden, ...safe } = data;
  return { id, ...safe, createdAt: iso(data.createdAt), updatedAt: iso(data.updatedAt) };
}
const publicEvent = (snapshot) => {
  const data = snapshot.data() || {};
  return { id: snapshot.id, ...data, createdAt: iso(data.createdAt) };
};
function emptyPaymentBreakdown() {
  return Object.fromEntries(PAYMENT_METHOD_IDS.map((id) => [id, 0]));
}
function publicClosure(id, data = {}) {
  const stored = data.deliveredByPaymentMethodCents;
  const deliveredTotalCents = Number(data.deliveredTotalCents);
  const deliveredByPaymentMethodCents = stored && typeof stored === "object" && !Array.isArray(stored)
    ? Object.fromEntries(PAYMENT_METHOD_IDS.map((methodId) => {
      const amount = Number(stored[methodId]);
      if (!Number.isSafeInteger(amount) || amount < 0) throw fail("El cierre tiene un desglose de cobros inválido", 500, "INVALID_CLOSURE_PAYMENT_BREAKDOWN");
      return [methodId, amount];
    }))
    : null;
  if (stored && Object.values(deliveredByPaymentMethodCents).reduce((total, amount) => total + amount, 0) !== deliveredTotalCents) {
    throw fail("El desglose de cobros no coincide con el total del cierre", 500, "INVALID_CLOSURE_PAYMENT_BREAKDOWN");
  }
  return { id, ...data, deliveredByPaymentMethodCents, paymentBreakdownAvailable: deliveredByPaymentMethodCents !== null,
    closedAt: iso(data.closedAt), createdAt: iso(data.createdAt), updatedAt: iso(data.updatedAt) };
}
const hash = (value) => createHash("sha256").update(value).digest("hex");
const dayDocument = (database, key) => database.collection("orderDays").doc(key);
const eventDocument = (orderRef, revision) => orderRef.collection("events").doc(revision === 1 ? "created" : `revision_${revision}`);

function dayMutation(existing, fieldValue, actor, countDelta = 0) {
  return {
    status: existing?.status || "open",
    revision: Math.max(0, Number(existing?.revision) || 0) + 1,
    orderCount: Math.max(0, Number(existing?.orderCount) || 0) + countDelta,
    createdAt: existing?.createdAt || fieldValue.serverTimestamp(),
    updatedAt: fieldValue.serverTimestamp(),
    updatedBy: actor.uid,
  };
}
function audit(type, actor, revision, fieldValue, details = {}) {
  return { type, revision, actorUid: actor.uid, actorEmail: actor.email, actorRole: roleOf(actor), details, createdAt: fieldValue.serverTimestamp() };
}

function paymentSettings(data = {}) {
  const stored = data?.methods && typeof data.methods === "object" ? data.methods : {};
  const methods = Object.fromEntries(Object.entries(DEFAULT_PAYMENT_METHODS).map(([id, fallback]) => {
    const value = stored[id] || {};
    const surchargeBasisPoints = fallback.configurable && Number.isSafeInteger(value.surchargeBasisPoints)
      && value.surchargeBasisPoints >= 0 && value.surchargeBasisPoints <= 10_000
      ? value.surchargeBasisPoints : fallback.surchargeBasisPoints;
    return [id, { ...fallback, surchargeBasisPoints }];
  }));
  return { schemaVersion: 1, revision: Math.max(0, Number(data?.revision) || 0), methods };
}

function paymentMethodId(value) {
  const id = clean(value || "cash", 80);
  if (!Object.hasOwn(DEFAULT_PAYMENT_METHODS, id)) throw fail("Medio de pago inválido", 422, "INVALID_PAYMENT_METHOD");
  return id;
}

function surchargeBasisPoints(value, name) {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0 || result > 10_000) {
    throw fail(`${name} debe ser un entero entre 0 y 10000 puntos básicos`, 422, "INVALID_SURCHARGE_PERCENTAGE");
  }
  return result;
}

function calculateSurchargeCents(productSubtotalCents, basisPoints) {
  if (!Number.isSafeInteger(productSubtotalCents) || productSubtotalCents < 0) throw fail("Subtotal inválido", 422, "INVALID_TOTAL");
  const validatedBasisPoints = surchargeBasisPoints(basisPoints, "El recargo");
  const result = Number((BigInt(productSubtotalCents) * BigInt(validatedBasisPoints) + 5000n) / 10_000n);
  if (!Number.isSafeInteger(result)) throw fail("El recargo excede el máximo permitido", 422, "INVALID_TOTAL");
  return result;
}

function paymentSnapshot(settings, methodId) {
  const method = settings.methods[paymentMethodId(methodId)];
  return { id: method.id, label: method.label, surchargeBasisPoints: method.surchargeBasisPoints, settingsRevision: settings.revision };
}

function paymentTotals(productSubtotalCents, paymentMethod) {
  const surchargeCents = calculateSurchargeCents(productSubtotalCents, paymentMethod.surchargeBasisPoints);
  const totalAmountCents = productSubtotalCents + surchargeCents;
  if (!Number.isSafeInteger(totalAmountCents)) throw fail("El total excede el máximo permitido", 422, "INVALID_TOTAL");
  return { productSubtotalCents, surchargeCents, totalAmountCents };
}

function existingPayment(order = {}) {
  const fallbackSubtotal = Number(order.totalAmountCents) || 0;
  if (!order.paymentMethod) return {
    paymentMethod: { ...DEFAULT_PAYMENT_METHODS.cash, settingsRevision: 0 },
    productSubtotalCents: fallbackSubtotal,
    surchargeCents: 0,
    totalAmountCents: fallbackSubtotal,
  };
  const method = order.paymentMethod;
  const snapshot = {
    id: paymentMethodId(method.id),
    label: required(method.label, "El medio de pago", 100),
    surchargeBasisPoints: surchargeBasisPoints(method.surchargeBasisPoints, "El recargo histórico"),
    settingsRevision: Math.max(0, Number(method.settingsRevision) || 0),
  };
  return { paymentMethod: snapshot, ...paymentTotals(Number(order.productSubtotalCents), snapshot) };
}

function closePlan(orders) {
  const delivered = [];
  const notDelivered = [];
  const unresolved = [];
  const productQuantities = new Map();
  let deliveredTotalCents = 0;
  let deliveredProductSubtotalCents = 0;
  let deliveredSurchargeCents = 0;
  const deliveredByPaymentMethodCents = emptyPaymentBreakdown();
  for (const order of orders) {
    const status = clean(order.data.fulfillmentStatus, 40);
    if (status === "delivered") delivered.push(order);
    else if (status === "not_delivered") notDelivered.push(order);
    else unresolved.push(order);
    if (status !== "delivered") continue;
    const amount = Number(order.data.totalAmountCents);
    if (!Number.isSafeInteger(amount) || amount < 0) throw fail(`El pedido ${order.id} tiene un importe inválido`, 409, "INVALID_ORDER_TOTAL");
    const historical = existingPayment(order.data);
    if (historical.totalAmountCents !== amount) throw fail(`El total del pedido ${order.id} no coincide con su medio de pago`, 409, "INVALID_ORDER_TOTAL");
    deliveredProductSubtotalCents += historical.productSubtotalCents;
    deliveredSurchargeCents += historical.surchargeCents;
    deliveredTotalCents += amount;
    deliveredByPaymentMethodCents[historical.paymentMethod.id] += amount;
    if (!Number.isSafeInteger(deliveredTotalCents)) throw fail("El total de caja excede el máximo permitido", 409, "INVALID_ORDER_TOTAL");
    if (!Array.isArray(order.data.items) || order.data.items.length === 0) throw fail(`El pedido ${order.id} no tiene productos válidos`, 409, "INVALID_ORDER_ITEMS");
    let calculatedOrderTotal = 0;
    for (const item of order.data.items) {
      const productId = docId(item?.productId, "ID de producto del pedido");
      const amountToDeduct = Number(item?.quantity);
      if (!Number.isSafeInteger(amountToDeduct) || amountToDeduct < 1) throw fail(`El pedido ${order.id} tiene cantidades inválidas`, 409, "INVALID_ORDER_QUANTITY");
      const unitPriceCents = Number(item?.unitPriceCents);
      const lineTotalCents = Number(item?.lineTotalCents);
      if (!Number.isSafeInteger(unitPriceCents) || unitPriceCents <= 0 || !Number.isSafeInteger(lineTotalCents) || lineTotalCents !== unitPriceCents * amountToDeduct) {
        throw fail(`El pedido ${order.id} tiene subtotales inválidos`, 409, "INVALID_ORDER_LINE_TOTAL");
      }
      calculatedOrderTotal += lineTotalCents;
      if (!Number.isSafeInteger(calculatedOrderTotal)) throw fail("El total del pedido excede el máximo permitido", 409, "INVALID_ORDER_TOTAL");
      const next = (productQuantities.get(productId) || 0) + amountToDeduct;
      if (!Number.isSafeInteger(next)) throw fail("La cantidad consolidada excede el máximo permitido", 409, "INVALID_ORDER_QUANTITY");
      productQuantities.set(productId, next);
    }
    if (calculatedOrderTotal !== historical.productSubtotalCents) throw fail(`El subtotal del pedido ${order.id} no coincide con sus productos`, 409, "INVALID_ORDER_TOTAL");
  }
  const orderSetHash = hash(JSON.stringify(orders
    .map((order) => ({ id: order.id, revision: Number(order.data.revision) || 0, status: clean(order.data.fulfillmentStatus, 40) }))
    .sort((a, b) => a.id.localeCompare(b.id))));
  return { delivered, notDelivered, unresolved, deliveredProductSubtotalCents, deliveredSurchargeCents,
    deliveredTotalCents, deliveredByPaymentMethodCents, productQuantities, orderSetHash };
}

function transactionEstimate({ orders, delivered, products, closure }) {
  const writeCount = 2 + (orders.length * 2) + delivered.length + (products.length * 2);
  const publicProducts = products.map(({ ref: _ref, ...product }) => product);
  const representative = {
    closure,
    day: { status: "closed", closureId: closure.deliveryDateKey },
    orders: orders.map((order) => ({ id: order.id, revision: (Number(order.data.revision) || 0) + 1, locked: true, cashStatus: "closed" })),
    events: orders.map((order) => ({ orderId: order.id, type: "cash_closed" })),
    sales: delivered.map((order) => ({ orderId: order.id, ...order.data })),
    products: publicProducts,
    movements: publicProducts.map((product) => ({ productId: product.productId, ...product })),
  };
  const serializedBytes = Buffer.byteLength(JSON.stringify(representative), "utf8");
  const closureDocumentBytes = Buffer.byteLength(JSON.stringify(closure), "utf8");
  const estimatedReadBytes = Buffer.byteLength(JSON.stringify({
    orders: orders.map((order) => order.data),
    products: publicProducts,
  }), "utf8");
  return { writeCount, serializedBytes, closureDocumentBytes, estimatedRequestBytes: Math.ceil(serializedBytes * 1.25), estimatedReadBytes };
}

async function calculateItems(tx, database, requests) {
  const snapshots = await Promise.all(requests.map((item) => tx.get(database.collection("inventoryProducts").doc(item.productId))));
  let totalAmountCents = 0;
  const items = snapshots.map((snapshot, index) => {
    const request = requests[index];
    if (!snapshot.exists) throw fail("Uno de los productos no existe", 422, "PRODUCT_NOT_FOUND");
    const product = snapshot.data() || {};
    if (product.active === false) throw fail("Uno de los productos está inactivo", 422, "PRODUCT_INACTIVE");
    const unitPriceCents = moneyToCents(product.price);
    const lineTotalCents = unitPriceCents * request.quantity;
    if (!Number.isSafeInteger(lineTotalCents)) throw fail("El subtotal excede el máximo permitido", 422, "INVALID_TOTAL");
    totalAmountCents += lineTotalCents;
    if (!Number.isSafeInteger(totalAmountCents)) throw fail("El total excede el máximo permitido", 422, "INVALID_TOTAL");
    return {
      productId: request.productId,
      skuSnapshot: clean(product.sku, 80) || null,
      nameSnapshot: required(product.name, "El nombre del producto", 160),
      unitSnapshot: clean(product.unit, 30) || "unidad",
      quantity: request.quantity,
      unitPriceCents,
      lineTotalCents,
    };
  });
  return { items, productSubtotalCents: totalAmountCents };
}

export function createOrderManagementService({ database, fieldValue, authService = null, isProtectedAdminEmail = () => false,
  maxTransactionBytes = DEFAULT_MAX_TRANSACTION_BYTES, maxTransactionReadBytes = DEFAULT_MAX_TRANSACTION_READ_BYTES,
  maxClosureDocumentBytes = DEFAULT_MAX_CLOSURE_DOCUMENT_BYTES, now = () => new Date() }) {
  if (!database || !fieldValue?.serverTimestamp) throw new Error("Dependencias de pedidos incompletas");
  const paymentSettingsRef = database.collection("orderModuleSettings").doc(PAYMENT_SETTINGS_ID);

  async function paymentSettingsGet(actor) {
    requireWriter(actor);
    const snapshot = await paymentSettingsRef.get();
    return { settings: paymentSettings(snapshot.exists ? snapshot.data() : {}) };
  }

  async function paymentSettingsUpdate(actor, payload) {
    requireAdmin(actor);
    const requestId = idempotencyKey(payload.requestId);
    const expected = nonNegativeRevision(payload.expectedRevision, "expectedRevision");
    const requested = {
      bank_transfer_surcharge: surchargeBasisPoints(payload.methods?.bank_transfer_surcharge?.surchargeBasisPoints, "El recargo de transferencia"),
      card: surchargeBasisPoints(payload.methods?.card?.surchargeBasisPoints, "El recargo de tarjeta"),
    };
    const fingerprint = hash(JSON.stringify(requested));
    return database.runTransaction(async (tx) => {
      const snapshot = await tx.get(paymentSettingsRef);
      const stored = snapshot.exists ? snapshot.data() || {} : {};
      if (stored.lastRequestId === requestId) {
        if (stored.lastRequestFingerprint !== fingerprint) throw fail("El requestId ya fue utilizado con otros porcentajes", 409, "IDEMPOTENCY_CONFLICT");
        return { settings: paymentSettings(stored), duplicate: true };
      }
      const current = paymentSettings(stored);
      if (current.revision !== expected) throw fail("La configuración fue modificada por otro administrador", 409, "REVISION_CONFLICT");
      const revision = current.revision + 1;
      const methods = {
        ...current.methods,
        bank_transfer_surcharge: { ...current.methods.bank_transfer_surcharge, surchargeBasisPoints: requested.bank_transfer_surcharge },
        card: { ...current.methods.card, surchargeBasisPoints: requested.card },
      };
      const next = { schemaVersion: 1, revision, methods, lastRequestId: requestId, lastRequestFingerprint: fingerprint,
        updatedAt: fieldValue.serverTimestamp(), updatedBy: { uid: actor.uid, email: actor.email } };
      tx.set(paymentSettingsRef, next);
      tx.create(paymentSettingsRef.collection("events").doc(`revision_${revision}`), audit("payment_settings_updated", actor, revision, fieldValue, {
        previous: { bank_transfer_surcharge: current.methods.bank_transfer_surcharge.surchargeBasisPoints, card: current.methods.card.surchargeBasisPoints },
        next: requested,
      }));
      return { settings: paymentSettings(next), duplicate: false };
    });
  }

  async function catalogList(actor) {
    requireWriter(actor);
    const snapshot = await database.collection("inventoryProducts").limit(500).get();
    const products = snapshot.docs.map((doc) => ({ id: doc.id, ...(doc.data() || {}) }))
      .filter((product) => product.active !== false)
      .map((product) => ({ id: product.id, name: clean(product.name, 160), sku: clean(product.sku, 80) || null,
        unit: clean(product.unit, 30) || "unidad", priceCents: moneyToCents(product.price), active: true }))
      .sort((a, b) => a.name.localeCompare(b.name, "es"));
    return { products };
  }

  async function orderCreate(actor, payload) {
    requireWriter(actor);
    const input = {
      requestId: idempotencyKey(payload.requestId),
      deliveryDateKey: operationalDate(payload.deliveryDateKey),
      customer: customer(payload.customer),
      items: requestedItems(payload.items),
      paymentMethodId: paymentMethodId(payload.paymentMethodId),
    };
    const requestFingerprint = hash(JSON.stringify({ deliveryDateKey: input.deliveryDateKey, customer: input.customer, items: input.items, paymentMethodId: input.paymentMethodId }));
    const orderRef = database.collection("orders").doc(hash(`${actor.uid}:${input.requestId}`));
    return database.runTransaction(async (tx) => {
      const existingSnapshot = await tx.get(orderRef);
      if (existingSnapshot.exists) {
        const existing = existingSnapshot.data() || {};
        if (existing.requestFingerprint !== requestFingerprint) throw fail("El requestId ya fue utilizado con otros datos", 409, "IDEMPOTENCY_CONFLICT");
        canRead(actor, existing);
        return { order: publicOrder(orderRef.id, existing), duplicate: true };
      }
      const controlRef = dayDocument(database, input.deliveryDateKey);
      const controlSnapshot = await tx.get(controlRef);
      const control = controlSnapshot.exists ? controlSnapshot.data() || {} : {};
      dayOpen(control);
      const settingsSnapshot = await tx.get(paymentSettingsRef);
      const method = paymentSnapshot(paymentSettings(settingsSnapshot.exists ? settingsSnapshot.data() : {}), input.paymentMethodId);
      const calculated = await calculateItems(tx, database, input.items);
      const totals = paymentTotals(calculated.productSubtotalCents, method);
      const timestamp = fieldValue.serverTimestamp();
      const order = {
        schemaVersion: 1, revision: 1, requestId: input.requestId, requestFingerprint,
        deliveryDateKey: input.deliveryDateKey, customer: input.customer, items: calculated.items,
        paymentMethod: method, ...totals, currency: "ARS",
        seller: { uid: actor.uid, email: actor.email, name: clean(actor.name || actor.email, 200) },
        delivery: null, fulfillmentStatus: "pending_assignment", cashStatus: "open",
        locked: false, closureId: null, lockedAt: null,
        createdAt: timestamp, createdBy: actor.uid, updatedAt: timestamp, updatedBy: actor.uid,
      };
      tx.create(orderRef, order);
      tx.set(controlRef, dayMutation(control, fieldValue, actor, 1));
      tx.create(eventDocument(orderRef, 1), audit("created", actor, 1, fieldValue, {
        deliveryDateKey: input.deliveryDateKey, paymentMethodId: method.id, totalAmountCents: totals.totalAmountCents,
      }));
      return { order: publicOrder(orderRef.id, order), duplicate: false };
    });
  }

  async function orderGet(actor, payload) {
    requireUser(actor);
    const ref = database.collection("orders").doc(docId(payload.orderId ?? payload.id, "ID de pedido"));
    const snapshot = await ref.get();
    if (!snapshot.exists) throw fail("Pedido no encontrado", 404, "ORDER_NOT_FOUND");
    const order = snapshot.data() || {};
    canRead(actor, order);
    const historySnapshot = await ref.collection("events").limit(100).get();
    const history = historySnapshot.docs.map(publicEvent).sort((a, b) => Number(a.revision) - Number(b.revision));
    return { order: publicOrder(snapshot.id, order), history };
  }

  async function orderList(actor, payload = {}) {
    const role = requireUser(actor);
    const deliveryDateKey = payload.deliveryDateKey ? operationalDate(payload.deliveryDateKey) : argentinaToday(now());
    const snapshot = await database.collection("orders").where("deliveryDateKey", "==", deliveryDateKey).get();
    const orders = snapshot.docs.map((doc) => publicOrder(doc.id, doc.data() || {}))
      .filter((order) => role === ADMIN || (role === DRIVER ? order.delivery?.uid === actor.uid : order.seller?.uid === actor.uid))
      .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
    return { deliveryDateKey, orders };
  }

  async function orderUpdate(actor, payload) {
    requireWriter(actor);
    const id = docId(payload.orderId ?? payload.id, "ID de pedido");
    const expected = expectedRevision(payload.expectedRevision);
    const ref = database.collection("orders").doc(id);
    return database.runTransaction(async (tx) => {
      const snapshot = await tx.get(ref);
      if (!snapshot.exists) throw fail("Pedido no encontrado", 404, "ORDER_NOT_FOUND");
      const existing = snapshot.data() || {};
      canEdit(actor, existing);
      if (Number(existing.revision) !== expected) throw fail("El pedido fue modificado por otro usuario", 409, "REVISION_CONFLICT");
      const nextDate = payload.deliveryDateKey === undefined ? existing.deliveryDateKey : operationalDate(payload.deliveryDateKey);
      const nextCustomer = payload.customer === undefined ? existing.customer : customer(payload.customer);
      const itemRequests = payload.items === undefined ? null : requestedItems(payload.items);
      const requestedPaymentMethodId = payload.paymentMethodId === undefined ? null : paymentMethodId(payload.paymentMethodId);
      const oldDayRef = dayDocument(database, existing.deliveryDateKey);
      const newDayRef = dayDocument(database, nextDate);
      const oldDaySnapshot = await tx.get(oldDayRef);
      const oldDay = oldDaySnapshot.exists ? oldDaySnapshot.data() || {} : {};
      dayOpen(oldDay);
      let newDay = oldDay;
      if (newDayRef.path !== oldDayRef.path) {
        const newDaySnapshot = await tx.get(newDayRef);
        newDay = newDaySnapshot.exists ? newDaySnapshot.data() || {} : {};
        dayOpen(newDay);
      }
      const currentPayment = existingPayment(existing);
      let method = currentPayment.paymentMethod;
      if (requestedPaymentMethodId && requestedPaymentMethodId !== method.id) {
        const settingsSnapshot = await tx.get(paymentSettingsRef);
        method = paymentSnapshot(paymentSettings(settingsSnapshot.exists ? settingsSnapshot.data() : {}), requestedPaymentMethodId);
      }
      const calculated = itemRequests ? await calculateItems(tx, database, itemRequests) : {
        items: existing.items || [], productSubtotalCents: currentPayment.productSubtotalCents,
      };
      const totals = paymentTotals(calculated.productSubtotalCents, method);
      const nextRevision = expected + 1;
      const patch = { revision: nextRevision, deliveryDateKey: nextDate, customer: nextCustomer,
        items: calculated.items, paymentMethod: method, ...totals,
        updatedAt: fieldValue.serverTimestamp(), updatedBy: actor.uid };
      tx.update(ref, patch);
      if (newDayRef.path === oldDayRef.path) tx.set(oldDayRef, dayMutation(oldDay, fieldValue, actor));
      else {
        tx.set(oldDayRef, dayMutation(oldDay, fieldValue, actor, -1));
        tx.set(newDayRef, dayMutation(newDay, fieldValue, actor, 1));
      }
      tx.create(eventDocument(ref, nextRevision), audit("updated", actor, nextRevision, fieldValue, {
        previousDeliveryDateKey: existing.deliveryDateKey, deliveryDateKey: nextDate,
        paymentMethodId: method.id, totalAmountCents: totals.totalAmountCents,
      }));
      return { order: publicOrder(id, { ...existing, ...patch }) };
    });
  }

  async function orderAssignDriver(actor, payload) {
    requireAdmin(actor);
    const id = docId(payload.orderId ?? payload.id, "ID de pedido");
    const driverUid = docId(payload.driverUid, "UID de repartidor");
    const expected = expectedRevision(payload.expectedRevision);
    const orderRef = database.collection("orders").doc(id);
    const driverRef = database.collection("users").doc(driverUid);
    if (!authService?.getUser) throw fail("Administración de identidades no disponible", 503, "AUTH_SERVICE_UNAVAILABLE");
    let driverIdentity;
    try {
      driverIdentity = await authService.getUser(driverUid);
    } catch (error) {
      if (error?.code === "auth/user-not-found") throw fail("Repartidor no encontrado", 404, "DRIVER_NOT_FOUND");
      throw error;
    }
    if (clean(driverIdentity.customClaims?.role, 40).toLowerCase() !== DRIVER) {
      throw fail("El usuario no tiene autorización de repartidor en Firebase Auth", 422, "INVALID_DRIVER");
    }
    return database.runTransaction(async (tx) => {
      const [orderSnapshot, driverSnapshot] = await Promise.all([tx.get(orderRef), tx.get(driverRef)]);
      if (!orderSnapshot.exists) throw fail("Pedido no encontrado", 404, "ORDER_NOT_FOUND");
      const order = orderSnapshot.data() || {};
      canEdit(actor, order);
      if (Number(order.revision) !== expected) throw fail("El pedido fue modificado por otro usuario", 409, "REVISION_CONFLICT");
      const driver = driverSnapshot.exists ? driverSnapshot.data() || {} : null;
      if (!driver || clean(driver.role, 40).toLowerCase() !== DRIVER || driver.active === false) {
        throw fail("El usuario seleccionado no es un repartidor activo", 422, "INVALID_DRIVER");
      }
      const controlRef = dayDocument(database, order.deliveryDateKey);
      const controlSnapshot = await tx.get(controlRef);
      const control = controlSnapshot.exists ? controlSnapshot.data() || {} : {};
      dayOpen(control);
      const nextRevision = expected + 1;
      const delivery = { uid: driverUid, email: clean(driver.email, 200) || null,
        name: clean(driver.name || driver.alias || driver.email, 200) || null };
      const patch = { revision: nextRevision, delivery, fulfillmentStatus: "assigned",
        updatedAt: fieldValue.serverTimestamp(), updatedBy: actor.uid };
      tx.update(orderRef, patch);
      tx.set(controlRef, dayMutation(control, fieldValue, actor));
      tx.create(eventDocument(orderRef, nextRevision), audit("assigned", actor, nextRevision, fieldValue, {
        previousDriverUid: order.delivery?.uid || null, driverUid,
      }));
      return { order: publicOrder(id, { ...order, ...patch }) };
    });
  }

  async function orderMarkDeliveryStatus(actor, payload, nextStatus) {
    const role = requireUser(actor);
    if (![ADMIN, DRIVER].includes(role)) throw fail("Solo el repartidor asignado o un administrador puede registrar la entrega", 403, "FORBIDDEN");
    if (!["delivered", "not_delivered"].includes(nextStatus)) throw fail("Estado de entrega inválido", 400, "INVALID_DELIVERY_STATUS");
    const id = docId(payload.orderId ?? payload.id, "ID de pedido");
    const expected = expectedRevision(payload.expectedRevision);
    const orderRef = database.collection("orders").doc(id);
    return database.runTransaction(async (tx) => {
      const orderSnapshot = await tx.get(orderRef);
      if (!orderSnapshot.exists) throw fail("Pedido no encontrado", 404, "ORDER_NOT_FOUND");
      const order = orderSnapshot.data() || {};
      if (role === DRIVER && order.delivery?.uid !== actor.uid) throw fail("El pedido no está asignado a este repartidor", 403, "FORBIDDEN");
      if (order.locked === true || order.cashStatus === "closed") throw fail("El pedido está cerrado", 409, "ORDER_LOCKED");
      const controlRef = dayDocument(database, order.deliveryDateKey);
      const controlSnapshot = await tx.get(controlRef);
      const control = controlSnapshot.exists ? controlSnapshot.data() || {} : {};
      dayOpen(control);
      const currentRevision = Number(order.revision) || 0;
      const currentStatus = clean(order.fulfillmentStatus, 40);
      if (currentStatus === nextStatus) {
        if (![currentRevision, currentRevision - 1].includes(expected)) {
          throw fail("El pedido fue modificado por otro usuario", 409, "REVISION_CONFLICT");
        }
        return { order: publicOrder(id, order), duplicate: true };
      }
      if (currentRevision !== expected) throw fail("El pedido fue modificado por otro usuario", 409, "REVISION_CONFLICT");
      const directTransition = currentStatus === "assigned";
      const adminCorrection = role === ADMIN && ["delivered", "not_delivered"].includes(currentStatus);
      if (!directTransition && !adminCorrection) {
        throw fail(`Transición de ${currentStatus || "sin_estado"} a ${nextStatus} no permitida`, 409, "INVALID_DELIVERY_TRANSITION");
      }
      const nextRevision = currentRevision + 1;
      const patch = {
        revision: nextRevision,
        fulfillmentStatus: nextStatus,
        deliveryResultAt: fieldValue.serverTimestamp(),
        deliveryResultBy: { uid: actor.uid, email: actor.email, role },
        updatedAt: fieldValue.serverTimestamp(),
        updatedBy: actor.uid,
      };
      tx.update(orderRef, patch);
      tx.set(controlRef, dayMutation(control, fieldValue, actor));
      tx.create(eventDocument(orderRef, nextRevision), audit("delivery_status_changed", actor, nextRevision, fieldValue, {
        previousStatus: currentStatus,
        newStatus: nextStatus,
        adminCorrection,
      }));
      return { order: publicOrder(id, { ...order, ...patch }), duplicate: false };
    });
  }

  const orderMarkDelivered = (actor, payload) => orderMarkDeliveryStatus(actor, payload, "delivered");
  const orderMarkNotDelivered = (actor, payload) => orderMarkDeliveryStatus(actor, payload, "not_delivered");

  async function driverUpsert(actor, payload) {
    requireAdmin(actor);
    if (payload.active === false) throw fail("La desactivación segura de repartidores requiere revocar la sesión y no está habilitada en esta etapa", 409, "DRIVER_DEACTIVATION_NOT_SUPPORTED");
    if (!authService?.getUser || !authService?.setCustomUserClaims) throw fail("Administración de identidades no disponible", 503, "AUTH_SERVICE_UNAVAILABLE");
    const uid = docId(payload.uid ?? payload.driverUid, "UID de repartidor");
    if (uid === actor.uid) throw fail("Un administrador no puede cambiar su propio rol", 409, "PROTECTED_ADMIN");
    const expectedProfileRevision = Number(payload.expectedProfileRevision);
    if (!Number.isSafeInteger(expectedProfileRevision) || expectedProfileRevision < 0) throw fail("expectedProfileRevision inválida");
    let identity;
    try {
      identity = await authService.getUser(uid);
    } catch (error) {
      if (error?.code === "auth/user-not-found") throw fail("El usuario no existe en Firebase Authentication", 404, "USER_NOT_FOUND");
      throw error;
    }
    const email = clean(identity.email, 200).toLowerCase();
    const claims = identity.customClaims || {};
    if (claims.admin === true || claims.isAdmin === true || claims.supervisor === true || ["admin", "supervisor"].includes(clean(claims.role, 40).toLowerCase()) || isProtectedAdminEmail(email)) {
      throw fail("No se puede modificar el rol de una identidad administrativa", 409, "PROTECTED_ADMIN");
    }
    const profileRef = database.collection("users").doc(uid);
    const currentProfileSnapshot = await profileRef.get();
    const currentProfile = currentProfileSnapshot.exists ? currentProfileSnapshot.data() || {} : {};
    const currentProfileRole = clean(currentProfile.role, 40).toLowerCase();
    if (["admin", "supervisor"].includes(currentProfileRole)) throw fail("No se puede modificar un perfil administrativo", 409, "PROTECTED_ADMIN");
    const validatedProfileRevision = Math.max(0, Number(currentProfile.profileRevision) || 0);
    if (validatedProfileRevision !== expectedProfileRevision) throw fail("El perfil fue modificado por otro usuario", 409, "REVISION_CONFLICT");
    await authService.setCustomUserClaims(uid, { ...claims, role: DRIVER });
    return database.runTransaction(async (tx) => {
      const snapshot = await tx.get(profileRef);
      const profile = snapshot.exists ? snapshot.data() || {} : {};
      const currentRole = clean(profile.role, 40).toLowerCase();
      if (["admin", "supervisor"].includes(currentRole)) throw fail("No se puede modificar un perfil administrativo", 409, "PROTECTED_ADMIN");
      const currentRevision = Math.max(0, Number(profile.profileRevision) || 0);
      if (currentRevision !== expectedProfileRevision) throw fail("El perfil fue modificado por otro usuario", 409, "REVISION_CONFLICT");
      const nextRevision = currentRevision + 1;
      const active = true;
      const patch = {
        role: DRIVER,
        active,
        email,
        name: clean(payload.name || identity.displayName || profile.name || profile.alias || email, 200),
        profileRevision: nextRevision,
        updatedAt: fieldValue.serverTimestamp(),
        updatedBy: actor.uid,
        ...(snapshot.exists ? {} : { createdAt: fieldValue.serverTimestamp(), createdBy: actor.uid }),
      };
      tx.set(profileRef, patch, { merge: true });
      tx.create(profileRef.collection("roleEvents").doc(`revision_${nextRevision}`), audit("driver_profile_updated", actor, nextRevision, fieldValue, {
        previousRole: currentRole || null,
        newRole: DRIVER,
        active,
      }));
      return { driver: { uid, name: patch.name, email, role: DRIVER, active, profileRevision: nextRevision } };
    });
  }

  async function driversList(actor) {
    requireAdmin(actor);
    if (!authService?.getUsers && !authService?.getUser) throw fail("Administración de identidades no disponible", 503, "AUTH_SERVICE_UNAVAILABLE");
    const snapshot = await database.collection("users").where("role", "==", DRIVER).limit(100).get();
    const profiles = snapshot.docs.map((doc) => ({ uid: doc.id, ...(doc.data() || {}) }));
    const identities = authService.getUsers
      ? (await authService.getUsers(profiles.map((profile) => ({ uid: profile.uid })))).users
      : (await Promise.all(profiles.map((profile) => authService.getUser(profile.uid).catch(() => null)))).filter(Boolean);
    const authorizedUids = new Set(identities
      .filter((identity) => clean(identity.customClaims?.role, 40).toLowerCase() === DRIVER)
      .map((identity) => identity.uid));
    const drivers = profiles
      .filter((driver) => authorizedUids.has(driver.uid))
      .map((driver) => ({ uid: driver.uid, name: clean(driver.name || driver.alias || driver.email, 200), email: clean(driver.email, 200) || null,
        active: driver.active !== false, profileRevision: Math.max(0, Number(driver.profileRevision) || 0) }))
      .sort((a, b) => a.name.localeCompare(b.name, "es"));
    return { drivers };
  }

  async function readDayState(reader, deliveryDateKey) {
    const controlRef = dayDocument(database, deliveryDateKey);
    const ordersQuery = database.collection("orders").where("deliveryDateKey", "==", deliveryDateKey);
    const [daySnapshot, ordersSnapshot] = await Promise.all([reader.get(controlRef), reader.get(ordersQuery)]);
    const day = daySnapshot.exists ? daySnapshot.data() || {} : { status: "open", revision: 0, orderCount: 0 };
    const orders = ordersSnapshot.docs.map((snapshot) => ({ id: snapshot.id, ref: snapshot.ref, data: snapshot.data() || {} }));
    if (Math.max(0, Number(day.orderCount) || 0) !== orders.length) {
      throw fail("No se pudo verificar el conjunto completo de pedidos del día", 409, "DAY_ORDER_SET_MISMATCH");
    }
    return { controlRef, day, orders };
  }

  async function inventoryForPlan(reader, plan) {
    const entries = [...plan.productQuantities.entries()].sort(([a], [b]) => a.localeCompare(b));
    const refs = entries.map(([productId]) => database.collection("inventoryProducts").doc(productId));
    const snapshots = await Promise.all(refs.map((ref) => reader.get(ref)));
    return snapshots.map((snapshot, index) => {
      const [productId, quantity] = entries[index];
      if (!snapshot.exists) return { productId, quantity, exists: false, active: false, currentStock: null,
        resultingStock: null, sufficient: false, warning: "PRODUCT_NOT_FOUND", ref: refs[index] };
      const product = snapshot.data() || {};
      const currentStock = Number(product.stock);
      const validStock = Number.isSafeInteger(currentStock) && currentStock >= 0;
      return {
        productId,
        quantity,
        exists: true,
        active: product.active !== false,
        name: clean(product.name, 160),
        sku: clean(product.sku, 80) || null,
        currentStock: validStock ? currentStock : null,
        resultingStock: validStock ? currentStock - quantity : null,
        sufficient: validStock && currentStock >= quantity,
        warning: !validStock ? "INVALID_STOCK" : product.active === false ? "PRODUCT_INACTIVE" : currentStock < quantity ? "INSUFFICIENT_STOCK" : null,
        ref: refs[index],
      };
    });
  }

  function closureSummary(deliveryDateKey, day, orders, plan, inventory) {
    return {
      deliveryDateKey,
      status: day.status || "open",
      dayRevision: Math.max(0, Number(day.revision) || 0),
      orderSetHash: plan.orderSetHash,
      orderCount: orders.length,
      deliveredCount: plan.delivered.length,
      notDeliveredCount: plan.notDelivered.length,
      unresolvedCount: plan.unresolved.length,
      deliveredProductSubtotalCents: plan.deliveredProductSubtotalCents,
      deliveredSurchargeCents: plan.deliveredSurchargeCents,
      deliveredTotalCents: plan.deliveredTotalCents,
      deliveredByPaymentMethodCents: plan.deliveredByPaymentMethodCents,
      paymentBreakdownAvailable: true,
      currency: "ARS",
      productDeductions: inventory.map(({ ref: _ref, ...product }) => product),
      warnings: inventory.filter((product) => product.warning).map((product) => ({ productId: product.productId, code: product.warning })),
      orderIdsToLock: orders.map((order) => order.id).sort(),
      unresolvedOrderIds: plan.unresolved.map((order) => order.id).sort(),
    };
  }

  async function cashClosePreview(actor, payload) {
    requireAdmin(actor);
    const deliveryDateKey = operationalDate(payload.deliveryDateKey);
    return database.runTransaction(async (tx) => {
      const { day, orders } = await readDayState(tx, deliveryDateKey);
      const plan = closePlan(orders);
      const inventory = await inventoryForPlan(tx, plan);
      const summary = closureSummary(deliveryDateKey, day, orders, plan, inventory);
      const estimate = transactionEstimate({ orders, delivered: plan.delivered, products: inventory, closure: summary });
      return { preview: { ...summary, operationalLimit: { ...estimate, maxTransactionBytes, maxTransactionReadBytes, maxClosureDocumentBytes,
        compatible: estimate.estimatedRequestBytes <= maxTransactionBytes && estimate.estimatedReadBytes <= maxTransactionReadBytes
          && estimate.closureDocumentBytes <= maxClosureDocumentBytes } } };
    });
  }

  async function cashCloseDay(actor, payload) {
    requireAdmin(actor);
    const deliveryDateKey = operationalDate(payload.deliveryDateKey);
    const requestId = idempotencyKey(payload.requestId);
    const expectedDayRevision = nonNegativeRevision(payload.expectedDayRevision);
    const expectedOrderSetHash = clean(payload.expectedOrderSetHash, 64);
    if (!/^[a-f0-9]{64}$/.test(expectedOrderSetHash)) throw fail("expectedOrderSetHash inválida");
    const closureRef = database.collection("cashClosures").doc(deliveryDateKey);
    return database.runTransaction(async (tx) => {
      const closureSnapshot = await tx.get(closureRef);
      if (closureSnapshot.exists) {
        const existing = closureSnapshot.data() || {};
        if (existing.requestId === requestId) return { closure: publicClosure(closureRef.id, existing), duplicate: true };
        throw fail("La caja del día ya fue cerrada", 409, "DAY_ALREADY_CLOSED");
      }
      const { controlRef, day, orders } = await readDayState(tx, deliveryDateKey);
      if ((day.status || "open") === "closed") throw fail("La caja del día ya fue cerrada", 409, "DAY_ALREADY_CLOSED");
      if (Math.max(0, Number(day.revision) || 0) !== expectedDayRevision) throw fail("La revisión del día cambió", 409, "REVISION_CONFLICT");
      if (orders.length === 0) throw fail("No hay pedidos para cerrar", 409, "EMPTY_DAY");
      const plan = closePlan(orders);
      if (plan.orderSetHash !== expectedOrderSetHash) throw fail("El conjunto de pedidos cambió después de la vista previa", 409, "ORDER_SET_CONFLICT");
      if (plan.unresolved.length > 0) throw fail("Todos los pedidos deben estar entregados o no entregados antes del cierre", 409, "UNRESOLVED_ORDERS");
      const inventory = await inventoryForPlan(tx, plan);
      const blockingInventory = inventory.filter((product) => !product.exists || !product.sufficient || product.currentStock === null);
      if (blockingInventory.length > 0) throw fail("No hay stock válido suficiente para completar el cierre", 409, "INVENTORY_CONFLICT");

      const saleRefs = plan.delivered.map((order) => database.collection("orderSales").doc(order.id));
      const movementRefs = inventory.map((product) => product.ref.collection("movements").doc(`${deliveryDateKey}_${product.productId}`));
      const [saleSnapshots, movementSnapshots] = await Promise.all([
        Promise.all(saleRefs.map((ref) => tx.get(ref))),
        Promise.all(movementRefs.map((ref) => tx.get(ref))),
      ]);
      if (saleSnapshots.some((snapshot) => snapshot.exists)) throw fail("Ya existe una venta para uno de los pedidos", 409, "SALE_ALREADY_EXISTS");
      if (movementSnapshots.some((snapshot) => snapshot.exists)) throw fail("Ya existe un movimiento para este cierre", 409, "MOVEMENT_ALREADY_EXISTS");

      const summary = closureSummary(deliveryDateKey, day, orders, plan, inventory);
      const closure = {
        schemaVersion: 1,
        ...summary,
        status: "closed",
        requestId,
        dayRevisionBefore: expectedDayRevision,
        dayRevisionAfter: expectedDayRevision + 1,
        source: "orders_module",
        closedAt: fieldValue.serverTimestamp(),
        closedBy: { uid: actor.uid, email: actor.email, name: clean(actor.name || actor.email, 200) },
        createdAt: fieldValue.serverTimestamp(),
      };
      const estimate = transactionEstimate({ orders, delivered: plan.delivered, products: inventory, closure });
      if (estimate.estimatedRequestBytes > maxTransactionBytes) {
        throw fail("El cierre excede el tamaño seguro de una única transacción", 409, "TRANSACTION_LIMIT_EXCEEDED");
      }
      if (estimate.estimatedReadBytes > maxTransactionReadBytes) {
        throw fail("El cierre excede el volumen seguro de lectura para una única transacción", 409, "TRANSACTION_LIMIT_EXCEEDED");
      }
      if (estimate.closureDocumentBytes > maxClosureDocumentBytes) {
        throw fail("El resumen del cierre excede el tamaño seguro de un documento", 409, "TRANSACTION_LIMIT_EXCEEDED");
      }

      tx.create(closureRef, { ...closure, operationalLimit: { ...estimate, maxTransactionBytes, maxTransactionReadBytes, maxClosureDocumentBytes } });
      inventory.forEach((product, index) => {
        tx.update(product.ref, { stock: product.resultingStock, updatedAt: fieldValue.serverTimestamp(), updatedBy: actor.uid });
        tx.create(movementRefs[index], {
          type: "cash_close_delivery",
          closureId: deliveryDateKey,
          deliveryDateKey,
          before: product.currentStock,
          after: product.resultingStock,
          difference: -product.quantity,
          reason: `Cierre de caja ${deliveryDateKey}`,
          actorUid: actor.uid,
          actorEmail: actor.email,
          createdAt: fieldValue.serverTimestamp(),
        });
      });
      plan.delivered.forEach((order, index) => {
        tx.create(saleRefs[index], {
          schemaVersion: 1,
          orderId: order.id,
          closureId: deliveryDateKey,
          deliveryDateKey,
          seller: order.data.seller || null,
          delivery: order.data.delivery || null,
          items: (order.data.items || []).map((item) => ({
            productId: item.productId,
            skuSnapshot: item.skuSnapshot || null,
            nameSnapshot: item.nameSnapshot || null,
            quantity: item.quantity,
            unitPriceCents: item.unitPriceCents,
            lineTotalCents: item.lineTotalCents,
          })),
          productSubtotalCents: existingPayment(order.data).productSubtotalCents,
          surchargeCents: existingPayment(order.data).surchargeCents,
          paymentMethod: existingPayment(order.data).paymentMethod,
          amountCents: order.data.totalAmountCents,
          currency: order.data.currency || "ARS",
          source: "orders_module",
          closedAt: fieldValue.serverTimestamp(),
        });
      });
      orders.forEach((order) => {
        const nextRevision = (Number(order.data.revision) || 0) + 1;
        tx.update(order.ref, {
          revision: nextRevision,
          cashStatus: "closed",
          locked: true,
          closureId: deliveryDateKey,
          lockedAt: fieldValue.serverTimestamp(),
          updatedAt: fieldValue.serverTimestamp(),
          updatedBy: actor.uid,
        });
        tx.create(eventDocument(order.ref, nextRevision), audit("cash_closed", actor, nextRevision, fieldValue, {
          closureId: deliveryDateKey,
          fulfillmentStatus: order.data.fulfillmentStatus,
          stockDeducted: order.data.fulfillmentStatus === "delivered",
        }));
      });
      tx.update(controlRef, {
        status: "closed",
        revision: expectedDayRevision + 1,
        closureId: deliveryDateKey,
        deliveredCount: plan.delivered.length,
        notDeliveredCount: plan.notDelivered.length,
        deliveredProductSubtotalCents: plan.deliveredProductSubtotalCents,
        deliveredSurchargeCents: plan.deliveredSurchargeCents,
        deliveredTotalCents: plan.deliveredTotalCents,
        closedAt: fieldValue.serverTimestamp(),
        closedBy: actor.uid,
        updatedAt: fieldValue.serverTimestamp(),
        updatedBy: actor.uid,
      });
      return { closure: publicClosure(deliveryDateKey, closure), duplicate: false };
    });
  }

  async function cashCloseGet(actor, payload) {
    requireAdmin(actor);
    const deliveryDateKey = operationalDate(payload.deliveryDateKey);
    const snapshot = await database.collection("cashClosures").doc(deliveryDateKey).get();
    if (!snapshot.exists) throw fail("Cierre no encontrado", 404, "CLOSURE_NOT_FOUND");
    return { closure: publicClosure(snapshot.id, snapshot.data() || {}) };
  }

  async function cashCloseList(actor) {
    requireAdmin(actor);
    const snapshot = await database.collection("cashClosures").orderBy("deliveryDateKey", "desc").limit(100).get();
    const closures = snapshot.docs.map((doc) => publicClosure(doc.id, doc.data() || {}))
      .sort((a, b) => b.deliveryDateKey.localeCompare(a.deliveryDateKey));
    return { closures };
  }

  async function handleAction(actor, action, payload = {}) {
    if (action === "payment_settings_get") return paymentSettingsGet(actor, payload);
    if (action === "payment_settings_update") return paymentSettingsUpdate(actor, payload);
    if (action === "catalog_list") return catalogList(actor, payload);
    if (action === "order_create") return orderCreate(actor, payload);
    if (action === "order_get") return orderGet(actor, payload);
    if (action === "order_list") return orderList(actor, payload);
    if (action === "order_update") return orderUpdate(actor, payload);
    if (action === "order_assign_driver") return orderAssignDriver(actor, payload);
    if (action === "order_mark_delivered") return orderMarkDelivered(actor, payload);
    if (action === "order_mark_not_delivered") return orderMarkNotDelivered(actor, payload);
    if (action === "drivers_list") return driversList(actor, payload);
    if (action === "driver_upsert") return driverUpsert(actor, payload);
    if (action === "cash_close_preview") return cashClosePreview(actor, payload);
    if (action === "cash_close_day") return cashCloseDay(actor, payload);
    if (action === "cash_close_get") return cashCloseGet(actor, payload);
    if (action === "cash_close_list") return cashCloseList(actor, payload);
    throw fail("Acción de pedidos inválida", 400, "INVALID_ACTION");
  }

  return { paymentSettingsGet, paymentSettingsUpdate, catalogList, orderCreate, orderGet, orderList, orderUpdate, orderAssignDriver,
    orderMarkDelivered, orderMarkNotDelivered, driversList, driverUpsert,
    cashClosePreview, cashCloseDay, cashCloseGet, cashCloseList, handleAction };
}

export const orderManagementInternals = { TIME_ZONE, DEFAULT_MAX_TRANSACTION_BYTES, DEFAULT_MAX_TRANSACTION_READ_BYTES, DEFAULT_MAX_CLOSURE_DOCUMENT_BYTES,
  DEFAULT_PAYMENT_METHODS, argentinaToday, normalizePhone, moneyToCents, roleOf, paymentSettings, calculateSurchargeCents,
  paymentTotals, emptyPaymentBreakdown, closePlan, transactionEstimate };
