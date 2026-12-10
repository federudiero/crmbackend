// Separación de operación nueva e histórico. No modifica ni elimina Firestore.
// La fecha se fija explícitamente cuando el negocio habilita el nuevo CRM.
export function resolveOperationalStart(raw = process.env.CRM_OPERATION_START_AT) {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(raw.trim())) return null;
  const date = new Date(raw.trim());
  return Number.isFinite(date.getTime()) ? date : null;
}

function millis(value) {
  if (value && typeof value.toMillis === 'function') return value.toMillis();
  if (value && typeof value.toDate === 'function') return value.toDate().getTime();
  if (value && typeof value === 'object' && Number.isFinite(value._seconds)) return value._seconds * 1000;
  const time = new Date(value || 0).getTime();
  return Number.isFinite(time) ? time : 0;
}

export function isNewOperationalContact(row, start) {
  if (!(start instanceof Date) || !Number.isFinite(start.getTime())) return false;
  const opportunityId = String(row?.opportunityId || row?.operationalCycleId || "").trim();
  const opportunityStartedAt = millis(row?.opportunityStartedAt || row?.operationStartedAt);
  if (opportunityId && opportunityStartedAt >= start.getTime()) return true;

  // Compatibilidad hacia atrás para conversaciones creadas después del corte
  // antes de que existiera la identidad explícita de oportunidad. La fecha no
  // alcanza por sí sola para clientes históricos que regresan: esos casos crean
  // un documento operativo nuevo con opportunityId desde el webhook.
  const first = millis(row?.firstInboundAt);
  const created = millis(row?.createdAt);
  return first >= start.getTime() && created >= start.getTime();
}

export function selectOperationalRows(rows, { start, scope = 'current', isAdmin = false } = {}) {
  if (scope === 'historical' && !isAdmin) {
    const error = new Error('Solo administradores pueden consultar el histórico');
    error.statusCode = 403;
    throw error;
  }
  if (scope === 'historical') return start ? rows.filter(row => !isNewOperationalContact(row, start)) : rows;
  return start ? rows.filter(row => isNewOperationalContact(row, start)) : [];
}

export function operationalCoverage(start, scope, total, selected) {
  return {
    scope,
    operationalStartAt: start?.toISOString() || null,
    operationalConfigured: Boolean(start),
    excludedFromView: Math.max(0, total - selected),
    note: !start && scope !== 'historical'
      ? 'Falta configurar CRM_OPERATION_START_AT; no se mezclan los contactos históricos con los nuevos.'
      : scope === 'historical'
        ? 'Vista administrativa del histórico, conservado sin migraciones ni borrados.'
        : 'Operación nueva: oportunidades identificadas desde el corte. Los clientes históricos que regresan conservan su ficha anterior y abren un ciclo independiente.',
  };
}
