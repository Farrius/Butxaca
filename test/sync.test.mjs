import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocalStore } from '../src/renderer/data/store.js';
import { CategoryStore } from '../src/renderer/data/categories.js';
import { Cloud } from '../src/renderer/data/cloud.js';
import { Sync } from '../src/renderer/data/sync.js';
import { Vault, newKey } from '../src/renderer/data/vault.js';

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

test('after a key change, everything on the device is sent again, and deleted expenses stay deleted', async () => {
  const acc = account(); const clock = clockNow();
  const a = device(acc, clock);
  await a.add('x'); const gone = await a.add('gone');
  a.sync.link('me'); await a.sync.run(); await a.store.remove(gone.id); await a.sync.run();
  const fresh = account();
  Object.assign(a.cloud, device(fresh, clock).cloud);
  a.sync.link('me', { newKey: true }); await a.sync.run();
  const b = device(fresh, clock); b.sync.link('me'); await b.sync.run();
  assert.deepEqual(b.notes(), ['x']);
  assert.ok(fresh.docs.get(`expense~${gone.id}`).deleted);
});

// ---------- Encryption ----------
const KEY = newKey();

test('encrypted items open only with the right key, account and place', async () => {
  const item = { key: 'category~gym', data: '{"label":"Gimnàs 🏋️"}', t: 5, deleted: false };
  const v = await Vault.open(KEY, 'me');
  const { name, text } = await v.seal(item);
  assert.deepEqual(await (await Vault.open(KEY, 'me')).unseal(name, text), item);
  assert.equal(await v.name(item.key), name);
  assert.notEqual((await v.seal(item)).text, text);
  assert.ok(!`${name}${Buffer.from(text, 'base64url')}`.includes('gym'));
  assert.equal(text.length, (await v.seal({ ...item, data: '{"label":"X"}' })).text.length);
  assert.equal(await (await Vault.open(newKey(), 'me')).unseal(name, text), null);
  assert.equal(await (await Vault.open(KEY, 'other')).unseal(name, text), null);
  assert.equal(await v.unseal(await v.name('category~other'), text), null);
  assert.match(v.id, /^[\w-]{16}$/);
});

// ---------- Sign-in ----------
const CONFIG = { apiKey: 'k', projectId: 'p', clientId: 'c' };
const DRIVE = 'https://www.googleapis.com/auth/drive.appdata';
const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
const reply = (json, status = 200) => ({ ok: status < 400, status, json: async () => json });

test('sign-in only accepts the answer to a sign-in started here, once', () => {
  const cloud = new Cloud(CONFIG, memoryStorage());
  const start = () => new URL(cloud.startSignIn('https://x.test/app/')).searchParams;
  const answer = (q, over = {}) => `#${new URLSearchParams({ state: q.get('state'), id_token: jwt({ nonce: q.get('nonce') }), access_token: 'A', scope: `openid ${DRIVE}`, ...over })}`;
  assert.equal(cloud.readReturn('#hello'), null);
  assert.throws(() => cloud.readReturn(`#state=forged&id_token=${jwt({ nonce: 'n' })}`));
  let q = start();
  assert.equal(q.get('scope'), `openid email profile ${DRIVE}`);
  const good = answer(q);
  assert.deepEqual(cloud.readReturn(good), { idToken: jwt({ nonce: q.get('nonce') }), accessToken: 'A', returnTo: 'https://x.test/app/' });
  assert.throws(() => cloud.readReturn(good));
  assert.throws(() => cloud.readReturn(answer(start(), { id_token: jwt({ nonce: 'other' }) })));
  assert.throws(() => cloud.readReturn(answer(start(), { scope: 'openid' })), { code: 'no-permission' });
  q = start();
  assert.throws(() => cloud.readReturn(`#state=${q.get('state')}&error=access_denied`), { code: 'cancelled' });
});

