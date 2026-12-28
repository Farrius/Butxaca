// Expense storage.
//
// Every expense is a flat row whose keys map 1:1 to spreadsheet columns, so
// the future Google Sheets backend is just another implementation of the same
// interface (list / add / remove) — the UI doesn't need to change.
//
//   id | date (YYYY-MM-DD) | category | amount | currency | note | createdAt
//
import { STORAGE_PREFIX } from './env.js';

export const COLUMNS = ['id', 'date', 'category', 'amount', 'currency', 'note', 'createdAt'];

const STORAGE_KEY = `${STORAGE_PREFIX}expenses.v1`; // 'butxaca.expenses.v1' in production
const SETTINGS_KEY = `${STORAGE_PREFIX}settings.v1`;

function uid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

export function makeExpense({ date, category, amount, currency, note = '' }) {
  const value = Math.round(Number(amount) * 100) / 100;
  if (!(value > 0)) throw new Error('Amount must be greater than 0');
  if (!category) throw new Error('Category is required');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Date must be YYYY-MM-DD');
  return {
    id: uid(),
    date,
    category,
    amount: value,
    currency: currency || 'EUR',
    note: String(note || '').trim(),
    createdAt: new Date().toISOString(),
  };
}

/** localStorage if it works here, otherwise an in-memory fallback (sandboxed frames, private mode). */
export function usableStorage() {
  try {
    const ls = globalThis.localStorage;
    ls.setItem('butxaca.probe', '1');
    ls.removeItem('butxaca.probe');
    return ls;
  } catch {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
  }
}

/** Local backend: browser localStorage (persisted per-profile by Electron). */
export class LocalStore {
  constructor(storage = usableStorage()) {
    this.storage = storage;
  }

  /** All rows, read right now. Changes below read and write in one go, so none can get lost in between. */
  rows() {
    try {
      const rows = JSON.parse(this.storage.getItem(STORAGE_KEY) || '[]');
      return Array.isArray(rows) ? rows : [];
    } catch {
      return [];
    }
  }

  /** False if nothing was ever saved here, or it can't be read any more. */
  readable() {
    try { return Array.isArray(JSON.parse(this.storage.getItem(STORAGE_KEY))); } catch { return false; }
  }

  async list() {
    return this.rows();
  }

  /** Swap all rows for these (used by sync). */
  replaceRows(rows) {
    this.storage.setItem(STORAGE_KEY, JSON.stringify(rows));
  }

  async #save(rows) {
    this.replaceRows(rows);
  }

  async add(input) {
    const row = makeExpense(input);
    const rows = this.rows();
    rows.push(row);
    await this.#save(rows);
    return row;
  }

  /** Re-insert an existing row as-is (used for "undo delete"). */
  async restore(row) {
    const rows = this.rows();
    if (!rows.some((r) => r.id === row.id)) rows.push(row);
    await this.#save(rows);
  }

  async remove(id) {
    const rows = this.rows();
    await this.#save(rows.filter((r) => r.id !== id));
  }

  /** Add rows already built with makeExpense, in one write (CSV import). */
  async addMany(newRows) {
    const rows = this.rows();
    rows.push(...newRows);
    await this.#save(rows);
  }

  /** Remove several rows at once (undo an import). */
  async removeMany(ids) {
    const drop = new Set(ids);
    const rows = this.rows();
    await this.#save(rows.filter((r) => !drop.has(r.id)));
  }

  getSettings() {
    try {
      return { currency: 'EUR', period: 'month', ...JSON.parse(this.storage.getItem(SETTINGS_KEY) || '{}') };
    } catch {
      return { currency: 'EUR', period: 'month' };
    }
  }

  saveSettings(patch) {
    this.storage.setItem(SETTINGS_KEY, JSON.stringify({ ...this.getSettings(), ...patch }));
  }
}

/** Rows -> CSV text (opens directly in Google Sheets / Excel). */
export function toCSV(rows) {
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [COLUMNS.join(',')];
  for (const r of rows) lines.push(COLUMNS.map((c) => esc(r[c])).join(','));
  return lines.join('\n') + '\n';
}
