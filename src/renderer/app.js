import { CategoryStore, CURRENCIES, ICON_CHOICES, formatMoney } from './data/categories.js';
import { LocalStore, toCSV } from './data/store.js';
import { rangeFor, shift, inRange, labelFor, toISODate, parseISODate } from './data/period.js';
import { APP_VERSION, IS_STAGING } from './data/env.js';
import { decodeCSVBytes, readCSV, detectFormats, previewImport, expensesFromPreview, parseDate, normText, NEW_CATEGORY, IMPORT_FIELDS } from './data/import.js';
import { CLOUD_CONFIG } from './data/cloud-config.js';
import { Cloud } from './data/cloud.js';
import { Sync } from './data/sync.js';

const store = new LocalStore();
const categories = new CategoryStore(store.storage);
const cloud = new Cloud(CLOUD_CONFIG, store.storage);
const sync = new Sync({ store, categories, cloud });
const $ = (id) => document.getElementById(id);

const settings = store.getSettings();
const state = {
  period: settings.period || 'month',
  anchor: new Date(),
  currency: settings.currency || settings.viewCurrency || settings.defaultCurrency || 'EUR',
  expenses: [],
  entry: { category: null, value: '0', currency: null },
  expanded: new Set(),
  detail: null, // id of the expense open in the details sheet
  editing: null, // category being edited in the menu
  showAllCats: false,
  import: null, // CSV import in progress (see "Import from CSV")
};

// Locale decimal separator ("," in Catalan/Spanish, "." in English).
const DECIMAL = (1.5).toLocaleString().charAt(1);
const money = (n) => formatMoney(n, state.currency);
const round2 = (n) => Math.round(n * 100) / 100;

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- Data helpers ----------
function periodExpenses() {
  const range = rangeFor(state.period, state.anchor);
  return state.expenses.filter((e) => inRange(e.date, range));
}

function totalsByCategory(rows) {
  const map = new Map();
  for (const r of rows) {
    if (r.currency !== state.currency) continue;
    map.set(r.category, (map.get(r.category) || 0) + r.amount);
  }
  return map;
}

/**
 * Board geometry: icons sit evenly on a circle (clockwise from the top)
 * around the donut. Everything scales with the available space and the
 * number of categories, so it stays round on any screen.
 */
function circleLayout(width, height, n) {
  const S = Math.min(width, height);
  const AMOUNT_ROOM = 16; // label under the bottom icons
  let icon = 50;
  let R = S / 2 - icon / 2 - AMOUNT_ROOM;
  // Shrink icons when there are many categories so neighbours never touch.
  for (let i = 0; i < 2; i++) {
    const spacing = (2 * Math.PI * R) / Math.max(n, 1);
    icon = Math.max(28, Math.min(54, spacing * 0.7, S * 0.14));
    R = S / 2 - icon / 2 - AMOUNT_ROOM;
  }
  const donut = Math.max(120, 2 * (R - icon / 2 - 18)); // leave room for amounts under top icons
  const cx = width / 2;
  const cy = height / 2;
  const points = Array.from({ length: n }, (_, i) => {
    const a = -Math.PI / 2 + (2 * Math.PI * i) / n;
    return [cx + R * Math.cos(a), cy + R * Math.sin(a)];
  });
  return { cx, cy, icon, donut, points };
}

// ---------- Main screen ----------
function renderHeader() {
  $('periodLabel').textContent = labelFor(state.period, state.anchor);
  const isAll = state.period === 'all';
  $('prevBtn').disabled = isAll;
  $('nextBtn').disabled = isAll;
}

function catButton(cat, { amount = 0, mode = 'board' } = {}) {
  const btn = document.createElement('button');
  btn.className = 'cat-cell' + (mode === 'board' && !amount ? ' empty' : '');
  btn.style.setProperty('--c', cat.color);
  btn.dataset.category = cat.id;
  btn.title = cat.label;
  btn.setAttribute('aria-label', amount ? `${cat.label}: ${money(amount)}` : cat.label);
  btn.innerHTML = `<span class="cat-icon">${escapeHtml(cat.icon)}</span>` + (mode === 'board'
    ? `<span class="cat-amount">${amount ? money(amount) : ''}</span>`
    : `<span class="cat-name">${escapeHtml(cat.label)}</span>`);
  return btn;
}

function renderBoard(totals) {
  const board = $('board');
  board.querySelectorAll('.cat-cell').forEach((n) => n.remove());
  const cats = categories.active();
  // Also show deleted categories that still have spending in this period.
  for (const id of totals.keys()) {
    if (!cats.some((c) => c.id === id)) cats.push(categories.get(id));
  }
  for (const cat of cats) {
    const btn = catButton(cat, { amount: totals.get(cat.id) || 0 });
    btn.addEventListener('click', () => (cat.archived ? openList() : openAmount(cat.id)));
    board.appendChild(btn);
  }
  layoutBoard();
}

/** Positions the icons and sizes the donut; re-run whenever the board resizes. */
function layoutBoard() {
  const board = $('board');
  const cells = [...board.querySelectorAll('.cat-cell')];
  const { cx, cy, icon, donut, points } = circleLayout(board.clientWidth, board.clientHeight, cells.length);
  cells.forEach((el, i) => {
    el.style.left = `${points[i][0]}px`;
    el.style.top = `${points[i][1]}px`;
    el.style.setProperty('--sz', `${icon}px`);
  });
  const d = $('donut');
  d.style.left = `${cx}px`;
  d.style.top = `${cy}px`;
  d.style.setProperty('--d', `${donut}px`);
}

function renderDonut(totals) {
  const total = [...totals.values()].reduce((a, b) => a + b, 0);
  const r = 80;
  const C = 2 * Math.PI * r;
  const parts = [`<circle cx="100" cy="100" r="${r}" fill="none" stroke="#e3e6ea" stroke-width="26"/>`];
  if (total > 0) {
    let offset = 0;
    const gap = totals.size > 1 ? 1.5 : 0;
    for (const [catId, amt] of [...totals.entries()].sort((a, b) => b[1] - a[1])) {
      const len = (amt / total) * C;
      const seg = Math.max(len - gap, 0.5);
      parts.push(
        `<circle cx="100" cy="100" r="${r}" fill="none" stroke="${categories.get(catId).color}" stroke-width="26"
          stroke-dasharray="${seg} ${C - seg}" stroke-dashoffset="${-offset}" transform="rotate(-90 100 100)"/>`
      );
      offset += len;
    }
  }
  parts.push(`<circle cx="100" cy="100" r="66" fill="#fff"/>`);
  $('donutSvg').innerHTML = parts.join('');
  $('totalLabel').textContent = money(round2(total));
}

function render() {
  const totals = totalsByCategory(periodExpenses());
  $('importHint').hidden = state.expenses.length > 0;
  renderHeader();
  renderBoard(totals);
  renderDonut(totals);
  if (!$('listSheet').hidden) renderList();
  noteChanges();
}

// ---------- Overlays ----------
function closeAll() {
  $('scrim').hidden = true;
  $('drawer').hidden = true;
  document.querySelectorAll('.sheet').forEach((s) => (s.hidden = true));
}
function openSheet(id) {
  closeAll();
  $('toast').classList.remove('show'); // a stale "undo" shouldn't cover the next screen
  $('scrim').hidden = false;
  $(id).hidden = false;
}

// ---------- Hamburger menu ----------
function openDrawer() {
  closeAll();
  state.editing = null;
  state.showAllCats = false;
  $('toast').classList.remove('show');
  renderDrawer();
  $('scrim').hidden = false;
  $('drawer').hidden = false;
}

