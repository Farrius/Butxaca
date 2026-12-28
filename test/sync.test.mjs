import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocalStore } from '../src/renderer/data/store.js';
import { CategoryStore } from '../src/renderer/data/categories.js';
import { Cloud } from '../src/renderer/data/cloud.js';
import { Sync } from '../src/renderer/data/sync.js';

const SYNC_KEY = 'butxaca.sync.v1';
const EXPENSES_KEY = 'butxaca.expenses.v1';

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

/** A pretend account in the cloud, shared by the devices of a test. */
function account() {
  return { docs: new Map(), seq: 0, offline: false, beforePush: null, sent: 0 };
}

function device(acc, clock, uid = 'me') {
  const storage = memoryStorage();
  const store = new LocalStore(storage);
  const categories = new CategoryStore(storage);
  const check = () => { if (acc.offline) throw new Error('offline'); };
  const cloud = {
    user: { uid },
    async pull(_, cursor) {
      check();
      return { items: [...acc.docs.values()].filter((d) => d.seq > (cursor ?? 0)).map(({ seq, ...d }) => d), cursor: acc.seq };
    },
    async push(_, items, onSaved) {
      check();
      await acc.beforePush?.();
      for (const it of items) acc.docs.set(it.key, { ...it, seq: ++acc.seq });
      acc.sent += items.length;
      if (items.length) onSaved(items);
    },
  };
  const sync = new Sync({ store, categories, cloud, now: () => clock.t });
  const add = (note) => store.add({ date: '2026-12-28', category: 'food', amount: 5, currency: 'EUR', note });
  return { storage, store, categories, cloud, sync, add, notes: () => store.rows().map((r) => r.note).sort() };
}

const clockNow = () => ({ t: Date.now() + 1000 });

test('two devices with their own expenses end up with all of them', async () => {
  const acc = account(); const clock = clockNow();
  const a = device(acc, clock); const b = device(acc, clock);
  await a.add('phone'); await b.add('laptop');
  a.sync.link('me'); await a.sync.run();
  b.sync.link('me'); assert.equal(await b.sync.run(), true);
  await a.sync.run();
  assert.deepEqual(a.notes(), ['laptop', 'phone']);
  assert.deepEqual(b.notes(), ['laptop', 'phone']);
  assert.equal(a.sync.pending, 0);
  assert.equal(await a.sync.run(), false);
});

test('deleting travels, undo brings it back, and a deleted expense does not return', async () => {
  const acc = account(); const clock = clockNow();
  const a = device(acc, clock); const b = device(acc, clock);
  const row = await a.add('x');
  for (const d of [a, b]) { d.sync.link('me'); await d.sync.run(); }
  clock.t += 1000; await b.store.remove(row.id); await b.sync.run();
  await a.sync.run(); await b.sync.run();
  assert.deepEqual(a.notes(), []); assert.deepEqual(b.notes(), []);
  clock.t += 1000; await b.store.restore(row); await b.sync.run(); await a.sync.run();
  assert.deepEqual(a.notes(), ['x']);
});

test('changes made offline or signed out are sent later', async () => {
  const acc = account(); const clock = clockNow();
  const a = device(acc, clock); const b = device(acc, clock);
  for (const d of [a, b]) { d.sync.link('me'); await d.sync.run(); }
  acc.offline = true;
  await a.add('underground');
  await assert.rejects(a.sync.run());
  assert.equal(a.sync.pending, 1);
  acc.offline = false; a.cloud.user = null;
  await a.add('signed out'); a.sync.track();
  assert.equal(await a.sync.run(), false);
  a.cloud.user = { uid: 'me' };
  await a.sync.run(); await b.sync.run();
  assert.deepEqual(b.notes(), ['signed out', 'underground']);
});

test('an expense added while syncing is not lost', async () => {
  const acc = account(); const clock = clockNow();
  const a = device(acc, clock);
  await a.add('one'); a.sync.link('me');
  acc.beforePush = async () => { acc.beforePush = null; await a.add('two'); a.sync.track(); };
  await a.sync.run();
  assert.equal(a.sync.pending, 1);
  await a.sync.run();
  assert.equal([...acc.docs.keys()].filter((k) => k.startsWith('expense~')).length, 2);
  assert.deepEqual(a.notes(), ['one', 'two']);
});

test('a new device gets customised categories, order and currency, and its defaults do not overwrite them', async () => {
  const acc = account(); const clock = clockNow();
  const a = device(acc, clock); const b = device(acc, clock);
  a.categories.update('food', { label: 'Menjar' });
  a.categories.remove('taxi');
  const pets = a.categories.add({ label: 'Pets', icon: '🐶' });
  a.categories.reorder([pets.id, 'food']);
  a.store.saveSettings({ currency: 'CHF' });
  a.sync.link('me'); await a.sync.run();
  b.sync.link('me'); await b.sync.run(); await a.sync.run();
  for (const d of [a, b]) {
    assert.deepEqual(d.categories.active().slice(0, 2).map((c) => c.label), ['Pets', 'Menjar']);
    assert.ok(!d.categories.active().some((c) => c.id === 'taxi'));
    assert.equal(d.store.getSettings().currency, 'CHF');
  }
  assert.deepEqual(b.categories.items.map((c) => c.id), a.categories.items.map((c) => c.id));
});

