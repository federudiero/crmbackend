import test from "node:test";
import assert from "node:assert/strict";
import { buildOrderStatistics, createOrderStatisticsService, orderStatisticsDayRange } from "../lib/orderStatistics.js";
import { crmInternals } from "../lib/crmManagement.js";

const admin = { uid: "admin-1", email: "admin@example.com", role: "admin", isAdmin: true };
const sellerA = { uid: "seller-a", email: "seller-a@example.com", role: "seller", isAdmin: false };
const driver = { uid: "driver-a", email: "driver@example.com", role: "repartidor", isAdmin: false };
const range = { start: new Date("2026-11-30T03:00:00.000Z"), end: new Date("2026-12-03T03:00:00.000Z") };

function sale(id, overrides = {}) {
  const items = overrides.items || [{
    productId: "paint",
    skuSnapshot: "P-20",
    nameSnapshot: "Pintura",
    quantity: 2,
    unitPriceCents: 12_500,
    lineTotalCents: 25_000,
  }];
  return {
    id,
    data: {
      schemaVersion: 1,
      orderId: id,
      closureId: "2026-12-01",
      deliveryDateKey: "2026-12-01",
      seller: { uid: "seller-a", email: "seller-a@example.com", name: "Ana" },
      delivery: { uid: "driver-a", email: "driver@example.com", name: "Diego" },
      items,
      amountCents: items.reduce((total, item) => total + item.lineTotalCents, 0),
      currency: "ARS",
      source: "orders_module",
      closedAt: "2026-12-01T21:00:00.000Z",
      ...overrides,
      items,
    },
  };
}

function order(id, overrides = {}) {
  return {
    id,
    data: {
      deliveryDateKey: "2026-12-01",
      seller: { uid: "seller-a", email: "seller-a@example.com", name: "Ana" },
      delivery: { uid: "driver-a", email: "driver@example.com", name: "Diego" },
      fulfillmentStatus: "delivered",
      cashStatus: "closed",
      locked: true,
      closureId: "2026-12-01",
      ...overrides,
    },
  };
}

function closure(day = "2026-12-01") {
  return { id: day, data: { deliveryDateKey: day, source: "orders_module", status: "closed" } };
}

const build = (values = {}) => buildOrderStatistics({
  sales: [], orders: [], closures: [], actor: admin, filters: {}, range,
  ...values,
});

test("incluye exclusivamente ventas entregadas materializadas por el cierre", () => {
  const result = build({
    sales: [sale("closed-delivered")],
    orders: [
      order("closed-delivered"),
      order("delivered-open", { cashStatus: "open", locked: false, closureId: null }),
      order("not-delivered", { fulfillmentStatus: "not_delivered" }),
    ],
    closures: [closure()],
  });
  assert.equal(result.sales.closedDeliveredCount, 1);
  assert.equal(result.sales.grossAmountCents, 25_000);
  assert.equal(result.operations.closedOrderCount, 2);
  assert.equal(result.operations.deliveredCount, 1);
  assert.equal(result.operations.notDeliveredCount, 1);
});

test("incluye el recargo histórico en facturación sin alterar el importe de productos", () => {
  const withSurcharge = sale("card-sale", {
    productSubtotalCents: 25_000,
    surchargeCents: 2_500,
    amountCents: 27_500,
    paymentMethod: { id: "card", label: "Tarjeta", surchargeBasisPoints: 1000, settingsRevision: 2 },
  });
  const result = build({ sales: [withSurcharge], orders: [order("card-sale")], closures: [closure()] });
  assert.equal(result.sales.grossAmountCents, 27_500);
  assert.equal(result.breakdowns.byProduct[0].grossAmountCents, 25_000);
  const invalid = build({ sales: [sale("invalid-card", { productSubtotalCents: 25_000, surchargeCents: 2_499, amountCents: 27_499,
    paymentMethod: { id: "card", label: "Tarjeta", surchargeBasisPoints: 1000, settingsRevision: 2 } })] });
  assert.equal(invalid.coverage.rejectedSales, 1);
});