function renderDrawer() {
  document.querySelectorAll('#periodOptions button').forEach((b) =>
    b.classList.toggle('active', b.dataset.period === state.period));
  $('mainCurrency').value = state.currency;
  renderCategories();
  renderSync();
  $('drawerSummary').textContent = `${state.period === 'all' ? 'All time' : state.period} · ${state.currency}`;
}

function setPeriod(p) {
  state.period = p;
  state.anchor = new Date();
  store.saveSettings({ period: p });
  renderDrawer();
  render();
}

function setCurrency(code) {
  state.currency = code;
  store.saveSettings({ currency: code });
  renderDrawer();
  render();
}

// ---------- Add expense: category picker → amount ----------
function openCategoryPicker() {
  const grid = $('categoryGrid');
  grid.innerHTML = '';
  for (const cat of categories.active()) {
    const btn = catButton(cat, { mode: 'picker' });
    btn.addEventListener('click', () => openAmount(cat.id));
    grid.appendChild(btn);
  }
  openSheet('categorySheet');
}

function openAmount(categoryId) {
  const cat = categories.get(categoryId);
  state.entry = { category: categoryId, value: '0', currency: state.currency };
  $('amountHead').style.setProperty('--c', cat.color);
  $('amountCat').innerHTML = `<span class="cat-icon" style="--c:${cat.color}">${escapeHtml(cat.icon)}</span><span>${escapeHtml(cat.label)}</span>`;
  $('currencySelect').value = state.entry.currency;
  const today = toISODate(new Date());
  const range = rangeFor(state.period, state.anchor);
  $('dateInput').value = inRange(today, range) ? today : range.end || today;
  $('noteInput').value = '';
  renderAmount();
  openSheet('amountSheet');
}

function renderAmount() {
  const v = state.entry.value;
  const [int, dec] = v.split('.');
  $('amountValue').textContent = Number(int).toLocaleString() + (dec !== undefined ? DECIMAL + dec : '');
  const ok = Number(v) > 0;
  $('confirmBtn').disabled = !ok;
  $('confirmBtn').textContent = ok
    ? `Add ${formatMoney(Number(v), state.entry.currency)} · ${categories.get(state.entry.category).label}`
    : 'Add expense';
}

function pressKey(key) {
  let v = state.entry.value;
  if (key === 'back') v = v.length > 1 ? v.slice(0, -1) : '0';
  else if (key === '.') { if (!v.includes('.')) v += '.'; }
  else if (/^\d$/.test(key)) {
    const [int, dec] = v.split('.');
    if (dec !== undefined) { if (dec.length >= 2) return; v += key; }
    else { if (int.length >= 9) return; v = v === '0' ? key : v + key; }
  } else return;
  state.entry.value = v;
  renderAmount();
}

async function confirmAmount() {
  const amount = Number(state.entry.value);
  if (!(amount > 0)) return;
  const row = await store.add({
    date: $('dateInput').value || toISODate(new Date()),
    category: state.entry.category,
    amount,
    currency: state.entry.currency,
    note: $('noteInput').value,
  });
  await reload();
  closeAll();
  const other = row.currency !== state.currency ? ` (shown when main currency is ${row.currency})` : '';
  toast(`${formatMoney(row.amount, row.currency)} added to ${categories.get(row.category).label}${other}`, async () => {
    await store.remove(row.id);
    await reload();
  });
}

// ---------- Expense list (tap the donut) ----------
function openList() {
  renderList();
  openSheet('listSheet');
}

function renderList() {
  const rows = periodExpenses();
  const inCur = rows.filter((r) => r.currency === state.currency);
  const total = inCur.reduce((a, r) => a + r.amount, 0);
  $('listTitle').textContent = `${labelFor(state.period, state.anchor)} · ${money(round2(total))}`;
  const body = $('listBody');
  body.innerHTML = '';
  if (!inCur.length) {
    body.innerHTML = `<div class="empty-state">No expenses in ${state.currency} for this period.<br/>Tap <b>+ Expense</b> to add one.</div>`;
  }

  const groups = new Map();
  for (const r of inCur) {
    if (!groups.has(r.category)) groups.set(r.category, []);
    groups.get(r.category).push(r);
  }
  const sorted = [...groups.entries()]
    .map(([cat, items]) => [cat, items, items.reduce((a, r) => a + r.amount, 0)])
    .sort((a, b) => b[2] - a[2]);

  for (const [catId, items, sum] of sorted) {
    const cat = categories.get(catId);
    const pct = total ? (sum / total) * 100 : 0;
    const g = document.createElement('div');
    g.className = 'group';
    g.style.setProperty('--c', cat.color);
    g.innerHTML = `
      <button class="group-row">
        <span class="cat-icon">${escapeHtml(cat.icon)}</span>
        <span class="group-label"><span>${escapeHtml(cat.label)}${cat.archived ? ' <small>(deleted)</small>' : ''}</span><span class="bar"><i style="width:${pct.toFixed(1)}%"></i></span></span>
        <span class="group-total">${money(round2(sum))}<small>${pct.toFixed(0)}% · ${items.length}</small></span>
      </button>`;
    g.querySelector('.group-row').addEventListener('click', () => {
      state.expanded.has(catId) ? state.expanded.delete(catId) : state.expanded.add(catId);
      renderList();
    });
    if (state.expanded.has(catId)) {
      const list = document.createElement('div');
      list.className = 'items';
      items
        .slice()
        .sort((a, b) => (b.date + b.createdAt).localeCompare(a.date + a.createdAt))
        .forEach((r) => {
          const it = document.createElement('div');
          it.className = 'item-wrap';
          const d = parseISODate(r.date).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
          it.innerHTML = `
            <button class="item-del" tabindex="-1" aria-hidden="true">Delete</button>
            <button class="item">
              <span class="item-meta"><span>${escapeHtml(r.note) || escapeHtml(cat.label)}</span><small>${d}</small></span>
              <span class="item-amt">${formatMoney(r.amount, r.currency)}</span>
              <span class="item-more" aria-hidden="true">›</span>
            </button>`;
          enableSwipe(it, { onTap: () => openDetail(r.id), onDelete: () => deleteExpense(r) });
          list.appendChild(it);
        });
      g.appendChild(list);
    }
    body.appendChild(g);
  }

  const others = rows.filter((r) => r.currency !== state.currency);
  if (others.length) {
    const byCur = {};
    for (const r of others) byCur[r.currency] = (byCur[r.currency] || 0) + r.amount;
    const p = document.createElement('div');
    p.className = 'other-currencies';
    p.textContent = 'Also in this period: ' +
      Object.entries(byCur).map(([c, a]) => formatMoney(round2(a), c)).join(', ') +
      ' — change the main currency in the ☰ menu to see them.';
    body.appendChild(p);
  }
}

async function deleteExpense(r) {
  await store.remove(r.id);
  await reload();
  toast(`Deleted ${formatMoney(r.amount, r.currency)}`, async () => {
    await store.restore(r);
    await reload();
  });
}

/**
 * Swipe an expense left: a short swipe uncovers "Delete", a long one deletes.
 * Pointer events, so it also works dragging with a mouse. Vertical scrolling
 * stays with the browser (touch-action: pan-y in the CSS).
 */
const SWIPE_OPEN = 88; // width of the uncovered "Delete" button, same as .item-del
let openSwipe = null; // the row left open, if any: { wrap, close }

