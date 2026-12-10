import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";

const PROJECT_ID = "crmsistem-d3009";
const EXPECTED_FIRESTORE_HOST = "127.0.0.1:8188";
const EXPECTED_AUTH_HOST = "127.0.0.1:9199";

function requireIsolatedEnvironment() {
  assert.equal(process.env.CRM_FIREBASE_EMULATOR_ONLY, "true", "La prueba integrada exige CRM_FIREBASE_EMULATOR_ONLY=true");
  assert.equal(process.env.CRM_FIREBASE_PROJECT_ID, PROJECT_ID, "Proyecto Firebase inesperado");
  assert.equal(process.env.GCLOUD_PROJECT, PROJECT_ID, "GCLOUD_PROJECT inesperado");
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, EXPECTED_FIRESTORE_HOST, "Firestore Emulator no está configurado en el host aislado");
  assert.equal(process.env.FIREBASE_AUTH_EMULATOR_HOST, EXPECTED_AUTH_HOST, "Auth Emulator no está configurado en el host aislado");
  assert.equal(process.env.FIREBASE_SERVICE_ACCOUNT || "", "", "La prueba no admite credenciales de Production");
  assert.equal(process.env.GOOGLE_APPLICATION_CREDENTIALS || "", "", "La prueba no admite Application Default Credentials");
}

function requirePort(endpoint) {
  const [host, rawPort] = endpoint.split(":");
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port: Number(rawPort) });
    const timer = setTimeout(() => socket.destroy(new Error(`Emulador no disponible en ${endpoint}`)), 3000);
    socket.once("connect", () => { clearTimeout(timer); socket.end(); resolve(); });
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
}

requireIsolatedEnvironment();
await Promise.all([requirePort(EXPECTED_FIRESTORE_HOST), requirePort(EXPECTED_AUTH_HOST)]);

const [{ default: admin, db }, { default: orderHandler }, { createOrderStatisticsService }] = await Promise.all([
  import("../lib/firebaseAdmin.js"),
  import("../handlers/orderManagement.js"),
  import("../lib/orderStatistics.js"),
]);

const auth = admin.auth();
const password = "Emulator-only-123!";
const day = "2031-01-15";
const rollbackDay = "2031-01-16";

async function createIdentity({ uid, email, role, isAdmin = false }) {
  await auth.createUser({ uid, email, password, displayName: uid, emailVerified: true });
  await auth.setCustomUserClaims(uid, { role, ...(isAdmin ? { admin: true } : {}) });
  await db.collection("users").doc(uid).set({ email, name: uid, role, active: true });
  const response = await fetch(`http://${EXPECTED_AUTH_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=emulator-key`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const payload = await response.json();
  assert.equal(response.ok, true, JSON.stringify(payload));
  return payload.idToken;
}

function responseMock() {
  return {
    statusCode: 200,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return value; },
    end() { return undefined; },
  };
}

async function call(token, body) {
  const req = { method: "POST", headers: { authorization: `Bearer ${token}` }, body };
  const res = responseMock();
  res.req = req;
  await orderHandler(req, res);
  return { status: res.statusCode, body: res.body };
}

async function createOrder(token, suffix, paymentMethodId, productId = "brush", quantity = 1, deliveryDateKey = day) {
  return call(token, {
    action: "order_create",
    requestId: `emulator-order-${suffix}`,
    deliveryDateKey,
    customer: { name: `Cliente ${suffix}`, phone: "+5493534123456", address: `Calle ${suffix}` },
    paymentMethodId,
    items: [{ productId, quantity }],
  });
}