test('the latest edit of the same category wins, whichever syncs first', async () => {
  const acc = account(); const clock = clockNow();
  const a = device(acc, clock); const b = device(acc, clock);
  for (const d of [a, b]) { d.sync.link('me'); await d.sync.run(); }
  clock.t += 1000; a.categories.update('food', { label: 'Old' }); a.sync.track();
  clock.t += 1000; b.categories.update('food', { label: 'New' }); b.sync.track();
  await b.sync.run(); await a.sync.run(); await b.sync.run();
  assert.equal(a.categories.get('food').label, 'New');
  assert.equal(b.categories.get('food').label, 'New');
});

test('if the browser loses the saved data, the account restores it instead of being emptied', async () => {
  const acc = account(); const clock = clockNow();
  const a = device(acc, clock);
  await a.add('x'); a.categories.add({ label: 'Pets' });
  a.sync.link('me'); await a.sync.run();
  for (const damage of [() => a.storage.removeItem(EXPENSES_KEY), () => a.storage.setItem(EXPENSES_KEY, '[{"id'), () => a.storage.removeItem('butxaca.categories.v1')]) {
    damage(); clock.t += 1000; await a.sync.run();
    assert.deepEqual(a.notes(), ['x']);
    assert.ok(a.categories.active().some((c) => c.label === 'Pets'));
    assert.ok(![...acc.docs.values()].some((d) => d.deleted));
  }
});

test('nothing is sent again when nothing changed', async () => {
  const acc = account(); const clock = clockNow();
  const a = device(acc, clock); const b = device(acc, clock);
  for (let i = 0; i < 20; i++) await a.add(String(i));
  a.categories.add({ label: 'Pets' }); b.categories.add({ label: 'Books' });
  for (const d of [a, b, a, b]) { d.sync.link('me'); await d.sync.run(); }
  const { sent } = acc;
  for (const d of [a, b, a, b]) await d.sync.run();
  assert.equal(acc.sent, sent);
  assert.deepEqual(a.categories.items.map((c) => c.id).sort(), b.categories.items.map((c) => c.id).sort());
});

test('another account does not get this device\'s data', async () => {
  const acc = account(); const clock = clockNow();
  const a = device(acc, clock);
  await a.add('mine'); a.sync.link('me'); await a.sync.run();
  const { sent } = acc;
  a.cloud.user = { uid: 'other' };
  assert.equal(await a.sync.run(), false);
  assert.equal(acc.sent, sent);
  a.sync.clearDevice();
  assert.deepEqual(a.notes(), []); assert.equal(a.storage.getItem(SYNC_KEY), null);
});

// ---------- Sign-in ----------
const CONFIG = { apiKey: 'k', projectId: 'p', clientId: 'c' };
const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

test('sign-in only accepts the answer to a sign-in started here, once', () => {
  const cloud = new Cloud(CONFIG, memoryStorage());
  const start = () => new URL(cloud.startSignIn('https://x.test/app/')).searchParams;
  assert.equal(cloud.readReturn('#hello'), null);
  assert.throws(() => cloud.readReturn(`#state=forged&id_token=${jwt({ nonce: 'n' })}`));
  let q = start();
  assert.equal(q.get('scope'), 'openid email profile');
  const good = `#state=${q.get('state')}&id_token=${jwt({ nonce: q.get('nonce') })}`;
  assert.equal(cloud.readReturn(good).returnTo, 'https://x.test/app/');
  assert.throws(() => cloud.readReturn(good));
  q = start();
  assert.throws(() => cloud.readReturn(`#state=${q.get('state')}&id_token=${jwt({ nonce: 'other' })}`));
  q = start();
  assert.throws(() => cloud.readReturn(`#state=${q.get('state')}&error=access_denied`), { code: 'cancelled' });
});

test('the session renews itself, and ends only when Google rejects it', async () => {
  const storage = memoryStorage();
  let reply = { ok: true, status: 200, json: async () => ({ id_token: 'new', refresh_token: 'r2', expires_in: '3600' }) };
  const calls = [];
  const cloud = new Cloud(CONFIG, storage, {
    fetch: async (url, o) => {
      calls.push([url, o.headers.Authorization]);
      return url.includes('/token?') ? reply : { ok: true, status: 200, json: async () => [{ readTime: '2026-12-28T20:00:00.123456Z' }] };
    },
  });
  const expired = { uid: 'me', email: 'a@b.c', idToken: 'old', refreshToken: 'r', expiresAt: 0 };
  cloud.saveSession(expired);
  assert.equal((await cloud.pull('me', null)).cursor, '2026-12-28T19:59:00.123Z');
  assert.equal(calls.at(-1)[1], 'Bearer new');
  cloud.saveSession(expired);
  reply = { ok: false, status: 503, json: async () => ({ error: { message: 'busy' } }) };
  await assert.rejects(cloud.pull('me', null), { code: 'server' });
  assert.ok(cloud.user);
  reply = { ok: false, status: 400, json: async () => ({ error: { message: 'TOKEN_EXPIRED' } }) };
  await assert.rejects(cloud.pull('me', null), { code: 'signed-out' });
  assert.equal(cloud.user, null);
});