function enableSwipe(wrap, { onTap, onDelete }) {
  const row = wrap.querySelector('.item');
  const del = wrap.querySelector('.item-del');
  let start = null; // { x, y, from, id }
  let offset = 0;
  let swiping = false;
  let ignoreClick = false;

  const moveTo = (x) => { offset = x; row.style.transform = x ? `translateX(${x}px)` : ''; };
  const close = () => {
    moveTo(0);
    del.tabIndex = -1;
    del.setAttribute('aria-hidden', 'true');
    if (openSwipe?.wrap === wrap) openSwipe = null;
  };
  const open = () => {
    moveTo(-SWIPE_OPEN);
    del.tabIndex = 0;
    del.removeAttribute('aria-hidden');
    openSwipe = { wrap, close };
  };
  const isLong = () => -offset > wrap.offsetWidth * 0.55;

  row.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || e.button) return;
    ignoreClick = false;
    if (openSwipe && openSwipe.wrap !== wrap) { openSwipe.close(); ignoreClick = true; }
    start = { x: e.clientX, y: e.clientY, from: offset, id: e.pointerId };
    swiping = false;
  });
  row.addEventListener('pointermove', (e) => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x;
    if (!swiping) {
      if (Math.abs(dx) < 8 || Math.abs(dx) < Math.abs(e.clientY - start.y)) return;
      swiping = true;
      row.setPointerCapture(e.pointerId);
      wrap.classList.add('swiping');
    }
    moveTo(Math.min(0, start.from + dx));
    wrap.classList.toggle('will-delete', isLong());
  });
  const end = (e) => {
    if (!start || e.pointerId !== start.id) return;
    start = null;
    if (!swiping) return;
    swiping = false;
    ignoreClick = true; // the click that follows a drag isn't a tap
    wrap.classList.remove('swiping', 'will-delete');
    if (e.type === 'pointerup' && isLong()) {
      moveTo(-wrap.offsetWidth);
      onDelete();
    } else if (-offset > SWIPE_OPEN / 2) open();
    else close();
  };
  row.addEventListener('pointerup', end);
  row.addEventListener('pointercancel', end);
  row.addEventListener('click', (e) => {
    if (ignoreClick && e.detail) { ignoreClick = false; return; } // e.detail is 0 for the keyboard
    if (offset) close();
    else onTap();
  });
  del.addEventListener('click', onDelete);
}

// ---------- Expense details (tap an expense in the list) ----------
function openDetail(id) {
  const r = state.expenses.find((x) => x.id === id);
  if (!r) return;
  state.detail = id;
  const cat = categories.get(r.category);
  const date = parseISODate(r.date).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const added = r.createdAt ? new Date(r.createdAt) : null;
  const rows = [
    ['Category', `${escapeHtml(cat.icon)} ${escapeHtml(cat.label)}${cat.archived ? ' (deleted)' : ''}`],
    ['Date', escapeHtml(date)],
    ['Note', r.note ? escapeHtml(r.note) : '<span class="muted">No note</span>'],
  ];
  if (added && !Number.isNaN(added.getTime())) {
    rows.push(['Added', escapeHtml(added.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }))]);
  }
  $('detailBody').innerHTML = `
    <div class="detail-amount">${formatMoney(r.amount, r.currency)}</div>
    <dl class="detail-rows">${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>`;
  openSheet('detailSheet');
}

async function deleteFromDetail() {
  const r = state.expenses.find((x) => x.id === state.detail);
  openList();
  if (r) await deleteExpense(r);
}

// ---------- Categories (inline in the menu) ----------
// state.editing: null, or { id (null = new), label, icon }
const COLLAPSED_COUNT = 3;

function renderCategories() {
  const list = $('categoriesList');
  list.innerHTML = '';
  const cats = categories.active();
  const visible = state.showAllCats ? cats : cats.slice(0, COLLAPSED_COUNT);
  $('catCount').textContent = cats.length;

  for (const cat of visible) {
    const open = state.editing?.id === cat.id;
    const row = document.createElement('div');
    row.className = 'cat-row' + (open ? ' open' : '');
    row.dataset.id = cat.id;
    row.style.setProperty('--c', cat.color);
    row.innerHTML = `
      <span class="handle" title="Drag to reorder" aria-label="Drag ${escapeHtml(cat.label)} to reorder">⠿</span>
      <span class="name"><span class="cat-icon">${escapeHtml(cat.icon)}</span><span>${escapeHtml(cat.label)}</span></span>
      <button class="row-act edit" aria-label="Edit ${escapeHtml(cat.label)}">✎</button>
      <button class="row-act del" aria-label="Delete ${escapeHtml(cat.label)}">🗑</button>`;
    row.querySelector('.edit').addEventListener('click', () => toggleEdit(cat));
    row.querySelector('.name').addEventListener('click', () => toggleEdit(cat));
    row.querySelector('.del').addEventListener('click', () => deleteCategory(cat));
    row.querySelector('.handle').addEventListener('pointerdown', (ev) => startDrag(ev, cat.id));
    list.appendChild(row);
    if (open) list.appendChild(categoryEditor());
  }

  const more = $('showAllCats');
  more.hidden = cats.length <= COLLAPSED_COUNT;
  more.textContent = state.showAllCats ? 'Show less ▴' : `Show all ${cats.length} ▾`;

  const slot = $('newCategorySlot');
  slot.innerHTML = '';
  const adding = state.editing && state.editing.id === null;
  if (adding) slot.appendChild(categoryEditor());
  $('addCategoryBtn').hidden = adding;
}

function toggleEdit(cat) {
  state.editing = state.editing?.id === cat.id ? null : { id: cat.id, label: cat.label, icon: cat.icon };
  renderCategories();
}

function deleteCategory(cat) {
  try {
    categories.remove(cat.id);
  } catch (err) {
    toast(err.message);
    return;
  }
  if (state.editing?.id === cat.id) state.editing = null;
  renderCategories();
  render();
  const used = state.expenses.filter((x) => x.category === cat.id).length;
  toast(`Deleted ${cat.label}` + (used ? ` — its ${used} past expense${used > 1 ? 's stay' : ' stays'} in history` : ''), () => {
    categories.unarchive(cat.id);
    renderCategories();
    render();
  });
}

/** Last character the user typed/pasted (handles multi-codepoint emoji). */
function lastGrapheme(str) {
  const s = String(str).trim();
  if (!s) return '';
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    const parts = [...new Intl.Segmenter().segment(s)];
    return parts[parts.length - 1].segment;
  }
  return [...s].pop();
}

