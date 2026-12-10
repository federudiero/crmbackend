const FLOW_ID = "7FR9mJIlSefYsNpY2m0k";
const FLOW_NAME = "Hogarcril Córdoba 2026 - Asistente comercial";
const CATALOG_ID = "aDOwlvPLnav16WlqJxhN";
const CATALOG_NAME = "Hogarcril minorista Córdoba 2026";

export const HOGARCRIL_TARGET = Object.freeze({
  flowId: FLOW_ID,
  flowName: FLOW_NAME,
  catalogId: CATALOG_ID,
  catalogName: CATALOG_NAME,
});

function fail(message, code, details = null) {
  const error = Object.assign(new Error(message), { code });
  if (details) error.details = details;
  throw error;
}

function fold(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function singularToken(token) {
  if (token.length > 5 && token.endsWith("es")) return token.slice(0, -2);
  if (token.length > 4 && token.endsWith("s")) return token.slice(0, -1);
  return token;
}

function productNameIdentity(value) {
  const ignored = new Set(["de", "del", "en", "y"]);
  return fold(value)
    .split(" ")
    .filter((token) => token && !ignored.has(token))
    .map(singularToken)
    .sort()
    .join(" ");
}

export function productIdentity(product = {}) {
  return [
    productNameIdentity(product.name),
    fold(product.presentation),
    fold(product.variant),
  ].join("|");
}

export function reconcileHogarcrilCatalog(previewCatalog, realCatalog) {
  const previewProducts = Array.isArray(previewCatalog?.products) ? previewCatalog.products : [];
  const realProducts = Array.isArray(realCatalog?.products) ? realCatalog.products : [];
  if (previewProducts.length !== 28 || realProducts.length !== 28) {
    fail("La conciliación requiere exactamente los 28 productos esperados", "PRODUCT_COUNT_MISMATCH", {
      previewCount: previewProducts.length,
      realCount: realProducts.length,
    });
  }

  const realByIdentity = new Map();
  for (const product of realProducts) {
    const identity = productIdentity(product);
    const rows = realByIdentity.get(identity) || [];
    rows.push(product);
    realByIdentity.set(identity, rows);
  }

  const usedRealSkus = new Set();
  const mapping = previewProducts.map((source) => {
    const identity = productIdentity(source);
    const candidates = realByIdentity.get(identity) || [];
    if (!candidates.length) {
      fail(`No se encontró una coincidencia para ${source.name} (${source.presentation || "sin presentación"})`, "SKU_MATCH_MISSING", {
        sourceSku: source.sku,
        identity,
      });
    }
    if (candidates.length !== 1) {
      fail(`La coincidencia es ambigua para ${source.name} (${source.presentation || "sin presentación"})`, "SKU_MATCH_AMBIGUOUS", {
        sourceSku: source.sku,
        candidateSkus: candidates.map((item) => item.sku),
        identity,
      });
    }
    const target = candidates[0];
    if (target.active === false) {
      fail(`El producto real ${target.sku} está inactivo`, "SKU_MATCH_INACTIVE", {
        sourceSku: source.sku,
        targetSku: target.sku,
      });
    }
    if (usedRealSkus.has(target.sku)) {
      fail(`El SKU real ${target.sku} quedó asociado más de una vez`, "SKU_MATCH_DUPLICATED", {
        sourceSku: source.sku,
        targetSku: target.sku,
      });
    }
    usedRealSkus.add(target.sku);
    return {
      sourceSku: source.sku,
      targetSku: target.sku,
      name: target.name,
      presentation: target.presentation || "",
      variant: target.variant || "",
      matchedBy: "normalized_name+presentation+variant",
    };
  });

  if (usedRealSkus.size !== realProducts.length) {
    const unmatched = realProducts.filter((product) => !usedRealSkus.has(product.sku)).map((product) => product.sku);
    fail("Quedaron productos reales sin conciliar", "REAL_PRODUCTS_UNMATCHED", { unmatched });
  }
  return mapping;
}

const GROUPS = Object.freeze([
  { id: "blancos", label: "Látex blancos", match: (p) => /l[aá]tex/i.test(p.name) && !/color/i.test(p.name) && !/^combo/i.test(p.name) },
  { id: "colores", label: "Látex color", match: (p) => /l[aá]tex\s+color/i.test(p.name) && !/^combo/i.test(p.name) },
  { id: "membranas", label: "Membranas", match: (p) => /membrana/i.test(p.name) && !/^combo/i.test(p.name) },
  { id: "entonadores", label: "Entonadores", match: (p) => /entonador/i.test(p.name) && !/^combo/i.test(p.name) },
  { id: "combos", label: "Combos", match: (p) => /^combo/i.test(p.name) || p.isCombo === true },
]);

export function hogarcrilProductOptionLabel(product) {
  const full = `${product.name || product.sku} ${product.presentation || ""}`.replace(/\s+/g, " ").trim();
  if (full.length <= 24) return full;
  const tokens = new Set(fold(product.name).split(" "));
  let label = "";
  if (tokens.has("combo")) {
    if (tokens.has("eco") && tokens.has("sellador")) label = "Eco completo";
    else if (tokens.has("eco") && tokens.has("enduido")) label = "Eco + rodillo + enduido";
    else if (tokens.has("eco")) label = "Eco + rodillo";
    else if (tokens.has("premium")) label = "Premium + kit";
    else if (tokens.has("lavable")) label = "Lavable + kit";
    else if (tokens.has("superior")) label = "Superior + kit";
    else if (tokens.has("poliuretanica")) label = "Mem. poli + kit";
    else if (tokens.has("liquida")) label = "Mem. líquida + kit";
    else if (tokens.has("pasta")) label = "Mem. pasta + kit";
    else if (tokens.has("caucho")) label = "Mem. caucho + rodillo";
  } else if (tokens.has("membrana") && tokens.has("poliuretanica")) {
    label = `Mem. Poliuretánica ${product.presentation || ""}`.trim();
  }
  if (!label || label.length > 24) {
    fail(`No hay una etiqueta inequívoca de hasta 24 caracteres para ${product.sku}`, "OPTION_LABEL_TOO_LONG", {
      sku: product.sku,
      candidate: full,
    });
  }
  return label;
}

const question = (id, prompt, type, extra = {}) => ({ id, key: id, prompt, type, required: true, ...extra });
const option = (id, label, value, nextQuestionId) => ({ id, label, value, nextQuestionId });

export function makeHogarcrilFlow(catalog) {
  if (!catalog || catalog.active === false || catalog.currency !== "ARS" || !Array.isArray(catalog.products)) {
    fail("Catálogo activo ARS inválido", "CATALOG_INVALID");
  }
  const products = catalog.products.filter((product) => product.active !== false);
  if (products.length !== 28) fail("El catálogo real debe conservar sus 28 productos activos", "ACTIVE_PRODUCT_COUNT_MISMATCH");

  const skus = new Set();
  const partition = new Map(GROUPS.map((group) => [group.id, []]));
  for (const product of products) {
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(product.sku || "")) fail(`SKU no válido: ${product.name}`, "CATALOG_SKU_INVALID");
    if (skus.has(product.sku)) fail(`SKU repetido: ${product.sku}`, "CATALOG_SKU_DUPLICATED");
    skus.add(product.sku);
    if (!Number.isSafeInteger(product.price) || product.price <= 0) fail(`Precio inválido para ${product.sku}`, "CATALOG_PRICE_INVALID");
    const matches = GROUPS.filter((group) => group.match(product));
    if (matches.length !== 1) fail(`Producto sin clasificación inequívoca: ${product.name} (${product.sku})`, "CATALOG_GROUP_AMBIGUOUS");
    partition.get(matches[0].id).push(product);
  }
  for (const [groupId, rows] of partition) {
    if (rows.length > 10) fail(`La categoría ${groupId} supera las 10 opciones permitidas`, "OPTION_COUNT_EXCEEDED");
    const labels = rows.map(hogarcrilProductOptionLabel);
    if (new Set(labels).size !== labels.length) fail(`La categoría ${groupId} tiene etiquetas ambiguas`, "OPTION_LABEL_AMBIGUOUS", { labels });
  }

  const activeGroups = GROUPS.filter((group) => partition.get(group.id).length);
  const questions = [];
  const quoteItems = [];
  for (let slot = 1; slot <= 3; slot += 1) {
    const categoryId = `categoria_${slot}`;
    const quantityId = `cantidad_${slot}`;
    const nextAfterQuantity = slot < 3 ? `agregar_${slot}` : "nombre_cliente";
    questions.push(question(categoryId, `Producto ${slot}: ¿qué tipo buscás?`, "list", {
      options: activeGroups.map((group, index) => option(`cat_${slot}_${index}`, group.label, group.id, `sku_${group.id}_${slot}`)),
    }));
    const skuAnswerKeys = [];
    for (const group of activeGroups) {
      const skuQuestionId = `sku_${group.id}_${slot}`;
      skuAnswerKeys.push(skuQuestionId);
      questions.push(question(skuQuestionId, `Elegí el producto de ${group.label}.`, "list", {
        options: partition.get(group.id).map((product, index) => option(
          `sku_${slot}_${group.id}_${index + 1}`,
          hogarcrilProductOptionLabel(product),
          product.sku,
          quantityId
        )),
      }));
    }
    questions.push(question(quantityId, `¿Cuántas unidades del producto ${slot} necesitás?`, "number", {
      validation: { min: 1, max: 10000 },
      nextQuestionId: nextAfterQuantity,
    }));
    quoteItems.push({ skuAnswerKeys, quantityAnswerKey: quantityId });
    if (slot < 3) {
      questions.push(question(`agregar_${slot}`, "¿Querés agregar otro producto?", "buttons", {
        options: [
          option(`si_${slot}`, "Sí", "si", `categoria_${slot + 1}`),
          option(`no_${slot}`, "No", "no", "nombre_cliente"),
        ],
      }));
    }
  }
  questions.push(
    question("nombre_cliente", "¿A nombre de quién preparamos la solicitud?", "text", {
      validation: { minLength: 2, maxLength: 120 }, nextQuestionId: "localidad",
    }),
    question("localidad", "¿En qué localidad necesitás recibir o retirar?", "text", {
      validation: { minLength: 2, maxLength: 160 }, nextQuestionId: "color_observaciones",
    }),
    question("color_observaciones", "Si elegiste látex color o entonador, indicá el color. ¿Alguna otra aclaración?", "text", {
      validation: { minLength: 2, maxLength: 240 },
    })
  );

  return {
    schemaVersion: 1,
    name: FLOW_NAME,
    description: `Venta asistida con hasta 3 productos del catálogo ${catalog.name}. Precios dinámicos; stock, envío y condiciones sujetos a verificación.`,
    welcomeMessage: "¡Hola! Soy el asistente comercial de Hogarcril Córdoba. Te ayudo a elegir hasta tres productos y preparar una cotización estimada. También podés pedir un vendedor.",
    closingMessage: "Gracias. Registramos tu solicitud y un vendedor verificará disponibilidad, envío y condiciones antes de coordinar el pedido.",
    invalidMessage: "No pude interpretar tu respuesta. Elegí una opción o escribí 'asesor' para solicitar atención humana.",
    startQuestionId: "categoria_1",
    maxAttempts: 3,
    catalogQuote: { enabled: true, items: quoteItems },
    confirmation: {
      enabled: true,
      prompt: "Revisá los productos, cantidades, precios y datos. ¿Confirmás la solicitud? Stock, envío y condiciones quedan sujetos a verificación del vendedor.",
      confirmLabel: "Confirmar datos",
      editLabel: "Modificar datos",
    },
    transfer: {
      onComplete: true,
      humanKeywords: ["asesor", "asesora", "vendedor", "vendedora", "humano", "humana", "persona", "hablar con alguien"],
      message: "Tu solicitud pasó al equipo comercial para verificar los detalles y continuar la coordinación.",
    },
    questions,
  };
}

export function buildHogarcrilDraftUpdate(flow, expectedRevision = 1) {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) fail("Revisión esperada inválida", "EXPECTED_REVISION_INVALID");
  return {
    action: "chatbot_flow_update",
    flowId: FLOW_ID,
    expectedRevision,
    businessPhoneId: "",
    flow,
  };
}
