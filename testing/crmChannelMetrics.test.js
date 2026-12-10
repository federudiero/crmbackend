import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCrmChannelMetrics } from '../lib/crmChannelMetrics.js';

const records = [
  { id: '1', wabaPhoneId: '11111111', gestionStatus: 'vendido', sold: true, chatbotOrderConfirmed: true, hasConfirmedResponse: true, firstResponseTimeSeconds: 90 },
  { id: '2', wabaPhoneId: '22222222', gestionStatus: 'pendiente', isReturningCustomer: true },
  { id: '3', businessPhoneId: '22222222', gestionStatus: 'atendido', hasConfirmedResponse: true, firstResponseTimeSeconds: 300 },
  { id: '4', gestionStatus: 'nuevo' },
];

test('separa central, individuales y teléfono sin identificar', () => {
  const result = buildCrmChannelMetrics(records, '11111111', ['22222222']);
  assert.equal(result.central.opportunities, 1);
  assert.equal(result.central.ordersConfirmedByCustomer, 1);
  assert.equal(result.individual.opportunities, 2);
  assert.equal(result.individual.returningContacts, 1);
  assert.equal(result.individual.verifiedResponses, 1);
  assert.equal(result.individual.responseAverageSeconds, 300);
  assert.equal(result.unidentified.opportunities, 1);
  assert.deepEqual(result.individualByPhone.map(p => p.phoneId), ['22222222']);
});

test('los números individuales funcionan sin número central', () => {
  const result = buildCrmChannelMetrics(records, '', ['22222222']);
  assert.equal(result.configured, true);
  assert.equal(result.centralConfigured, false);
  assert.equal(result.individualConfigured, true);
  assert.equal(result.central, null);
  assert.equal(result.individual.opportunities, 2);
  assert.equal(result.unidentified.opportunities, 2);
  assert.deepEqual(result.individualPhoneIds, ['22222222']);
});

test('un canal no configurado no devuelve contadores cero', () => {
  const result = buildCrmChannelMetrics(records, '', []);
  assert.equal(result.configured, false);
  assert.equal(result.central, null);
  assert.equal(result.individual, null);
  assert.equal(result.unidentified.opportunities, 4);
});

test('sin respuestas verificadas no inventa cero segundos', () => {
  const result = buildCrmChannelMetrics([{ wabaPhoneId: '22222222', firstResponseTimeSeconds: 0 }], '11111111', ['22222222']);
  assert.equal(result.individual.responseAverageSeconds, null);
  assert.equal(result.individual.withoutVerifiedResponse, 1);
});

test('un número no registrado no figura como número de vendedor', () => {
  const result = buildCrmChannelMetrics([{ wabaPhoneId: '99999999', gestionStatus: 'nuevo' }], '11111111', ['22222222']);
  assert.equal(result.individual.opportunities, 0);
  assert.equal(result.unidentified.opportunities, 1);
});

test('una respuesta verificada sin duración no equivale a respuesta instantánea', () => {
  const result = buildCrmChannelMetrics([{ wabaPhoneId: '22222222', hasConfirmedResponse: true, firstResponseTimeSeconds: null }], '11111111', ['22222222']);
  assert.equal(result.individual.responseAverageSeconds, null);
});