function categoryEditor() {
  const e = state.editing;
  const isNew = e.id === null;
  const el = document.createElement('div');
  el.className = 'cat-editor';
  const icons = ICON_CHOICES.includes(e.icon) ? ICON_CHOICES : [e.icon, ...ICON_CHOICES];
  el.innerHTML = `
    <div class="ed-top">
      <input type="text" class="select emoji-in" aria-label="Emoji" value="${escapeHtml(e.icon)}" />
      <input type="text" class="select name-in" maxlength="24" placeholder="Name (e.g. Rent)" value="${escapeHtml(e.label)}" />
    </div>
    <p class="ed-hint">Pick an emoji below or type any one from your keyboard.</p>
    <div class="icon-grid">${icons.map((ic) => `<button class="${ic === e.icon ? 'sel' : ''}">${ic}</button>`).join('')}</div>
    <p class="error"></p>
    <div class="ed-actions">
      <button class="save">${isNew ? 'Add' : 'Save'}</button>
      <button class="cancel">Cancel</button>
    </div>`;

  const emojiIn = el.querySelector('.emoji-in');
  const nameIn = el.querySelector('.name-in');
  const error = el.querySelector('.error');
  const markSelected = () => el.querySelectorAll('.icon-grid button').forEach((x) => x.classList.toggle('sel', x.textContent === e.icon));

  nameIn.addEventListener('input', () => { e.label = nameIn.value; error.textContent = ''; });
  nameIn.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') save(); });
  emojiIn.addEventListener('focus', () => emojiIn.select());
  emojiIn.addEventListener('input', () => {
    const g = lastGrapheme(emojiIn.value);
    if (g) { e.icon = g; emojiIn.value = g; markSelected(); }
  });
  el.querySelector('.icon-grid').addEventListener('click', (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    e.icon = b.textContent;
    emojiIn.value = e.icon;
    markSelected();
  });

  function save() {
    try {
      if (isNew) {
        categories.add(e);
        state.showAllCats = categories.active().length > COLLAPSED_COUNT; // so the new one is visible
      } else categories.update(e.id, e);
    } catch (err) {
      error.textContent = err.message;
      return;
    }
    state.editing = null;
    renderCategories();
    render();
  }
  el.querySelector('.save').addEventListener('click', save);
  el.querySelector('.cancel').addEventListener('click', () => { state.editing = null; renderCategories(); });

  if (isNew) setTimeout(() => nameIn.focus(), 30);
  return el;
}

/**
 * Drag & drop reordering with pointer events (works with touch, mouse and pen;
 * HTML5 drag-and-drop doesn't work on phones). The row follows the finger and
 * swaps with its neighbour once it passes the neighbour's middle.
 */
function startDrag(ev, id) {
  ev.preventDefault();
  if (state.editing) { state.editing = null; renderCategories(); }
  const list = $('categoriesList');
  const drawer = $('drawer');
  const row = list.querySelector(`.cat-row[data-id="${CSS.escape(id)}"]`);
  if (!row) return;

  const startY = ev.clientY;
  const startScroll = drawer.scrollTop;
  const baseTop = row.offsetTop;
  row.classList.add('dragging');
  document.body.classList.add('is-dragging');
  let autoScroll = 0;
  let lastY = startY;

  const update = () => {
    const dy = lastY - startY + (drawer.scrollTop - startScroll);
    const visualTop = baseTop + dy;
    const mid = visualTop + row.offsetHeight / 2;
    const prev = row.previousElementSibling;
    const next = row.nextElementSibling;
    if (next && mid > next.offsetTop + next.offsetHeight / 2) list.insertBefore(next, row);
    else if (prev && mid < prev.offsetTop + prev.offsetHeight / 2) list.insertBefore(row, prev);
    row.style.transform = `translateY(${visualTop - row.offsetTop}px)`;
  };

  const tick = () => {
    if (!autoScroll) return;
    drawer.scrollTop += autoScroll;
    update();
    requestAnimationFrame(tick);
  };

  const onMove = (e) => {
    lastY = e.clientY;
    const r = drawer.getBoundingClientRect();
    const was = autoScroll;
    autoScroll = lastY < r.top + 40 ? -6 : lastY > r.bottom - 40 ? 6 : 0;
    if (autoScroll && !was) requestAnimationFrame(tick);
    update();
  };

  const onUp = () => {
    autoScroll = 0;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    row.classList.remove('dragging');
    row.style.transform = '';
    document.body.classList.remove('is-dragging');
    const visibleIds = [...list.querySelectorAll('.cat-row')].map((r) => r.dataset.id);
    const rest = categories.active().map((c) => c.id).filter((x) => !visibleIds.includes(x));
    categories.reorder([...visibleIds, ...rest]);
    renderCategories();
    render();
  };

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
}

// ---------- Misc ----------
let toastTimer;
function toast(msg, undo, ms = 4000) {
  const t = $('toast');
  t.innerHTML = `<span>${escapeHtml(msg)}</span>`;
  if (undo) {
    const b = document.createElement('button');
    b.textContent = 'UNDO';
    b.onclick = () => { t.classList.remove('show'); undo(); };
    t.appendChild(b);
  }
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

// ---------- Export: ☰ → Export opens a small modal with one button ----------
function openExport() {
  const n = state.expenses.length;
  $('exportInfo').textContent = n
    ? `${n === 1 ? 'Your 1 expense' : `All ${n} expenses`} as a CSV file. Open it in Google Sheets or Excel, or keep it as a backup to import later.`
    : 'No expenses yet. Add some first.';
  $('exportConfirm').disabled = !n;
  openSheet('exportSheet');
}

async function exportCSV() {
  closeAll();
  const rows = (await store.list()).slice().sort((a, b) => a.date.localeCompare(b.date));
  const csv = toCSV(rows);
  // Inside an embedded/sandboxed page downloads are blocked: copy instead.
  if (window.self !== window.top) {
    try {
      await navigator.clipboard.writeText(csv);
      toast(`Copied ${rows.length} expenses as CSV — paste into Google Sheets`);
    } catch {
      toast('Export not available here — use the desktop app');
    }
    return;
  }
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `butxaca-expenses-${toISODate(new Date())}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast(`Exported ${rows.length} expense${rows.length === 1 ? '' : 's'}`);
}

// ---------- Import from CSV ----------
// Two sheets: #importIntroSheet (where to get a file + "Choose file") and
// #importSheet (questions if needed → summary → categories → "Add N expenses").
// state.import: null, or { fileName, data: { delimiter, headers, rows }, options, map, preview, showColumns }
// Parsing and guessing live in data/import.js; this is only the UI.
const IMPORT_FIELD_LABELS = { date: 'Date', amount: 'Amount', category: 'Category', note: 'Note', currency: 'Currency' };
const IMPORT_SOURCE_LABELS = { butxaca: '👛 Butxaca backup', monefy: '💚 Monefy export', generic: '📄 CSV file' };
const plural = (k, one, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;

function openImportIntro(problem = '') {
  openSheet('importIntroSheet');
  $('importIntroError').textContent = problem;
  $('importIntroSheet').scrollTop = 0;
}

async function onImportFile(ev) {
  const file = ev.target.files?.[0];
  ev.target.value = ''; // so picking the same file again still works
  if (file) await importFromFile(file);
}

/** Read a picked or dropped file and open the review sheet, or explain on the intro sheet what's wrong. */
async function importFromFile(file) {
  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    return openImportIntro(`Couldn't open ${file.name}. Try saving it again.`);
  }
  const sig = String.fromCharCode(...bytes.slice(0, 4));
  if (sig.startsWith('PK') || (bytes[0] === 0xd0 && bytes[1] === 0xcf)) {
    return openImportIntro(`“${file.name}” is an Excel or Numbers file. Export it again choosing CSV, or open it and use Save as → CSV.`);
  }
  if (sig === '%PDF') {
    return openImportIntro(`“${file.name}” is a PDF. Butxaca needs a CSV file: look for “Export as CSV” or “Download movements” in your bank or app.`);
  }
  let parsed;
  try {
    parsed = readCSV(decodeCSVBytes(bytes), { defaultCurrency: state.currency });
  } catch {
    return openImportIntro(`Couldn't read “${file.name}”. Is it a CSV file?`);
  }
  if (parsed.headers.length < 2 || !parsed.rows.length) {
    return openImportIntro(`“${file.name}” has no rows Butxaca can read. It needs one line per expense, with at least a date and an amount.`);
  }
  const { options, ...data } = parsed;
  // Start from the choices made in earlier imports ("Toiletry" → Health), if those categories still exist.
  const remembered = store.getSettings().importCategories || {};
  const map = Object.fromEntries(Object.entries(remembered).filter(([, id]) => categories.active().some((c) => c.id === id)));
  state.import = { fileName: file.name, data, options, map, preview: null, showColumns: false };
  renderImport();
  openSheet('importSheet');
  $('importSheet').scrollTop = 0;
}

