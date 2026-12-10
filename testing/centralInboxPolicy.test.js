import test from 'node:test';
import assert from 'node:assert/strict';
import { centralInboxConfig, shouldCaptureCentralInbound, centralInboundRecord } from '../lib/centralInboxPolicy.js';
const config = { CRM_CENTRAL_PHONE_ID: '123456789012', CRM_CENTRAL_MESSAGE_STORAGE_ENABLED: 'true' };
test('no almacena nada sin configuración explícita', () => {
  assert.equal(centralInboxConfig({}).captureEnabled, false);
  assert.equal(centralInboxConfig({ CRM_CENTRAL_PHONE_ID: 'abc', CRM_CENTRAL_MESSAGE_STORAGE_ENABLED: 'true' }).captureEnabled, false);
  assert.equal(centralInboxConfig(config).humanSendEnabled, false);
});
test('solo captura en la línea central con operación nueva', () => {
  assert.equal(shouldCaptureCentralInbound({ env: config, phoneId: '123456789012', operational: true }), true);
  assert.equal(shouldCaptureCentralInbound({ env: config, phoneId: '222222222222', operational: true }), false);
  assert.equal(shouldCaptureCentralInbound({ env: config, phoneId: '123456789012', operational: false }), false);
});
test('proyecta texto y botón sin conservar el payload original ni multimedia', () => {
  const timestamp = new Date('2026-11-24T12:00:00Z');
  assert.deepEqual(centralInboundRecord({ type: 'text', text: { body: ' Hola ' }, raw: { secret: 'x' } }, timestamp), { direction:'in', type:'text', text:'Hola', timestamp, source:'central_cloud_api' });
  assert.equal(centralInboundRecord({type:'image',image:{id:'secret'}}, timestamp).text, undefined);
  assert.equal(centralInboundRecord({type:'interactive',interactive:{button_reply:{title:'Confirmar'}}}, timestamp).text,'Confirmar');
});