test("excluye pedidos abiertos, entregados sin cierre y documentos ajenos al ledger", () => {
  const result = build({
    sales: [
      sale("wrong-source", { source: "chatbotPedidos" }),
      sale("wrong-currency", { currency: "USD" }),
    ],
    orders: [order("open", { cashStatus: "open", locked: false, closureId: null })],
  });
  assert.equal(result.sales.closedDeliveredCount, 0);
  assert.equal(result.operations.closedOrderCount, 0);
});

test("no duplica un orderId aunque aparezca más de una vez", () => {
  const result = build({ sales: [sale("order-1"), sale("order-1")] });
  assert.equal(result.sales.closedDeliveredCount, 1);
  assert.equal(result.coverage.rejectedSales, 1);
});

test("suma productos, cantidades e importes en centavos sin usar punto flotante", () => {
  const items = [
    { productId: "paint", nameSnapshot: "Pintura", quantity: 2, unitPriceCents: 12_501, lineTotalCents: 25_002 },
    { productId: "brush", nameSnapshot: "Pincel", quantity: 3, unitPriceCents: 1_499, lineTotalCents: 4_497 },
  ];
  const result = build({ sales: [sale("one", { items, amountCents: 29_499 })] });
  assert.equal(result.sales.units, 5);
  assert.equal(result.sales.grossAmountCents, 29_499);
  assert.deepEqual(result.breakdowns.byProduct.map((row) => [row.productId, row.quantity]), [["paint", 2], ["brush", 3]]);
});

test("calcula ticket promedio en centavos con un único redondeo final", () => {
  const result = build({
    sales: [
      sale("one", { items: [{ productId: "a", quantity: 1, unitPriceCents: 100, lineTotalCents: 100 }], amountCents: 100 }),
      sale("two", { items: [{ productId: "b", quantity: 1, unitPriceCents: 101, lineTotalCents: 101 }], amountCents: 101 }),
    ],
  });
  assert.equal(result.sales.averageTicketCents, 101);
});

test("agrupa por día, vendedor, repartidor y producto", () => {
  const second = sale("two", {
    deliveryDateKey: "2026-12-02",
    closureId: "2026-12-02",
    seller: { uid: "seller-b", email: "seller-b@example.com", name: "Beto" },
    delivery: { uid: "driver-b", email: "driver-b@example.com", name: "Dora" },
  });
  const result = build({ sales: [sale("one"), second] });
  assert.equal(result.breakdowns.byDay.length, 2);
  assert.equal(result.breakdowns.bySeller.length, 2);
  assert.equal(result.breakdowns.byDriver.length, 2);
  assert.equal(result.breakdowns.byProduct[0].orders, 2);
});

test("el vendedor sólo ve sus propias ventas aunque intente filtrar otro vendedor", () => {
  const other = sale("other", { seller: { uid: "seller-b", email: "seller-b@example.com", name: "Beto" } });
  const result = buildOrderStatistics({
    sales: [sale("own"), other],
    orders: [order("own"), order("other", { seller: other.data.seller })],
    closures: [closure()],
    actor: sellerA,
    filters: { seller: "seller-b" },
    range,
  });
  assert.equal(result.sales.closedDeliveredCount, 1);
  assert.equal(result.breakdowns.bySeller[0].uid, "seller-a");
  assert.equal(result.operations.closedOrderCount, 1);
});

test("el administrador puede filtrar por UID o email del vendedor", () => {
  const other = sale("other", { seller: { uid: "seller-b", email: "seller-b@example.com", name: "Beto" } });
  const values = { sales: [sale("own"), other], actor: admin, range };
  assert.equal(buildOrderStatistics({ ...values, filters: { seller: "seller-b" } }).sales.closedDeliveredCount, 1);
  assert.equal(buildOrderStatistics({ ...values, filters: { seller: "seller-b@example.com" } }).sales.closedDeliveredCount, 1);
});

test("un repartidor no puede consultar estadísticas administrativas", () => {
  assert.throws(() => build({ actor: driver }), (error) => error?.statusCode === 403 && error?.code === "FORBIDDEN");
});