// Icon for a category the import creates, from words in its name (en / es / ca).
const IMPORT_ICONS = [
  [/\b(pet|pets|mascota|mascotes|mascotas|dog|gos|perro|cat|gat|gato)\b/, '🐶'],
  [/(toilet|higien|cosmet|beauty|bellesa|belleza|perfum)/, '🧴'],
  [/(coffee|cafe)/, '☕'],
  [/(beer|cervez|cervesa|drink|copes|copas)/, '🍺'],
  [/(travel|trip|viaje|viatge|holiday|vacacion|vacances|flight|vuelo|vol)/, '✈️'],
  [/(hotel|hostal)/, '🏨'],
  [/(fuel|gasolin|benzina|diesel)/, '⛽'],
  [/\b(rent|lloguer|alquiler|mortgage|hipoteca)/, '🏠'],
  [/\b(electric|light|luz|llum)/, '💡'],
  [/\b(water|agua|aigua)\b/, '💧'],
  [/(subscri|suscrip|subscrip|streaming|netflix|spotify)/, '📺'],
  [/(book|llibre|libro)/, '📚'],
  [/(educa|school|escola|colegio|course|curs|curso|universi)/, '🎓'],
  [/\b(baby|bebe|kid|child|nen|nena|nino|nina)/, '👶'],
  [/(toy|joguin|juguet)/, '🧸'],
  [/(insur|seguro|asseguran)/, '🛡️'],
  [/\b(bank|banco|banc|fees?|comision|comissio)/, '🏦'],
  [/(saving|ahorro|estalvi|invest)/, '📈'],
  [/(hair|pelu|perruq|barber)/, '💇'],
  [/\b(dent|dentist|dentista)\b/, '🦷'],
  [/(doctor|metge|medic)/, '🩺'],
  [/(game|joc|juego|videojoc)/, '🎮'],
  [/(music|musica|concert)/, '🎵'],
  [/(tobacco|tabac|tabaco|smok)/, '🚬'],
  [/(computer|ordinador|ordenador|tech|electron)/, '💻'],
  [/(party|festa|fiesta)/, '🎉'],
  [/(charity|donat|donacio|ong)/, '❤️'],
  [/(clean|neteja|limpieza)/, '🧹'],
  [/(repair|repara|bricolat|bricolaje|tool)/, '🔧'],
  [/(shoe|sabata|zapato)/, '👟'],
  [/(furniture|moble|mueble)/, '🛋️'],
  [/\b(bike|bici)/, '🚲'],
  [/\b(metro|train|tren)\b/, '🚇'],
  [/\b(bread|pa|pan|bakery|forn|panaderia)\b/, '🥖'],
  [/(pizza|takeaway|delivery|glovo)/, '🍕'],
];
function importCategoryIcon(label) {
  const n = normText(label);
  return (IMPORT_ICONS.find(([re]) => re.test(n)) || [null, '🏷️'])[1];
}