/** A pretend Drive: files oldest first. */
function drive({ hasData = false } = {}) {
  const d = { files: [], onCreate: null };
  d.fetch = async (url, o) => {
    if (url.includes(':runQuery')) return reply(hasData ? [{ document: {} }] : [{ readTime: 'x' }]);
    if (url.includes('/upload/')) { d.onCreate?.(); d.files.push(JSON.parse(o.body.match(/\{"key".*\}/)[0]).key); return reply({ id: 'f' }); }
    if (url.includes('alt=media')) return reply({ key: d.files[Number(url.match(/files\/(\d+)/)[1])] });
    return reply({ files: d.files.map((_, id) => ({ id: String(id) })) });
  };
  return d;
}

test('the key is created once, shared by all devices, and restored from a device that has it', async () => {
  const s = { uid: 'me', idToken: 'T' };
  const make = (d) => new Cloud(CONFIG, memoryStorage(), { fetch: d.fetch });
  const d = drive();
  const key = await make(d).fetchKey(s, 'A');
  assert.equal(await make(d).fetchKey(s, 'A'), key);
  assert.equal(d.files.length, 1);

  const race = drive(); race.onCreate = () => { race.onCreate = null; race.files.push(KEY); };
  assert.equal(await make(race).fetchKey(s, 'A'), KEY);

  const lost = drive({ hasData: true });
  await assert.rejects(make(lost).fetchKey(s, 'A'), { code: 'no-key' });
  assert.equal(lost.files.length, 0);
  const old = make(lost); old.saveKey('me', KEY);
  assert.equal(await old.fetchKey(s, 'A'), KEY);
  assert.deepEqual(lost.files, [KEY]);
  assert.ok(await make(drive({ hasData: true })).fetchKey(s, 'A', { startNew: true }));
});

test('items under an old key are skipped; a key never seen before stops the sync', async () => {
  const seal = async (key, data) => {
    const v = await Vault.open(key, 'me');
    const { name, text } = await v.seal({ key: 'expense~1', data, t: 1, deleted: false });
    return { document: { name: `x/${name}`, fields: { c: { stringValue: text }, k: { stringValue: v.id } } }, readTime: '2026-12-28T20:00:00Z' };
  };
  let rows = [await seal(newKey(), 'old'), await seal(KEY, 'mine')];
  const cloud = new Cloud(CONFIG, memoryStorage(), { fetch: async () => reply(rows) });
  cloud.saveSession({ uid: 'me', email: '', idToken: 'T', refreshToken: 'r', expiresAt: Date.now() + 1e6 });
  cloud.saveKey('me', KEY);
  const first = await cloud.pull('me', null);
  assert.deepEqual(first.items.map((i) => i.data), ['mine']);
  assert.equal((await cloud.pull('me', first.cursor)).items.length, 1);
  rows = [await seal(newKey(), 'newer')];
  await assert.rejects(cloud.pull('me', first.cursor), { code: 'key-changed' });
});

test('the session renews itself, and ends only when Google rejects it', async () => {
  let token = reply({ id_token: 'new', refresh_token: 'r2', expires_in: '3600' });
  const calls = [];
  const cloud = new Cloud(CONFIG, memoryStorage(), {
    fetch: async (url, o) => {
      calls.push([url, o.headers.Authorization]);
      return url.includes('/token?') ? token : reply([{ readTime: '2026-12-28T20:00:00.123456Z' }]);
    },
  });
  const expired = { uid: 'me', email: 'a@b.c', idToken: 'old', refreshToken: 'r', expiresAt: 0 };
  cloud.saveSession(expired);
  assert.equal(cloud.user, null); // no key, no sync
  cloud.saveKey('me', KEY);
  assert.equal((await cloud.pull('me', null)).cursor, '2026-12-28T19:59:00.123Z');
  assert.equal(calls.at(-1)[1], 'Bearer new');
  cloud.saveSession(expired);
  token = reply({ error: { message: 'busy' } }, 503);
  await assert.rejects(cloud.pull('me', null), { code: 'server' });
  assert.ok(cloud.user);
  token = reply({ error: { message: 'TOKEN_EXPIRED' } }, 400);
  await assert.rejects(cloud.pull('me', null), { code: 'signed-out' });
  assert.equal(cloud.user, null);
  assert.equal(cloud.savedKey('me'), KEY);
});
