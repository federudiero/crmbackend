import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createOrderManagementService } from "../lib/orderManagement.js";

const copy = (value) => value === undefined ? undefined : structuredClone(value);
const field = (value, path) => path.split(".").reduce((current, key) => current?.[key], value);

class Snapshot {
  constructor(ref, value) { this.ref = ref; this.id = ref.id; this.exists = value !== undefined; this.value = value; }
  data() { return copy(this.value); }
  get(path) { return copy(field(this.value, path)); }
}
class Document {
  constructor(database, path) { this.database = database; this.path = path; this.id = path.split("/").at(-1); }
  get() { return Promise.resolve(new Snapshot(this, this.database.docs.get(this.path))); }
  collection(name) { return new Collection(this.database, `${this.path}/${name}`); }
}
class Query {
  constructor(database, path, filters = [], maximum = Infinity, ordering = null) { this.database = database; this.path = path; this.filters = filters; this.maximum = maximum; this.ordering = ordering; }
  where(path, operator, value) {
    if (operator !== "==") throw new Error("FakeFirestore solo implementa ==");
    return new Query(this.database, this.path, [...this.filters, { path, value }], this.maximum, this.ordering);
  }
  orderBy(path, direction = "asc") { return new Query(this.database, this.path, this.filters, this.maximum, { path, direction }); }
  limit(maximum) { return new Query(this.database, this.path, this.filters, maximum, this.ordering); }
  async get() {
    const prefix = `${this.path}/`;
    const entries = [...this.database.docs.entries()]
      .filter(([path]) => path.startsWith(prefix) && !path.slice(prefix.length).includes("/"))
      .filter(([, value]) => this.filters.every((filter) => field(value, filter.path) === filter.value))
      .sort((left, right) => {
        if (!this.ordering) return 0;
        const compared = String(field(left[1], this.ordering.path) || "").localeCompare(String(field(right[1], this.ordering.path) || ""));
        return this.ordering.direction === "desc" ? -compared : compared;
      })
      .slice(0, this.maximum)
    const docs = entries.map(([path, value]) => new Snapshot(new Document(this.database, path), value));
    return { docs, size: docs.length, empty: docs.length === 0 };
  }
}
class Collection extends Query {
  doc(id = `generated_${++this.database.sequence}`) { return new Document(this.database, `${this.path}/${id}`); }
}
class Transaction {
  constructor(database) { this.database = database; this.writes = []; }
  get(ref) { return ref.get(); }
  create(ref, data) { this.writes.push({ type: "create", ref, data: copy(data) }); }
  set(ref, data, options) { this.writes.push({ type: "set", ref, data: copy(data), merge: options?.merge === true }); }
  update(ref, data) { this.writes.push({ type: "update", ref, data: copy(data) }); }
  commit() {
    if (this.database.failNextCommit) {
      this.database.failNextCommit = false;
      throw new Error("simulated commit failure");
    }
    const nextDocs = new Map([...this.database.docs.entries()].map(([path, value]) => [path, copy(value)]));
    for (const write of this.writes) {
      const before = nextDocs.get(write.ref.path);
      if (write.type === "create" && before !== undefined) throw new Error("already exists");
      if (write.type === "update" && before === undefined) throw new Error("not found");
      const next = write.type === "create" || (write.type === "set" && !write.merge)
        ? write.data
        : { ...(before || {}), ...write.data };
      nextDocs.set(write.ref.path, next);
    }
    this.database.docs = nextDocs;
  }
}
class FakeFirestore {
  constructor() { this.docs = new Map(); this.sequence = 0; this.failNextCommit = false; }
  collection(name) { return new Collection(this, name); }
  async runTransaction(callback) {
    const transaction = new Transaction(this);
    const result = await callback(transaction);
    transaction.commit();
    return result;
  }
}

const fieldValue = { serverTimestamp: () => "NOW" };
const admin = { uid: "admin-1", email: "admin@example.com", name: "Admin", role: "admin", isAdmin: true };
const seller = { uid: "seller-1", email: "seller@example.com", name: "Vendedor", role: "seller", isAdmin: false };
const sellerB = { uid: "seller-2", email: "seller2@example.com", role: "seller", isAdmin: false };
const driver = { uid: "driver-1", email: "driver@example.com", role: "repartidor", isAdmin: false };
const driverB = { uid: "driver-2", email: "driver2@example.com", role: "repartidor", isAdmin: false };
const basePayload = {
  requestId: "request-123456789",
  deliveryDateKey: "2026-12-02",
  customer: { name: "Cliente", phone: "+5493534123456", address: "Calle 123", notes: "Portón negro" },
  items: [{ productId: "paint", quantity: 2 }, { productId: "brush", quantity: 3 }],
};

function setup(options = {}) {
  const database = new FakeFirestore();
  database.docs.set("inventoryProducts/paint", { name: "Pintura", sku: "P-20", unit: "balde", price: 12500.5, stock: 20, active: true });
  database.docs.set("inventoryProducts/brush", { name: "Pincel", sku: "PI-1", unit: "unidad", price: 1500, stock: 40, active: true });
  database.docs.set("inventoryProducts/inactive", { name: "Inactivo", price: 100, stock: 10, active: false });
  database.docs.set("inventoryProducts/bad-price", { name: "Precio malo", price: -10, stock: 10, active: true });
  database.docs.set("users/driver-1", { name: "Repartidor Uno", email: "driver@example.com", role: "repartidor", active: true });
  database.docs.set("users/driver-2", { name: "Repartidor Dos", email: "driver2@example.com", role: "repartidor", active: true });
  database.docs.set("users/seller-1", { name: "Vendedor", email: "seller@example.com", role: "seller", active: true });
  const identities = new Map([
    ["driver-1", { uid: "driver-1", email: "driver@example.com", displayName: "Repartidor Uno", customClaims: { role: "repartidor" } }],
    ["driver-2", { uid: "driver-2", email: "driver2@example.com", displayName: "Repartidor Dos", customClaims: { role: "repartidor" } }],
    ["seller-1", { uid: "seller-1", email: "seller@example.com", displayName: "Vendedor", customClaims: {} }],
    ["seller-2", { uid: "seller-2", email: "seller2@example.com", displayName: "Vendedor Dos", customClaims: {} }],
    ["protected-admin", { uid: "protected-admin", email: "protected@example.com", displayName: "Admin", customClaims: { admin: true } }],
  ]);
  const authService = { async getUser(uid) {
    if (!identities.has(uid)) throw Object.assign(new Error("not found"), { code: "auth/user-not-found" });
    return copy(identities.get(uid));
  }, async getUsers(identifiers) {
    return { users: identifiers.map(({ uid }) => identities.get(uid)).filter(Boolean).map(copy), notFound: [] };
  }, async setCustomUserClaims(uid, claims) {
    const identity = identities.get(uid);
    if (!identity) throw Object.assign(new Error("not found"), { code: "auth/user-not-found" });
    identities.set(uid, { ...identity, customClaims: copy(claims) });
  } };
  const service = createOrderManagementService({ database, fieldValue, authService,
    isProtectedAdminEmail: (email) => email === "admin@example.com",
    ...(options.maxTransactionBytes ? { maxTransactionBytes: options.maxTransactionBytes } : {}),
    now: () => new Date("2026-12-02T15:00:00Z") });
  return { database, service, identities };
}

