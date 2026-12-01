import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeCSVBytes, detectDelimiter, parseCSV, parseAmount, detectDecimal, detectDateOrder, parseDate,
  detectSource, guessColumns, readCSV, previewImport, expensesFromPreview, suggestCategory, NEW_CATEGORY,
} from '../src/renderer/data/import.js';
import { toCSV, makeExpense } from '../src/renderer/data/store.js';
import { DEFAULT_CATEGORIES } from '../src/renderer/data/categories.js';

const cats = DEFAULT_CATEGORIES.map((c) => ({ ...c }));

test('CSV parsing: quotes, escaped quotes, newlines in fields, CRLF, blank lines', () => {
  const text = 'a,b,c\r\n1,"x, y","say ""hi"""\r\n\r\n2,"two\nlines",z\n';
  assert.deepEqual(parseCSV(text, ','), [
    ['a', 'b', 'c'],
    ['1', 'x, y', 'say "hi"'],
    ['2', 'two\nlines', 'z'],
  ]);
});

test('delimiter detection', () => {
  assert.equal(detectDelimiter('date;amount;note\n01/02/2026;-12,50;"a; b"\n'), ';');
  assert.equal(detectDelimiter('date,amount\n2026-01-02,"12,50"\n'), ',');
  assert.equal(detectDelimiter('date\tamount\n2026-01-02\t12.50\n'), '\t');
});

test('text decoding: BOM and Windows-1252', () => {
  assert.equal(decodeCSVBytes(new Uint8Array([0xef, 0xbb, 0xbf, 0x61])), 'a');
  assert.equal(decodeCSVBytes(new Uint8Array([0x43, 0x61, 0x66, 0xe9])), 'Café'); // not valid UTF-8
  assert.equal(decodeCSVBytes(new TextEncoder().encode('Cafè')), 'Cafè');
});

test('amounts in many shapes', () => {
  assert.equal(parseAmount('12.50', '.'), 12.5);
  assert.equal(parseAmount('-1,234.56', '.'), -1234.56);
  assert.equal(parseAmount('-1.234,56 €', ','), -1234.56);
  assert.equal(parseAmount('€-12,5', ','), -12.5);
  assert.equal(parseAmount('(12.50)', '.'), -12.5);
  assert.equal(parseAmount('12,50-', ','), -12.5);
  assert.equal(parseAmount('EUR 1 234,00', ','), 1234);
  assert.equal(parseAmount('−3,20', ','), -3.2);
  assert.ok(Number.isNaN(parseAmount('abc', '.')));
  assert.ok(Number.isNaN(parseAmount('', '.')));
  assert.equal(detectDecimal(['12,50', '-3,2', '1.000,00']), ',');
  assert.equal(detectDecimal(['12.50', '1,000.00']), '.');
  assert.equal(detectDecimal(['12', '30'], ';'), ',');
});

test('dates: order detection and parsing', () => {
  assert.deepEqual(detectDateOrder(['2026-11-30', '2026-01-02']), { order: 'YMD', ambiguous: false });
  assert.deepEqual(detectDateOrder(['30/11/2026', '02/01/2026']), { order: 'DMY', ambiguous: false });
  assert.deepEqual(detectDateOrder(['11/30/2026', '01/02/2026']), { order: 'MDY', ambiguous: false });
  assert.deepEqual(detectDateOrder(['01/02/2026', '03/04/2026']), { order: 'DMY', ambiguous: true });
  assert.equal(parseDate('30/11/2026', 'DMY'), '2026-11-30');
  assert.equal(parseDate('11/30/2026', 'MDY'), '2026-11-30');
  assert.equal(parseDate('2026-11-30T10:15:00Z', 'DMY'), '2026-11-30');
  assert.equal(parseDate('30.11.26 14:02', 'DMY'), '2026-11-30');
  assert.equal(parseDate('31/02/2026', 'DMY'), null);
  assert.equal(parseDate('soon', 'DMY'), null);
});

test('source detection and column guessing', () => {
  assert.equal(detectSource(['id', 'date', 'category', 'amount', 'currency', 'note', 'createdAt']), 'butxaca');
  assert.equal(detectSource(['date', 'account', 'category', 'amount', 'currency', 'converted amount', 'currency', 'description']), 'monefy');
  // Revolut-style bank export: skip Fee/Balance, use the first date column.
  const h = ['Type', 'Product', 'Started Date', 'Completed Date', 'Description', 'Amount', 'Fee', 'Currency', 'State', 'Balance'];
  assert.equal(detectSource(h), 'generic');
  assert.deepEqual(guessColumns(h), { date: 2, amount: 5, category: -1, note: 4, currency: 7 });
  // Spanish headers
  assert.deepEqual(guessColumns(['Fecha', 'Concepto', 'Importe', 'Categoría']), { date: 0, amount: 2, category: 3, note: 1, currency: -1 });
});

test('category suggestions', () => {
  assert.equal(suggestCategory('Food', cats), 'food');
  assert.equal(suggestCategory('Eating out', cats), 'eating_out');
  assert.equal(suggestCategory('Communications', cats), 'communications');
  assert.equal(suggestCategory('Restaurantes', cats), 'eating_out');
  assert.equal(suggestCategory('Pets', cats), NEW_CATEGORY + 'Pets');
  assert.equal(suggestCategory('', cats), 'other');
});