test("circuito real con Auth y Firestore Emulator", async () => {
  const forbiddenClientWrite = await fetch(`http://${EXPECTED_FIRESTORE_HOST}/v1/projects/${PROJECT_ID}/databases/(default)/documents/clientForbidden?documentId=blocked`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fields: { value: { stringValue: "must-not-write" } } }),
  });
  assert.equal(forbiddenClientWrite.status, 403, "Las reglas del emulador deben bloquear escrituras directas del cliente");

  const [adminToken, sellerToken, driverToken] = await Promise.all([
    createIdentity({ uid: "admin-emulator", email: "admin-emulator@example.test", role: "admin", isAdmin: true }),
    createIdentity({ uid: "seller-emulator", email: "seller-emulator@example.test", role: "seller" }),
    createIdentity({ uid: "driver-emulator", email: "driver-emulator@example.test", role: "repartidor" }),
  ]);

  const [decodedAdmin, decodedSeller, decodedDriver] = await Promise.all([
    auth.verifyIdToken(adminToken), auth.verifyIdToken(sellerToken), auth.verifyIdToken(driverToken),
  ]);
  assert.equal(decodedAdmin.admin, true);
  assert.equal(decodedSeller.role, "seller");
  assert.equal(decodedDriver.role, "repartidor");

  await db.collection("inventoryProducts").doc("brush").set({ name: "Pincel", sku: "PI-1", unit: "unidad", price: "1500", stock: 40, active: true });
  await db.collection("inventoryProducts").doc("limited").set({ name: "Sin stock", sku: "L-0", unit: "unidad", price: "100", stock: 0, active: true });

  assert.equal((await call(sellerToken, { action: "payment_settings_update" })).status, 403);
  assert.equal((await createOrder(driverToken, "driver-denied", "cash")).status, 403);
  assert.equal((await call(sellerToken, { action: "cash_close_preview", deliveryDateKey: day })).status, 403);

  const methods = ["cash", "bank_transfer", "bank_transfer_surcharge", "card"];
  const deliveredOrders = [];
  for (let index = 0; index < methods.length; index += 1) {
    const created = await createOrder(sellerToken, `delivered-${index + 1}`, methods[index]);
    assert.equal(created.status, 200);
    if (index === 0) {
      const duplicate = await createOrder(sellerToken, "delivered-1", methods[index]);
      assert.equal(duplicate.status, 200);
      assert.equal(duplicate.body.duplicate, true);
      assert.equal(duplicate.body.order.id, created.body.order.id);
    }
    deliveredOrders.push(created.body.order);
  }
  const notDelivered = await createOrder(sellerToken, "not-delivered", "cash", "brush", 2);
  assert.equal(notDelivered.status, 200);

  for (const order of deliveredOrders) {
    const assigned = await call(adminToken, { action: "order_assign_driver", orderId: order.id, driverUid: "driver-emulator", expectedRevision: order.revision });
    assert.equal(assigned.status, 200);
    const delivered = await call(driverToken, { action: "order_mark_delivered", orderId: order.id, expectedRevision: assigned.body.order.revision });
    assert.equal(delivered.status, 200);
  }
  const assignedNotDelivered = await call(adminToken, { action: "order_assign_driver", orderId: notDelivered.body.order.id, driverUid: "driver-emulator", expectedRevision: notDelivered.body.order.revision });
  const markedNotDelivered = await call(driverToken, { action: "order_mark_not_delivered", orderId: notDelivered.body.order.id, expectedRevision: assignedNotDelivered.body.order.revision });
  assert.equal(markedNotDelivered.status, 200);

  assert.equal((await db.collection("inventoryProducts").doc("brush").get()).data().stock, 40);
  const preview = await call(adminToken, { action: "cash_close_preview", deliveryDateKey: day });
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.body.preview.deliveredByPaymentMethodCents, {
    cash: 150_000, bank_transfer: 150_000, bank_transfer_surcharge: 165_000, card: 165_000,
  });
  assert.equal(preview.body.preview.deliveredProductSubtotalCents, 600_000);
  assert.equal(preview.body.preview.deliveredSurchargeCents, 30_000);
  assert.equal(preview.body.preview.deliveredTotalCents, 630_000);
  assert.equal(preview.body.preview.deliveredCount, 4);
  assert.equal(preview.body.preview.notDeliveredCount, 1);

  const closePayload = { action: "cash_close_day", deliveryDateKey: day, requestId: "emulator-close-request-01",
    expectedDayRevision: preview.body.preview.dayRevision, expectedOrderSetHash: preview.body.preview.orderSetHash };
  const concurrent = await Promise.all([call(adminToken, closePayload), call(adminToken, closePayload)]);
  assert.deepEqual(concurrent.map((result) => result.status), [200, 200]);
  assert.equal(concurrent.filter((result) => result.body.duplicate === true).length, 1);
  const secondClose = await call(adminToken, { ...closePayload, requestId: "emulator-close-request-02" });
  assert.equal(secondClose.status, 409);
  assert.equal(secondClose.body.code, "DAY_ALREADY_CLOSED");

  assert.equal((await db.collection("inventoryProducts").doc("brush").get()).data().stock, 36);
  const orderSnapshots = await db.collection("orders").where("deliveryDateKey", "==", day).get();
  assert.equal(orderSnapshots.size, 5);
  assert.equal(orderSnapshots.docs.every((snapshot) => snapshot.data().locked === true && snapshot.data().cashStatus === "closed"), true);
  assert.equal((await db.collection("orderSales").where("deliveryDateKey", "==", day).get()).size, 4);

  const statistics = createOrderStatisticsService({ database: db });
  const ordersMetrics = await statistics({ uid: "admin-emulator", email: "admin-emulator@example.test", role: "admin", isAdmin: true }, {}, {
    start: new Date("2031-01-15T03:00:00.000Z"), end: new Date("2031-01-16T03:00:00.000Z"),
  });
  const metrics = { orders: ordersMetrics };
  assert.equal(metrics.orders.sales.closedDeliveredCount, 4);
  assert.equal(metrics.orders.sales.grossAmountCents, 630_000);
  assert.equal(metrics.orders.operations.notDeliveredCount, 1);

  const rollbackOrder = await createOrder(sellerToken, "rollback", "cash", "limited", 1, rollbackDay);
  const rollbackAssigned = await call(adminToken, { action: "order_assign_driver", orderId: rollbackOrder.body.order.id, driverUid: "driver-emulator", expectedRevision: rollbackOrder.body.order.revision });
  await call(driverToken, { action: "order_mark_delivered", orderId: rollbackOrder.body.order.id, expectedRevision: rollbackAssigned.body.order.revision });
  const rollbackPreview = await call(adminToken, { action: "cash_close_preview", deliveryDateKey: rollbackDay });
  const rollbackClose = await call(adminToken, { action: "cash_close_day", deliveryDateKey: rollbackDay, requestId: "emulator-rollback-close",
    expectedDayRevision: rollbackPreview.body.preview.dayRevision, expectedOrderSetHash: rollbackPreview.body.preview.orderSetHash });
  assert.equal(rollbackClose.status, 409);
  assert.equal(rollbackClose.body.code, "INVENTORY_CONFLICT");
  assert.equal((await db.collection("orders").doc(rollbackOrder.body.order.id).get()).data().locked, false);
  assert.equal((await db.collection("inventoryProducts").doc("limited").get()).data().stock, 0);
  assert.equal((await db.collection("orderSales").doc(rollbackOrder.body.order.id).get()).exists, false);
  assert.equal((await db.collection("cashClosures").doc(rollbackDay).get()).exists, false);

  await db.collection("cashClosures").doc("2030-12-31").set({ deliveryDateKey: "2030-12-31", status: "closed", deliveredTotalCents: 99_900 });
  const historical = await call(adminToken, { action: "cash_close_get", deliveryDateKey: "2030-12-31" });
  assert.equal(historical.status, 200);
  assert.equal(historical.body.closure.paymentBreakdownAvailable, false);
  assert.equal(historical.body.closure.deliveredByPaymentMethodCents, null);
});