async function create(service, actor = seller, payload = basePayload) {
  return service.orderCreate(actor, payload);
}

test("rechaza usuarios no autenticados y al repartidor en operaciones de escritura", async () => {
  const { service } = setup();
  await assert.rejects(service.orderList({}, {}), (error) => error.statusCode === 403);
  await assert.rejects(create(service, driver), (error) => error.statusCode === 403);
  await assert.rejects(service.orderUpdate(driver, { orderId: "x", expectedRevision: 1 }), (error) => error.statusCode === 403);
});

test("crea un pedido, toma snapshots y calcula los importes en centavos", async () => {
  const { database, service } = setup();
  const stockBefore = [database.docs.get("inventoryProducts/paint").stock, database.docs.get("inventoryProducts/brush").stock];
  const result = await create(service);
  assert.equal(result.duplicate, false);
  assert.equal(result.order.totalAmountCents, 2_950_100);
  assert.deepEqual(result.order.items.map((item) => item.unitPriceCents), [1_250_050, 150_000]);
  assert.equal(result.order.seller.uid, seller.uid);
  assert.equal(result.order.fulfillmentStatus, "pending_assignment");
  assert.deepEqual([database.docs.get("inventoryProducts/paint").stock, database.docs.get("inventoryProducts/brush").stock], stockBefore);
  assert.equal(database.docs.get("orderDays/2026-12-02").orderCount, 1);
  assert.ok(database.docs.has(`orders/${result.order.id}/events/created`));
});

test("la creación es idempotente y rechaza reutilizar requestId con otros datos", async () => {
  const { database, service } = setup();
  const first = await create(service);
  const second = await create(service);
  assert.equal(second.duplicate, true);
  assert.equal(second.order.id, first.order.id);
  assert.equal(database.docs.get("orderDays/2026-12-02").orderCount, 1);
  await assert.rejects(create(service, seller, { ...basePayload, customer: { ...basePayload.customer, address: "Otra" } }),
    (error) => error.code === "IDEMPOTENCY_CONFLICT");
});

test("rechaza productos inexistentes, inactivos, precios y cantidades inválidas", async () => {
  const { service } = setup();
  await assert.rejects(create(service, seller, { ...basePayload, items: [{ productId: "missing", quantity: 1 }] }), (e) => e.code === "PRODUCT_NOT_FOUND");
  await assert.rejects(create(service, seller, { ...basePayload, requestId: "request-inactive-1", items: [{ productId: "inactive", quantity: 1 }] }), (e) => e.code === "PRODUCT_INACTIVE");
  await assert.rejects(create(service, seller, { ...basePayload, requestId: "request-bad-price1", items: [{ productId: "bad-price", quantity: 1 }] }), (e) => e.code === "INVALID_PRODUCT_PRICE");
  await assert.rejects(create(service, seller, { ...basePayload, requestId: "request-quantity-1", items: [{ productId: "paint", quantity: 1.5 }] }), /cantidad/i);
});

test("el vendedor solo consulta y modifica pedidos propios", async () => {
  const { service } = setup();
  const created = await create(service);
  await assert.rejects(service.orderGet(sellerB, { orderId: created.order.id }), (error) => error.statusCode === 403);
  await assert.rejects(service.orderUpdate(sellerB, { orderId: created.order.id, expectedRevision: 1, customer: basePayload.customer }),
    (error) => error.statusCode === 403);
  assert.equal((await service.orderList(sellerB, { deliveryDateKey: "2026-12-02" })).orders.length, 0);
  assert.equal((await service.orderList(seller, { deliveryDateKey: "2026-12-02" })).orders.length, 1);
});

test("controla revisión concurrente, recalcula precios y no altera stock al editar", async () => {
  const { database, service } = setup();
  const created = await create(service);
  const stock = database.docs.get("inventoryProducts/paint").stock;
  const updated = await service.orderUpdate(seller, {
    orderId: created.order.id, expectedRevision: 1,
    customer: { ...basePayload.customer, address: "Calle 456" },
    items: [{ productId: "paint", quantity: 1 }],
  });
  assert.equal(updated.order.revision, 2);
  assert.equal(updated.order.totalAmountCents, 1_250_050);
  assert.equal(database.docs.get("inventoryProducts/paint").stock, stock);
  await assert.rejects(service.orderUpdate(seller, { orderId: created.order.id, expectedRevision: 1 }), (error) => error.code === "REVISION_CONFLICT");
});

test("rechaza crear, mover o modificar pedidos en días cerrados", async () => {
  const { database, service } = setup();
  database.docs.set("orderDays/2026-12-03", { status: "closed", revision: 2, orderCount: 1 });
  await assert.rejects(create(service, seller, { ...basePayload, requestId: "request-closed-day", deliveryDateKey: "2026-12-03" }), (e) => e.code === "DAY_CLOSED");
  const created = await create(service);
  await assert.rejects(service.orderUpdate(seller, { orderId: created.order.id, expectedRevision: 1, deliveryDateKey: "2026-12-03" }), (e) => e.code === "DAY_CLOSED");
  database.docs.set("orderDays/2026-12-02", { status: "closed", revision: 5, orderCount: 1 });
  await assert.rejects(service.orderUpdate(seller, { orderId: created.order.id, expectedRevision: 1 }), (e) => e.code === "DAY_CLOSED");
});

