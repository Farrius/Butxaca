// CSV import: Butxaca's own export, Monefy's "Export to file", or any CSV
// that has at least a date and an amount column (other trackers, banks).
//
// Pure functions only (no DOM), so they run in the browser and in `node --test`.
// Flow used by app.js:
//   decodeCSVBytes(file bytes) → readCSV(text) → previewImport(...)
//   → the user fixes columns / date format / categories in the import sheet
//   → expensesFromPreview(...) → store.addMany(rows)
//
// Names here are prefixed or specific on purpose: build-single.js concatenates
// every module into one scope, so top-level names must not clash with app.js.

import { makeExpense } from './store.js';

/** Map value meaning "create a new category with this source name". */
export const NEW_CATEGORY = 'new:';

// ---------- Text & CSV ----------

/** File bytes → text. UTF-8 (BOM stripped), UTF-16 with BOM, else Windows-1252 (old Excel). */
export function decodeCSVBytes(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let text;
  if (u8[0] === 0xff && u8[1] === 0xfe) text = new TextDecoder('utf-16le').decode(u8);
  else if (u8[0] === 0xfe && u8[1] === 0xff) text = new TextDecoder('utf-16be').decode(u8);
  else {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(u8);
    } catch {
      text = new TextDecoder('windows-1252').decode(u8);
    }
  }
  return text.replace(/^﻿/, '');
}

/** Most likely column separator: the one that splits the first lines into the same number of columns. */
export function detectDelimiter(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 20);
  const countOutsideQuotes = (line, d) => {
    let n = 0;
    let q = false;
    for (const ch of line) {
      if (ch === '"') q = !q;
      else if (ch === d && !q) n++;
    }
    return n;
  };
  let best = ',';
  let bestScore = 0;
  for (const d of [',', ';', '\t', '|']) {
    const counts = lines.map((l) => countOutsideQuotes(l, d));
    if (!counts[0]) continue;
    const score = counts.filter((c) => c === counts[0]).length * 1000 + counts[0];
    if (score > bestScore) { best = d; bestScore = score; }
  }
  return best;
}

/** RFC 4180-ish parser: quoted fields, "" escapes, newlines inside quotes, CRLF. Drops blank lines. */
export function parseCSV(text, delimiter = ',') {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === delimiter) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((f) => f.trim() !== ''));
}

