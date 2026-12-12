import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RateStore, summarize, RATES_URL } from '../src/renderer/data/rates.js';

const memory = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m };
};
const ok = (json) => async (url) => ({ ok: true, status: 200, json: async () => ({ ...json, _url: url }) });
const ECB = { amount: 1, base: 'EUR', date: '2026-12-11', rates: { USD: 1.25, GBP: 0.8, JPY: 160 } };

test('converts through EUR, in both directions', async () => {
  const r = new RateStore(memory());
  await r.refresh({ fetchImpl: ok(ECB) });
  assert.equal(r.convert(10, 'EUR', 'EUR'), 10);
  assert.equal(r.convert(10, 'EUR', 'USD'), 12.5);
  assert.equal(r.convert(12.5, 'USD', 'EUR'), 10);
  assert.equal(r.convert(12.5, 'USD', 'GBP'), 8);
  assert.equal(r.convert(5, 'XYZ', 'EUR'), null);
  assert.equal(r.date, '2026-12-11');
});

test('no rates yet: only same-currency amounts convert', () => {
  const r = new RateStore(memory());
  assert.equal(r.convert(3, 'USD', 'USD'), 3);
  assert.equal(r.convert(3, 'USD', 'EUR'), null);
});

test('rates are cached, reused for 12 hours, then refreshed', async () => {
  const storage = memory();
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return { ok: true, status: 200, json: async () => ECB }; };
  const t0 = Date.UTC(2026, 11, 11, 10);
  assert.equal(await new RateStore(storage).refresh({ fetchImpl, now: t0 }), true);
  assert.deepEqual(calls, [RATES_URL]);
  // A new app start reads the cache: no fetch within 12 h.
  const again = new RateStore(storage);
  assert.equal(again.convert(10, 'EUR', 'USD'), 12.5);
  assert.equal(await again.refresh({ fetchImpl, now: t0 + 3600e3 }), false);
  assert.equal(calls.length, 1);
  // After 12 h it fetches again; same data → "not changed".
  assert.equal(await again.refresh({ fetchImpl, now: t0 + 13 * 3600e3 }), false);
  assert.equal(calls.length, 2);
});

test('bad responses keep the old rates', async () => {
  const r = new RateStore(memory());
  await r.refresh({ fetchImpl: ok(ECB) });
  await assert.rejects(r.refresh({ force: true, fetchImpl: async () => ({ ok: false, status: 503 }) }));
  await assert.rejects(r.refresh({ force: true, fetchImpl: ok({ date: 'x', rates: { USD: 'lots' } }) }));
  assert.equal(r.convert(10, 'EUR', 'USD'), 12.5);
});

test('a broken cache is ignored', () => {
  const storage = memory();
  storage.setItem('butxaca.rates.v1', '{not json');
  assert.equal(new RateStore(storage).date, null);
});

test('summarize: everything in one currency, missing rates reported', async () => {
  const r = new RateStore(memory());
  await r.refresh({ fetchImpl: ok(ECB) });
  const rows = [
    { category: 'food', amount: 10, currency: 'EUR' },
    { category: 'food', amount: 12.5, currency: 'USD' },
    { category: 'taxi', amount: 1600, currency: 'JPY' },
    { category: 'taxi', amount: 7, currency: 'MXN' }, // no rate
  ];
  const s = summarize(rows, 'EUR', r);
  assert.deepEqual([...s.byCategory], [['food', 20], ['taxi', 10]]);
  assert.equal(s.total, 30);
  assert.equal(s.converted, true);
  assert.deepEqual(s.missing, { MXN: 7 });

  const onlyEur = summarize(rows.slice(0, 1), 'EUR', r);
  assert.equal(onlyEur.converted, false);
  assert.equal(summarize(rows.slice(0, 2), 'USD', r).total, 25);
});