test("solo el administrador asigna un repartidor activo y la asignación no cambia stock", async () => {
  const { database, service } = setup();
  const created = await create(service);
  const stockBefore = database.docs.get("inventoryProducts/paint").stock;
  await assert.rejects(service.orderAssignDriver(seller, { orderId: created.order.id, driverUid: "driver-1", expectedRevision: 1 }), (e) => e.statusCode === 403);
  database.docs.set("users/seller-1", { ...database.docs.get("users/seller-1"), role: "repartidor" });
  await assert.rejects(service.orderAssignDriver(admin, { orderId: created.order.id, driverUid: "seller-1", expectedRevision: 1 }), (e) => e.code === "INVALID_DRIVER");
  const assigned = await service.orderAssignDriver(admin, { orderId: created.order.id, driverUid: "driver-1", expectedRevision: 1 });
  assert.equal(assigned.order.delivery.uid, "driver-1");
  assert.equal(assigned.order.fulfillmentStatus, "assigned");
  assert.equal(database.docs.get("inventoryProducts/paint").stock, stockBefore);
  assert.deepEqual(new Set((await service.driversList(admin)).drivers.map((item) => item.uid)), new Set(["driver-1", "driver-2"]));
  await assert.rejects(service.driversList(seller), (e) => e.statusCode === 403);
});

test("el repartidor solo puede consultar pedidos que le fueron asignados", async () => {
  const { service } = setup();
  const created = await create(service);
  await assert.rejects(service.orderGet(driver, { orderId: created.order.id }), (e) => e.statusCode === 403);
  await service.orderAssignDriver(admin, { orderId: created.order.id, driverUid: "driver-1", expectedRevision: 1 });
  assert.equal((await service.orderGet(driver, { orderId: created.order.id })).order.id, created.order.id);
  assert.equal((await service.orderList(driver, { deliveryDateKey: "2026-12-02" })).orders.length, 1);
});

test("el catálogo es backend-only y no expone stock", async () => {
  const { database, service } = setup();
  database.docs.set("inventoryProducts/bad-price", { ...database.docs.get("inventoryProducts/bad-price"), active: false });
  const products = (await service.catalogList(seller)).products;
  assert.equal(products.length, 2);
  assert.equal("stock" in products[0], false);
  await assert.rejects(service.catalogList(driver), (e) => e.statusCode === 403);
});

test("expone los cuatro medios iniciales y sólo el administrador modifica recargos con auditoría e idempotencia", async () => {
  const { database, service } = setup();
  const initial = await service.paymentSettingsGet(seller);
  assert.deepEqual(Object.keys(initial.settings.methods), ["cash", "bank_transfer", "bank_transfer_surcharge", "card"]);
  assert.equal(initial.settings.methods.cash.surchargeBasisPoints, 0);
  assert.equal(initial.settings.methods.bank_transfer.surchargeBasisPoints, 0);
  assert.equal(initial.settings.methods.bank_transfer_surcharge.surchargeBasisPoints, 1000);
  assert.equal(initial.settings.methods.card.surchargeBasisPoints, 1000);
  await assert.rejects(service.paymentSettingsGet(driver), (error) => error.statusCode === 403);
  const payload = { requestId: "payment-settings-0001", expectedRevision: 0, methods: {
    bank_transfer_surcharge: { surchargeBasisPoints: 1250 }, card: { surchargeBasisPoints: 875 },
  } };
  await assert.rejects(service.paymentSettingsUpdate(seller, payload), (error) => error.statusCode === 403);
  await assert.rejects(service.paymentSettingsUpdate(driver, payload), (error) => error.statusCode === 403);
  const updated = await service.paymentSettingsUpdate(admin, payload);
  assert.equal(updated.settings.revision, 1);
  assert.equal(updated.settings.methods.bank_transfer_surcharge.surchargeBasisPoints, 1250);
  assert.equal(updated.settings.methods.card.surchargeBasisPoints, 875);
  assert.equal(database.docs.get("orderModuleSettings/paymentMethods/events/revision_1").actorUid, admin.uid);
  assert.equal((await service.paymentSettingsUpdate(admin, payload)).duplicate, true);
  await assert.rejects(service.paymentSettingsUpdate(admin, { ...payload, methods: { ...payload.methods, card: { surchargeBasisPoints: 900 } } }),
    (error) => error.code === "IDEMPOTENCY_CONFLICT");
  await assert.rejects(service.paymentSettingsUpdate(admin, { ...payload, requestId: "payment-settings-0002", expectedRevision: 1,
    methods: { ...payload.methods, card: { surchargeBasisPoints: 10001 } } }), (error) => error.code === "INVALID_SURCHARGE_PERCENTAGE");
});

test("calcula exactamente los cuatro medios, redondea a centavos y no confía en importes del cliente", async () => {
  const { database, service } = setup();
  database.docs.set("inventoryProducts/tiny", { name: "Centavo", price: "0.01", stock: 10, active: true });
  const cases = [
    ["cash", 1, 0, 1],
    ["bank_transfer", 1, 0, 1],
    ["bank_transfer_surcharge", 1, 0, 1],
    ["card", 1, 0, 1],
  ];
  for (let index = 0; index < cases.length; index += 1) {
    const [paymentMethodId, subtotal, surcharge, total] = cases[index];
    const result = await create(service, seller, { ...basePayload, requestId: `payment-method-${index + 1}-test`, paymentMethodId,
      productSubtotalCents: 999999, surchargeCents: 999999, totalAmountCents: 999999,
      items: [{ productId: "tiny", quantity: 1 }] });
    assert.equal(result.order.productSubtotalCents, subtotal);
    assert.equal(result.order.surchargeCents, surcharge);
    assert.equal(result.order.totalAmountCents, total);
    assert.equal(result.order.paymentMethod.id, paymentMethodId);
  }
  await service.paymentSettingsUpdate(admin, { requestId: "payment-settings-round", expectedRevision: 0, methods: {
    bank_transfer_surcharge: { surchargeBasisPoints: 5000 }, card: { surchargeBasisPoints: 1000 },
  } });
  const rounded = await create(service, seller, { ...basePayload, requestId: "payment-rounding-test", paymentMethodId: "bank_transfer_surcharge", items: [{ productId: "tiny", quantity: 1 }] });
  assert.equal(rounded.order.surchargeCents, 1);
  assert.equal(rounded.order.totalAmountCents, 2);
  assert.equal(database.docs.get("inventoryProducts/tiny").stock, 10);
});