/** Lowercase, no accents, words separated by single spaces ("Fecha operación" → "fecha operacion"). */
export function normText(s) {
  return String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

// ---------- Numbers ----------

/** Decimal separator used by a column of amounts: "," (1.234,56) or "." (1,234.56). */
export function detectDecimal(values, delimiter = ',') {
  let comma = 0;
  let dot = 0;
  for (const raw of values) {
    const s = String(raw ?? '').replace(/[^\d.,]/g, '');
    const lastComma = s.lastIndexOf(',');
    const lastDot = s.lastIndexOf('.');
    if (lastComma >= 0 && lastDot >= 0) (lastComma > lastDot ? comma++ : dot++);
    else if (/,\d{1,2}$/.test(s)) comma++;
    else if (/\.\d{1,2}$/.test(s)) dot++;
  }
  if (comma !== dot) return comma > dot ? ',' : '.';
  return delimiter === ';' ? ',' : '.';
}

/**
 * "−1.234,56 €", "(12.50)", "EUR 12", "12,50-" … → number (NaN if unreadable).
 * `decimal` is the file's decimal separator; the other one is treated as thousands.
 */
export function parseAmount(raw, decimal = '.') {
  let s = String(raw ?? '').trim().replace(/−/g, '-'); // typographic minus
  if (!s) return NaN;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/[\s  ']/g, '');
  const takeSign = () => {
    if (s.startsWith('-')) { neg = !neg; s = s.slice(1); } else if (s.startsWith('+')) s = s.slice(1);
    if (s.endsWith('-')) { neg = !neg; s = s.slice(0, -1); }
  };
  takeSign();
  s = s.replace(/^[^\d.,+-]+/, '').replace(/[^\d.,]+$/, ''); // currency symbol / code around it
  takeSign();
  if (!/^[\d.,]+$/.test(s) || !/\d/.test(s)) return NaN;
  const thousands = decimal === ',' ? '.' : ',';
  s = s.split(thousands).join('');
  if (decimal === ',') s = s.replace(',', '.');
  const n = Number(s);
  if (!Number.isFinite(n)) return NaN;
  return neg ? -n : n;
}

const CURRENCY_SYMBOLS = { '€': 'EUR', '$': 'USD', 'US$': 'USD', '£': 'GBP', '¥': 'JPY', 'ZŁ': 'PLN', 'CHF': 'CHF' };

/** "eur", "€" → "EUR"; anything that isn't a 3-letter code → "". */
export function normCurrency(raw) {
  const s = String(raw ?? '').trim().toUpperCase();
  if (CURRENCY_SYMBOLS[s]) return CURRENCY_SYMBOLS[s];
  return /^[A-Z]{3}$/.test(s) ? s : '';
}

// ---------- Dates ----------

const DATE_RE = /^(\d{1,4})[/.\-](\d{1,2})[/.\-](\d{1,4})/;

/**
 * Which order the dates are in: 'YMD' (2026-11-30), 'DMY' (30/11/2026) or 'MDY' (11/30/2026).
 * `ambiguous` is true when every date would read both ways (all days ≤ 12): we then
 * assume day-first and the user can switch it in the import sheet.
 */
export function detectDateOrder(values) {
  let parsed = 0;
  let yearFirst = 0;
  let firstBig = 0;
  let secondBig = 0;
  for (const v of values) {
    const m = DATE_RE.exec(String(v ?? '').trim());
    if (!m) continue;
    parsed++;
    if (m[1].length >= 3) yearFirst++;
    else {
      if (+m[1] > 12) firstBig++;
      if (+m[2] > 12) secondBig++;
    }
  }
  if (parsed && yearFirst >= parsed / 2) return { order: 'YMD', ambiguous: false };
  if (firstBig && !secondBig) return { order: 'DMY', ambiguous: false };
  if (secondBig && !firstBig) return { order: 'MDY', ambiguous: false };
  return { order: 'DMY', ambiguous: parsed > 0 && !firstBig && !secondBig };
}

/** Date text → "YYYY-MM-DD", or null if it isn't a real date. Any time after the date is ignored. */
export function parseDate(raw, order = 'DMY') {
  const m = DATE_RE.exec(String(raw ?? '').trim());
  if (!m) return null;
  let y;
  let mo;
  let d;
  if (m[1].length >= 3) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else if (order === 'MDY') { mo = +m[1]; d = +m[2]; y = +m[3]; }
  else if (order === 'YMD') { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else { d = +m[1]; mo = +m[2]; y = +m[3]; }
  if (y < 100) y += y < 70 ? 2000 : 1900;
  if (y < 1970 || y > 2100) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// ---------- Formats & columns ----------

export const IMPORT_FIELDS = ['date', 'amount', 'category', 'note', 'currency'];

// Header words per field (normalised with normText). English, Spanish, Catalan + a few others.
const FIELD_WORDS = {
  date: ['date', 'fecha', 'data', 'datum', 'dia', 'day', 'transaction date', 'booking date', 'fecha operacion', 'fecha valor', 'started date', 'completed date'],
  amount: ['amount', 'importe', 'import', 'cantidad', 'quantitat', 'monto', 'betrag', 'montant', 'value', 'valor', 'sum', 'total', 'price', 'precio', 'preu', 'expense', 'gasto', 'despesa'],
  category: ['category', 'categoria', 'categorie', 'kategorie', 'categories', 'categorias'],
  note: ['description', 'descripcion', 'descripcio', 'note', 'notes', 'nota', 'notas', 'memo', 'concepto', 'concepte', 'comment', 'comments', 'comentario', 'payee', 'merchant', 'details', 'detalle', 'name'],
  currency: ['currency', 'moneda', 'divisa', 'currency code', 'wahrung', 'devise'],
};
// Columns that look like an amount but aren't the transaction amount.
const NOT_AMOUNT = /\b(balance|saldo|fee|fees|comision|commission|tax|converted)\b/;

/** Butxaca's own export, Monefy, or 'generic'. */
export function detectSource(headers) {
  const h = headers.map(normText);
  const has = (...names) => names.every((n) => h.includes(n));
  if (has('id', 'date', 'category', 'amount', 'currency', 'note', 'createdat')) return 'butxaca';
  if (has('date', 'account', 'category', 'amount', 'currency', 'description')) return 'monefy';
  return 'generic';
}

/** Best guess of which column holds each field (index, or -1). Each column is used at most once. */
export function guessColumns(headers) {
  const h = headers.map(normText);
  const used = new Set();
  const cols = {};
  const pick = (field, i) => { cols[field] = i; if (i >= 0) used.add(i); };
  for (const field of IMPORT_FIELDS) {
    const words = FIELD_WORDS[field];
    const ok = (i) => !used.has(i) && !(field === 'amount' && NOT_AMOUNT.test(h[i]));
    let i = h.findIndex((x, j) => ok(j) && words.includes(x));
    if (i < 0) i = h.findIndex((x, j) => ok(j) && words.some((w) => ` ${x} `.includes(` ${w} `)));
    pick(field, i);
  }
  return cols;
}

function presetColumns(source, headers) {
  const h = headers.map(normText);
  const at = (name) => h.indexOf(name); // first match: Monefy has two "currency" columns
  if (source === 'butxaca') {
    return { date: at('date'), amount: at('amount'), category: at('category'), note: at('note'), currency: at('currency'), id: at('id'), createdAt: at('createdat') };
  }
  if (source === 'monefy') {
    return { date: at('date'), amount: at('amount'), category: at('category'), note: at('description'), currency: at('currency') };
  }
  return guessColumns(headers);
}

/**
 * Guess date order, decimal separator and which rows are expenses from the
 * values in the chosen columns. Called on load and when the user changes a column.
 */
export function detectFormats(rows, columns, delimiter = ',') {
  const col = (i) => (i >= 0 ? rows.map((r) => r[i]) : []);
  const { order, ambiguous } = detectDateOrder(col(columns.date));
  const decimal = detectDecimal(col(columns.amount), delimiter);
  const amounts = col(columns.amount).map((v) => parseAmount(v, decimal)).filter((n) => n);
  const mixed = amounts.some((n) => n < 0) && amounts.some((n) => n > 0);
  // Mixed signs: negatives are spending, positives income (Monefy, banks).
  // One sign only: every row is an expense (Butxaca, simple expense lists).
  return { dateOrder: order, dateAmbiguous: ambiguous, decimal, signMode: mixed ? 'negative' : 'all' };
}

/**
 * Text of a CSV file → its table and the importer's best guesses.
 * Returns { delimiter, headers, rows, options } where `options` is what the import
 * sheet lets the user change: source, columns, dateOrder, decimal, signMode, currency.
 */
export function readCSV(text, { defaultCurrency = 'EUR' } = {}) {
  const delimiter = detectDelimiter(text);
  const table = parseCSV(text, delimiter);
  const headers = (table[0] || []).map((s) => s.trim());
  const rows = table.slice(1);
  const source = detectSource(headers);
  const columns = presetColumns(source, headers);
  const formats = detectFormats(rows, columns, delimiter);
  return {
    delimiter,
    headers,
    rows,
    options: { source, columns, ...formats, signMode: source === 'butxaca' ? 'all' : formats.signMode, currency: defaultCurrency },
  };
}

// ---------- Categories ----------

// Source category names (normalised) → default Butxaca category id.
// Monefy's default categories already match Butxaca's ids/labels by name.
const CATEGORY_SYNONYMS = {
  food: ['groceries', 'grocery', 'supermarket', 'comida', 'alimentacion', 'supermercado', 'menjar', 'alimentacio', 'supermercat', 'compra'],
  eating_out: ['restaurant', 'restaurants', 'restaurante', 'restaurantes', 'restaurants i bars', 'bar', 'bars', 'cafe', 'dining', 'comer fuera', 'menjar fora'],
  transport: ['transporte', 'public transport', 'transporte publico', 'transport public'],
  car: ['coche', 'cotxe', 'auto', 'fuel', 'gasolina', 'combustible', 'vehicle', 'vehiculo'],
  house: ['home', 'casa', 'hogar', 'llar', 'rent', 'alquiler', 'lloguer', 'housing', 'vivienda', 'habitatge'],
  bills: ['facturas', 'factures', 'utilities', 'suministros', 'subministraments', 'recibos', 'rebuts'],
  communications: ['phone', 'telefono', 'telefon', 'internet', 'mobile', 'movil', 'mobil', 'comunicaciones', 'comunicacions', 'phone web'],
  health: ['salud', 'salut', 'pharmacy', 'farmacia', 'medical', 'healthcare', 'sanidad'],
  clothes: ['clothing', 'ropa', 'roba', 'shopping'],
  entertainment: ['ocio', 'oci', 'entretenimiento', 'entreteniment', 'leisure', 'fun'],
  sports: ['sport', 'deporte', 'deportes', 'esport', 'esports', 'gym', 'gimnasio', 'gimnas', 'fitness'],
  gifts: ['gift', 'regalos', 'regalo', 'regals', 'regal', 'presents'],
  taxi: ['uber', 'cabify', 'bolt', 'cab'],
  other: ['others', 'otros', 'otro', 'altres', 'altre', 'varios', 'misc', 'miscellaneous', 'general'],
};

/**
 * Butxaca category id for a source category name, or NEW_CATEGORY + name when
 * nothing fits. `cats` is CategoryStore.items (archived ones included, so a
 * re-imported Butxaca backup keeps its original ids).
 */
export function suggestCategory(name, cats) {
  const active = cats.filter((c) => !c.archived);
  const n = normText(name);
  if (!n) {
    const other = active.find((c) => c.id === 'other');
    return (other || active[0] || { id: 'other' }).id;
  }
  const exactId = cats.find((c) => c.id === name);
  if (exactId) return exactId.id;
  const byName = active.find((c) => normText(c.label) === n || normText(c.id) === n);
  if (byName) return byName.id;
  for (const [id, words] of Object.entries(CATEGORY_SYNONYMS)) {
    if (words.includes(n) && active.some((c) => c.id === id)) return id;
  }
  return NEW_CATEGORY + name;
}

// ---------- Preview & rows ----------

// Category is left out on purpose: re-importing a file after mapping its
// categories differently must still find the rows that are already there.
const expenseKey = (r) => [r.date, Number(r.amount).toFixed(2), r.currency, normText(r.note)].join('|');

// Monefy writes transfers between accounts as rows whose category is "To 'Card'" / "From 'Cash'".
const MONEFY_TRANSFER = /^(to|from) ['"‘’“”]/i;

/**
 * What an import would do, given the current options and category choices.
 *   items       rows that will be imported ({ line, date, amount, currency, category (source name), note, … })
 *   categories  one entry per source category: { name, count, totals: {EUR: 12.5}, target }
 *   skipped     { income, transfer, zero, duplicate, invalid: [{ line, reason, value }] }
 *   totals      { EUR: 123.45 } of the items, range { start, end }
 *   map         source category name → Butxaca id (or NEW_CATEGORY + name)
 * Duplicates: a row is skipped when Butxaca already has one with the same date,
 * amount, currency and note (counted, so two identical coffees stay two).
 */
export function previewImport(data, options, { existing = [], categories = [], map = {} } = {}) {
  const c = options.columns;
  const decimal = options.decimal;
  const skipped = { income: 0, transfer: 0, zero: 0, duplicate: 0, invalid: [] };
  const parsed = [];

  data.rows.forEach((r, i) => {
    const line = i + 2; // 1-based, after the header line
    const get = (k) => (c[k] >= 0 ? String(r[c[k]] ?? '').trim() : '');
    const date = parseDate(get('date'), options.dateOrder);
    if (!date) return void skipped.invalid.push({ line, reason: 'date', value: get('date') });
    let amount = parseAmount(get('amount'), decimal);
    if (Number.isNaN(amount)) return void skipped.invalid.push({ line, reason: 'amount', value: get('amount') });
    const category = get('category');
    if (options.source === 'monefy' && MONEFY_TRANSFER.test(category)) return void skipped.transfer++;
    if (options.signMode === 'negative') {
      if (amount > 0) return void skipped.income++;
      amount = -amount;
    } else amount = Math.abs(amount);
    amount = Math.round(amount * 100) / 100;
    if (!amount) return void skipped.zero++;
    parsed.push({
      line,
      date,
      amount,
      currency: normCurrency(get('currency')) || options.currency || 'EUR',
      category,
      note: get('note'),
      id: get('id'),
      createdAt: get('createdAt'),
    });
  });

  // Category choices: the user's picks first, then our suggestion.
  const fullMap = {};
  for (const it of parsed) {
    if (!(it.category in fullMap)) fullMap[it.category] = map[it.category] || suggestCategory(it.category, categories);
  }

  // Skip rows Butxaca already has (by id for Butxaca backups, else by content).
  const ids = new Set(existing.map((e) => e.id));
  const have = new Map();
  for (const e of existing) have.set(expenseKey(e), (have.get(expenseKey(e)) || 0) + 1);
  const items = [];
  for (const it of parsed) {
    if (it.id && ids.has(it.id)) { skipped.duplicate++; continue; }
    const key = expenseKey(it);
    if (have.get(key) > 0) { have.set(key, have.get(key) - 1); skipped.duplicate++; continue; }
    items.push(it);
  }

  const byName = new Map();
  const totals = {};
  let start = null;
  let end = null;
  for (const it of items) {
    if (!byName.has(it.category)) byName.set(it.category, { name: it.category, count: 0, totals: {}, target: fullMap[it.category] });
    const g = byName.get(it.category);
    g.count++;
    g.totals[it.currency] = Math.round(((g.totals[it.currency] || 0) + it.amount) * 100) / 100;
    totals[it.currency] = Math.round(((totals[it.currency] || 0) + it.amount) * 100) / 100;
    if (!start || it.date < start) start = it.date;
    if (!end || it.date > end) end = it.date;
  }
  const categoryList = [...byName.values()].sort((a, b) => b.count - a.count);
  return { items, categories: categoryList, skipped, totals, range: { start, end }, map: fullMap };
}

/**
 * Preview items → expense rows ready for store.addMany(). `resolved` maps each
 * source category name to an existing Butxaca category id (app.js creates any
 * NEW_CATEGORY ones first). Butxaca backups keep their original id/createdAt.
 */
export function expensesFromPreview(preview, resolved) {
  return preview.items.map((it) => {
    const row = makeExpense({ date: it.date, category: resolved[it.category], amount: it.amount, currency: it.currency, note: it.note });
    if (it.id) row.id = it.id;
    if (it.createdAt && !Number.isNaN(Date.parse(it.createdAt))) row.createdAt = it.createdAt;
    return row;
  });
}
