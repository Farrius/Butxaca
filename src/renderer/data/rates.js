// Exchange rates, so expenses in any currency can be shown together in one.
//
// Source: Frankfurter (https://frankfurter.dev): European Central Bank reference
// rates, free, no key, covers every currency in CURRENCIES. Rates are published
// once per working day; we keep the last ones in storage (works offline) and
// refresh them at most every 12 hours when online.
//
// Conversions use the latest rates, so a past expense in another currency can
// move a little as rates change. The totals are shown with "≈" for that reason.

import { STORAGE_PREFIX } from './env.js';

export const RATES_URL = 'https://api.frankfurter.dev/v1/latest?base=EUR';
const RATES_KEY = `${STORAGE_PREFIX}rates.v1`;
const MAX_AGE_MS = 12 * 60 * 60 * 1000;

export class RateStore {
  /** @param storage localStorage-like ({getItem, setItem}) */
  constructor(storage) {
    this.storage = storage;
    this.data = null; // { date: 'YYYY-MM-DD', fetchedAt: ms, rates: { USD: 1.05, … } } — units per 1 EUR
    try {
      const saved = JSON.parse(storage.getItem(RATES_KEY) || 'null');
      if (saved && saved.rates && typeof saved.rates === 'object') this.data = saved;
    } catch { /* ignore a broken cache */ }
  }

  /** Date the rates were published ("2026-12-11"), or null if we have none yet. */
  get date() {
    return this.data?.date || null;
  }

  /** Units of `code` per 1 EUR, or undefined if unknown. */
  perEuro(code) {
    if (code === 'EUR') return 1;
    const r = this.data?.rates?.[code];
    return typeof r === 'number' && r > 0 ? r : undefined;
  }

  /** `amount` in `from` → `to`, or null when there's no rate for one of them. */
  convert(amount, from, to) {
    if (from === to) return amount;
    const a = this.perEuro(from);
    const b = this.perEuro(to);
    if (!a || !b) return null;
    return (amount / a) * b;
  }

  /** Fetch new rates if ours are older than 12 h (or `force`). Resolves true when they changed. */
  async refresh({ fetchImpl = globalThis.fetch, now = Date.now(), force = false } = {}) {
    if (!force && this.data && now - this.data.fetchedAt < MAX_AGE_MS) return false;
    const res = await fetchImpl(RATES_URL);
    if (!res.ok) throw new Error(`rates: HTTP ${res.status}`);
    const json = await res.json();
    const rates = {};
    for (const [code, v] of Object.entries(json?.rates || {})) {
      if (/^[A-Z]{3}$/.test(code) && typeof v === 'number' && v > 0) rates[code] = v;
    }
    if (!Object.keys(rates).length) throw new Error('rates: empty response');
    const changed = json.date !== this.data?.date || JSON.stringify(rates) !== JSON.stringify(this.data?.rates);
    this.data = { date: String(json.date || ''), fetchedAt: now, rates };
    try { this.storage.setItem(RATES_KEY, JSON.stringify(this.data)); } catch { /* storage full: keep in memory */ }
    return changed;
  }
}

/**
 * Totals of `rows` in currency `to`.
 *   byCategory  Map(categoryId → amount in `to`)
 *   total       sum of everything that could be converted
 *   converted   true when at least one row was in another currency (→ show "≈")
 *   missing     { USD: 12.5 } amounts left out because there's no rate yet
 */
export function summarize(rows, to, rates) {
  const byCategory = new Map();
  const missing = {};
  let total = 0;
  let converted = false;
  for (const r of rows) {
    const v = rates.convert(r.amount, r.currency, to);
    if (v === null) {
      missing[r.currency] = Math.round(((missing[r.currency] || 0) + r.amount) * 100) / 100;
      continue;
    }
    if (r.currency !== to) converted = true;
    byCategory.set(r.category, (byCategory.get(r.category) || 0) + v);
    total += v;
  }
  return { byCategory, total: Math.round(total * 100) / 100, converted, missing };
}