test("los pedidos conservan el porcentaje histórico al editar y sólo toman la configuración vigente al cambiar de medio", async () => {
  const { service } = setup();
  const created = await create(service, seller, { ...basePayload, paymentMethodId: "card" });
  assert.equal(created.order.paymentMethod.surchargeBasisPoints, 1000);
  assert.equal(created.order.surchargeCents, 295010);
  await service.paymentSettingsUpdate(admin, { requestId: "payment-settings-history", expectedRevision: 0, methods: {
    bank_transfer_surcharge: { surchargeBasisPoints: 1500 }, card: { surchargeBasisPoints: 2000 },
  } });
  const itemsChanged = await service.orderUpdate(seller, { orderId: created.order.id, expectedRevision: 1, items: [{ productId: "paint", quantity: 1 }] });
  assert.equal(itemsChanged.order.paymentMethod.surchargeBasisPoints, 1000);
  assert.equal(itemsChanged.order.productSubtotalCents, 1_250_050);
  assert.equal(itemsChanged.order.surchargeCents, 125005);
  const methodChanged = await service.orderUpdate(seller, { orderId: created.order.id, expectedRevision: 2, paymentMethodId: "bank_transfer_surcharge" });
  assert.equal(methodChanged.order.paymentMethod.surchargeBasisPoints, 1500);
  assert.equal(methodChanged.order.paymentMethod.settingsRevision, 1);
  assert.equal(methodChanged.order.surchargeCents, 187508);
});

test("el cierre separa subtotal y recargo, descuenta stock sólo al cerrar y bloquea cambios de cobro", async () => {
  const { database, service } = setup();
  const stockBefore = database.docs.get("inventoryProducts/paint").stock;
  const created = await create(service, seller, { ...basePayload, paymentMethodId: "card", items: [{ productId: "paint", quantity: 2 }] });
  const assigned = await service.orderAssignDriver(admin, { orderId: created.order.id, driverUid: "driver-1", expectedRevision: 1 });
  await service.orderMarkDelivered(driver, { orderId: created.order.id, expectedRevision: assigned.order.revision });
  assert.equal(database.docs.get("inventoryProducts/paint").stock, stockBefore);
  const preview = (await service.cashClosePreview(admin, { deliveryDateKey: basePayload.deliveryDateKey })).preview;
  assert.equal(preview.deliveredProductSubtotalCents, 2_500_100);
  assert.equal(preview.deliveredSurchargeCents, 250_010);
  assert.equal(preview.deliveredTotalCents, 2_750_110);
  const closed = await service.cashCloseDay(admin, { deliveryDateKey: basePayload.deliveryDateKey, requestId: "cash-payment-close-01",
    expectedDayRevision: preview.dayRevision, expectedOrderSetHash: preview.orderSetHash });
  assert.equal(closed.closure.deliveredProductSubtotalCents, 2_500_100);
  assert.equal(closed.closure.deliveredSurchargeCents, 250_010);
  assert.equal(database.docs.get("inventoryProducts/paint").stock, stockBefore - 2);
  const sale = database.docs.get(`orderSales/${created.order.id}`);
  assert.equal(sale.productSubtotalCents, 2_500_100);
  assert.equal(sale.surchargeCents, 250_010);
  assert.equal(sale.amountCents, 2_750_110);
  assert.equal(sale.paymentMethod.id, "card");
  await assert.rejects(service.orderUpdate(seller, { orderId: created.order.id, expectedRevision: 4, paymentMethodId: "cash" }),
    (error) => error.code === "ORDER_LOCKED");
});

test("el cierre agrupa únicamente pedidos entregados por los cuatro medios históricos", async () => {
  const { database, service } = setup();
  const stockBefore = database.docs.get("inventoryProducts/brush").stock;
  const methods = ["cash", "bank_transfer", "bank_transfer_surcharge", "card"];
  for (let index = 0; index < methods.length; index += 1) {
    const created = await create(service, seller, { ...basePayload, requestId: `stage8-delivered-${index + 1}`, paymentMethodId: methods[index],
      items: [{ productId: "brush", quantity: 1 }] });
    const assigned = await service.orderAssignDriver(admin, { orderId: created.order.id, driverUid: "driver-1", expectedRevision: 1 });
    await service.orderMarkDelivered(driver, { orderId: created.order.id, expectedRevision: assigned.order.revision });
  }
  const notDelivered = await create(service, seller, { ...basePayload, requestId: "stage8-not-delivered", paymentMethodId: "cash",
    items: [{ productId: "brush", quantity: 2 }] });
  const assignedNotDelivered = await service.orderAssignDriver(admin, { orderId: notDelivered.order.id, driverUid: "driver-1", expectedRevision: 1 });
  await service.orderMarkNotDelivered(driver, { orderId: notDelivered.order.id, expectedRevision: assignedNotDelivered.order.revision });
  assert.equal(database.docs.get("inventoryProducts/brush").stock, stockBefore);

  const preview = (await service.cashClosePreview(admin, { deliveryDateKey: basePayload.deliveryDateKey })).preview;
  assert.deepEqual(preview.deliveredByPaymentMethodCents, {
    cash: 150_000,
    bank_transfer: 150_000,
    bank_transfer_surcharge: 165_000,
    card: 165_000,
  });
  assert.equal(preview.deliveredProductSubtotalCents, 600_000);
  assert.equal(preview.deliveredSurchargeCents, 30_000);
  assert.equal(preview.deliveredTotalCents, 630_000);
  assert.equal(preview.deliveredCount, 4);
  assert.equal(preview.notDeliveredCount, 1);

  await service.cashCloseDay(admin, { deliveryDateKey: basePayload.deliveryDateKey, requestId: "stage8-cash-close-01",
    expectedDayRevision: preview.dayRevision, expectedOrderSetHash: preview.orderSetHash });
  assert.equal(database.docs.get("inventoryProducts/brush").stock, stockBefore - 4);
  assert.equal([...database.docs.keys()].filter((path) => path.startsWith("orderSales/")).length, 4);
  const fromGet = (await service.cashCloseGet(admin, { deliveryDateKey: basePayload.deliveryDateKey })).closure;
  const fromList = (await service.cashCloseList(admin)).closures.find((closure) => closure.id === basePayload.deliveryDateKey);
  assert.deepEqual(fromGet.deliveredByPaymentMethodCents, preview.deliveredByPaymentMethodCents);
  assert.deepEqual(fromList.deliveredByPaymentMethodCents, preview.deliveredByPaymentMethodCents);
  assert.equal(fromGet.deliveredTotalCents, Object.values(fromGet.deliveredByPaymentMethodCents).reduce((total, amount) => total + amount, 0));
});

