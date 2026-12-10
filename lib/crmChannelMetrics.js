// Indicadores por canal calculados sobre las oportunidades accesibles al actor.
// No usa los 500 contactos de vista previa ni interpreta teléfonos sin identificar.
function phoneIdFor(row) {
  return String(row?.wabaPhoneId || row?.businessPhoneId || row?.phoneNumberId || '').trim();
}

function summarize(rows) {
  const responses = rows.filter((row) => row.hasConfirmedResponse === true);
  return {
    opportunities: rows.length,
    newContacts: rows.filter((row) => row.isReturningCustomer !== true).length,
    returningContacts: rows.filter((row) => row.isReturningCustomer === true).length,
    verifiedResponses: responses.length,
    withoutVerifiedResponse: rows.filter((row) => !row.hasConfirmedResponse).length,
    pending: rows.filter((row) => ['nuevo', 'pendiente'].includes(row.gestionStatus)).length,
    ordersConfirmedByCustomer: rows.filter((row) => row.chatbotOrderConfirmed === true).length,
    sold: rows.filter((row) => row.sold === true).length,
    responseAverageSeconds: (() => {
      const verified = responses
        .filter((row) => row.firstResponseTimeSeconds !== null && row.firstResponseTimeSeconds !== undefined && row.firstResponseTimeSeconds !== "")
        .map((row) => Number(row.firstResponseTimeSeconds))
        .filter((seconds) => Number.isFinite(seconds) && seconds >= 0 && seconds < 86400 * 30);
      return verified.length ? verified.reduce((total, seconds) => total + seconds, 0) / verified.length : null;
    })(),
  };
}

export function buildCrmChannelMetrics(rows = [], centralPhoneId = null, individualPhoneIds = []) {
  const centralId = String(centralPhoneId || '').trim();
  const registeredIndividualIds = new Set(individualPhoneIds
    .map((id) => String(id || '').trim())
    .filter((id) => /^\d{8,25}$/.test(id) && id !== centralId));
  const centralConfigured = /^\d{8,25}$/.test(centralId);
  const individualConfigured = registeredIndividualIds.size > 0;
  const central = [];
  const individual = [];
  const unidentified = [];
  const byPhone = new Map();
  for (const row of rows) {
    const phoneId = phoneIdFor(row);
    if (!phoneId) {
      unidentified.push(row);
      continue;
    }
    if (centralConfigured && phoneId === centralId) {
      central.push(row);
      continue;
    }
    if (registeredIndividualIds.has(phoneId)) {
      individual.push(row);
      if (!byPhone.has(phoneId)) byPhone.set(phoneId, []);
      byPhone.get(phoneId).push(row);
      continue;
    }
    unidentified.push(row);
  }
  return {
    configured: centralConfigured || individualConfigured,
    centralConfigured,
    individualConfigured,
    central: centralConfigured ? summarize(central) : null,
    individual: individualConfigured ? summarize(individual) : null,
    unidentified: summarize(unidentified),
    individualPhoneIds: [...registeredIndividualIds].sort(),
    individualByPhone: [...byPhone.entries()].map(([phoneId, items]) => ({
      phoneId,
      ...summarize(items),
    })).sort((a, b) => b.opportunities - a.opportunities),
    complete: centralConfigured && individualConfigured,
    note: centralConfigured || individualConfigured
      ? 'Indicadores calculados de forma independiente sobre canales configurados y oportunidades accesibles. Números no identificados o no autorizados quedan separados.'
      : 'No hay un número central configurado ni números individuales verificados y autorizados para clasificar oportunidades.',
  };
}