/** Label for a category the import creates. Butxaca backups store ids ("eating_out"). */
function importCategoryLabel(name) {
  if (state.import?.options.source !== 'butxaca') return name;
  const s = name.replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Icon + label a source category will end up with (existing category, or the one the import creates). */
function importTarget(target, name) {
  if (target.startsWith(NEW_CATEGORY)) {
    const label = importCategoryLabel(name);
    return { icon: importCategoryIcon(label), label, isNew: true };
  }
  const c = categories.get(target);
  return { icon: c.icon, label: c.label, isNew: false, archived: !!c.archived };
}

function renderImport() {
  const imp = state.import;
  if (!imp) return;
  const { data, options: o } = imp;
  const p = previewImport(data, o, { existing: state.expenses, categories: categories.items, map: imp.map });
  imp.preview = p;
  const n = p.items.length;
  const missing = o.columns.date < 0 || o.columns.amount < 0;
  const opt = (value, label, current) =>
    `<option value="${escapeHtml(value)}"${value === current ? ' selected' : ''}>${label}</option>`;

  // Column pickers show an example value, so "Started Date — 2026-11-02" is easy to recognise.
  const example = (i) => {
    const v = data.rows.map((r) => String(r[i] ?? '').trim()).find(Boolean) || '';
    return v.length > 22 ? `${v.slice(0, 21)}…` : v;
  };
  const colSelect = (field) => {
    const required = field === 'date' || field === 'amount';
    const current = String(o.columns[field]);
    return `<select class="select" data-col="${field}">
      ${opt('-1', required ? 'Choose a column…' : '— none —', current)}
      ${data.headers.map((h, i) => opt(String(i), escapeHtml(h || `Column ${i + 1}`) + (example(i) ? ` — ${escapeHtml(example(i))}` : ''), current)).join('')}
    </select>`;
  };

  // 1. Questions: only what we couldn't work out ourselves.
  const questions = [];
  if (o.columns.date < 0) questions.push(`<div class="imp-q"><p><b>Which column has the date?</b></p>${colSelect('date')}</div>`);
  if (o.columns.amount < 0) questions.push(`<div class="imp-q"><p><b>Which column has the amount?</b></p>${colSelect('amount')}</div>`);
  if (!missing && o.dateAmbiguous) {
    const ex = data.rows.map((r) => String(r[o.columns.date] ?? '').trim())
      .find((v) => parseDate(v, 'DMY') && parseDate(v, 'MDY') && parseDate(v, 'DMY') !== parseDate(v, 'MDY'));
    if (ex) {
      const long = (iso) => parseISODate(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
      const choice = (order) => `<button data-action="dateOrder" data-value="${order}" class="${o.dateOrder === order ? 'sel' : ''}">${long(parseDate(ex, order))}</button>`;
      questions.push(`<div class="imp-q">
        <p><b>What date is “${escapeHtml(ex.split(/[ T]/)[0])}”?</b><small>Dates in this file can be read two ways. Pick the right one.</small></p>
        <div class="imp-choices">${choice('DMY')}${choice('MDY')}</div>
      </div>`);
    }
  }

  // 2. Summary: what will be added, with the first few rows so it's easy to check.
  const s = p.skipped;
  const fmtDay = (d) => parseISODate(d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const fmtShort = (d) => parseISODate(d).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  const firstRows = p.items.slice(0, 3).map((it) => {
    const t = importTarget(p.map[it.category], it.category);
    return `<div class="imp-row"><span class="imp-row-date">${fmtShort(it.date)}</span>
      <span class="imp-row-what">${escapeHtml(t.icon)} ${escapeHtml(it.note || t.label)}</span>
      <b>${formatMoney(it.amount, it.currency)}</b></div>`;
  }).join('');
  const summary = n
    ? `<div class="imp-summary">
        <div class="imp-big">✅ ${plural(n, 'expense')} ready to add</div>
        <div class="imp-total">${Object.entries(p.totals).map(([c, a]) => formatMoney(a, c)).join(' + ')}</div>
        <small>${p.range.start === p.range.end ? fmtDay(p.range.start) : `${fmtDay(p.range.start)} → ${fmtDay(p.range.end)}`}</small>
        <div class="imp-rows">${firstRows}${n > 3 ? `<small>…and ${n - 3} more</small>` : ''}</div>
      </div>`
    : `<div class="imp-summary">
        <div class="imp-big">${s.duplicate ? '👍 Nothing new to add' : 'No expenses found'}</div>
        <small>${s.duplicate ? 'Everything in this file is already in Butxaca.' : 'Check “Something looks wrong?” below.'}</small>
      </div>`;
  const notAdded = [
    s.duplicate && `${plural(s.duplicate, 'expense')} you already have`,
    s.income && `${plural(s.income, 'income entry', 'income entries')} (Butxaca only tracks spending)`,
    s.transfer && `${plural(s.transfer, 'transfer')} between your accounts`,
    s.zero && `${plural(s.zero, 'line')} with no amount`,
    s.invalid.length && `${plural(s.invalid.length, 'line')} that couldn't be read`,
  ].filter(Boolean);
  const invalidLines = s.invalid.slice(0, 5)
    .map((x) => `Line ${x.line}: ${x.reason === 'date' ? 'date' : 'amount'} “${escapeHtml(x.value || 'empty')}”`)
    .concat(s.invalid.length > 5 ? [`…and ${s.invalid.length - 5} more`] : []).join('<br/>');
  const skipped = notAdded.length && (n || !s.duplicate || notAdded.length > 1)
    ? `<div class="imp-skipped"><b>Not added</b><ul>${notAdded.map((x) => `<li>${x}</li>`).join('')}</ul>
        ${s.invalid.length ? `<details class="imp-more"><summary>Show lines that couldn't be read</summary><p>${invalidLines}</p></details>` : ''}</div>`
    : '';

  // 3. Categories: new ones first, since those are the ones worth a look.
  const hasCategoryColumn = o.columns.category >= 0;
  const isNew = (g) => p.map[g.name].startsWith(NEW_CATEGORY);
  const newCount = p.categories.filter(isNew).length;
  const ordered = [...p.categories.filter(isNew), ...p.categories.filter((g) => !isNew(g))];
  const active = categories.active();
  const catRows = ordered.map((g) => {
    const target = p.map[g.name];
    const t = importTarget(target, g.name);
    const totals = Object.entries(g.totals).map(([c, a]) => formatMoney(a, c)).join(' + ');
    const choices = [
      g.name ? opt(NEW_CATEGORY + g.name, `${escapeHtml(importCategoryIcon(importCategoryLabel(g.name)))} ${escapeHtml(importCategoryLabel(g.name))} (new)`, target) : '',
      t.archived ? opt(target, `${escapeHtml(t.icon)} ${escapeHtml(t.label)} (deleted)`, target) : '',
      ...active.map((c) => opt(c.id, `${escapeHtml(c.icon)} ${escapeHtml(c.label)}`, target)),
    ].join('');
    const name = hasCategoryColumn ? (g.name ? escapeHtml(g.name) : '<i>No category</i>') : 'All expenses';
    return `<div class="imp-cat">
        <div class="imp-cat-name"><strong>${name}${t.isNew ? ' <span class="imp-badge">new</span>' : ''}</strong><small>${plural(g.count, 'expense')} · ${totals}</small></div>
        <span class="imp-arrow" aria-hidden="true">→</span>
        <select class="select" data-cat="${escapeHtml(g.name)}" aria-label="Butxaca category for ${escapeHtml(g.name || 'expenses with no category')}">${choices}</select>
      </div>`;
  }).join('');
  const catHint = !hasCategoryColumn
    ? 'This file has no categories. Pick where its expenses go:'
    : [p.categories.length - newCount && `${p.categories.length - newCount} matched to yours`, newCount && `${newCount} will be created`]
      .filter(Boolean).join(', ') + '. Tap one to change it.';
  const categoriesHtml = n ? `<h3 class="imp-h">${hasCategoryColumn ? 'Categories' : 'Category'}</h3><p class="hint top">${catHint}</p>${catRows}` : '';

  // 4. Everything else, tucked away.
  const advanced = `
    <details class="imp-box" id="importColumns"${imp.showColumns ? ' open' : ''}>
      <summary>Something looks wrong? Adjust how the file is read</summary>
      <div class="imp-grid">
        ${IMPORT_FIELDS.map((f) => `<label>${IMPORT_FIELD_LABELS[f]}</label>${colSelect(f)}`).join('')}
        ${o.columns.currency < 0 ? `<label>Currency</label><select class="select" data-opt="currency">${CURRENCIES.map((c) => opt(c.code, `${c.code} — ${c.name}`, o.currency)).join('')}</select>` : ''}
        <label>Dates</label>
        <select class="select" data-opt="dateOrder">
          ${opt('DMY', 'Day/month/year (31/12)', o.dateOrder)}${opt('MDY', 'Month/day/year (12/31)', o.dateOrder)}${opt('YMD', 'Year-month-day', o.dateOrder)}
        </select>
        <label>Decimals</label>
        <select class="select" data-opt="decimal">${opt(',', '1.234,56', o.decimal)}${opt('.', '1,234.56', o.decimal)}</select>
        <label>Add</label>
        <select class="select" data-opt="signMode">
          ${opt('negative', 'Only negative amounts (spending)', o.signMode)}${opt('all', 'Every line', o.signMode)}
        </select>
      </div>
    </details>`;

  $('importBody').innerHTML = `
    <p class="imp-source">${IMPORT_SOURCE_LABELS[o.source]} · ${escapeHtml(imp.fileName)}</p>
    ${questions.length ? `<div class="imp-questions">${questions.join('')}</div>` : ''}
    ${missing ? '' : summary + skipped + categoriesHtml}
    ${advanced}
    <button class="confirm" id="importConfirm"${n && !missing ? '' : ' disabled'}>${
      missing ? `Answer the question${questions.length > 1 ? 's' : ''} above` : n ? `Add ${plural(n, 'expense')}` : 'Nothing to add'}</button>`;

  // <details> "toggle" doesn't bubble, so listen on the new element each render.
  $('importColumns').addEventListener('toggle', (e) => { imp.showColumns = e.target.open; });
}

function onImportChange(e) {
  const imp = state.import;
  const t = e.target;
  if (!imp || t.tagName !== 'SELECT') return;
  const o = imp.options;
  if (t.dataset.col) {
    o.columns = { ...o.columns, [t.dataset.col]: Number(t.value) };
    // A different date/amount column may use a different date order / decimal mark.
    const f = detectFormats(imp.data.rows, o.columns, imp.data.delimiter);
    if (t.dataset.col === 'date') Object.assign(o, { dateOrder: f.dateOrder, dateAmbiguous: f.dateAmbiguous });
    if (t.dataset.col === 'amount') Object.assign(o, { decimal: f.decimal, signMode: f.signMode });
    if (t.dataset.col === 'category') imp.map = {};
  } else if (t.dataset.opt) {
    o[t.dataset.opt] = t.value;
  } else if ('cat' in t.dataset) {
    imp.map[t.dataset.cat] = t.value;
  }
  renderImport();
}

function onImportClick(e) {
  const b = e.target.closest('button');
  if (!b || !state.import) return;
  if (b.id === 'importConfirm') confirmImport();
  else if (b.dataset.action === 'dateOrder') {
    state.import.options.dateOrder = b.dataset.value;
    renderImport();
  }
}

async function confirmImport() {
  const imp = state.import;
  const p = imp?.preview;
  if (!p?.items.length) return;

  // Create (or bring back) the categories chosen as "＋ New".
  const resolved = {};
  const created = [];
  const revived = [];
  for (const g of p.categories) {
    const target = p.map[g.name];
    if (!target.startsWith(NEW_CATEGORY)) { resolved[g.name] = target; continue; }
    const label = importCategoryLabel(g.name);
    const same = categories.items.find((c) => normText(c.label) === normText(label));
    if (same && same.archived) { categories.unarchive(same.id); revived.push(same.id); }
    else if (!same) created.push(categories.add({ label, icon: importCategoryIcon(label) }).id);
    resolved[g.name] = same ? same.id : created[created.length - 1];
  }
  const dropCategories = () => {
    for (const id of [...created, ...revived]) { try { categories.remove(id); } catch { /* keep the last one */ } }
  };

  const rows = expensesFromPreview(p, resolved);
  try {
    await store.addMany(rows);
  } catch {
    dropCategories();
    toast('Not enough space on this device to import that file');
    return;
  }
  if (imp.options.source !== 'butxaca') { // backups already use Butxaca ids
    store.saveSettings({ importCategories: { ...(store.getSettings().importCategories || {}), ...resolved } });
  }
  state.import = null;
  // Show the new expenses: if none fall in the period on screen, go to the latest one.
  if (!rows.some((r) => inRange(r.date, rangeFor(state.period, state.anchor)))) state.anchor = parseISODate(p.range.end);
  await reload();
  closeAll();
  const fmt = (d) => parseISODate(d).toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
  const span = fmt(p.range.start) === fmt(p.range.end) ? fmt(p.range.start) : `${fmt(p.range.start)} – ${fmt(p.range.end)}`;
  const otherCurrency = rows.some((r) => r.currency === state.currency) ? '' : ` · set the main currency to ${rows[0].currency} in ☰ to see them`;
  toast(`Added ${plural(rows.length, 'expense')} (${span})${otherCurrency}`, async () => {
    await store.removeMany(rows.map((r) => r.id));
    dropCategories();
    await reload();
  }, 10000);
}

// ---------- Sync with a Google account ----------
// data/cloud.js talks to Google, data/sync.js decides what to send and bring in.
// Here: the menu section, and when to sync.
const syncAvailable = () => cloud.configured && isWeb();
const syncUI = { status: 'ok', at: null }; // status: 'ok' | 'syncing' | 'offline' | 'key' | 'error'
let noteTimer;

function renderSync() {
  const available = syncAvailable();
  const user = available ? cloud.user : null;
  $('syncSection').hidden = !available;
  $('syncSignedOut').hidden = !!user;
  $('syncSignedIn').hidden = !user;
  $('signInHint').textContent = sync.linkedUid
    ? 'Signed out: changes stay on this device until you sign in again.'
    : 'See the same expenses on your phone and your computer. Your expenses are encrypted: only you can read them. The key is kept in a hidden folder in your Google Drive; Butxaca can\'t see your files.';
  if (user) {
    const time = syncUI.at?.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    $('syncEmail').textContent = user.email;
    $('syncStatus').textContent = {
      ok: time ? `Synced at ${time}` : 'Not synced yet',
      syncing: 'Syncing…',
      offline: 'Offline. Changes will sync later.',
      key: 'Your key changed on another device. Sign in again to keep syncing.',
      error: "Couldn't sync. Butxaca will try again.",
    }[syncUI.status];
    $('signAgainBtn').hidden = syncUI.status !== 'key';
  }
  $('appVersion').textContent = `v${APP_VERSION} · ${user ? 'your data syncs with your account' : 'your data stays on this device'}`;
  $('importPrivacy').textContent = user
    ? 'The file is read on this device. The expenses you add sync to your account.'
    : 'The file is read on this device. Nothing is uploaded.';
}

/** Called after every render: if the data changed, remember it and sync soon. */
function noteChanges() {
  if (!syncAvailable() || !sync.linkedUid) return;
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => {
    try { sync.track(); } catch { return; } // device storage is full: the next sync tries again
    if (sync.pending) syncNow();
  }, 400);
}

async function syncNow() {
  if (!syncAvailable() || !cloud.user || syncUI.status === 'syncing') return;
  syncUI.status = 'syncing';
  renderSync();
  try {
    const changed = await sync.run();
    syncUI.status = 'ok';
    syncUI.at = new Date();
    if (changed) refreshFromStorage();
    if (sync.pending) noteChanges(); // something changed while syncing
  } catch (err) {
    syncUI.status = { offline: 'offline', 'key-changed': 'key' }[err.code] || 'error';
    if (err.code === 'signed-out') toast('Your session ended. Sign in again in ☰ to keep syncing.');
    // Changes from the account may have come in before the error.
    refreshFromStorage({ quiet: true });
  }
  renderSync();
}

/** Show what is saved now (after a sync, or a change in another tab). */
function refreshFromStorage({ quiet = false } = {}) {
  if (document.body.classList.contains('is-dragging')) return;
  categories.reload();
  state.expenses = store.rows();
  state.currency = store.getSettings().currency;
  if (!$('drawer').hidden && !state.editing) renderDrawer();
  render();
  if (quiet) clearTimeout(noteTimer); // don't retry at once after an error
}

/** Coming back from Google's sign-in page: the answer is in the address, after "#". */
async function finishSignIn() {
  let proof;
  const { hash } = location;
  try {
    proof = cloud.readReturn(hash);
    if (!proof) return;
    history.replaceState(null, '', location.pathname + location.search); // it's private: out of the address and history
    const session = await cloud.finishSignIn(proof);
    const other = sync.linkedUid && sync.linkedUid !== session.uid;
    if (other) {
      const lost = sync.pending ? ` ${plural(sync.pending, 'change')} not synced yet will be lost.` : '';
      if (store.rows().length && !confirm(`This device has expenses from another Google account. Replace them with the ones from ${session.email}?${lost}`)) {
        toast('Sign-in cancelled. Nothing changed.');
        return;
      }
    }
    let key;
    try {
      key = await cloud.fetchKey(session, proof.accessToken);
    } catch (err) {
      if (err.code !== 'no-key') throw err;
      if (!confirm("Your key is no longer in your Google Drive, so the expenses in your account can't be read here.\n\nIf another device still has them, press Cancel and sign in with Google again there first: that restores the key.\n\nPress OK to go on with a new key and only what's on this device.")) {
        toast('Sign-in cancelled. Nothing changed.');
        return;
      }
      key = await cloud.fetchKey(session, proof.accessToken, { startNew: true });
    }
    if (other) {
      sync.clearDevice();
      refreshFromStorage();
    }
    const newKey = cloud.savedKey(session.uid) !== key;
    cloud.saveKey(session.uid, key);
    cloud.saveSession(session);
    sync.link(session.uid, { newKey });
    toast(`Signed in as ${session.email}`);
  } catch (err) {
    if (!proof) history.replaceState(null, '', location.pathname + location.search);
    toast({ cancelled: 'Sign-in cancelled', 'no-permission': 'To sync, allow the Google Drive folder too: your key is kept there.', offline: 'No connection. Try signing in again later.' }[err.code] || "Couldn't sign in. Please try again.");
  }
}

async function setupSync() {
  renderSync();
  if (!syncAvailable()) return;
  const signIn = () => {
    if (!navigator.onLine) return toast('You need a connection to sign in');
    location.href = cloud.startSignIn(location.origin + location.pathname.replace(/index\.html$/, ''));
  };
  $('signInBtn').addEventListener('click', signIn);
  $('signAgainBtn').addEventListener('click', signIn);
  $('signOutBtn').addEventListener('click', () => {
    cloud.signOut();
    syncUI.at = null;
    renderSync();
    toast('Signed out. Your expenses stay on this device.');
  });
  // When to sync: on opening, on coming back, when the connection returns, after a change
  // (noteChanges), and every minute while the app is on screen.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncNow(); });
  window.addEventListener('online', syncNow);
  setInterval(() => { if (!document.hidden) syncNow(); }, 60000);
  window.addEventListener('storage', () => { refreshFromStorage(); renderSync(); }); // another tab
  await finishSignIn();
  renderSync();
  syncNow();
}

// ---------- Offline and updates (PWA) ----------
const isWeb = () => /^https?:$/.test(location.protocol) && !window.butxaca?.isElectron && window.self === window.top;

function setupPWA() {
  if (!isWeb()) return; // Electron / file:// / embedded preview: nothing to install

  // No offline cache on staging: it must always show the latest test build.
  if ('serviceWorker' in navigator && !IS_STAGING) {
    navigator.serviceWorker.register('sw.js').then((reg) => {
      // Look for a new version each time the app is opened or comes back to the front
      // (browsers otherwise check rarely, and an installed app can stay on an old version).
      reg.update().catch(() => {});
      document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
    }).catch(() => {});
    // When a new version takes over and this page is still the old one, reload it,
    // but only in the background: reloading in front of the user looks like a glitch.
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      const sw = navigator.serviceWorker.controller;
      if (!hadController || !sw) return;
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = ({ data }) => {
        if (data === `butxaca-v${APP_VERSION}`) return; // this page already came fresh from the network
        const reloadIfHidden = () => { if (document.hidden && $('scrim').hidden) location.reload(); };
        document.addEventListener('visibilitychange', reloadIfHidden);
        reloadIfHidden();
      };
      sw.postMessage('version', [port2]);
    });
  }
  // Ask the browser not to evict our data under storage pressure.
  navigator.storage?.persist?.().catch(() => {});
}