test("los cierres legados sin desglose no atribuyen importes a ningún medio", async () => {
  const { database, service } = setup();
  database.docs.set("cashClosures/2026-11-30", { deliveryDateKey: "2026-11-30", status: "closed", deliveredTotalCents: 75_000 });
  const closure = (await service.cashCloseGet(admin, { deliveryDateKey: "2026-11-30" })).closure;
  assert.equal(closure.deliveredByPaymentMethodCents, null);
  assert.equal(closure.paymentBreakdownAvailable, false);
  assert.equal(database.docs.get("cashClosures/2026-11-30").deliveredByPaymentMethodCents, undefined);
});

test("la ruta nueva preserva los rewrites comerciales existentes", async () => {
  const vercel = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
  const routes = new Map(vercel.rewrites.map((rewrite) => [rewrite.source, rewrite.destination]));
  assert.equal(routes.get("/api/orderManagement"), "/api/index?__crmInternalRoute=orderManagement");
  assert.equal(routes.get("/api/crmManagement"), "/api/index?__crmInternalRoute=crmManagement");
  assert.equal(routes.get("/api/inventory"), "/api/index?__crmInternalRoute=inventory");
  assert.equal(routes.get("/api/waWebhook"), undefined);
});

test("ninguna operación crea movimientos de stock ni documentos estadísticos", async () => {
  const { database, service } = setup();
  const created = await create(service);
  await service.orderUpdate(seller, { orderId: created.order.id, expectedRevision: 1, customer: basePayload.customer });
  await service.orderAssignDriver(admin, { orderId: created.order.id, driverUid: "driver-1", expectedRevision: 2 });
  const paths = [...database.docs.keys()];
  assert.equal(paths.some((path) => path.includes("/movements/")), false);
  assert.equal(paths.some((path) => path.startsWith("orderSales/") || path.startsWith("gestionEventos/")), false);
});

async function createAssigned(service) {
  const created = await create(service);
  return service.orderAssignDriver(admin, { orderId: created.order.id, driverUid: "driver-1", expectedRevision: 1 });
}

test("el repartidor asignado marca entregado con revisión y auditoría", async () => {
  const { database, service } = setup();
  const assigned = await createAssigned(service);
  const result = await service.orderMarkDelivered(driver, { orderId: assigned.order.id, expectedRevision: 2 });
  assert.equal(result.duplicate, false);
  assert.equal(result.order.fulfillmentStatus, "delivered");
  assert.equal(result.order.revision, 3);
  const event = database.docs.get(`orders/${assigned.order.id}/events/revision_3`);
  assert.equal(event.type, "delivery_status_changed");
  assert.deepEqual(event.details, { previousStatus: "assigned", newStatus: "delivered", adminCorrection: false });
  assert.equal(database.docs.get("orderDays/2026-12-02").revision, 3);
});

test("el repartidor asignado marca no entregado sin alterar el pedido comercial", async () => {
  const { database, service } = setup();
  const assigned = await createAssigned(service);
  const before = copy(database.docs.get(`orders/${assigned.order.id}`));
  const result = await service.orderMarkNotDelivered(driver, { orderId: assigned.order.id, expectedRevision: 2 });
  const after = database.docs.get(`orders/${assigned.order.id}`);
  assert.equal(result.order.fulfillmentStatus, "not_delivered");
  assert.deepEqual(after.customer, before.customer);
  assert.deepEqual(after.items, before.items);
  assert.equal(after.totalAmountCents, before.totalAmountCents);
  assert.deepEqual(after.seller, before.seller);
});

test("un repartidor ajeno y un vendedor no pueden registrar resultados", async () => {
  const { service } = setup();
  const assigned = await createAssigned(service);
  await assert.rejects(service.orderMarkDelivered(driverB, { orderId: assigned.order.id, expectedRevision: 2 }), (e) => e.statusCode === 403);
  await assert.rejects(service.orderMarkDelivered(seller, { orderId: assigned.order.id, expectedRevision: 2 }), (e) => e.statusCode === 403);
});

test("el administrador corrige únicamente resultados finales antes del cierre", async () => {
  const { database, service } = setup();
  const assigned = await createAssigned(service);
  await service.orderMarkDelivered(driver, { orderId: assigned.order.id, expectedRevision: 2 });
  const corrected = await service.orderMarkNotDelivered(admin, { orderId: assigned.order.id, expectedRevision: 3 });
  assert.equal(corrected.order.fulfillmentStatus, "not_delivered");
  assert.equal(corrected.order.revision, 4);
  const event = database.docs.get(`orders/${assigned.order.id}/events/revision_4`);
  assert.equal(event.details.adminCorrection, true);
  assert.equal(event.details.previousStatus, "delivered");
});

test("rechaza transiciones arbitrarias y revisión obsoleta", async () => {
  const { service } = setup();
  const created = await create(service);
  await assert.rejects(service.orderMarkDelivered(admin, { orderId: created.order.id, expectedRevision: 1 }), (e) => e.code === "INVALID_DELIVERY_TRANSITION");
  const assigned = await service.orderAssignDriver(admin, { orderId: created.order.id, driverUid: "driver-1", expectedRevision: 1 });
  await assert.rejects(service.orderMarkDelivered(driver, { orderId: assigned.order.id, expectedRevision: 1 }), (e) => e.code === "REVISION_CONFLICT");
});

test("un día cerrado o pedido bloqueado rechaza cambios de entrega", async () => {
  const first = setup();
  const assigned = await createAssigned(first.service);
  first.database.docs.set("orderDays/2026-12-02", { ...first.database.docs.get("orderDays/2026-12-02"), status: "closed" });
  await assert.rejects(first.service.orderMarkDelivered(driver, { orderId: assigned.order.id, expectedRevision: 2 }), (e) => e.code === "DAY_CLOSED");

  const second = setup();
  const locked = await createAssigned(second.service);
  second.database.docs.set(`orders/${locked.order.id}`, { ...second.database.docs.get(`orders/${locked.order.id}`), locked: true });
  await assert.rejects(second.service.orderMarkDelivered(driver, { orderId: locked.order.id, expectedRevision: 2 }), (e) => e.code === "ORDER_LOCKED");
});

