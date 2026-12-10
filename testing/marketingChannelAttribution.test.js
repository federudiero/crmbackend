import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMarketingPerformance } from '../lib/marketingAnalytics.js';

const ad = { id: '123', accountId: '10', campaignId: '20', name: 'Anuncio' };

test('separación por número receptor y evidencia de atribución real', () => {
  const result = buildMarketingPerformance({
    ads: [ad],
    channelConfig: { centralPhoneId: '111111111', individualPhoneIds: ['222222222'] },
    contacts: [
      { id: 'central', phone: '5493511111111', wabaPhoneId: '111111111', firstReferral: { source_id: '123' }, crmOutcome: 'Vendido' },
      { id: 'seller', phone: '5493512222222', wabaPhoneId: '222222222', firstReferral: { source_id: '999' } },
      { id: 'unknown', phone: '5493513333333', wabaPhoneId: '333333333', firstReferral: { source_id: '123' } },
    ],
  });
  assert.equal(result.channelAttribution.central.attributed, 1);
  assert.equal(result.channelAttribution.central.sold, 1);
  assert.equal(result.channelAttribution.individual.attributed, 0);
  assert.equal(result.channelAttribution.individual.leads, 1);
  assert.equal(result.channelAttribution.unidentified.attributed, 1);
  assert.equal(result.metrics.attributedLeads, 2);
});

test('los números individuales registrados se atribuyen sin número central', () => {
  const result = buildMarketingPerformance({
    contacts: [{ id: 'a', phone: '5493511111111', wabaPhoneId: '222222222' }],
    channelConfig: { individualPhoneIds: ['222222222'] },
  });
  assert.equal(result.channelAttribution.configured, true);
  assert.equal(result.channelAttribution.centralConfigured, false);
  assert.equal(result.channelAttribution.individualConfigured, true);
  assert.equal(result.channelAttribution.central, null);
  assert.equal(result.channelAttribution.unidentified.leads, 0);
  assert.equal(result.channelAttribution.individual.leads, 1);
});

test('los filtros por anuncio se aplican también al desglose por canal', () => {
  const result = buildMarketingPerformance({
    ads: [ad], filters: { adId: '123' },
    channelConfig: { centralPhoneId: '111111111' },
    contacts: [
      { id: 'one', phone: '5493511111111', wabaPhoneId: '111111111', firstReferral: { source_id: '123' } },
      { id: 'two', phone: '5493512222222', wabaPhoneId: '111111111' },
    ],
  });
  assert.equal(result.channelAttribution.central.leads, 1);
  assert.equal(result.metrics.uniqueLeads, 1);
});