// What a Monefy export looks like with ";" columns and "," decimals (Spanish phone settings).
const MONEFY = [
  'date;account;category;amount;currency;converted amount;currency;description',
  '03/01/2026;Cash;Food;-12,50;EUR;-12,50;EUR;Mercadona',
  '03/01/2026;Cash;Eating out;-8,00;EUR;-8,00;EUR;',
  '15/01/2026;Card;Salary;1.800,00;EUR;1.800,00;EUR;',
  "16/01/2026;Card;To 'Cash';-50,00;EUR;-50,00;EUR;",
  '20/01/2026;Card;Pets;-30,00;EUR;-30,00;EUR;"Pinso; 10kg"',
  '21/01/2026;Card;Food;-1.020,40;EUR;-1.020,40;EUR;Big shop',
].join('\n');

test('Monefy export: expenses only, transfers and income skipped, categories mapped', () => {
  const data = readCSV(MONEFY);
  assert.equal(data.options.source, 'monefy');
  assert.equal(data.options.decimal, ',');
  assert.equal(data.options.signMode, 'negative');
  assert.equal(data.options.dateOrder, 'DMY');

  const p = previewImport(data, data.options, { categories: cats });
  assert.equal(p.items.length, 4);
  assert.equal(p.skipped.income, 1);
  assert.equal(p.skipped.transfer, 1);
  assert.deepEqual(p.totals, { EUR: 1070.9 });
  assert.deepEqual(p.range, { start: '2026-01-03', end: '2026-01-21' });
  assert.deepEqual(p.map, { Food: 'food', 'Eating out': 'eating_out', Pets: NEW_CATEGORY + 'Pets' });
  assert.equal(p.categories[0].name, 'Food');
  assert.equal(p.categories[0].count, 2);
  assert.equal(p.items.find((i) => i.category === 'Pets').note, 'Pinso; 10kg');

  const rows = expensesFromPreview(p, { Food: 'food', 'Eating out': 'eating_out', Pets: 'pets' });
  assert.deepEqual(rows.map((r) => [r.date, r.category, r.amount, r.currency]), [
    ['2026-01-03', 'food', 12.5, 'EUR'],
    ['2026-01-03', 'eating_out', 8, 'EUR'],
    ['2026-01-20', 'pets', 30, 'EUR'],
    ['2026-01-21', 'food', 1020.4, 'EUR'],
  ]);
});

test('user choices override suggestions', () => {
  const data = readCSV(MONEFY);
  const p = previewImport(data, { ...data.options, signMode: 'all' }, { categories: cats, map: { Pets: 'other' } });
  assert.equal(p.items.length, 6 - 1); // income now counted, transfer still skipped
  assert.equal(p.map.Pets, 'other');
});

test('importing the same file twice skips what is already there', () => {
  const data = readCSV(MONEFY);
  const first = previewImport(data, data.options, { categories: cats });
  const existing = expensesFromPreview(first, { ...first.map, Pets: 'pets' });
  const again = previewImport(data, data.options, { categories: [...cats, { id: 'pets', label: 'Pets' }], existing });
  assert.equal(again.items.length, 0);
  assert.equal(again.skipped.duplicate, 4);
});

test('re-import still finds duplicates after categories were mapped differently', () => {
  const data = readCSV(MONEFY);
  const first = previewImport(data, data.options, { categories: cats });
  const existing = expensesFromPreview(first, { ...first.map, Pets: 'other' });
  const again = previewImport(data, data.options, { categories: cats, existing });
  assert.equal(again.items.length, 0);
});

test('two identical expenses on the same day are both kept', () => {
  const coffee = makeExpense({ date: '2026-02-01', category: 'eating_out', amount: 1.5, currency: 'EUR' });
  const csv = 'Date,Amount,Category\n2026-02-01,1.50,Eating out\n2026-02-01,1.50,Eating out\n';
  const data = readCSV(csv);
  const p = previewImport(data, data.options, { categories: cats, existing: [coffee] });
  assert.equal(p.items.length, 1);
  assert.equal(p.skipped.duplicate, 1);
});

test('Butxaca backup round-trip keeps ids and skips rows already present', () => {
  const rows = [
    makeExpense({ date: '2026-03-01', category: 'food', amount: 4.2, currency: 'EUR', note: 'pa, "integral"' }),
    makeExpense({ date: '2026-03-02', category: 'taxi', amount: 15, currency: 'USD' }),
  ];
  const data = readCSV(toCSV(rows));
  assert.equal(data.options.source, 'butxaca');
  const fresh = previewImport(data, data.options, { categories: cats });
  assert.deepEqual(expensesFromPreview(fresh, fresh.map), rows);
  const again = previewImport(data, data.options, { categories: cats, existing: rows });
  assert.equal(again.items.length, 0);
});

test('unreadable rows are reported with their line number', () => {
  const data = readCSV('Date,Amount\n2026-01-01,5\nnope,5\n2026-01-03,??\n2026-01-04,0\n');
  const p = previewImport(data, data.options, { categories: cats });
  assert.equal(p.items.length, 1);
  assert.equal(p.skipped.zero, 1);
  assert.deepEqual(p.skipped.invalid, [
    { line: 3, reason: 'date', value: 'nope' },
    { line: 4, reason: 'amount', value: '??' },
  ]);
  assert.equal(p.items[0].currency, 'EUR'); // no currency column → default
});