test("una solicitud repetida no cambia revisión, día ni auditoría", async () => {
  const { database, service } = setup();
  const assigned = await createAssigned(service);
  const first = await service.orderMarkDelivered(driver, { orderId: assigned.order.id, expectedRevision: 2 });
  const dayRevision = database.docs.get("orderDays/2026-12-02").revision;
  const eventCount = [...database.docs.keys()].filter((path) => path.startsWith(`orders/${assigned.order.id}/events/`)).length;
  const repeated = await service.orderMarkDelivered(driver, { orderId: assigned.order.id, expectedRevision: 2 });
  assert.equal(first.order.revision, 3);
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.order.revision, 3);
  assert.equal(database.docs.get("orderDays/2026-12-02").revision, dayRevision);
  assert.equal([...database.docs.keys()].filter((path) => path.startsWith(`orders/${assigned.order.id}/events/`)).length, eventCount);
});

test("registrar entregado o no entregado mantiene stock y estadísticas intactos", async () => {
  for (const action of ["orderMarkDelivered", "orderMarkNotDelivered"]) {
    const { database, service } = setup();
    const assigned = await createAssigned(service);
    const stockBefore = [...database.docs.entries()].filter(([path]) => path.startsWith("inventoryProducts/"))
      .map(([path, value]) => [path, value.stock]);
    await service[action](driver, { orderId: assigned.order.id, expectedRevision: 2 });
    const stockAfter = [...database.docs.entries()].filter(([path]) => path.startsWith("inventoryProducts/"))
      .map(([path, value]) => [path, value.stock]);
    assert.deepEqual(stockAfter, stockBefore);
    assert.equal([...database.docs.keys()].some((path) => path.includes("/movements/") || path.startsWith("orderSales/") || path.startsWith("gestionEventos/")), false);
  }
});

test("el administrador registra repartidores existentes en Auth sin permitir elevación desde frontend", async () => {
  const { database, service, identities } = setup();
  await assert.rejects(service.driverUpsert(seller, { uid: "seller-2", expectedProfileRevision: 0 }), (e) => e.statusCode === 403);
  const saved = await service.driverUpsert(admin, { uid: "seller-2", name: "Nuevo Repartidor", expectedProfileRevision: 0 });
  assert.equal(saved.driver.role, "repartidor");
  assert.equal(saved.driver.profileRevision, 1);
  assert.equal(database.docs.get("users/seller-2").role, "repartidor");
  assert.equal(identities.get("seller-2").customClaims.role, "repartidor");
  assert.ok(database.docs.has("users/seller-2/roleEvents/revision_1"));
  await assert.rejects(service.driverUpsert(admin, { uid: "seller-2", active: false, expectedProfileRevision: 1 }), (e) => e.code === "DRIVER_DEACTIVATION_NOT_SUPPORTED");
  await assert.rejects(service.driverUpsert(admin, { uid: "protected-admin", expectedProfileRevision: 0 }), (e) => e.code === "PROTECTED_ADMIN");
  await assert.rejects(service.driverUpsert(admin, { uid: "missing-user", expectedProfileRevision: 0 }), (e) => e.code === "USER_NOT_FOUND");
});

async function createFinalOrder(service, status, requestId = "close-order-12345") {
  const created = await create(service, seller, { ...basePayload, requestId });
  const assigned = await service.orderAssignDriver(admin, { orderId: created.order.id, driverUid: "driver-1", expectedRevision: 1 });
  return status === "delivered"
    ? service.orderMarkDelivered(driver, { orderId: assigned.order.id, expectedRevision: 2 })
    : service.orderMarkNotDelivered(driver, { orderId: assigned.order.id, expectedRevision: 2 });
}

async function previewAndClose(service, requestId = "cash-close-123456") {
  const preview = (await service.cashClosePreview(admin, { deliveryDateKey: "2026-12-02" })).preview;
  const result = await service.cashCloseDay(admin, {
    deliveryDateKey: "2026-12-02",
    requestId,
    expectedDayRevision: preview.dayRevision,
    expectedOrderSetHash: preview.orderSetHash,
  });
  return { preview, result };
}

test("la vista previa calcula caja y stock sin realizar escrituras", async () => {
  const { database, service } = setup();
  await createFinalOrder(service, "delivered", "preview-delivered-1");
  await createFinalOrder(service, "not_delivered", "preview-not-deliv-1");
  const before = copy([...database.docs.entries()]);
  const preview = (await service.cashClosePreview(admin, { deliveryDateKey: "2026-12-02" })).preview;
  assert.equal(preview.orderCount, 2);
  assert.equal(preview.deliveredCount, 1);
  assert.equal(preview.notDeliveredCount, 1);
  assert.equal(preview.unresolvedCount, 0);
  assert.equal(preview.deliveredTotalCents, 2_950_100);
  assert.deepEqual(preview.productDeductions.map((item) => [item.productId, item.quantity]), [["brush", 3], ["paint", 2]]);
  assert.deepEqual(copy([...database.docs.entries()]), before);
});

test("solo el administrador puede previsualizar y cerrar caja", async () => {
  const { service } = setup();
  await assert.rejects(service.cashClosePreview(seller, { deliveryDateKey: "2026-12-02" }), (e) => e.statusCode === 403);
  await assert.rejects(service.cashClosePreview(driver, { deliveryDateKey: "2026-12-02" }), (e) => e.statusCode === 403);
  await assert.rejects(service.cashCloseDay(seller, { deliveryDateKey: "2026-12-02" }), (e) => e.statusCode === 403);
});