test("un período vacío devuelve ceros y colecciones vacías", () => {
  const result = build();
  assert.deepEqual(result.sales, {
    closedDeliveredCount: 0,
    grossAmountCents: 0,
    currency: "ARS",
    units: 0,
    averageTicketCents: 0,
  });
  assert.equal(result.operations.deliveryRatePercent, 0);
  assert.deepEqual(result.breakdowns.byDay, []);
});

test("usa deliveryDateKey en Argentina como dimensión y closedAt sólo como confirmación", () => {
  const calculated = orderStatisticsDayRange({
    start: new Date("2026-12-01T03:00:00.000Z"),
    end: new Date("2026-12-02T03:00:00.000Z"),
  });
  assert.deepEqual(calculated, { startKey: "2026-12-01", endKeyExclusive: "2026-12-02" });
  const outside = sale("outside", { deliveryDateKey: "2026-12-02", closureId: "2026-12-02", closedAt: "2026-12-01T10:00:00Z" });
  const result = buildOrderStatistics({ sales: [sale("inside", { closedAt: "2026-12-20T10:00:00Z" }), outside], actor: admin,
    range: { start: new Date("2026-12-01T03:00:00Z"), end: new Date("2026-12-02T03:00:00Z") } });
  assert.equal(result.sales.closedDeliveredCount, 1);
  assert.equal(result.dimensions.operationalDate, "deliveryDateKey");
  assert.equal(result.dimensions.confirmationTimestamp, "closedAt");
});

test("cuenta cierres efectivos y porcentaje operativo sin mezclar ventas no entregadas", () => {
  const result = build({
    sales: [sale("delivered")],
    orders: [order("delivered"), order("not", { fulfillmentStatus: "not_delivered" })],
    closures: [closure(), closure("2026-12-02"), { id: "bad", data: { deliveryDateKey: "2026-12-02", source: "other", status: "closed" } }],
  });
  assert.equal(result.operations.cashClosuresCount, 2);
  assert.equal(result.operations.deliveryRatePercent, 50);
  assert.equal(result.sales.closedDeliveredCount, 1);
});

test("el contrato comercial previo permanece independiente al anexar metrics.orders", () => {
  const previous = crmInternals.buildMetrics([], [], { start: null, end: null });
  const orders = build();
  const combined = { ...previous, orders };
  assert.equal(combined.sold, previous.sold);
  assert.equal(combined.conversionRate, previous.conversionRate);
  assert.equal(combined.confirmedResponses, previous.confirmedResponses);
  assert.equal(combined.orders.sales.closedDeliveredCount, 0);
});

test("rechaza del agregado una venta con totales inconsistentes", () => {
  const invalid = sale("invalid", { amountCents: 24_999 });
  const result = build({ sales: [invalid] });
  assert.equal(result.sales.closedDeliveredCount, 0);
  assert.equal(result.coverage.rejectedSales, 1);
});

test("el servicio consulta el rango exacto en backend sin límites silenciosos", async () => {
  const collections = {
    orderSales: [sale("inside"), sale("outside", { deliveryDateKey: "2026-12-03", closureId: "2026-12-03" })],
    orders: [order("inside")],
    cashClosures: [closure()],
  };
  const calls = [];
  const query = (name, filters = []) => ({
    where(field, operator, value) {
      calls.push({ name, field, operator, value });
      return query(name, [...filters, { field, operator, value }]);
    },
    async get() {
      const docs = collections[name].filter((document) => filters.every(({ field, operator, value }) => {
        const current = document.data[field];
        return operator === ">=" ? current >= value : current < value;
      }));
      return { docs, size: docs.length };
    },
  });
  const service = createOrderStatisticsService({ database: { collection: (name) => query(name) } });
  const result = await service(admin, {}, {
    start: new Date("2026-12-01T03:00:00Z"),
    end: new Date("2026-12-02T03:00:00Z"),
  });
  assert.equal(result.sales.closedDeliveredCount, 1);
  assert.equal(calls.length, 6);
  assert.ok(calls.every((call) => [">=", "<"].includes(call.operator)));
});
