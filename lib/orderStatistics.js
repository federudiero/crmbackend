const TIME_ZONE = "America/Argentina/Buenos_Aires";
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

const clean = (value, maximum = 300) => String(value ?? "").trim().slice(0, maximum);
const email = (value) => clean(value, 200).toLowerCase();
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;

function fail(message, statusCode = 500, code = "ORDER_STATISTICS_ERROR") {
  return Object.assign(new Error(message), { statusCode, code });
}

function dayKey(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function nextDayKey(value) {
  if (!DAY_KEY.test(value)) return "";
  const [year, month, day] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

export function orderStatisticsDayRange(range = {}) {
  const start = range.start instanceof Date ? range.start : (range.start ? new Date(range.start) : null);
  const end = range.end instanceof Date ? range.end : (range.end ? new Date(range.end) : null);
  const startKey = start && !Number.isNaN(start.getTime()) ? dayKey(start) : null;
  const lastIncludedKey = end && !Number.isNaN(end.getTime()) ? dayKey(new Date(end.getTime() - 1)) : null;
  return {
    startKey: startKey || null,
    endKeyExclusive: lastIncludedKey ? nextDayKey(lastIncludedKey) : null,
  };
}

function identity(value, fallback) {
  const uid = clean(value?.uid, 180);
  const normalizedEmail = email(value?.email);
  const name = clean(value?.name, 200);
  return {
    key: uid || normalizedEmail || fallback,
    uid: uid || null,
    email: normalizedEmail || null,
    name: name || normalizedEmail || uid || fallback,
  };
}

function actorScope(actor, filters = {}) {
  if (actor?.role === "repartidor") {
    throw fail("El rol repartidor no tiene acceso a estadísticas administrativas", 403, "FORBIDDEN");
  }
  if (!actor?.uid || !actor?.email) throw fail("Usuario sin acceso a estadísticas", 403, "FORBIDDEN");
  if (!actor.isAdmin) return { uid: clean(actor.uid, 180), email: email(actor.email) };
  const selected = clean(filters.seller, 200);
  return selected && selected !== "all"
    ? { uid: selected, email: email(selected) }
    : null;
}

function belongsToSeller(value, scope) {
  if (!scope) return true;
  return clean(value?.uid, 180) === scope.uid || email(value?.email) === scope.email;
}

function dataOf(document) {
  if (!document) return {};
  return typeof document.data === "function" ? (document.data() || {}) : (document.data || document);
}

function idOf(document, data) {
  return clean(document?.id || data?.orderId, 300);
}

function addMoney(current, value) {
  const next = current + value;
  if (!Number.isSafeInteger(next)) throw fail("El acumulado monetario excede el rango seguro");
  return next;
}

function group(map, descriptor, amountCents, units) {
  const current = map.get(descriptor.key) || { ...descriptor, orders: 0, grossAmountCents: 0, units: 0 };
  current.orders += 1;
  current.grossAmountCents = addMoney(current.grossAmountCents, amountCents);
  current.units = addMoney(current.units, units);
  map.set(descriptor.key, current);
}

function sortedGroups(map) {
  return [...map.values()].sort((left, right) =>
    right.grossAmountCents - left.grossAmountCents || left.key.localeCompare(right.key, "es")
  );
}

function validSale(data, documentId) {
  if (data.source !== "orders_module" || data.currency !== "ARS") return false;
  if (!DAY_KEY.test(clean(data.deliveryDateKey, 10))) return false;
  if (!documentId || clean(data.orderId, 300) !== documentId) return false;
  if (!positiveInteger(data.amountCents) || !Array.isArray(data.items) || data.items.length === 0) return false;
  let itemTotal = 0;
  for (const item of data.items) {
    if (!clean(item?.productId, 300) || !positiveInteger(item?.quantity)) return false;
    if (!positiveInteger(item?.unitPriceCents) || !positiveInteger(item?.lineTotalCents)) return false;
    if (item.unitPriceCents * item.quantity !== item.lineTotalCents) return false;
    if (!Number.isSafeInteger(itemTotal + item.lineTotalCents)) return false;
    itemTotal += item.lineTotalCents;
  }
  const hasPaymentSnapshot = data.paymentMethod && typeof data.paymentMethod === "object";
  if (!hasPaymentSnapshot) return itemTotal === Number(data.amountCents);
  const productSubtotalCents = Number(data.productSubtotalCents);
  const surchargeCents = Number(data.surchargeCents);
  const basisPoints = Number(data.paymentMethod.surchargeBasisPoints);
  if (!Number.isSafeInteger(productSubtotalCents) || productSubtotalCents <= 0 || productSubtotalCents !== itemTotal) return false;
  if (!Number.isSafeInteger(surchargeCents) || surchargeCents < 0) return false;
  if (!Number.isSafeInteger(basisPoints) || basisPoints < 0 || basisPoints > 10_000) return false;
  const expectedSurcharge = Number((BigInt(productSubtotalCents) * BigInt(basisPoints) + 5000n) / 10_000n);
  return surchargeCents === expectedSurcharge && productSubtotalCents + surchargeCents === Number(data.amountCents);
}

export function buildOrderStatistics({ sales = [], orders = [], closures = [], actor, filters = {}, range = {} } = {}) {
  const scope = actorScope(actor, filters);
  const dayRange = orderStatisticsDayRange(range);
  const inSelectedDays = (value) => {
    const key = clean(value, 10);
    if (!DAY_KEY.test(key)) return false;
    if (dayRange.startKey && key < dayRange.startKey) return false;
    if (dayRange.endKeyExclusive && key >= dayRange.endKeyExclusive) return false;
    return true;
  };

  const byDay = new Map();
  const bySeller = new Map();
  const byDriver = new Map();
  const byProduct = new Map();
  const seenOrderIds = new Set();
  let grossAmountCents = 0;
  let units = 0;
  let rejectedSales = 0;

  for (const document of sales) {
    const data = dataOf(document);
    const documentId = idOf(document, data);
    if (!inSelectedDays(data.deliveryDateKey) || !belongsToSeller(data.seller, scope)) continue;
    if (seenOrderIds.has(data.orderId) || !validSale(data, documentId)) {
      rejectedSales += 1;
      continue;
    }
    seenOrderIds.add(data.orderId);
    const amount = Number(data.amountCents);
    const saleUnits = data.items.reduce((total, item) => addMoney(total, item.quantity), 0);
    grossAmountCents = addMoney(grossAmountCents, amount);
    units += saleUnits;
    group(byDay, { key: data.deliveryDateKey, deliveryDateKey: data.deliveryDateKey }, amount, saleUnits);
    group(bySeller, identity(data.seller, "Sin vendedor"), amount, saleUnits);
    group(byDriver, identity(data.delivery, "Sin repartidor"), amount, saleUnits);
    for (const item of data.items) {
      const productId = clean(item.productId, 300);
      const product = byProduct.get(productId) || {
        key: productId,
        productId,
        sku: clean(item.skuSnapshot, 100) || null,
        name: clean(item.nameSnapshot, 200) || productId,
        orders: 0,
        quantity: 0,
        grossAmountCents: 0,
      };
      product.orders += 1;
      product.quantity = addMoney(product.quantity, item.quantity);
      product.grossAmountCents = addMoney(product.grossAmountCents, item.lineTotalCents);
      byProduct.set(productId, product);
    }
  }

  const closedOrders = [];
  for (const document of orders) {
    const data = dataOf(document);
    if (!inSelectedDays(data.deliveryDateKey) || !belongsToSeller(data.seller, scope)) continue;
    if (data.cashStatus !== "closed" || data.locked !== true || data.closureId !== data.deliveryDateKey) continue;
    if (!["delivered", "not_delivered"].includes(data.fulfillmentStatus)) continue;
    closedOrders.push(data);
  }
  const deliveredCount = closedOrders.filter((order) => order.fulfillmentStatus === "delivered").length;
  const notDeliveredCount = closedOrders.filter((order) => order.fulfillmentStatus === "not_delivered").length;
  const closureIds = new Set(closedOrders.map((order) => clean(order.closureId, 10)).filter(Boolean));
  let cashClosuresCount = closureIds.size;
  if (!scope) {
    cashClosuresCount = new Set(closures.map((document) => dataOf(document))
      .filter((closure) => closure.source === "orders_module" && closure.status === "closed" && inSelectedDays(closure.deliveryDateKey))
      .map((closure) => closure.deliveryDateKey)).size;
  }

  const closedDeliveredCount = seenOrderIds.size;
  return {
    sales: {
      closedDeliveredCount,
      grossAmountCents,
      currency: "ARS",
      units,
      averageTicketCents: closedDeliveredCount ? Math.round(grossAmountCents / closedDeliveredCount) : 0,
    },
    operations: {
      closedOrderCount: closedOrders.length,
      deliveredCount,
      notDeliveredCount,
      deliveryRatePercent: closedOrders.length ? (deliveredCount / closedOrders.length) * 100 : 0,
      cashClosuresCount,
    },
    breakdowns: {
      byDay: sortedGroups(byDay).sort((left, right) => left.deliveryDateKey.localeCompare(right.deliveryDateKey)),
      bySeller: sortedGroups(bySeller),
      byDriver: sortedGroups(byDriver),
      byProduct: [...byProduct.values()].sort((left, right) =>
        right.grossAmountCents - left.grossAmountCents || left.key.localeCompare(right.key, "es")
      ),
    },
    dimensions: {
      operationalDate: "deliveryDateKey",
      confirmationTimestamp: "closedAt",
      timeZone: TIME_ZONE,
      startDayInclusive: dayRange.startKey,
      endDayExclusive: dayRange.endKeyExclusive,
    },
    coverage: {
      exact: true,
      truncated: false,
      pagination: "none_exact_range_query",
      acceptedSales: closedDeliveredCount,
      rejectedSales,
      scannedSales: sales.length,
      scannedOrders: orders.length,
      scannedClosures: closures.length,
    },
  };
}

async function exactRangeQuery(database, collectionName, dayRange) {
  let query = database.collection(collectionName);
  if (dayRange.startKey) query = query.where("deliveryDateKey", ">=", dayRange.startKey);
  if (dayRange.endKeyExclusive) query = query.where("deliveryDateKey", "<", dayRange.endKeyExclusive);
  return query.get();
}

export function createOrderStatisticsService({ database }) {
  if (!database?.collection) throw new Error("Firestore no disponible para estadísticas de pedidos");
  return async function getOrderStatistics(actor, filters = {}, range = {}) {
    actorScope(actor, filters);
    const dayRange = orderStatisticsDayRange(range);
    const [salesSnapshot, ordersSnapshot, closuresSnapshot] = await Promise.all([
      exactRangeQuery(database, "orderSales", dayRange),
      exactRangeQuery(database, "orders", dayRange),
      exactRangeQuery(database, "cashClosures", dayRange),
    ]);
    return buildOrderStatistics({
      sales: salesSnapshot.docs,
      orders: ordersSnapshot.docs,
      closures: closuresSnapshot.docs,
      actor,
      filters,
      range,
    });
  };
}

export const orderStatisticsInternals = { TIME_ZONE, dayKey, nextDayKey, actorScope, validSale };