test("cierra mezcla de entregados y no entregados, descuenta una vez y bloquea todos", async () => {
  const { database, service } = setup();
  const delivered = await createFinalOrder(service, "delivered", "mixed-delivered-01");
  const notDelivered = await createFinalOrder(service, "not_delivered", "mixed-not-deliv-01");
  const { result } = await previewAndClose(service);
  assert.equal(result.duplicate, false);
  assert.equal(result.closure.deliveredCount, 1);
  assert.equal(result.closure.notDeliveredCount, 1);
  assert.equal(database.docs.get("inventoryProducts/paint").stock, 18);
  assert.equal(database.docs.get("inventoryProducts/brush").stock, 37);
  assert.ok(database.docs.has(`orderSales/${delivered.order.id}`));
  assert.equal(database.docs.has(`orderSales/${notDelivered.order.id}`), false);
  assert.ok(database.docs.has("inventoryProducts/paint/movements/2026-12-02_paint"));
  assert.ok(database.docs.has("inventoryProducts/brush/movements/2026-12-02_brush"));
  for (const orderId of [delivered.order.id, notDelivered.order.id]) {
    const order = database.docs.get(`orders/${orderId}`);
    assert.equal(order.locked, true);
    assert.equal(order.cashStatus, "closed");
    assert.equal(order.closureId, "2026-12-02");
  }
  assert.equal(database.docs.get("orderDays/2026-12-02").status, "closed");
});

test("pedidos sin resultado y días vacíos no pueden cerrarse", async () => {
  const unresolved = setup();
  await create(unresolved.service);
  const unresolvedPreview = (await unresolved.service.cashClosePreview(admin, { deliveryDateKey: "2026-12-02" })).preview;
  assert.equal(unresolvedPreview.unresolvedCount, 1);
  await assert.rejects(unresolved.service.cashCloseDay(admin, {
    deliveryDateKey: "2026-12-02", requestId: "unresolved-close-01",
    expectedDayRevision: unresolvedPreview.dayRevision, expectedOrderSetHash: unresolvedPreview.orderSetHash,
  }), (e) => e.code === "UNRESOLVED_ORDERS");

  const empty = setup();
  const emptyPreview = (await empty.service.cashClosePreview(admin, { deliveryDateKey: "2026-12-02" })).preview;
  assert.equal(emptyPreview.orderCount, 0);
  await assert.rejects(empty.service.cashCloseDay(admin, {
    deliveryDateKey: "2026-12-02", requestId: "empty-day-close-001",
    expectedDayRevision: emptyPreview.dayRevision, expectedOrderSetHash: emptyPreview.orderSetHash,
  }), (e) => e.code === "EMPTY_DAY");
});

test("stock insuficiente o producto inexistente abortan todo el cierre", async () => {
  for (const condition of ["insufficient", "missing"]) {
    const { database, service } = setup();
    const delivered = await createFinalOrder(service, "delivered", `inventory-${condition}-01`);
    if (condition === "insufficient") database.docs.set("inventoryProducts/paint", { ...database.docs.get("inventoryProducts/paint"), stock: 1 });
    else database.docs.delete("inventoryProducts/paint");
    const preview = (await service.cashClosePreview(admin, { deliveryDateKey: "2026-12-02" })).preview;
    assert.ok(preview.warnings.some((warning) => warning.productId === "paint"));
    await assert.rejects(service.cashCloseDay(admin, {
      deliveryDateKey: "2026-12-02", requestId: `close-${condition}-001`,
      expectedDayRevision: preview.dayRevision, expectedOrderSetHash: preview.orderSetHash,
    }), (e) => e.code === "INVENTORY_CONFLICT");
    assert.equal(database.docs.has("cashClosures/2026-12-02"), false);
    assert.equal(database.docs.has(`orderSales/${delivered.order.id}`), false);
    assert.equal(database.docs.get(`orders/${delivered.order.id}`).locked, false);
  }
});

test("un producto desactivado después del pedido se advierte pero conserva la venta", async () => {
  const { database, service } = setup();
  await createFinalOrder(service, "delivered", "inactive-after-order");
  database.docs.set("inventoryProducts/paint", { ...database.docs.get("inventoryProducts/paint"), active: false });
  const preview = (await service.cashClosePreview(admin, { deliveryDateKey: "2026-12-02" })).preview;
  assert.ok(preview.warnings.some((warning) => warning.productId === "paint" && warning.code === "PRODUCT_INACTIVE"));
  await service.cashCloseDay(admin, { deliveryDateKey: "2026-12-02", requestId: "inactive-close-001",
    expectedDayRevision: preview.dayRevision, expectedOrderSetHash: preview.orderSetHash });
  assert.equal(database.docs.get("inventoryProducts/paint").stock, 18);
});

test("cantidades, subtotales o importes inválidos en snapshots históricos rechazan el cierre", async () => {
  for (const corruption of ["quantity", "line", "total"]) {
    const { database, service } = setup();
    const delivered = await createFinalOrder(service, "delivered", `invalid-${corruption}-01`);
    const path = `orders/${delivered.order.id}`;
    const order = database.docs.get(path);
    if (corruption === "quantity") order.items[0].quantity = -1;
    else if (corruption === "line") order.items[0].lineTotalCents += 1;
    else order.totalAmountCents = 1.5;
    database.docs.set(path, order);
    await assert.rejects(service.cashClosePreview(admin, { deliveryDateKey: "2026-12-02" }),
      (e) => ["INVALID_ORDER_QUANTITY", "INVALID_ORDER_LINE_TOTAL", "INVALID_ORDER_TOTAL"].includes(e.code));
    assert.equal(database.docs.has("cashClosures/2026-12-02"), false);
  }
});

test("doble clic y reintento de red son idempotentes; otro request entra en conflicto", async () => {
  const { database, service } = setup();
  const delivered = await createFinalOrder(service, "delivered", "retry-delivered-01");
  const { preview, result } = await previewAndClose(service, "network-retry-close");
  const stockAfter = database.docs.get("inventoryProducts/paint").stock;
  const repeated = await service.cashCloseDay(admin, {
    deliveryDateKey: "2026-12-02", requestId: "network-retry-close",
    expectedDayRevision: preview.dayRevision, expectedOrderSetHash: preview.orderSetHash,
  });
  assert.equal(result.duplicate, false);
  assert.equal(repeated.duplicate, true);
  assert.equal(database.docs.get("inventoryProducts/paint").stock, stockAfter);
  assert.equal([...database.docs.keys()].filter((path) => path === `orderSales/${delivered.order.id}`).length, 1);
  await assert.rejects(service.cashCloseDay(admin, {
    deliveryDateKey: "2026-12-02", requestId: "different-close-req",
    expectedDayRevision: preview.dayRevision, expectedOrderSetHash: preview.orderSetHash,
  }), (e) => e.code === "DAY_ALREADY_CLOSED");
});