async function reload() {
  state.expenses = await store.list();
  render();
  document.body.classList.remove('booting'); // everything is in place: show the board
}

// ---------- Wiring ----------
function init() {
  if (IS_STAGING) { // make it obvious this is the test copy
    document.body.classList.add('staging');
    document.title = 'Butxaca · STAGING';
  }
  document.querySelector('#keypad [data-key="."]').textContent = DECIMAL;
  const opts = CURRENCIES.map((c) => `<option value="${c.code}">${c.code} — ${c.name}</option>`).join('');
  $('mainCurrency').innerHTML = opts;
  $('currencySelect').innerHTML = CURRENCIES.map((c) => `<option value="${c.code}">${c.code}</option>`).join('');
  $('currencySelect').addEventListener('change', (e) => { state.entry.currency = e.target.value; renderAmount(); });

  // Header
  $('menuBtn').addEventListener('click', openDrawer);
  $('periodLabel').addEventListener('click', openDrawer);
  $('prevBtn').addEventListener('click', () => { state.anchor = shift(state.period, state.anchor, -1); render(); });
  $('nextBtn').addEventListener('click', () => { state.anchor = shift(state.period, state.anchor, 1); render(); });

  // Drawer
  document.querySelectorAll('#periodOptions button').forEach((b) =>
    b.addEventListener('click', () => setPeriod(b.dataset.period)));
  $('mainCurrency').addEventListener('change', (e) => setCurrency(e.target.value));
  $('exportBtn').addEventListener('click', openExport);
  $('exportConfirm').addEventListener('click', exportCSV);

  // Import
  $('importBtn').addEventListener('click', () => openImportIntro());
  $('importHint').addEventListener('click', () => openImportIntro());
  $('importChoose').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', onImportFile);
  $('importBack').addEventListener('click', () => openImportIntro());
  $('importBody').addEventListener('change', onImportChange);
  $('importBody').addEventListener('click', onImportClick);
  document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeAll));
  // Desktop: drop a CSV file anywhere on the app.
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  document.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); document.body.classList.add('drop-ready'); } });
  document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('drop-ready'); });
  document.addEventListener('drop', (e) => {
    document.body.classList.remove('drop-ready');
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    e.preventDefault();
    importFromFile(file);
  });

  // Categories
  $('addCategoryBtn').addEventListener('click', () => {
    state.editing = { id: null, label: '', icon: '📦' };
    renderCategories();
  });
  $('showAllCats').addEventListener('click', () => {
    state.showAllCats = !state.showAllCats;
    state.editing = null;
    renderCategories();
  });
  $('resetCategories').addEventListener('click', (e) => {
    const b = e.currentTarget;
    if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = 'Tap again to restore defaults'; return; }
    delete b.dataset.armed;
    b.textContent = 'Restore default categories';
    state.editing = null;
    categories.reset();
    renderCategories();
    render();
  });

  // Main flows
  $('addBtn').addEventListener('click', openCategoryPicker);
  $('donut').addEventListener('click', openList);
  $('listClose').addEventListener('click', closeAll);
  $('detailBack').addEventListener('click', openList);
  $('detailDelete').addEventListener('click', deleteFromDetail);
  $('scrim').addEventListener('click', closeAll);
  $('amountBack').addEventListener('click', openCategoryPicker);
  $('confirmBtn').addEventListener('click', confirmAmount);
  $('keypad').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b) pressKey(b.dataset.key || b.textContent.trim());
  });

  // Desktop keyboard
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') return closeAll();
    if ($('amountSheet').hidden) return;
    if (e.key === 'Enter') { e.preventDefault(); return confirmAmount(); }
    if (e.target.matches('input, select')) return;
    if (/^\d$/.test(e.key)) pressKey(e.key);
    else if (e.key === '.' || e.key === ',') pressKey('.');
    else if (e.key === 'Backspace') pressKey('back');
  });

  // Touch gestures:
  //  - swipe right from the left edge → open the menu
  //  - swipe left on the open menu → close it
  //  - swipe left/right on the board → previous/next period (like Monefy)
  const EDGE = 28;
  let t0 = null; // { x, y, fromEdge, onDrawer }
  document.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || document.body.classList.contains('is-dragging')) { t0 = null; return; }
    const { clientX: x, clientY: y } = e.touches[0];
    const appLeft = document.querySelector('.app').getBoundingClientRect().left;
    t0 = {
      x, y,
      fromEdge: x - appLeft < EDGE && $('drawer').hidden && $('scrim').hidden,
      onDrawer: !$('drawer').hidden,
      onBoard: !!e.target.closest('#board'),
    };
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (!t0 || document.body.classList.contains('is-dragging')) return;
    const dx = e.touches[0].clientX - t0.x;
    const dy = e.touches[0].clientY - t0.y;
    if (Math.abs(dx) < 40 || Math.abs(dy) > Math.abs(dx)) return;
    if (t0.fromEdge && dx > 0) { t0 = null; openDrawer(); }
    else if (t0.onDrawer && dx < 0) { t0 = null; closeAll(); }
  }, { passive: true });
  document.addEventListener('touchend', (e) => {
    if (!t0) return;
    const start = t0;
    t0 = null;
    if (!start.onBoard || start.fromEdge || state.period === 'all') return;
    const dx = e.changedTouches[0].clientX - start.x;
    const dy = e.changedTouches[0].clientY - start.y;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) {
      state.anchor = shift(state.period, state.anchor, dx < 0 ? 1 : -1);
      render();
    }
  });

  new ResizeObserver(layoutBoard).observe($('board'));
  setupPWA();
  setupSync();
  reload();
}

init();
