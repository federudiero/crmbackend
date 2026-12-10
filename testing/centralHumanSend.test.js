import test from 'node:test';
import assert from 'node:assert/strict';
import { centralHumanSendConfig, validateCentralHumanDraft, validateCentralHumanRequestId, postCentralHumanText } from '../lib/centralHumanSend.js';

const configured = {
  CRM_CENTRAL_PHONE_ID: '123456789012',
  CRM_CENTRAL_HUMAN_ALLOWED_PHONE_IDS: '123456789012',
  CRM_CENTRAL_HUMAN_SEND_ENABLED: 'true',
  CRM_CENTRAL_MESSAGE_STORAGE_ENABLED: 'true',
  CRM_CENTRAL_HUMAN_META_TOKEN: 'fake-test-token',
  META_GRAPH_API_VERSION: 'v23.0',
};

test('apagado por defecto y no acepta otro número', () => {
  assert.equal(centralHumanSendConfig({}).enabled, false);
  assert.equal(centralHumanSendConfig({ ...configured, CRM_CENTRAL_HUMAN_ALLOWED_PHONE_IDS: '999999999999' }).enabled, false);
  assert.equal(centralHumanSendConfig(configured).enabled, true);
});

test('valida longitud y ventana de 24 horas', () => {
  const now = Date.parse('2026-11-24T14:00:00Z');
  assert.equal(validateCentralHumanDraft({ text: ' Hola ', lastInboundAt: new Date(now-60000), now }), 'Hola');
  assert.throws(() => validateCentralHumanDraft({ text:'', lastInboundAt: new Date(now), now }), { statusCode: 422 });
  assert.throws(() => validateCentralHumanDraft({ text:'hola', lastInboundAt: new Date(now-86400000), now }), { statusCode: 409 });
});

test('requiere idempotencia de solicitud', () => {
  assert.equal(validateCentralHumanRequestId('abcdefghijklmnop'), 'abcdefghijklmnop');
  assert.throws(() => validateCentralHumanRequestId('1'), { statusCode: 422 });
});

test('nunca invoca Meta sin habilitación y filtra el destinatario', async () => {
  let calls = 0;
  await assert.rejects(postCentralHumanText({phoneId:'123456789012',recipient:'5493511234567',text:'hola',env:{},fetchImpl:async()=>{calls++;}}), { statusCode:503 });
  assert.equal(calls,0);
  const out = await postCentralHumanText({
    phoneId:'123456789012', recipient:'+5493511234567', text:'hola',env:configured,
    fetchImpl:async (url,options)=>{
      calls++;
      assert.match(url,/\/123456789012\/messages$/);
      assert.equal(JSON.parse(options.body).to,'5493511234567');
      return {ok:true,json:async()=>({messages:[{id:'wamid.test123'}]})};
    }
  });
  assert.equal(out.messageId,'wamid.test123');
  assert.equal(calls,1);
});