test("revisión diaria y conjunto cambiados por un pedido concurrente rechazan el cierre", async () => {
  const { service } = setup();
  await createFinalOrder(service, "delivered", "concurrent-base-001");
  const preview = (await service.cashClosePreview(admin, { deliveryDateKey: "2026-12-02" })).preview;
  await create(service, seller, { ...basePayload, requestId: "concurrent-new-001" });
  await assert.rejects(service.cashCloseDay(admin, {
    deliveryDateKey: "2026-12-02", requestId: "concurrent-close-01",
    expectedDayRevision: preview.dayRevision, expectedOrderSetHash: preview.orderSetHash,
  }), (e) => e.code === "REVISION_CONFLICT");
});

test("un ajuste de inventario posterior a la vista previa se incorpora sin sobrescribirlo", async () => {
  const { database, service } = setup();
  await createFinalOrder(service, "delivered", "stock-adjust-order1");
  const preview = (await service.cashClosePreview(admin, { deliveryDateKey: "2026-12-02" })).preview;
  database.docs.set("inventoryProducts/paint", { ...database.docs.get("inventoryProducts/paint"), stock: 10 });
  await service.cashCloseDay(admin, { deliveryDateKey: "2026-12-02", requestId: "stock-adjust-close1",
    expectedDayRevision: preview.dayRevision, expectedOrderSetHash: preview.orderSetHash });
  assert.equal(database.docs.get("inventoryProducts/paint").stock, 8);
});

test("un fallo de commit no deja descuentos, ventas ni bloqueos parciales", async () => {
  const { database, service } = setup();
  const delivered = await createFinalOrder(service, "delivered", "atomic-failure-001");
  const preview = (await service.cashClosePreview(admin, { deliveryDateKey: "2026-12-02" })).preview;
  const stockBefore = database.docs.get("inventoryProducts/paint").stock;
  database.failNextCommit = true;
  await assert.rejects(service.cashCloseDay(admin, { deliveryDateKey: "2026-12-02", requestId: "atomic-close-fail1",
    expectedDayRevision: preview.dayRevision, expectedOrderSetHash: preview.orderSetHash }));
  assert.equal(database.docs.get("inventoryProducts/paint").stock, stockBefore);
  assert.equal(database.docs.has(`orderSales/${delivered.order.id}`), false);
  assert.equal(database.docs.has("cashClosures/2026-12-02"), false);
  assert.equal(database.docs.get(`orders/${delivered.order.id}`).locked, false);
});

test("dos cierres simultáneos no descuentan ni venden dos veces", async () => {
  const { database, service } = setup();
  const delivered = await createFinalOrder(service, "delivered", "simultaneous-order1");
  const preview = (await service.cashClosePreview(admin, { deliveryDateKey: "2026-12-02" })).preview;
  const payload = { deliveryDateKey: "2026-12-02", expectedDayRevision: preview.dayRevision, expectedOrderSetHash: preview.orderSetHash };
  const results = await Promise.allSettled([
    service.cashCloseDay(admin, { ...payload, requestId: "simultaneous-close-a" }),
    service.cashCloseDay({ ...admin, uid: "admin-2", email: "admin2@example.com" }, { ...payload, requestId: "simultaneous-close-b" }),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(database.docs.get("inventoryProducts/paint").stock, 18);
  assert.equal(database.docs.has(`orderSales/${delivered.order.id}`), true);
  assert.equal([...database.docs.keys()].filter((path) => path.includes("/movements/2026-12-02_")).length, 2);
});

test("el límite operativo se informa en preview y rechaza antes de escribir", async () => {
  const { database, service } = setup({ maxTransactionBytes: 100 });
  await createFinalOrder(service, "delivered", "limit-order-12345");
  const preview = (await service.cashClosePreview(admin, { deliveryDateKey: "2026-12-02" })).preview;
  assert.equal(preview.operationalLimit.compatible, false);
  await assert.rejects(service.cashCloseDay(admin, { deliveryDateKey: "2026-12-02", requestId: "limit-close-12345",
    expectedDayRevision: preview.dayRevision, expectedOrderSetHash: preview.orderSetHash }), (e) => e.code === "TRANSACTION_LIMIT_EXCEEDED");
  assert.equal(database.docs.has("cashClosures/2026-12-02"), false);
});

test("historial de cierres y bloqueo posterior permanecen consistentes", async () => {
  const { service } = setup();
  const delivered = await createFinalOrder(service, "delivered", "history-order-123");
  await previewAndClose(service, "history-close-123");
  const closure = await service.cashCloseGet(admin, { deliveryDateKey: "2026-12-02" });
  assert.equal(closure.closure.id, "2026-12-02");
  assert.equal((await service.cashCloseList(admin)).closures.length, 1);
  await assert.rejects(service.orderUpdate(seller, { orderId: delivered.order.id, expectedRevision: 4 }), (e) => e.code === "ORDER_LOCKED");
  await assert.rejects(service.orderMarkNotDelivered(admin, { orderId: delivered.order.id, expectedRevision: 4 }), (e) => e.code === "ORDER_LOCKED");
  await assert.rejects(create(service, seller, { ...basePayload, requestId: "retroactive-order-1" }), (e) => e.code === "DAY_CLOSED");
});

test("el historial de caja devuelve primero los cierres más recientes", async () => {
  const { service, database } = setup();
  for (const day of ["2026-11-30", "2026-12-02", "2026-12-01"]) {
    database.docs.set(`cashClosures/${day}`, { deliveryDateKey: day, status: "closed", source: "orders_module" });
  }
  const result = await service.cashCloseList(admin);
  assert.deepEqual(result.closures.map((closure) => closure.deliveryDateKey), ["2026-12-02", "2026-12-01", "2026-11-30"]);
});

test("la consulta diaria no oculta pedidos después del registro 500", async () => {
  const { service, database } = setup();
  for (let index = 0; index < 501; index += 1) {
    database.docs.set(`orders/order-${index}`, {
      deliveryDateKey: "2026-12-02", seller: { uid: seller.uid, email: seller.email },
      revision: 1, fulfillmentStatus: "pending_assignment", cashStatus: "open", locked: false,
    });
  }
  const result = await service.orderList(admin, { deliveryDateKey: "2026-12-02" });
  assert.equal(result.orders.length, 501);
});
