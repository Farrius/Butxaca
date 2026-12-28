// Runs the real sign-in, sync and rules against Firebase's emulators (needs Java 25+):
//   npm run test:cloud
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocalStore } from '../../src/renderer/data/store.js';
import { CategoryStore } from '../../src/renderer/data/categories.js';
import { Cloud } from '../../src/renderer/data/cloud.js';
import { Sync } from '../../src/renderer/data/sync.js';

const AUTH = 'http://127.0.0.1:9099';
const DB = 'http://127.0.0.1:8085/v1';
const PROJECT = 'demo-butxaca';

function device() {
  const m = new Map();
  const storage = { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
  const store = new LocalStore(storage);
  const categories = new CategoryStore(storage);
  const cloud = new Cloud({ apiKey: 'fake', projectId: PROJECT, clientId: 'c' }, storage, {
    endpoints: { google: '', auth: `${AUTH}/identitytoolkit.googleapis.com/v1`, token: `${AUTH}/securetoken.googleapis.com/v1`, db: DB },
  });
  const sync = new Sync({ store, categories, cloud });
  const signIn = async (name) => {
    // The emulator accepts the claims themselves in place of Google's signed proof.
    const session = await cloud.finishSignIn({ idToken: JSON.stringify({ sub: name, email: `${name}@example.com`, email_verified: true }), returnTo: 'http://localhost/' });
    cloud.saveSession(session);
    sync.link(session.uid);
    return session;
  };
  const add = (note) => store.add({ date: '2026-12-28', category: 'food', amount: 5, currency: 'EUR', note });
  return { store, categories, cloud, sync, signIn, add, notes: () => store.rows().map((r) => r.note).sort() };
}

test('phone and computer stay in step', async () => {
  const a = device(); const b = device();
  const row = await a.add('phone'); await b.add('laptop');
  a.categories.update('food', { label: 'Menjar' });
  await a.signIn('anna'); await a.sync.run();
  await b.signIn('anna'); await b.sync.run(); await a.sync.run();
  assert.deepEqual(a.notes(), ['laptop', 'phone']);
  assert.deepEqual(b.notes(), ['laptop', 'phone']);
  assert.equal(b.categories.get('food').label, 'Menjar');
  await a.store.remove(row.id); await a.sync.run(); await b.sync.run();
  assert.deepEqual(b.notes(), ['laptop']);
  assert.equal(a.sync.pending + b.sync.pending, 0);
});

test('a big import syncs, and the session renews', async () => {
  const a = device(); const b = device();
  for (let i = 0; i < 950; i++) await a.add(`n${i}`);
  const s = await a.signIn('big');
  a.cloud.saveSession({ ...s, expiresAt: 0 });
  await a.sync.run();
  await b.signIn('big'); await b.sync.run();
  assert.equal(b.store.rows().length, 950);
});

test('the rules keep each account private', async () => {
  const a = device(); const c = device();
  await a.add('secret');
  const anna = await a.signIn('private'); await a.sync.run();
  const carl = await c.signIn('carl');
  const docs = `${DB}/projects/${PROJECT}/databases/(default)/documents`;
  const mine = `users/${anna.uid}/items/expense~${a.store.rows()[0].id}`;
  const get = (path, token) => fetch(`${docs}/${path}`, token ? { headers: { Authorization: `Bearer ${token}` } } : {}).then((r) => r.status);
  const commit = (writes, token) => fetch(`${docs}:commit`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ writes }),
  }).then((r) => r.status);
  const write = (path, fields) => ({
    update: { name: `projects/${PROJECT}/databases/(default)/documents/${path}`, fields },
    updateTransforms: [{ fieldPath: 'syncedAt', setToServerValue: 'REQUEST_TIME' }],
  });
  const ok = { data: { stringValue: '{}' }, t: { integerValue: '1' }, deleted: { booleanValue: false } };

  assert.equal(await get(mine, anna.idToken), 200);
  assert.equal(await get(mine, carl.idToken), 403);
  assert.equal(await get(mine), 403);
  assert.equal(await commit([write(mine, ok)], carl.idToken), 403);
  assert.equal(await commit([write(`users/${carl.uid}/items/x`, ok)], carl.idToken), 200);
  assert.equal(await commit([write(`users/${carl.uid}/items/x`, { ...ok, extra: { stringValue: 'x' } })], carl.idToken), 403);
  assert.equal(await commit([write(`users/${carl.uid}/items/x`, { ...ok, data: { stringValue: 'x'.repeat(20001) } })], carl.idToken), 403);
  assert.equal(await commit([write(`elsewhere/${carl.uid}`, ok)], carl.idToken), 403);
  assert.equal(await commit([{ delete: `projects/${PROJECT}/databases/(default)/documents/${mine}` }], anna.idToken), 403);
});
