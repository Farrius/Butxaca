// Keeps this device and the account in step.
//
// The device's own storage stays the one the app reads and writes, so everything
// works offline and signed out exactly as before. This module compares it with
// what was last synced (a small table: key → fingerprint, time, pending) and so
// finds out by itself what was added, changed or deleted.
//
// Everything that syncs is an "item" with a key:
//   expense~<id> · category~<id> · setting~categoryOrder · setting~currency
// When two devices changed the same item, the latest change wins. Different
// items never clash, so expenses added offline on two devices are all kept.
import { STORAGE_PREFIX } from './env.js';

const SYNC_KEY = `${STORAGE_PREFIX}sync.v1`;

/** Short fingerprint of a text (cyrb53): enough to notice that an item changed. */
function fingerprint(s) {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

// JSON with sorted keys, so the same item always gives the same text.
const stable = (o) => JSON.stringify(o, o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o).sort() : undefined);

export class Sync {
  /** store: LocalStore · categories: CategoryStore · cloud: Cloud */
  constructor({ store, categories, cloud, now = Date.now }) {
    Object.assign(this, { store, categories, cloud, now });
    this.storage = store.storage;
    this.running = null;
  }

  // ---------- Device side ----------

  /** Map of key → JSON text with everything on this device that syncs. */
  #local() {
    const items = new Map();
    for (const r of this.store.rows()) items.set(`expense~${r.id}`, stable(r));
    this.categories.reload();
    for (const c of this.categories.items) items.set(`category~${c.id}`, stable(c));
    items.set('setting~categoryOrder', stable(this.categories.items.map((c) => c.id)));
    items.set('setting~currency', stable(this.store.getSettings().currency));
    return items;
  }

  #state() {
    try {
      const s = JSON.parse(this.storage.getItem(SYNC_KEY) || 'null');
      if (s?.uid && s.items) return s;
    } catch { /* start again */ }
    return null;
  }

  #save(state) {
    this.storage.setItem(SYNC_KEY, JSON.stringify(state));
  }

  /** Account this device's data was last synced with, even if signed out now. */
  get linkedUid() { return this.#state()?.uid ?? null; }

  /** Number of changes the account doesn't have yet. */
  get pending() {
    return Object.values(this.#state()?.items || {}).filter((i) => i.p).length;
  }

  /**
   * Start syncing this device with an account, or go on after signing in again.
   * newKey: the account's key changed, so everything here must be sent again under the new one.
   */
  link(uid, { newKey = false } = {}) {
    const state = this.#state();
    if (state?.uid !== uid) return this.#save(this.#firstState(uid));
    state.cursor = null;
    if (newKey) for (const i of Object.values(state.items)) if (i.t > 0) i.p = 1;
    this.#save(state);
  }

  /**
   * Everything here is new to the account. What the account already has wins over
   * this device's categories and settings (t = 1); untouched defaults aren't sent at all.
   */
  #firstState(uid) {
    const defaults = this.categories.defaults();
    const untouched = new Set([
      ...defaults.map((c) => stable(c)),
      stable(defaults.map((c) => c.id)),
      stable('EUR'),
    ]);
    const items = {};
    for (const [key, json] of this.#local()) {
      const isDefault = !key.startsWith('expense~') && untouched.has(json);
      const t = key.startsWith('expense~') ? Date.parse(JSON.parse(json).createdAt) || 1 : isDefault ? 0 : 1;
      items[key] = { h: fingerprint(json), t, ...(isDefault ? {} : { p: 1 }) };
    }
    return { uid, cursor: null, items };
  }

  /** Note down what changed on this device. Call after every change, also when signed out or offline. */
  track() {
    const state = this.#state();
    if (!state) return;
    this.#save(this.#tracked(state, this.#local()));
  }

  #tracked(state, local) {
    // The browser lost or damaged the saved data: that isn't "the user deleted them all".
    // Forget what was synced, so the account fills this device again.
    const had = (kind) => Object.entries(state.items).some(([k, i]) => k.startsWith(`${kind}~`) && !i.d && i.t > 0);
    if ((!this.store.readable() && had('expense')) || (!this.categories.readable() && had('category'))) {
      return this.#firstState(state.uid);
    }
    const now = this.now();
    for (const [key, json] of local) {
      const h = fingerprint(json);
      const i = state.items[key];
      if (!i || i.d || i.h !== h) state.items[key] = { h, t: Math.max(now, (i?.t || 0) + 1), p: 1 };
    }
    for (const [key, i] of Object.entries(state.items)) {
      if (!i.d && !local.has(key)) state.items[key] = { h: '', t: Math.max(now, i.t + 1), d: 1, p: 1 };
    }
    return state;
  }

  // ---------- Sync ----------

  /** Bring in changes from the account, then send ours. Resolves to true if this device's data changed. */
  run() {
    // One at a time: also across tabs, where the browser can coordinate them.
    this.running ??= (globalThis.navigator?.locks
      ? navigator.locks.request(SYNC_KEY, () => this.#run())
      : this.#run()
    ).finally(() => { this.running = null; });
    return this.running;
  }

  async #run() {
    const uid = this.cloud.user?.uid;
    if (!uid || this.linkedUid !== uid) return false;
    this.track();
    const { items, cursor } = await this.cloud.pull(uid, this.#state().cursor);
    if (this.linkedUid !== uid) return false;
    const changed = this.#merge(items, cursor);

    const state = this.#state();
    const local = this.#local();
    const out = Object.entries(state.items).filter(([, i]) => i.p)
      .map(([key, i]) => ({ key, data: i.d ? '' : local.get(key), t: i.t, deleted: !!i.d }));
    await this.cloud.push(uid, out, (sent) => {
      const s = this.#state();
      if (s?.uid !== uid) return;
      // Unless it changed again while it was being sent.
      for (const it of sent) if (s.items[it.key]?.t === it.t) delete s.items[it.key].p;
      this.#save(s);
    });
    return changed;
  }

  // From here to the end nothing waits, so the user can't change anything halfway.
  #merge(remote, cursor) {
    const local = this.#local();
    const state = this.#tracked(this.#state(), local);
    let changed = false;
    for (const r of remote) {
      const mine = state.items[r.key];
      if (mine && (mine.t > r.t || (mine.t === r.t && !mine.p))) continue;
      if (r.deleted) {
        changed = local.delete(r.key) || changed;
        state.items[r.key] = { h: '', t: r.t, d: 1 };
        continue;
      }
      try { JSON.parse(r.data); } catch { continue; } // unreadable: leave ours alone
      changed ||= local.get(r.key) !== r.data;
      local.set(r.key, r.data);
      state.items[r.key] = { h: fingerprint(r.data), t: r.t };
    }
    if (changed) {
      this.#write(local);
      // Writing can tidy things up (e.g. the order of the categories): take that as already synced.
      const written = this.#local();
      for (const [key, json] of written) {
        const h = fingerprint(json);
        if (state.items[key]?.h !== h) state.items[key] = { ...state.items[key], h, t: state.items[key]?.t ?? 0 };
      }
    }
    state.cursor = cursor;
    this.#save(state);
    return changed;
  }

  #write(items) {
    const of = (kind) => [...items].filter(([k]) => k.startsWith(`${kind}~`)).map(([, json]) => JSON.parse(json));
    const order = JSON.parse(items.get('setting~categoryOrder') || '[]');
    const place = (c) => (order.includes(c.id) ? order.indexOf(c.id) : order.length);
    this.store.replaceRows(of('expense'));
    this.categories.replaceAll(of('category').sort((a, b) => place(a) - place(b)));
    if (items.has('setting~currency')) this.store.saveSettings({ currency: JSON.parse(items.get('setting~currency')) });
  }

  /** Remove this device's copy (used when another account signs in). */
  clearDevice() {
    this.storage.removeItem(SYNC_KEY);
    this.store.replaceRows([]);
    this.categories.reset();
    this.store.saveSettings({ currency: 'EUR' });
  }
}
