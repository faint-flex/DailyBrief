// Pallet Router: scan each driver's paper stack (top sheet = stop 1), then scan
// pallet stickers to see which driver and stop they belong to.
// Everything is kept on this phone (localStorage). Works with a Bluetooth
// scanner (it types like a keyboard and presses Enter) or the phone camera.
import { norm, findStop, findExact, loadInfo, pairSheets, nearlySame, poolMatch, sameRow, offRunAddress, lookupAddress, addressBook, searchStops, addrKey, fixRow, moveStopTo, manifestReceived } from './match.js';
import { mergeDocs, mergeReceived, mergeRouted, noteRoutes, earlierVisit, canon, palletKey, markedThisShift, receivedEarlier } from './merge.js';
import { putPhoto, photoUrl, photoBlob, deletePhoto, clearPhotos, shrink } from './photos.js';

const KEY = 'pallet-router-v1';
const COLORS = [
  ['#1e5bd8', 'Blue'], ['#1b8a3a', 'Green'], ['#e07000', 'Orange'], ['#7b3fc4', 'Purple'],
  ['#00838f', 'Teal'], ['#c2185b', 'Pink'], ['#6d4c41', 'Brown'], ['#283593', 'Navy'],
  ['#827717', 'Olive'], ['#455a64', 'Gray'], ['#ad1457', 'Magenta'], ['#00695c', 'Pine'],
];

// The regular drivers, always shown as one-tap buttons on the Stacks tab.
// Each keeps the same color every day.
const ROSTER = ['Martin', 'Jason', 'Rudy', 'Leo', 'Justin'];
const rosterIndex = (name) => ROSTER.findIndex((n) => n.toLowerCase() === String(name).toLowerCase());

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const timeOf = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

// ---------- state ----------
function blank(pool = [], received = {}, routed = {}, fixes = {}) {
  return { pool, received, routed, fixes, pages: [], gone: {}, startedAt: Date.now(), drivers: [], pallets: [], recentNames: load()?.recentNames || [] };
}
const KEEP_DAYS = 7;
// Addresses carry over between days by pro#: freight from yesterday's manifest can
// ride today. Rows older than KEEP_DAYS drop off. Today's stop addresses join too.
function carryPool() {
  const cutoff = Date.now() - KEEP_DAYS * 86400000;
  const pool = (state.pool || []).filter((r) => (r.at || 0) >= cutoff);
  const known = new Set(pool.map((r) => norm(r.pro)));
  for (const d of state.drivers) {
    for (const stop of d.stops) {
      const a = stop.addr;
      if (!a?.name || known.has(norm(stop.pro))) continue;
      pool.push({ pro: stop.pro, alt: '', name: a.name, street: a.street || '', city: a.city || '', at: stop.at || Date.now() });
      known.add(norm(stop.pro));
    }
  }
  return pool;
}
function load() {
  try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return null; }
}
let state = load() || blank();
state.pool = state.pool || [];
state.gone = state.gone || {};
state.pages = state.pages || [];
state.received = state.received || {};
state.routed = state.routed || {};
state.fixes = state.fixes || {}; // hand-fixed addresses, kept between days (see saveEdit)
noteRoutes(state.routed, state.drivers);
// Pallets scanned before this was added count as received when they were scanned.
for (const p of state.pallets) { const k = norm(p.pro || p.code); if (k && !String(p.code).endsWith('✓') && !(k in state.received)) state.received[k] = p.at; }
for (const r of state.pool) if (!r.at) r.at = state.startedAt || Date.now();
for (const d of state.drivers) if (rosterIndex(d.name) >= 0) d.colorIndex = rosterIndex(d.name); // keep roster colors fixed
// Stamps each stack with the time of its last change (rev), and remembers deleted
// stacks and cleared pallets, so a shared day merges right on both phones.
let knownDrivers = new Map(); // id -> stack as last saved
let knownPallets = new Set();
const body = (d) => { const { rev, ...rest } = d; return JSON.stringify(rest); };
function remember() {
  knownDrivers = new Map(state.drivers.map((d) => [d.id, body(d)]));
  knownPallets = new Set(state.pallets.map(palletKey));
}
function stamp() {
  const now = Date.now();
  const ids = new Set();
  for (const d of state.drivers) {
    ids.add(d.id);
    const b = body(d);
    if (knownDrivers.get(d.id) !== b) { d.rev = now; knownDrivers.set(d.id, b); }
  }
  for (const id of knownDrivers.keys()) if (!ids.has(id)) { state.gone[`d:${id}`] = now; knownDrivers.delete(id); }
  const keys = new Set(state.pallets.map(palletKey));
  for (const k of knownPallets) if (!keys.has(k)) state.gone[`p:${k}`] = now;
  knownPallets = keys;
}
remember();
function save() {
  stamp();
  noteRoutes(state.routed, state.drivers); // every sheet on a stack: remembered for 7 days
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { toast('Could not save on this phone'); }
  if (share.code) { clearTimeout(pushTimer); pushTimer = setTimeout(syncNow, 50); }
}

let tab = 'stacks';
let scanningId = null; // driver whose stack is being scanned
let pendingMove = null; // { code, from } when a sheet is already on another stack
let lastResult = null;
let numAsk = null; // { driverId, index } of a stop circle tapped in the stack view, waiting for Yes
let stripPick = null; // stop index tapped in the run strip on the pallet card

const driverById = (id) => state.drivers.find((d) => d.id === id);
const colorOf = (d) => COLORS[d.colorIndex % COLORS.length];
// A "stack" is one run for one driver. Drivers often have more than one run.
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();
const runsOf = (name) => state.drivers.filter((d) => sameName(d.name, name)).sort((a, b) => (a.run || 1) - (b.run || 1));
const multiRun = (d) => runsOf(d.name).length > 1 || (d.run || 1) > 1;
// Lowest run number this driver doesn't have yet: a deleted Run 2 is offered again.
const freeRun = (name) => { const have = new Set(runsOf(name).map((d) => d.run || 1)); let n = 1; while (have.has(n)) n += 1; return n; };
const label = (d) => (multiRun(d) ? `${d.name} · Run ${d.run || 1}` : d.name);

function nextColorIndex() {
  const used = new Set([...ROSTER.keys(), ...state.drivers.map((d) => d.colorIndex % COLORS.length)]);
  for (let i = 0; i < COLORS.length; i += 1) if (!used.has(i)) return i;
  return state.drivers.length;
}

// ---------- feedback ----------
let audio;
function tone(freq, ms, when = 0, type = 'square') {
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume();
    const o = audio.createOscillator();
    const g = audio.createGain();
    o.type = type; o.frequency.value = freq;
    g.gain.value = 0.15;
    o.connect(g); g.connect(audio.destination);
    const t = audio.currentTime + when;
    o.start(t); o.stop(t + ms / 1000);
  } catch { /* no sound available */ }
}
const buzz = (p) => { try { navigator.vibrate && navigator.vibrate(p); } catch { /* ignore */ } };
const good = () => { tone(1320, 90); buzz(40); };
const okay = () => { tone(880, 90); tone(880, 90, 0.14); buzz([40, 60, 40]); };
const bad = () => { tone(220, 260, 0, 'sawtooth'); tone(180, 300, 0.32, 'sawtooth'); buzz([200, 100, 200]); };
document.addEventListener('pointerdown', () => { if (audio?.state === 'suspended') audio.resume(); }, { passive: true });

let toastTimer;
function toast(text, ms = 2600) {
  const el = $('toast');
  el.textContent = text; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

// Keep the screen awake while the app is open (where the phone allows it).
let wakeLock;
async function keepAwake() {
  try { if ('wakeLock' in navigator && document.visibilityState === 'visible') wakeLock = await navigator.wakeLock.request('screen'); } catch { /* not allowed */ }
}
document.addEventListener('visibilitychange', keepAwake);

// ---------- scanning input ----------
// A Bluetooth scanner types the code fast and ends with Enter (or Tab).
let buffer = '';
let lastKey = 0;
document.addEventListener('keydown', (e) => {
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return; // the field handles itself
  const now = Date.now();
  if (now - lastKey > 600) buffer = '';
  lastKey = now;
  if (e.key === 'Enter' || e.key === 'Tab') {
    if (buffer.length >= 3) {
      e.preventDefault();
      if (editOpen()) { editValue = buffer.replace(/^[^0-9A-Za-z]+|[^0-9A-Za-z]+$/g, ''); showValue(); good(); if (editing?.mode === 'lookup') { lookupQuery = editValue; renderLookup(); } } else handleScan(buffer);
    }
    buffer = '';
    return;
  }
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) buffer += e.key;
});



function handleScan(raw) {
  // Some barcodes carry a check or stop character (like a trailing %); keep only the number.
  const code = String(raw).trim().replace(/^[^0-9A-Za-z]+|[^0-9A-Za-z]+$/g, '');
  if (norm(code).length < 3) return;
  if (scanningId) stackScan(code);
  else if (tab === 'lookup') { lookupQuery = code; good(); render(); }
  else palletScan(code);
}

// ---------- stacks ----------
function stackScan(code) {
  const driver = driverById(scanningId);
  if (!driver) return;
  const hit = findExact(state.drivers, code);
  pendingMove = null;
  if (hit && hit.driver.id === driver.id) {
    okay();
    showStackMsg('warn', `Already scanned as stop ${hit.index + 1}.`);
    return;
  }
  if (hit) {
    bad();
    pendingMove = { code, fromId: hit.driver.id };
    showStackMsg('bad', `${esc(code)} is already on <b>${esc(label(hit.driver))}</b> (stop ${hit.index + 1}).`,
      '<div class="row"><button class="small ghost" id="mv-no">Leave it</button><button class="small primary" id="mv-yes">Move it here</button></div>');
    $('mv-no').onclick = () => { pendingMove = null; showStackMsg(); };
    $('mv-yes').onclick = () => {
      const from = driverById(pendingMove.fromId);
      const i = findExact([from], pendingMove.code)?.index;
      const moved = i !== undefined ? from.stops.splice(i, 1)[0] : null;
      driver.stops.push({ pro: pendingMove.code, at: Date.now(), ...(moved?.photo ? { photo: true } : {}) });
      pendingMove = null; save(); good(); showStackMsg(); render();
    };
    return;
  }
  const back = earlierVisit(state.routed, state.received, code, state.startedAt, Date.now(), state.pool);
  driver.stops.push({ pro: code, at: Date.now() });
  save(); good(); offerPhoto(code, driver.stops.length, back); render();
}

// ---------- address photos ----------
let photoFor = null; // pro# the next photo belongs to
// Addresses come from the manifest photos, so a scanned sheet no longer offers its own
// address photo. A held-over sheet still says so right away.
function offerPhoto(pro, stopNo, back = null) {
  const here = back && receivedEarlier(state.received, pro, state.startedAt, Date.now());
  $('stack-msg').innerHTML = back ? `<div class="r-held">${esc(backText(back))}${here ? ' · ✋ marked here (sticker scanned that day)' : ' · pallet NOT scanned yet'}</div>` : '';
}
function takePhoto(pro) {
  photoFor = pro;
  $('photo-input').value = '';
  $('photo-input').click();
}
$('photo-input').addEventListener('change', async () => {
  const file = $('photo-input').files[0];
  const pro = photoFor;
  photoFor = null;
  if (!file || !pro) return;
  try {
    const blob = await shrink(file);
    await putPhoto(norm(pro), blob);
    for (const d of state.drivers) for (const s of d.stops) if (norm(s.pro) === norm(pro)) s.photo = true;
    save(); good(); showStackMsg(); render();
    toast('Address photo saved');
    readAddress(pro, blob);
  } catch {
    toast('Could not save that photo');
  }
});
// Reads the consignee name and address off the photo (Workers AI on this site).
const stopsFor = (pro) => state.drivers.flatMap((d) => d.stops).filter((s) => norm(s.pro) === norm(pro));
async function readAddress(pro, blob) {
  blob = blob || await photoBlob(norm(pro)).catch(() => null);
  if (!blob) return;
  stopsFor(pro).forEach((s) => { s.addr = { status: 'reading' }; });
  render();
  let addr = { status: 'failed' };
  try {
    const image = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = reject;
      fr.readAsDataURL(blob);
    });
    const res = await fetch('/pallets/read', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image }) });
    const out = await res.json().catch(() => ({}));
    if (res.ok && (out.name || out.street)) {
      addr = { name: out.name, street: out.street, city: out.city };
      // The pro# read off the photo should be this sheet's; flag it if it clearly isn't.
      const seen = [out.pro, out.handwritten].filter((v) => v && norm(v).length >= 6);
      if (seen.length && !seen.some((v) => nearlySame(v, pro))) addr.check = seen[0];
    }
  } catch { /* offline: leave it as failed, tap to retry */ }
  stopsFor(pro).forEach((s) => { s.addr = addr; });
  save(); render();
}
// A sheet with no usable barcode (TOTAL, some interline sheets): one photo adds
// it as the next stop, using the handwritten warehouse pro# if there is one.
$('sheet-photo').onclick = () => { $('sheet-input').value = ''; $('sheet-input').click(); };
$('sheet-input').addEventListener('change', async () => {
  const file = $('sheet-input').files[0];
  const d = driverById(scanningId);
  if (!file || !d) return;
  const btn = $('sheet-photo');
  btn.disabled = true;
  btn.textContent = 'Reading the sheet…';
  try {
    const blob = await shrink(file);
    const image = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = reject;
      fr.readAsDataURL(blob);
    });
    const res = await fetch('/pallets/read', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image }) });
    const out = await res.json().catch(() => ({}));
    const pro = (out.handwritten && norm(out.handwritten).length >= 6 ? out.handwritten : out.pro) || `SHEET${d.stops.length + 1}`;
    if (findExact(state.drivers, pro)) { toast(`${pro} is already in a stack`); return; }
    const stop = { pro, at: Date.now(), photo: true };
    if (res.ok && (out.name || out.street)) stop.addr = { name: out.name, street: out.street, city: out.city };
    await putPhoto(norm(pro), blob);
    d.stops.push(stop);
    save(); good(); render();
    // Let them check the number against the pallet sticker.
    openEdit(d.id, d.stops.length - 1);
    $('edit-title').textContent = `Stop ${d.stops.length}: is this the pro# on the sticker?`;
  } catch {
    bad();
    toast('Could not read that photo. Type the pro# instead.');
  } finally {
    btn.disabled = false;
    btn.textContent = '📷 Add a sheet with no barcode';
  }
});

// One photo of the whole fanned-out stack fills in addresses for the stops
// already scanned by barcode (the barcodes stay the source of truth for order).
if ($('stack-photo')) $('stack-photo').onclick = () => {
  const d = driverById(scanningId);
  if (!d || !d.stops.length) { toast('Scan the sheets first, then take the stack photo'); return; }
  $('stack-input').value = '';
  $('stack-input').click();
};
// Stack photos read in the background, so you can move on to the next run.
const readingStacks = new Set(); // driver (run) ids with a stack photo being read

// ---------- manifest: one photo of the line manifest gives every stop its address ----------
let readingManifests = 0;
$('manifest-photo').onclick = () => { $('manifest-input').value = ''; $('manifest-input').click(); };
$('manifest-input').addEventListener('change', async () => {
  const file = $('manifest-input').files[0];
  if (!file) return;
  const blob = await shrink(file, 1800).catch(() => null);
  if (!blob) { toast('Could not open that photo'); return; }
  const id = `m${Date.now().toString(36)}`;
  await putPhoto(id, blob).catch(() => {}); // kept on this phone to view or retry
  readManifest(id, blob);
});
// Every manifest photo is logged as a page, so you can see which pages you have.
async function readManifest(id, blob) {
  blob = blob || await photoBlob(id).catch(() => null);
  if (!blob) { toast('That photo is on the other phone'); return; }
  const log = (fields) => {
    const i = state.pages.findIndex((p) => p.id === id);
    const page = { ...(i === -1 ? { id } : state.pages[i]), ...fields, at: Date.now() };
    if (i === -1) state.pages.push(page); else state.pages[i] = page;
  };
  log({ status: 'reading' });
  save();
  readingManifests += 1;
  render();
  toast('Reading the manifest in the background (up to a minute).');
  try {
    const image = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = reject;
      fr.readAsDataURL(blob);
    });
    const res = await fetch('/pallets/read', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image, mode: 'manifest' }) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || !Array.isArray(out.rows)) throw new Error(out.error || 'no rows');
    log({ status: 'ok', manifest: out.manifest || '', page: out.page || '', origin: out.origin || '', last: !!out.last, rows: out.rows.length, listed: out.listed || out.rows.length, pros: out.rows.map((r) => r.pro), ...(out.pieces ? { pieces: out.pieces } : {}), ...(out.weight ? { weight: out.weight } : {}), ...(Number.isFinite(out.rowPieces) ? { rowPieces: out.rowPieces } : {}) });
    if (!out.rows.length) { save(); good(); toast(`Manifest ${out.manifest} page ${out.page || '?'}: TOTAL page, last page confirmed.${out.unsure ? ' If this page has stops on it, retake it.' : ''}`); return; }
    let added = 0;
    for (const r of out.rows) {
      // An address fixed by hand before replaces what the manifest printed.
      const row = fixRow({ pro: r.pro, alt: r.alt || '', name: r.name, street: r.street, city: r.city, ...(r.shipper ? { shipper: r.shipper } : {}), at: Date.now() }, state.fixes);
      const i = state.pool.findIndex((p) => norm(p.pro) === norm(r.pro));
      const had = i === -1 ? null : state.pool[i];
      // A pro# whose address was fixed by hand keeps the fix, even if this read differs.
      if (had?.fixedAt) Object.assign(row, { name: had.name, street: had.street, city: had.city, fixedAt: had.fixedAt, ...(had.orig ? { orig: had.orig } : {}) });
      if (i === -1) { state.pool.push(row); added += 1; } else state.pool[i] = row; // today's manifest wins
    }
    save(); good();
    toast(`Manifest: added ${added} address${added === 1 ? '' : 'es'} to the pool`);
  } catch {
    log({ status: 'failed' });
    save();
    bad();
    toast('Could not read that manifest. Tap Retry under Manifest pages, or retake it flat, close and well lit.');
  } finally {
    readingManifests -= 1;
    render();
  }
}

// The page list folds away behind one summary line, so the stacks are close to the top.
let pagesOpen = (() => { try { return localStorage.getItem('pallet-router-pages-open') === '1'; } catch { return false; } })();
// Groups the pages by manifest#, so a missing page number or a missing last page stands out.
function renderPages() {
  const pages = state.pages || [];
  const el = $('pages');
  if (!pages.length) { el.innerHTML = ''; return; }
  const groups = new Map();
  const loose = [];
  let flagged = 0;
  for (const p of pages) {
    if (p.status === 'ok' && p.manifest) {
      if (!groups.has(p.manifest)) groups.set(p.manifest, []);
      groups.get(p.manifest).push(p);
    } else loose.push(p);
  }
  const chip = (p) => {
    const label = p.status === 'reading' ? '⏳ reading' : p.status === 'failed' ? '✕ not read' : `${p.page ? `Page ${esc(p.page)}` : 'Page ?'} · ${p.last && !p.rows ? 'TOTAL only' : `${p.rows} row${p.rows === 1 ? "" : "s"}`}`;
    return `<button class="pg ${p.status}" data-page="${esc(p.id)}">${label}</button>${p.status === 'failed' ? `<button class="retry" data-reread="${esc(p.id)}">Retry</button>` : ''}`;
  };
  // "X of Y lines received": a manifest line counts once its pallet is scanned or marked here.
  const recv = manifestReceived(pages, state.pallets, state.pool);
  const recvText = (r) => `${r.got} of ${r.lines} line${r.lines === 1 ? '' : 's'} received${r.lines && r.got === r.lines ? ' ✓ all' : ''}`;
  const out = [];
  for (const [num, list] of groups) {
    list.sort((a, b) => (Number(a.page) || 999) - (Number(b.page) || 999));
    const nums = list.map((p) => Number(p.page)).filter(Boolean);
    const max = Math.max(0, ...nums);
    const missing = [];
    for (let n = 1; n < max; n += 1) if (!nums.includes(n)) missing.push(n);
    const dupes = nums.filter((n, i) => nums.indexOf(n) !== i);
    const hasLast = list.some((p) => p.last);
    const notes = [];
    if (missing.length || !hasLast) flagged += 1;
    if (missing.length) notes.push(`<span class="bad-t">⚠ Missing page ${missing.join(', ')}</span>`);
    if (!hasLast) notes.push('<span class="muted">Last page (TOTAL) not confirmed: check the paper</span>');
    const tot = list.find((p) => p.last && (p.pieces || p.weight));
    // TOTAL vs page pieces is a hint only: the TOTAL is keyed in by hand and is sometimes off.
    if (tot?.pieces && !missing.length && list.every((p) => Number.isFinite(p.rowPieces))) {
      const byPage = new Map(list.map((p) => [p.page, p.rowPieces])); // a page scanned twice counts once
      const sum = [...byPage.values()].reduce((n, x) => n + x, 0);
      if (sum === Number(tot.pieces)) notes.push('<span class="ok">✓ Pieces match TOTAL</span>');
      else notes.push(`<span class="muted">ⓘ Pieces: pages ${sum}, TOTAL ${esc(tot.pieces)}. Often just a typo on the TOTAL; if a pallet says NOT ON ANY MANIFEST, check the pages.</span>`);
    }
    if (tot) notes.push(`<span class="muted">TOTAL ${tot.pieces ? `${esc(tot.pieces)} pcs` : ''}${tot.pieces && tot.weight ? ' · ' : ''}${tot.weight ? `${esc(tot.weight)} lb` : ''}</span>`);
    if (dupes.length) notes.push(`<span class="muted">Page ${[...new Set(dupes)].join(', ')} scanned twice</span>`);
    if (!missing.length && hasLast) notes.unshift('<span class="ok">✓ All pages</span>');
    out.push(`<div class="mf"><div class="mf-top"><b>Manifest ${esc(num)}</b>${list[0].origin ? ` <span class="muted">· ${esc(list[0].origin)}</span>` : ''}${recv.byManifest[num] ? `<div class="mf-recv${recv.byManifest[num].got === recv.byManifest[num].lines ? ' ok' : ''}">📦 ${recvText(recv.byManifest[num])}</div>` : ''}</div><div class="mf-pages">${list.map(chip).join('')}</div><div class="mf-notes">${notes.join(' · ')}</div></div>`);
  }
  if (loose.length) out.push(`<div class="mf"><div class="mf-top"><b>${loose.some((p) => p.status === 'ok') ? 'Header not read' : 'Photos'}</b></div><div class="mf-pages">${loose.map(chip).join('')}</div></div>`);
  const ok = pages.filter((p) => p.status === 'ok');
  const failed = pages.filter((p) => p.status === 'failed').length;
  const reading = pages.filter((p) => p.status === 'reading').length;
  const flags = [reading ? `⏳ ${reading} reading` : '', failed ? `✕ ${failed} not read` : '', flagged ? `⚠ ${flagged} to check` : ''].filter(Boolean).join(' · ');
  const summary = `<button class="pages-toggle" id="pages-toggle" aria-expanded="${pagesOpen}">${pagesOpen ? '▾ Hide' : '▸ Show'} manifest pages: ${ok.length} read · ${ok.reduce((n, p) => n + (p.rows || 0), 0)} rows${flags ? ` · <b class="${failed || flagged ? 'bad-t' : ''}">${flags}</b>` : ' · ✓'}</button>`;
  // Per manifest, always visible (LyFe 12-11: "I need it per manifest"). No overall total: LyFe loads one truck's manifest at a time.
  const nums = Object.keys(recv.byManifest);
  // Tap a row to see WHICH lines are not received yet (LyFe 12-15), with each one's stop and a Mark here.
  const recvRow = (key, label, r) => {
    const all = r.got === r.lines;
    const open = !all && recvOpen.has(key);
    const text = `<span>📦 ${label}</span><span><b>${r.got}</b> of <b>${r.lines}</b> received${all ? ' ✓ all' : ` · ${r.lines - r.got} to go`}</span>`;
    if (all) return `<div class="recv-row ok">${text}</div>`;
    return `<button class="recv-row recv-tap" data-recv="${esc(key)}" aria-expanded="${open}">${text}<span class="recv-hint">${open ? '▾ Hide' : '▸ Show'} ${r.lines - r.got} not received</span></button>${open ? missingList(r.missing) : ''}`;
  };
  const counter = recv.lines ? `<div class="recv-count" role="status" aria-live="polite">${nums.map((n) => recvRow(n, `Manifest ${esc(n)}`, recv.byManifest[n])).join('')}${nums.length ? '' : recvRow('', 'Lines', recv)}</div>` : '';
  el.innerHTML = counter + summary + (pagesOpen ? `<div class="hint small-hint">Tap a page to see the photo and check the row count.</div>${out.join('')}` : '');
  $('pages-toggle').onclick = () => {
    pagesOpen = !pagesOpen;
    try { localStorage.setItem('pallet-router-pages-open', pagesOpen ? '1' : '0'); } catch { /* ignore */ }
    renderPages();
  };
  el.querySelectorAll('[data-recv]').forEach((b) => {
    b.onclick = () => {
      const k = b.dataset.recv;
      if (recvOpen.has(k)) recvOpen.delete(k); else recvOpen.add(k);
      renderPages();
    };
  });
  el.querySelectorAll('[data-miss-open]').forEach((b) => { b.onclick = () => { const [id, i] = b.dataset.missOpen.split(':'); openStop(id, Number(i)); }; });
  el.querySelectorAll('[data-miss-here]').forEach((b) => {
    b.onclick = () => {
      const pro = b.dataset.missHere;
      const hit = findStop(state.drivers, pro);
      state.pallets.push({ code: `${pro}${MARK}`, at: Date.now(), driverId: hit?.driver.id || null, pro: hit ? hit.driver.stops[hit.index].pro : null });
      save(); toast(`✋ ${pro} marked here`); render();
    };
  });
  el.querySelectorAll('[data-page]').forEach((b) => { b.onclick = () => showPage(b.dataset.page); });
  el.querySelectorAll('[data-reread]').forEach((b) => { b.onclick = () => readManifest(b.dataset.reread); });
}
// Which manifests have their "not received" list open (this phone only, for this visit).
const recvOpen = new Set();
/** The lines of one manifest not received yet: pro#, where it goes, whose route and stop, and a Mark here button. */
function missingList(pros = []) {
  if (!pros.length) return '';
  const rows = pros.map((pro) => {
    const a = (state.pool || []).find((r) => sameRow(r, pro));
    const hit = findStop(state.drivers, pro);
    const route = hit
      ? `<button class="nr-route" data-miss-open="${esc(hit.driver.id)}:${hit.index}">${chip(hit.driver)} <b>Stop ${hit.index + 1}</b></button>`
      : '<span class="muted">Not on a route yet</span>';
    return `<li class="nr"><div class="nr-top"><span class="pro">${esc(pro)}${a?.alt ? ` <span class="muted">· ${esc(a.alt)}</span>` : ''}</span>${route}</div>
      ${a?.name || a?.street ? `<div class="nr-addr"><b>${esc(a.name || '')}</b>${a.street ? ` · ${esc(a.street)}` : ''}${a.city ? ` · ${esc(a.city)}` : ''}</div>` : ''}
      <button class="look-mark" data-miss-here="${esc(pro)}">✋ Mark here</button></li>`;
  }).join('');
  return `<ul class="nr-list" aria-label="Lines not received">${rows}</ul>`;
}
function showPage(id) {
  const p = state.pages.find((x) => x.id === id);
  photoUrl(id).then((url) => {
    if (!url) { toast(p?.status === 'ok' ? `${p.rows} rows read. The photo is on the other phone.` : 'The photo is on the other phone'); return; }
    $('viewer-img').src = url;
    $('viewer-msg').textContent = p?.status === 'ok' && p.last && !p.rows ? `TOTAL page, no stops${p.pieces ? `: ${p.pieces} pieces` : ''}${p.weight ? `, ${p.weight} lb` : ''}. Tap to close.` : p?.status === 'ok' ? `${p.rows} rows read${p.listed > p.rows ? ` (${p.listed - p.rows} skipped: not a Las Vegas address)` : ''}${Number.isFinite(p.rowPieces) ? `, ${p.rowPieces} pieces` : ''}. Count the rows on the paper. Tap to close.` : 'Tap to close';
    $('viewer').hidden = false;
  });
}

// Fills stops from the manifest pool. A close-up sheet photo still wins; the
// manifest (printed, clean) beats a stack photo.
// A held-over pallet is already in the building, so its stop is marked as here by
// itself (a hand mark: tap the stop box to undo it). Each pro# is marked once per
// phone per shift, so an undo sticks that shift (remembered in its own key, 7 days).
// It used to be once per phone for good: a sheet left on yesterday's stack got marked
// that afternoon (12 h after routing), and then not again when it was held over (12-3).
const AUTO_KEY = 'pallet-router-held-marked';
let autoMarked = (() => { try { return JSON.parse(localStorage.getItem(AUTO_KEY) || '{}'); } catch { return {}; } })();
function markHeldOver() {
  const now = Date.now();
  let changed = false;
  // 12-7 cleanup: take back auto marks made from a route or manifest only (no sticker scan).
  for (const [k, v] of Object.entries(autoMarked)) {
    if (!v || typeof v !== 'object' || receivedEarlier(state.received, k, state.startedAt, now)) continue;
    const before = state.pallets.length;
    state.pallets = state.pallets.filter((p) => !(isMark(p) && p.at === v.at && norm(p.pro) === k));
    if (state.pallets.length !== before) changed = true;
    delete autoMarked[k];
  }
  for (const d of state.drivers) {
    for (const s of d.stops) {
      const k = norm(s.pro);
      if (!k || markedThisShift(autoMarked, k, state.startedAt, now)) continue;
      // Only a pallet whose sticker was scanned on an earlier day is in the building.
      // A sheet that was only on an earlier route or manifest is NOT marked (12-7).
      if (!receivedEarlier(state.received, s.pro, state.startedAt, now)) continue;
      autoMarked[k] = { at: now, shift: state.startedAt || now };
      if (state.pallets.some((p) => p.pro && norm(p.pro) === k)) continue; // already scanned or marked
      state.pallets.push({ code: `${s.pro}${MARK}`, at: now, driverId: d.id, pro: s.pro });
      changed = true;
    }
  }
  const cutoff = now - KEEP_DAYS * 86400000;
  for (const k of Object.keys(autoMarked)) if (!(autoMarked[k]?.at >= cutoff)) delete autoMarked[k]; // old plain-number entries go too
  try { localStorage.setItem(AUTO_KEY, JSON.stringify(autoMarked)); } catch { /* ignore */ }
  if (changed) save();
}

function applyPool() {
  if (!state.pool?.length) return;
  let changed = false;
  for (const d of state.drivers) {
    for (const stop of d.stops) {
      const from = stop.addr?.from;
      if (stop.addr?.name && from !== 'stack' && from !== 'manifest') continue;
      const row = poolMatch(state.pool, stop.pro);
      if (!row) continue;
      const near = sameRow(row, stop.pro) ? undefined : row.pro;
      if (from === 'manifest' && stop.addr.name === row.name && stop.addr.street === row.street && stop.addr.near === near) continue;
      stop.addr = { name: row.name, street: row.street, city: row.city, from: 'manifest', near, ...(row.orig ? { orig: row.orig } : {}) };
      changed = true;
    }
  }
  if (changed) save();
}
$('stack-input').addEventListener('change', async () => {
  const file = $('stack-input').files[0];
  const d = driverById(scanningId);
  if (!file || !d) return;
  readingStacks.add(d.id);
  render();
  toast('Reading in the background. Go ahead to the next run.');
  try {
    const blob = await shrink(file, 1600);
    const image = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = reject;
      fr.readAsDataURL(blob);
    });
    const res = await fetch('/pallets/read', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image, mode: 'stack' }) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || !Array.isArray(out.sheets)) throw new Error(out.error || 'no sheets');
    let filled = 0;
    for (const { index, sheet } of pairSheets(d.stops, out.sheets)) {
      const stop = d.stops[index];
      if (!sheet.name && !sheet.street) continue;
      if (stop.addr?.name && stop.addr.from !== 'stack') { filled += 1; continue; } // a close-up photo wins
      stop.addr = { name: sheet.name, street: sheet.street, city: sheet.city, from: 'stack' };
      filled += 1;
    }
    save(); good();
    toast(`${label(d)}: filled ${filled} of ${d.stops.length} addresses`);
  } catch {
    bad();
    toast(`${label(d)}: could not read that photo. Try closer, flat and well lit.`);
  } finally {
    readingStacks.delete(d.id);
    render();
  }
});

// ---------- pro# keypad: fix a stop, move it, or enter a number by hand ----------
// A Bluetooth scanner hides the phone's keyboard, so this has its own number pad,
// and scanning a barcode while it is open fills in the number.
let editing = null; // { mode: 'edit', driverId, index } or { mode: 'enter' }
let editValue = '';
function showValue() {
  $('edit-pro').textContent = editValue || ' ';
  $('edit-pro').classList.toggle('empty', !editValue);
}
function openEdit(driverId, index) {
  const d = driverById(driverId);
  if (!d || !d.stops[index]) return;
  editing = { mode: 'edit', driverId, index };
  editValue = d.stops[index].pro;
  $('edit-title').textContent = `Stop ${index + 1} of ${d.stops.length}`;
  $('edit-move').hidden = false;
  $('edit-addr').hidden = false;
  const a = d.stops[index].addr || {};
  $('addr-name').value = a.name || '';
  $('addr-street').value = a.street || '';
  $('addr-city').value = a.city || '';
  $('edit-save').textContent = 'Save';
  showValue();
  $('edit-sheet').hidden = false;
}
function openJoin() {
  editing = { mode: 'join' };
  editValue = '';
  $('edit-title').textContent = state.drivers.length ? 'Code from the other phone (replaces the stacks on this phone)' : 'Code from the other phone';
  $('edit-move').hidden = true;
  $('edit-save').textContent = 'Join';
  showValue();
  $('edit-sheet').hidden = false;
}
function openEntry() {
  editing = { mode: 'enter' };
  editValue = '';
  editing = { mode: tab === 'lookup' && !scanningId ? 'lookup' : 'enter' };
  $('edit-title').textContent = scanningId ? 'Enter a sheet pro#' : editing.mode === 'lookup' ? 'Look up a pro#' : 'Enter a pallet pro#';
  $('edit-move').hidden = true;
  $('edit-save').textContent = 'Go';
  showValue();
  $('edit-sheet').hidden = false;
}
const editOpen = () => !$('edit-sheet').hidden;
function closeEdit() { editing = null; $('edit-sheet').hidden = true; $('edit-addr').hidden = true; document.activeElement?.blur?.(); }
$('edit-cancel').onclick = closeEdit;
$('edit-save').onclick = saveEdit;
$('enter-btn').onclick = openEntry;
document.querySelectorAll('#keypad [data-k]').forEach((b) => {
  b.onclick = () => {
    const k = b.dataset.k;
    if (k === 'back') editValue = editValue.slice(0, -1);
    else if (k === 'clear') editValue = '';
    else if (editValue.length < 20) editValue += k;
    showValue();
    if (editing?.mode === 'lookup') { lookupQuery = editValue; renderLookup(); } // results update as you type
  };
});
function moveStop(step) {
  const d = driverById(editing?.driverId);
  if (!d) return;
  const from = editing.index;
  const to = from + step;
  if (to < 0 || to >= d.stops.length) return;
  const [stop] = d.stops.splice(from, 1);
  d.stops.splice(to, 0, stop);
  editing.index = to;
  $('edit-title').textContent = `Stop ${to + 1} of ${d.stops.length}`;
  save(); render();
}
$('edit-up').onclick = () => moveStop(-1);
$('edit-down').onclick = () => moveStop(1);

// ---------- one stop: details, and move it to another driver's route ----------
// Tap a stop (stack view, Stops search, or a box on the pallet card) to see it. "Move
// to another driver" picks the route, then the spot on it, from a list of that route's
// stops, so you can see where it lands. Stop numbers are list positions, so both
// routes renumber themselves. The stop is followed by pro#, so a sync from the other
// phone while this is open can't point it at the wrong stop.
let stopView = null; // { driverId, pro, step: 'info' | 'pick' | 'where', toId, moved: { fromId, fromIndex } }
function stopAt(v) {
  const d = v && driverById(v.driverId);
  const index = d ? d.stops.findIndex((s) => norm(s.pro) === norm(v.pro)) : -1;
  return index >= 0 ? { d, index, s: d.stops[index] } : null;
}
function openStop(driverId, index, step = 'info') {
  const d = driverById(driverId);
  if (!d || !d.stops[index]) return;
  stopView = { driverId, pro: d.stops[index].pro, step };
  numAsk = null;
  renderStopSheet();
}
function closeStop() { stopView = null; $('stop-sheet').hidden = true; }
// Other stacks first by roster order, then by name and run.
function moveTargets(fromId) {
  const rank = (d) => { const i = rosterIndex(d.name); return i >= 0 ? i : 99; };
  return state.drivers.filter((d) => d.id !== fromId)
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || (a.run || 1) - (b.run || 1));
}
const chip = (d) => { const [c, cname] = colorOf(d); return `<span class="sd-chip" style="background:${c}">${esc(label(d))}</span><span class="muted">${cname}</span>`; };
function renderStopSheet() {
  if (!stopView) { $('stop-sheet').hidden = true; return; }
  const at = stopAt(stopView);
  if (!at) { closeStop(); toast('That stop is gone (changed on the other phone?)'); return; }
  const { d, index, s } = at;
  const card = $('stop-card');
  const where = `Stop ${index + 1} of ${d.stops.length}`;
  if (stopView.step === 'pick') {
    const targets = moveTargets(d.id);
    card.innerHTML = `<h2>Move stop ${index + 1} (pro ${esc(s.pro)}) to…</h2>
      <p class="hint small-hint">From ${esc(label(d))}. Pick the driver and run.</p>
      ${targets.length ? `<div class="mv-drivers">${targets.map((t) => `<button class="mv-drv" style="--c:${colorOf(t)[0]}" data-to="${esc(t.id)}">${esc(label(t))}<small>${colorOf(t)[1]} · ${t.stops.length} stop${t.stops.length === 1 ? '' : 's'}</small></button>`).join('')}</div>`
        : '<div class="sd-box muted">No other routes yet. Start the other driver\'s stack first (Stacks tab).</div>'}
      <button class="sd-btn" data-back="info">← Back</button>`;
  } else if (stopView.step === 'where') {
    const t = driverById(stopView.toId);
    if (!t) { stopView.step = 'pick'; renderStopSheet(); return; }
    const slot = (i) => `<li><button class="mv-at" data-at="${i}">➕ Put it here as ${esc(t.name)}'s stop ${i + 1}${i === t.stops.length ? (i ? ' (last)' : '') : ''}</button></li>`;
    const rows = t.stops.map((x, i) => `${slot(i)}<li class="mv-stop"><b>${i + 1}</b>${esc(x.pro)}${x.addr?.name ? ` · ${esc(x.addr.name)}` : ''}</li>`).join('') + slot(t.stops.length);
    card.innerHTML = `<h2>Where on ${esc(label(t))}'s route?</h2>
      <p class="hint small-hint">Moving pro ${esc(s.pro)} (${esc(label(d))} stop ${index + 1}). Stops below it move down one.</p>
      <ul class="mv-slots">${rows}</ul>
      <button class="sd-btn" data-back="pick">← Pick another driver</button>`;
  } else {
    const mine = state.pallets.filter((p) => p.pro && norm(p.pro) === norm(s.pro));
    const marks = mine.filter(isMark).length;
    const scans = mine.length - marks;
    const status = scans ? `✓ ${scans} pallet${scans > 1 ? 's' : ''} scanned` : marks ? '✋ Marked off by hand (sticker not scanned)' : '○ No pallet scanned yet';
    const moved = stopView.moved && driverById(stopView.moved.fromId);
    card.innerHTML = `<div class="sd-head">${chip(d)}</div>
      <h2>${where}</h2>
      ${moved ? `<div class="msg good">✓ Moved from ${esc(label(moved))} stop ${stopView.moved.fromIndex + 1}. Both routes renumbered.</div>` : ''}
      <div class="sd-pro">pro ${esc(s.pro)}</div>${backTag(s.pro)}
      <div class="sd-box">${s.addr?.name || s.addr?.street ? addrHtml(s, true) : '<span class="muted">No address saved</span>'}
        ${shipperOf(s.pro) ? `<div class="rs-ship">From: ${esc(shipperOf(s.pro))}</div>` : ''}</div>
      <div class="sd-box">${status}</div>
      ${moved ? '<button class="sd-btn" data-undo-move>↩ Undo the move</button>' : ''}
      <button class="sd-btn primary" data-go-pick>↔ Move to another driver</button>
      <button class="sd-btn" data-fix>✎ Fix pro# or address</button>
      <button class="sd-btn" data-stop-close>Close</button>`;
  }
  card.querySelectorAll('[data-back]').forEach((b) => { b.onclick = () => { stopView.step = b.dataset.back; renderStopSheet(); }; });
  card.querySelectorAll('[data-to]').forEach((b) => { b.onclick = () => { stopView.step = 'where'; stopView.toId = b.dataset.to; renderStopSheet(); }; });
  card.querySelectorAll('[data-at]').forEach((b) => { b.onclick = () => moveStopNow(stopView.toId, Number(b.dataset.at)); });
  card.querySelector('[data-go-pick]')?.addEventListener('click', () => { stopView.step = 'pick'; stopView.moved = null; renderStopSheet(); });
  card.querySelector('[data-fix]')?.addEventListener('click', () => { closeStop(); openEdit(d.id, index); });
  card.querySelector('[data-stop-close]')?.addEventListener('click', closeStop);
  card.querySelector('[data-undo-move]')?.addEventListener('click', () => {
    const m = stopView.moved;
    if (!driverById(m.fromId)) { toast('The old route is gone'); return; }
    moveStopNow(m.fromId, m.fromIndex, true);
  });
  wireRetry(card);
  $('stop-sheet').hidden = false;
}
function moveStopNow(toId, toIndex, undo = false) {
  const at = stopAt(stopView);
  if (!at) return;
  const r = moveStopTo(state.drivers, at.d.id, at.index, toId, toIndex);
  if (!r) return;
  // The sheet was put on today's route by mistake: "held over · was on X's route"
  // tomorrow should name the driver it really went out with.
  const k = norm(r.stop.pro);
  if (state.routed[k] && (state.routed[k].at || 0) >= (state.startedAt || 0)) state.routed[k].name = r.to.name;
  stripPick = null;
  stopView = { driverId: r.to.id, pro: r.stop.pro, step: 'info', moved: undo ? null : { fromId: at.d.id, fromIndex: at.index } };
  save(); good(); render();
  toast(undo ? `Moved back to ${label(r.to)} stop ${r.index + 1}` : `${r.stop.pro} is now ${label(r.to)} stop ${r.index + 1}`);
}
$('stop-sheet').onclick = (e) => { if (e.target === $('stop-sheet')) closeStop(); };

async function saveEdit() {
  if (!editing) return;
  const pro = editValue.trim().replace(/^[^0-9A-Za-z]+|[^0-9A-Za-z]+$/g, '');
  if (editing.mode === 'join') {
    const code = editValue.replace(/\D/g, '');
    if (code.length !== 6) { toast('The code is 6 digits'); return; }
    closeEdit();
    joinSharing(code);
    return;
  }
  if (editing.mode === 'lookup') { lookupQuery = pro; closeEdit(); render(); return; }
  if (editing.mode === 'enter') {
    closeEdit();
    if (norm(pro).length >= 3) handleScan(pro);
    return;
  }
  const d = driverById(editing.driverId);
  const stop = d?.stops[editing.index];
  if (!stop || norm(pro).length < 3) { toast('Enter the pro# from the sheet'); return; }
  const other = findExact(state.drivers, pro);
  if (other && !(other.driver.id === d.id && other.index === editing.index)) {
    toast(`${pro} is already ${label(other.driver)} stop ${other.index + 1}`);
    return;
  }
  // A typed address wins over the manifest and photos (applyPool leaves it alone).
  const typed = { name: $('addr-name').value.trim(), street: $('addr-street').value.trim(), city: $('addr-city').value.trim() };
  const before = stop.addr || {};
  let remembered = false;
  if ((typed.name || typed.street) && (typed.name !== (before.name || '') || typed.street !== (before.street || '') || typed.city !== (before.city || ''))) {
    // Remember the fix, so it isn't typed again: for this pro# (the manifest row, kept
    // 7 days) and for the address as the manifest printed it (kept for good, both phones).
    // A "Guess" (one digit off) belongs to another pro#: fixing it must not change that one.
    const orig = before.near ? '' : before.orig || (before.from !== 'typed' ? addrKey(before) : '');
    stop.addr = { ...typed, from: 'typed', ...(orig ? { orig } : {}) };
    const now = Date.now();
    if (orig) { state.fixes[orig] = { ...typed, at: now }; remembered = true; }
    let mine = false;
    for (const r of state.pool) {
      const same = norm(r.pro) === norm(pro) || (r.alt && norm(r.alt) === norm(pro));
      if (same || (orig && (r.orig || addrKey(r)) === orig)) {
        Object.assign(r, typed, { fixedAt: now }, orig ? { orig } : {});
        if (same) mine = true;
      }
    }
    // Not on any manifest: keep it in the pool anyway, so a deleted and rescanned run
    // (or this pallet held over to another day) gets the typed address back.
    if (!mine) state.pool.push({ pro, alt: '', ...typed, at: now, fixedAt: now, ...(orig ? { orig } : {}) });
    remembered = true;
  }
  const old = stop.pro;
  stop.pro = pro;
  if (stop.photo && norm(old) !== norm(pro)) {
    // Move the address photo to the new pro#.
    const blob = await photoBlob(norm(old)).catch(() => null);
    if (blob) { await putPhoto(norm(pro), blob).catch(() => {}); deletePhoto(norm(old)).catch(() => {}); }
  }
  closeEdit();
  save(); good(); render();
  toast(remembered ? `Saved ${pro}. This address is remembered for next time.` : `Saved ${pro}`);
}

// Same test as isLocal in src/pallet-read.js: anything else is out of the area (interline).
const isLocalAddr = (a) => /\bNV\b|NEVADA|LAS\s*VEG|VEGAS|\bN\.?\s?L\.?\s?V\b|\bL\.?\s?V\b|HENDERS|BOULDER\s*C|SUMMERLIN|SPRING VALLEY|\b89\d{3}\b/.test(`${a?.street || ''} ${a?.city || ''}`.toUpperCase());
function addrHtml(s, big = false) {
  const a = s.addr;
  if (!a) return '';
  if (a.status === 'reading') return '<div class="addr muted">Reading address…</div>';
  if (a.status === 'failed') return `<div class="addr muted"><button class="retry" data-retry="${esc(s.pro)}">Couldn't read it · tap to retry</button></div>`;
  const approx = a.from === 'stack' ? '<div class="addr muted">From the stack photo: double-check the street #</div>' : '';
  const near = a.near ? `<div class="addr warn">⚠ Guess: manifest pro ${esc(a.near)} is 1 digit off. Check the label.</div>` : '';
  const away = a.city && !isLocalAddr(a) ? `<div class="addr warn">⚠ Out of area (${esc(a.city)}): interline? Check the sheet.</div>` : '';
  const warn = away + (a.check ? `<div class="addr warn">⚠ Photo shows pro ${esc(a.check)}. Right sheet?</div>` : '') + near + (big ? approx : '');
  return big
    ? `<div class="r-addr"><b>${esc(a.name)}</b><br>${esc(a.street)}<br>${esc(a.city)}</div>${warn}`
    : `<div class="addr"><b>${esc(a.name)}</b> · ${esc(a.street)}</div>${warn}`;
}
function wireRetry(root) {
  root.querySelectorAll('[data-retry]').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); readAddress(b.dataset.retry); }; });
}

// Fills <img data-photo="pro"> elements once their photo is loaded.
function fillPhotos(root) {
  root.querySelectorAll('img[data-photo]').forEach(async (img) => {
    const url = await photoUrl(norm(img.dataset.photo)).catch(() => null);
    if (url) img.src = url; else img.remove();
  });
}
function showPhoto(pro) {
  photoUrl(norm(pro)).then((url) => {
    if (!url) return;
    $('viewer-img').src = url;
    $('viewer-msg').textContent = 'Tap to close';
    $('viewer').hidden = false;
  });
}
$('no-addr').onclick = () => { lookupFilter = 'noaddr'; lookupQuery = ''; setTab('lookup'); };
$('viewer').onclick = () => { $('viewer').hidden = true; };

function showStackMsg(kind, html = '', extra = '') {
  $('stack-msg').innerHTML = kind ? `<div class="msg ${kind}">${html}${extra}</div>` : '';
}

function openStack(id) {
  scanningId = id; pendingMove = null; showStackMsg();
  stopCamera();
  render();
  keepAwake();
}

function openDriverSheet() {
  const taken = new Set([...ROSTER, ...state.drivers.map((d) => d.name)].map((n) => n.toLowerCase()));
  const names = state.recentNames.filter((n) => !taken.has(n.toLowerCase())).slice(0, 16);
  $('name-chips').innerHTML = names.map((n) => `<button class="chip" data-name="${esc(n)}">${esc(n)}</button>`).join('');
  $('name-chips').querySelectorAll('.chip').forEach((b) => { b.onclick = () => startDriver(b.dataset.name); });
  $('driver-name').value = '';
  $('driver-sheet').hidden = false;
  if (!names.length) setTimeout(() => $('driver-name').focus(), 50);
}
$('driver-cancel').onclick = () => { $('driver-sheet').hidden = true; };
$('driver-start').onclick = () => startDriver($('driver-name').value);
$('driver-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); startDriver($('driver-name').value); } });

function startDriver(rawName, run = 1) {
  const name = String(rawName || '').trim().replace(/\s+/g, ' ');
  if (!name) { $('driver-name').focus(); return; }
  $('driver-sheet').hidden = true;
  $('driver-name').blur();
  let driver = state.drivers.find((d) => sameName(d.name, name) && (d.run || 1) === run);
  if (!driver) {
    const sibling = runsOf(name)[0];
    const colorIndex = rosterIndex(name) >= 0 ? rosterIndex(name) : sibling ? sibling.colorIndex : nextColorIndex();
    driver = { id: `d${Date.now().toString(36)}`, name: sibling ? sibling.name : name, run, colorIndex, stops: [] };
    state.drivers.push(driver);
  }
  state.recentNames = [name, ...state.recentNames.filter((n) => n.toLowerCase() !== name.toLowerCase())].slice(0, 30);
  save();
  openStack(driver.id);
}

$('stack-undo').onclick = () => {
  const d = driverById(scanningId);
  if (d && d.stops.length) { const s = d.stops.pop(); if (s.photo) deletePhoto(norm(s.pro)).catch(() => {}); save(); toast(`Removed ${s.pro}`); showStackMsg(); render(); }
};
// Finished this run: go straight to the same driver's next run (Run 1 -> Run 2).
$('stack-next').onclick = () => {
  const d = driverById(scanningId);
  if (!d) return;
  pendingMove = null; showStackMsg();
  startDriver(d.name, (d.run || 1) + 1);
  toast(`${d.name} · Run ${(d.run || 1) + 1}: scan the TOP sheet`);
};
$('stack-done').onclick = () => { scanningId = null; pendingMove = null; stopCamera(); render(); };
let deleteArmed = 0;
// Wrong run label (scanned Run 2's stack as Run 1): relabel it. If that run
// number is taken by this driver, the two runs swap numbers.
function renderRunFix(d) {
  const el = $('stack-runfix');
  const cur = d.run || 1;
  const runs = runsOf(d.name).map((x) => x.run || 1);
  // Every number up to one past the highest, so a gap (deleted run) can be picked too.
  const top = Math.max(...runs) + 1;
  const choices = Array.from({ length: top }, (_, i) => i + 1).filter((n) => n !== cur);
  el.innerHTML = `<span class="muted">Wrong run? Make this</span> ${choices.map((n) => `<button class="small ghost" data-relabel="${n}">Run ${n}${runs.includes(n) ? ' (swap)' : ''}</button>`).join(' ')}`;
  el.querySelectorAll('[data-relabel]').forEach((b) => { b.onclick = () => relabelRun(d.id, Number(b.dataset.relabel)); });
}
function relabelRun(id, to) {
  const d = driverById(id);
  if (!d) return;
  const from = d.run || 1;
  const other = runsOf(d.name).find((x) => x.id !== d.id && (x.run || 1) === to);
  if (other) other.run = from;
  d.run = to;
  save(); good();
  toast(other ? `${d.name}: Run ${from} and Run ${to} swapped` : `${d.name}: now Run ${to}`);
  render();
}

$('stack-delete').onclick = () => {
  if (Date.now() - deleteArmed > 3000) { deleteArmed = Date.now(); $('stack-delete').textContent = 'Tap again to delete'; return; }
  state.drivers = state.drivers.filter((d) => d.id !== scanningId);
  scanningId = null; save(); render();
};

let newDayArmed = 0;
$('new-day').onclick = () => {
  if (Date.now() - newDayArmed > 3000) { newDayArmed = Date.now(); $('new-day').textContent = 'Tap again to clear stacks and pallets (addresses and held-over pallets are kept)'; return; }
  // Mark today's stacks and pallets as cleared, so a shared phone doesn't bring them back.
  const now = Date.now();
  const gone = Object.fromEntries(Object.entries(state.gone || {}).filter(([, t]) => now - t < 2 * 86400000));
  for (const d of state.drivers) gone[`d:${d.id}`] = now;
  for (const p of state.pallets) gone[`p:${palletKey(p)}`] = now;
  noteRoutes(state.routed, state.drivers);
  state = blank(carryPool(), mergeReceived(state.received, {}, now - KEEP_DAYS * 86400000), mergeRouted(state.routed, {}, now - KEEP_DAYS * 86400000), state.fixes); state.gone = gone; remember(); save(); lastResult = null; clearPhotos().catch(() => {}); render(); toast('New day started');
};

// ---------- sharing: two phones, one day ----------
// "Share" gives a 6-digit code; the other phone joins with it. Both phones then
// keep the same stacks, pallets and addresses (address photos stay on the phone
// that took them). The server merges both copies (see merge.js).
const SHARE_KEY = 'pallet-router-share';
let share = (() => { try { return JSON.parse(localStorage.getItem(SHARE_KEY) || 'null') || {}; } catch { return {}; } })();
let pushTimer;
let syncing = false;
let again = false;
let online = true;
let synced = ''; // the server's copy, in canon form
function saveShare() { try { localStorage.setItem(SHARE_KEY, JSON.stringify(share)); } catch { /* ignore */ } }

async function post(input) {
  const res = await fetch('/pallets/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
  const out = await res.json().catch(() => ({}));
  return { res, out };
}

// What the other phone added since the last sync, as one short line (or '' for nothing).
const stopKeys = (st) => new Set(st.drivers.flatMap((d) => d.stops.map((x) => `${d.id}|${norm(x.pro)}`)));
// A rescan of the same sticker is a new entry with its own time, so the key has both.
const scanKey = (p) => `${p.code}|${p.at || 0}`;
const palletKeys = (st) => new Set(st.pallets.map(scanKey));
function remoteNews(before, after) {
  const oldStops = stopKeys(before);
  const oldPallets = palletKeys(before);
  const stops = [];
  for (const d of after.drivers) d.stops.forEach((x, i) => { if (!oldStops.has(`${d.id}|${norm(x.pro)}`)) stops.push(`${label(d)} stop ${i + 1}`); });
  const pallets = after.pallets.filter((p) => !oldPallets.has(scanKey(p))).map((p) => {
    const code = String(p.code);
    const mark = code.endsWith(MARK);
    const pro = mark ? code.slice(0, -MARK.length) : code;
    const d = after.drivers.find((x) => x.stops.some((s) => norm(s.pro) === norm(pro)));
    const stop = d?.stops.find((s) => norm(s.pro) === norm(pro));
    const a = stop?.addr?.name ? stop.addr : (after.pool || state.pool || []).find((x) => sameRow(x, pro));
    const where = (d ? ` → ${label(d)} stop ${d.stops.indexOf(stop) + 1}` : '') + (a?.name ? ` · ${a.name}${a.street ? `, ${a.street}` : ''}` : '');
    return `${mark ? 'marked ' : 'pallet '}${pro}${where}`;
  });
  const parts = [];
  if (stops.length) parts.push(stops.length === 1 ? `added ${stops[0]}` : `added ${stops.length} stops`);
  if (pallets.length) parts.push(pallets.length === 1 ? pallets[0] : `scanned ${pallets.length} pallets`);
  return parts.length ? `Other phone: ${parts.join(' · ')}` : '';
}

function takeRemote(doc, quiet = false) {
  const before = { drivers: state.drivers, pallets: state.pallets };
  const merged = mergeDocs(state, doc);
  const { recentNames } = state;
  state = { ...merged, recentNames };
  remember();
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* ignore */ }
  synced = canon(doc);
  render();
  if (quiet) return;
  // The other phone's newest pallet scan takes over the big card on the Pallets tab,
  // the same as a scan on this phone (most of the time only one phone is scanning).
  const seen = palletKeys(before);
  const fresh = state.pallets.filter((p) => !seen.has(scanKey(p)) && !String(p.code).endsWith(MARK))
    .sort((a, b) => (a.at || 0) - (b.at || 0)).pop();
  // Pop it up even when this phone sits on another tab or has the camera open waiting
  // for the next pallet (the camera covers the card). Not while a stack is being
  // scanned or a sheet / photo is open: that would lose what this phone is doing.
  const busy = !!scanningId || [...document.querySelectorAll('.sheet, #viewer')].some((el) => !el.hidden);
  if (fresh && !busy) {
    if (!$('camera').hidden) stopCamera();
    if (tab !== 'pallets') { tab = 'pallets'; }
    showRemotePallet(fresh);
    return;
  }
  if (tab === 'pallets') return; // no toast over the big card: marks show in its stop boxes
  const news = remoteNews(before, state);
  if (news) { tone(660, 120, 0, 'sine'); buzz(60); toast(news, 5000); }
}

async function syncNow() {
  if (!share.code) return;
  if (syncing) { again = true; return; }
  syncing = true;
  try {
    const mine = canon(state);
    const dirty = mine !== synced;
    const { res, out } = await post({ code: share.code, ver: share.ver ?? -1, doc: dirty ? JSON.parse(mine) : null });
    if (res.status === 404) { synced = ''; again = true; return; } // the code was forgotten: send this phone's copy to set it up again
    if (!res.ok) throw new Error(out.error);
    if (out.doc) takeRemote(out.doc);
    share.ver = out.ver; saveShare();
    if (!online) { online = true; render(); }
    if (canon(state) !== synced) again = true; // edits made while this was on the way
  } catch {
    if (online) { online = false; render(); }
  } finally {
    syncing = false;
    if (again) { again = false; setTimeout(syncNow, 200); }
  }
}
// Listening: one request at a time waits on the server until the other phone sends a
// change (or 20 s pass), then this phone takes it right away. The 3-second check stays
// as a backup and to send this phone's own changes if a push failed.
let listening = false;
async function listen() {
  if (listening || !share.code || document.visibilityState !== 'visible') return;
  listening = true;
  let ok = false;
  try {
    const { res, out } = await post({ code: share.code, ver: share.ver ?? -1, wait: true });
    if (res.ok) {
      ok = true;
      if (out.doc && !syncing) takeRemote(out.doc);
      else if (out.doc) again = true; // a push is on its way: it brings the merged copy back
      if (!syncing && out.ver !== undefined) { share.ver = out.ver; saveShare(); }
      if (canon(state) !== synced) syncNow();
    }
  } catch { /* offline: the 3-second check shows it */ }
  listening = false;
  setTimeout(listen, ok ? (syncing ? 150 : 0) : 3000);
}
setInterval(() => { if (share.code && document.visibilityState === 'visible') { if (!listening || canon(state) !== synced) syncNow(); listen(); } }, 3000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { syncNow(); listen(); } });

async function startSharing() {
  for (let i = 0; i < 5; i += 1) {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    try {
      const { res, out } = await post({ code, create: true, doc: JSON.parse(canon(state)) });
      if (res.status === 409) continue;
      if (!res.ok) throw new Error(out.error);
      share = { code, ver: out.ver }; saveShare();
      takeRemote(out.doc, true); openShare();
      return;
    } catch { break; }
  }
  bad(); toast('Could not start sharing. Check the signal and try again.');
}
async function joinSharing(code) {
  try {
    const { res, out } = await post({ code, ver: -1 });
    if (res.status === 404 || res.status === 400) { bad(); toast(`No one is sharing with ${code}. Check the code.`); return; }
    if (!res.ok || !out.doc) throw new Error(out.error);
    // Take their day: this phone's stacks give way, addresses are kept.
    state.startedAt = out.doc.startedAt; state.drivers = []; state.pallets = []; state.gone = {};
    remember();
    share = { code, ver: out.ver }; saveShare();
    scanningId = null; lastResult = null;
    takeRemote(out.doc, true);
    good(); toast(`Joined ${code}. You now see the same stacks.`);
    syncNow();
  } catch { bad(); toast('Could not join. Check the signal and try again.'); }
}
function stopSharing(why) {
  share = {}; saveShare(); synced = '';
  $('share-sheet').hidden = true;
  if (why) toast(why);
  render();
}
function openShare() {
  const on = !!share.code;
  $('share-off').hidden = on;
  $('share-on').hidden = !on;
  if (on) $('share-code').textContent = share.code.replace(/(\d{3})(\d{3})/, '$1 $2');
  $('share-sheet').hidden = false;
}
$('share-btn').onclick = openShare;
$('share-close').onclick = () => { $('share-sheet').hidden = true; };
$('share-start').onclick = startSharing;
$('share-join').onclick = () => { $('share-sheet').hidden = true; openJoin(); };
let stopArmed = 0;
$('share-stop').onclick = () => {
  if (Date.now() - stopArmed > 3000) { stopArmed = Date.now(); $('share-stop').textContent = 'Tap again to stop sharing on this phone'; return; }
  $('share-stop').textContent = 'Stop sharing on this phone';
  stopSharing('Sharing stopped. This phone keeps its copy.');
};

// ---------- pallets ----------
function showRemotePallet(p) {
  const code = String(p.code);
  const hit = findStop(state.drivers, code);
  const rk = norm(hit ? hit.driver.stops[hit.index].pro : code);
  const firstAt = state.received[rk];
  const heldSince = earlierVisit(state.routed, state.received, rk, state.startedAt, Date.now(), state.pool);
  if (hit) {
    const pro = hit.driver.stops[hit.index].pro;
    const count = state.pallets.filter((x) => { const h = findStop(state.drivers, String(x.code)); return h && norm(h.driver.stops[h.index].pro) === norm(pro); }).length;
    lastResult = { ok: true, driverId: hit.driver.id, pro, code, count, heldSince, remote: true };
    stripPick = null;
    tone(660, 120, 0, 'sine'); buzz(60);
  } else {
    lastResult = { ok: false, code, addr: offRunAddress(state.pool, code), heldSince, remote: true };
    bad();
  }
  render();
}

function palletScan(code) {
  if (tab !== 'pallets') setTab('pallets');
  const hit = findStop(state.drivers, code);
  const entry = { code, at: Date.now(), driverId: hit?.driver.id || null, pro: hit ? hit.driver.stops[hit.index].pro : null };
  state.pallets.push(entry);
  // Remember when this pro# first came off a truck. If that was before today, it was held over.
  const rk = norm(entry.pro || code);
  const firstAt = state.received[rk];
  const heldSince = earlierVisit(state.routed, state.received, rk, state.startedAt, Date.now(), state.pool);
  if (!firstAt) state.received[rk] = entry.at;
  save();
  if (hit) {
    const key = norm(entry.pro);
    const count = state.pallets.filter((p) => p.pro && norm(p.pro) === key).length;
    lastResult = { ok: true, driverId: hit.driver.id, pro: entry.pro, code, count, heldSince };
    stripPick = null;
    good();
  } else {
    lastResult = { ok: false, code, addr: offRunAddress(state.pool, code), heldSince };
    bad();
  }
  render();
}

// ---------- camera ----------
let cam = null;
let camLast = { code: '', at: 0 };
$('cam-btn').onclick = startCamera;
$('cam-close').onclick = stopCamera;

async function startCamera() {
  if (!window.Html5Qrcode) { toast('Camera scanner did not load'); return; }
  $('camera').hidden = false;
  $('cam-msg').textContent = 'Hold the barcode flat, inside the box';
  try {
    const F = window.Html5QrcodeSupportedFormats;
    cam = new window.Html5Qrcode('reader', {
      formatsToSupport: [F.CODE_128, F.CODE_39, F.ITF, F.CODABAR, F.CODE_93, F.EAN_13, F.UPC_A, F.QR_CODE],
      useBarCodeDetectorIfSupported: true,
      verbose: false,
    });
    await cam.start(
      { facingMode: 'environment' },
      { fps: 12, qrbox: (w, h) => ({ width: Math.floor(w * 0.9), height: Math.floor(Math.min(h, w) * 0.4) }) },
      (text) => {
        const now = Date.now();
        if (text === camLast.code && now - camLast.at < 2500) return;
        camLast = { code: text, at: now };
        $('cam-msg').textContent = `Read ${text}`;
        handleScan(text);
        if (!scanningId) stopCamera(); // show the big result right away
      },
      () => {},
    );
    keepAwake();
  } catch (err) {
    $('cam-msg').textContent = 'Camera blocked. Allow camera access for this site, then try again.';
    cam = null;
  }
}
async function stopCamera() {
  $('camera').hidden = true;
  if (cam) { try { await cam.stop(); cam.clear(); } catch { /* already stopped */ } cam = null; }
}

// ---------- tabs ----------
document.querySelectorAll('.tabs button').forEach((b) => { b.onclick = () => setTab(b.dataset.tab); });
function setTab(name) {
  tab = name;
  if (name !== 'stacks') scanningId = null;
  render();
}

// ---------- render ----------
function stopsStatus() {
  const scanned = new Set(state.pallets.filter((p) => p.pro).map((p) => norm(p.pro)));
  let total = 0; let have = 0;
  for (const d of state.drivers) for (const s of d.stops) { total += 1; if (scanned.has(norm(s.pro))) have += 1; }
  const unknown = state.pallets.filter((p) => !p.driverId).length;
  return { scanned, total, have, unknown };
}

function render() {
  rematch();
  applyPool();
  markHeldOver();
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  $('tab-stacks').hidden = !(tab === 'stacks' && !scanningId);
  $('tab-stack-scan').hidden = !(tab === 'stacks' && scanningId);
  $('tab-pallets').hidden = tab !== 'pallets';
  $('tab-check').hidden = tab !== 'check';

  const st = stopsStatus();
  $('status').textContent = state.drivers.length
    ? `${state.drivers.length} drivers · ${st.total} stops` : `Started ${timeOf(state.startedAt)}`;
  $('status').classList.toggle('live', !!share.code && online);
  if (share.code) $('status').textContent += online ? ` · 🔗 ${share.code}` : ' · ⚠ offline';
  $('share-btn').textContent = share.code ? `🔗 Linked · code ${share.code}` : '🔗 Share with a coworker';
  const issues = (st.total - st.have) + st.unknown;
  $('check-badge').hidden = !(state.pallets.length && issues);
  $('check-badge').textContent = issues;
  $('enter-btn').textContent = scanningId ? '⌨ Enter a sheet pro#' : tab === 'lookup' ? '⌨ Look up a pro#' : '⌨ Enter a pallet pro#';
  $('tab-lookup').hidden = tab !== 'lookup';

  renderStacks(st);
  if (scanningId) renderStackScan();
  if (stopView) renderStopSheet();
  renderPallets(st);
  renderCheck(st);
  renderLookup();
}

// ---------- Stops: look up any pro#'s address, on a route or not ----------
let lookupQuery = '';
// Letter keyboard for the Stops search: the phone keyboard is hidden while the
// Bluetooth scanner is connected, so names and streets are tapped in here.
let abcOpen = false;
$('abc-btn').onclick = () => { abcOpen = true; renderLookup(); };
document.querySelectorAll('#abc button').forEach((b) => {
  b.onclick = () => {
    const k = b.dataset.k ?? b.textContent;
    if (k === 'done') abcOpen = false;
    else if (k === 'back') lookupQuery = lookupQuery.slice(0, -1);
    else if (k === 'clear') lookupQuery = '';
    else if (k === ' ' ? lookupQuery && !lookupQuery.endsWith(' ') : lookupQuery.length < 30) lookupQuery += k;
    renderLookup();
  };
});
let lookupFilter = 'all'; // 'all', 'route', 'off', or a day like '2026-11-16'
const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const dayName = (key) => {
  if (key === dayKey(Date.now())) return 'Today';
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString([], { weekday: 'short', month: 'numeric', day: 'numeric' });
};
function renderLookup() {
  if (tab !== 'lookup') return;
  const q = lookupQuery;
  $('lookup-q').innerHTML = q ? `${esc(q)}${abcOpen ? '<span class="caret">▏</span>' : ''} <button class="clear-q" id="clear-q">✕ Clear</button>` : 'Scan a pro#, or search a name or street';
  $('abc').hidden = !abcOpen;
  $('abc-btn').hidden = abcOpen;
  $('lookup-q').classList.toggle('empty', !q);
  if (q) $('clear-q').onclick = () => { lookupQuery = ''; render(); };

  const book = addressBook(state.drivers, state.pool);
  const days = [...new Set(book.filter((r) => r.at).map((r) => dayKey(r.at)))].sort().reverse();
  if (!['all', 'route', 'off', 'noaddr'].includes(lookupFilter) && !days.includes(lookupFilter)) lookupFilter = 'all';
  const chips = [['all', `All ${book.length}`], ...days.map((k) => [k, dayName(k)]), ['route', 'On a route'], ['noaddr', 'No address'], ['off', 'Not on a route']];
  $('lookup-filters').innerHTML = chips.map(([k, t]) => `<button class="chip ${lookupFilter === k ? 'on' : ''}" data-f="${k}">${esc(t)}</button>`).join('');
  $('lookup-filters').querySelectorAll('[data-f]').forEach((b) => { b.onclick = () => { lookupFilter = b.dataset.f; renderLookup(); }; });
  const keep = (r) => lookupFilter === 'all' || (lookupFilter === 'noaddr' ? !!r.driver && !r.name && !r.street : lookupFilter === 'route' ? !!r.driver : lookupFilter === 'off' ? !r.driver : r.at && dayKey(r.at) === lookupFilter);

  if (!book.length) {
    $('lookup-list').innerHTML = '<div class="empty">No stops yet. Take manifest photos or scan stacks on the Stacks tab.</div>';
    return;
  }
  const byWords = /[A-Za-z ]/.test(q);
  const found = q ? searchStops(state.drivers, state.pool, q, 50).filter(keep) : book.filter(keep).slice(0, 400);
  if (!found.length) {
    $('lookup-list').innerHTML = q && q.replace(/[^0-9A-Za-z]/g, '').length < (byWords ? 2 : 3) ? '<div class="empty">Keep typing…</div>'
      : q ? `<div class="msg bad">No stop matches <b>${esc(q)}</b>${lookupFilter === 'all' ? '' : ' with this filter'}.</div>` : '<div class="empty">No stops for this filter.</div>';
    return;
  }
  const onRoute = found.filter((r) => r.driver).length;
  $('lookup-list').innerHTML = `<div class="hint small-hint">${found.length} stop${found.length === 1 ? '' : 's'}${q ? ` · ${onRoute} on a route` : ''}</div>` + found.map((r) => {
    const route = r.driver
      ? `<span class="tag" style="background:${colorOf(r.driver)[0]}">${esc(label(r.driver))} · stop ${r.index + 1}</span>`
      : '<span class="tag off">Not on a route</span>';
    const close = r.rank === 1 ? '<div class="addr warn">One digit off from what you entered</div>' : '';
    const old = r.at && dayKey(r.at) !== dayKey(Date.now()) ? `<div class="addr muted">From ${new Date(r.at).toLocaleDateString([], { weekday: 'short', month: 'numeric', day: 'numeric' })}</div>` : '';
    const tap = r.driver ? ` data-open="${esc(r.driver.id)}:${r.index}"` : '';
    return `<div class="look ${q && r.rank === 0 ? 'best' : ''}"${tap}><div class="look-top"><span class="pro">${esc(r.pro)}${r.alt ? ` <span class="muted">· ${esc(r.alt)}</span>` : ''}</span>${route}</div>
      ${r.name || r.street ? `<div class="look-name">${esc(r.name)}</div><div>${esc(r.street)}</div><div>${esc(r.city)}</div>` : '<div class="muted">No address yet · tap to add it or move the stop</div>'}${close}${old}${hereHtml(r.pro)}</div>`;
  }).join('');
  $('lookup-list').querySelectorAll('[data-open]').forEach((el) => { el.onclick = () => { const [id, i] = el.dataset.open.split(':'); openStop(id, Number(i)); }; });
  // "Mark here" on a found stop: for a pallet with no pro# sticker to scan. It is a
  // hand mark (pro# + ✓, shows ✋), synced like a scan; tap Undo to take it back.
  $('lookup-list').querySelectorAll('[data-here]').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      const pro = b.dataset.here;
      const hit = findStop(state.drivers, pro);
      state.pallets.push({ code: `${pro}${MARK}`, at: Date.now(), driverId: hit?.driver.id || null, pro: hit ? hit.driver.stops[hit.index].pro : null });
      save(); toast(`✋ ${pro} marked here`); render();
    };
  });
  $('lookup-list').querySelectorAll('[data-unhere]').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      const k = norm(b.dataset.unhere);
      state.pallets = state.pallets.filter((p) => !(isMark(p) && norm(p.code) === k));
      save(); toast('Mark removed'); render();
    };
  });
}
/** Here-status line on a Stops search card: scanned, marked by hand (with Undo), or a big Mark here button. */
function hereHtml(pro) {
  const k = norm(pro);
  const mine = state.pallets.filter((p) => norm(p.code) === k || (p.pro && norm(p.pro) === k));
  const marks = mine.filter(isMark).length;
  if (mine.length > marks) return `<div class="look-here ok">✓ Pallet scanned${mine.length - marks > 1 ? ` (${mine.length - marks})` : ''}</div>`;
  if (marks) return `<div class="look-here ok">✋ Marked here by hand <button class="look-undo" data-unhere="${esc(pro)}">↩ Undo</button></div>`;
  return `<button class="look-mark" data-here="${esc(pro)}">✋ Mark here</button>`;
}

function renderStacks(st) {
  const n = state.pool?.length || 0;
  $('manifest-photo').textContent = readingManifests ? `⏳ Reading ${readingManifests} page${readingManifests === 1 ? '' : 's'}… tap to add another` : '📷 Manifest photo';
  const today = (state.pool || []).filter((r) => (r.at || 0) >= state.startedAt).length;
  const older = n - today;
  $('pool-status').textContent = n
    ? `Addresses: ${today} from today's manifest${older ? ` + ${older} from the last ${KEEP_DAYS} days` : ''}`
    : 'Snap each manifest page once. Stops fill in their address by pro#.';
  renderPages();
  const noAddr = state.drivers.reduce((n, d) => n + d.stops.filter((s) => !s.addr?.name).length, 0);
  $('no-addr').hidden = !noAddr;
  $('no-addr').textContent = `⚠ ${noAddr} stop${noAddr === 1 ? '' : 's'} on a run ${noAddr === 1 ? 'has' : 'have'} no address · see which`;
  $('new-day').textContent = 'Start a new day';
  // Regular drivers first (in roster order, even before a stack is scanned), then anyone else added today.
  const names = [...ROSTER];
  for (const d of state.drivers) if (!names.some((n) => sameName(n, d.name))) names.push(d.name);
  // Two driver tiles per row, so all the regular drivers fit on one screen.
  $('stacks-list').innerHTML = names.map((name) => {
    const runs = runsOf(name);
    const i = rosterIndex(name);
    const [c, cname] = runs[0] ? colorOf(runs[0]) : COLORS[i >= 0 ? i : 0];
    if (!runs.length) {
      return `<button class="dtile todo" style="--c:${c}" data-name="${esc(name)}" data-run="1"><span class="dt-name">${esc(name)}</span><span class="dt-col">${cname}</span><span class="dt-go">Tap to scan Run 1 ›</span></button>`;
    }
    // One row per run: tap it to open that run; its own bar and "4/7" show its pallets.
    const rows = runs.map((d) => {
      const got = d.stops.filter((s) => st.scanned.has(norm(s.pro))).length;
      const n = d.stops.length;
      const pct = n ? Math.round((got / n) * 100) : 0;
      const sub = readingStacks.has(d.id) ? '⏳ photo' : state.pallets.length && n ? `${got}/${n}${got === n ? ' ✓' : ''}` : `${n} stop${n === 1 ? '' : 's'}`;
      return `<button class="run-row" data-name="${esc(name)}" data-run="${d.run || 1}"><span class="rr-top"><b>Run ${d.run || 1}</b><span>${sub}</span></span>${state.pallets.length && n ? `<span class="dt-bar" aria-hidden="true"><i style="width:${pct}%"></i></span>` : ''}</button>`;
    }).join('');
    const next = freeRun(name);
    return `<div class="dtile" style="--c:${c}"><span class="dt-name">${esc(name)}</span><span class="dt-col">${cname}</span>
      <span class="dt-rows">${rows}</span><button class="run add" data-name="${esc(name)}" data-run="${next}">+ Run ${next}</button></div>`;
  }).join('') + '<button class="dtile other" id="add-driver"><span class="dt-name">+ Other</span><span class="dt-go">Add a driver</span></button>';
  $('add-driver').onclick = openDriverSheet;
  $('stacks-list').querySelectorAll('[data-run]').forEach((b) => { b.onclick = () => startDriver(b.dataset.name, Number(b.dataset.run)); });
}

function renderStackScan() {
  const d = driverById(scanningId);
  if (!d) { scanningId = null; return; }
  const [c] = colorOf(d);
  $('stack-head').style.background = c;
  const palletsIn = d.stops.filter((s) => stopsStatus().scanned.has(norm(s.pro))).length;
  $('stack-head').innerHTML = `${esc(d.name)} · Run ${d.run || 1}<small>${d.stops.length} sheet${d.stops.length === 1 ? '' : 's'} · ${palletsIn} of ${d.stops.length} pallets scanned ✓</small>`;
  $('stack-hint').textContent = d.stops.length
    ? 'Keep going down the stack. Next sheet is stop ' + (d.stops.length + 1) + '.'
    : 'Scan the TOP sheet first. That is stop 1.';
  $('stack-delete').textContent = 'Delete this stack';
  $('stack-next').textContent = `Next: ${d.name} Run ${(d.run || 1) + 1} →`;
  renderRunFix(d);
  const reading = readingStacks.has(d.id);
  if (reading) $('stack-hint').textContent += ' (Reading the stack photo…)';
  const scannedPros = stopsStatus().scanned;
  const ask = numAsk && numAsk.driverId === d.id && d.stops[numAsk.index] ? numAsk.index : null;
  $('stack-stops').innerHTML = d.stops.map((s, i) => {
    const got = scannedPros.has(norm(s.pro));
    const marked = state.pallets.some((p) => isMark(p) && norm(p.code) === norm(s.pro));
    const confirm = ask === i
      ? `<div class="num-ask">${marked ? `Undo the mark on stop ${i + 1}? Are you sure?` : `Mark stop ${i + 1} as here? Are you sure?`}
        <span class="num-ask-btns"><button class="yes" data-yes="${i}">${marked ? '↩ Yes, undo' : '✓ Yes'}</button><button class="no" data-no>Cancel</button></span></div>`
      : '';
    return `<li${confirm ? ' class="asking"' : ''}><button class="num${got ? ' got' : ''}" data-num="${i}" aria-label="Stop ${i + 1}: ${got ? (marked ? 'marked off by hand' : 'pallet scanned') : 'no pallet yet, tap to mark'}">${got ? (marked && !realScans().has(norm(s.pro)) ? '✋' : '✓') : ''}${i + 1}</button><span class="pro"><button class="pro-edit" data-edit="${i}" aria-label="Stop ${i + 1} details: move or fix">${esc(s.pro)} <span class="pencil">›</span></button>${backTag(s.pro)}${addrHtml(s)}</span>${
    s.photo ? `<img class="thumb" data-photo="${esc(s.pro)}" data-view="${esc(s.pro)}" alt="Sheet photo">` : ''
  }<button class="x" data-i="${i}" aria-label="Remove">✕</button>${confirm}</li>`;
  }).reverse().join('');
  $('stack-stops').querySelectorAll('[data-num]').forEach((b) => {
    b.onclick = () => {
      const i = Number(b.dataset.num);
      const st = d.stops[i];
      const marked = state.pallets.some((p) => isMark(p) && norm(p.code) === norm(st.pro));
      if (scannedPros.has(norm(st.pro)) && !marked) { toast(`Stop ${i + 1} was scanned by barcode`); return; }
      numAsk = ask === i ? null : { driverId: d.id, index: i };
      render();
    };
  });
  $('stack-stops').querySelectorAll('[data-no]').forEach((b) => { b.onclick = () => { numAsk = null; render(); }; });
  $('stack-stops').querySelectorAll('[data-yes]').forEach((b) => {
    b.onclick = () => { numAsk = null; toggleMark(d, Number(b.dataset.yes)); };
  });
  $('stack-stops').querySelectorAll('[data-edit]').forEach((b) => { b.onclick = () => openStop(d.id, Number(b.dataset.edit)); });
  $('stack-stops').querySelectorAll('[data-snap]').forEach((b) => { b.onclick = () => takePhoto(b.dataset.snap); });
  $('stack-stops').querySelectorAll('[data-view]').forEach((b) => { b.onclick = () => showPhoto(b.dataset.view); });
  fillPhotos($('stack-stops'));
  wireRetry($('stack-stops'));
  $('stack-stops').querySelectorAll('.x').forEach((b) => {
    b.onclick = () => { const s = d.stops.splice(Number(b.dataset.i), 1)[0]; if (s.photo) deletePhoto(norm(s.pro)).catch(() => {}); save(); toast(`Removed ${s.pro}`); render(); };
  });
}

// One box per stop on this run: ✓ = a pallet was scanned, empty = not yet. The
// stop just scanned is outlined. A text line lists what is still missing, so it
// never depends on colour. Tap a box to see that stop and mark it off by hand.
// A hand mark is a pallet entry whose code is the pro# plus "✓" (norm drops the
// ✓, so it matches the stop and syncs like a scan; the ✓ tells it apart).
const MARK = '✓';
const isMark = (p) => String(p.code).endsWith(MARK);
// A stop with only a hand mark shows ✋, never ✓: ✓ means a pallet sticker was scanned.
const realScans = () => new Set(state.pallets.filter((p) => p.pro && !isMark(p)).map((p) => norm(p.pro)));
function runStrip(d, current, scanned) {
  const real = realScans();
  const got = d.stops.map((s) => scanned.has(norm(s.pro)));
  const hand = d.stops.map((s, i) => got[i] && !real.has(norm(s.pro)));
  const have = got.filter(Boolean).length;
  const handN = hand.filter(Boolean).length;
  const missing = got.map((g, i) => (g ? null : i + 1)).filter((n) => n !== null);
  const boxes = got.map((g, i) => `<button class="rs-box${g ? ' got' : ''}${i === current ? ' cur' : ''}${i === stripPick ? ' pick' : ''}" data-pick="${i}" aria-label="Stop ${i + 1}${hand[i] ? ', marked by hand, not scanned' : g ? ', pallet scanned' : ', no pallet yet'}">${hand[i] ? '✋' : g ? '✓' : ''}${i + 1}</button>`).join('');
  let panel = '';
  const s = stripPick !== null && d.stops[stripPick];
  if (s) {
    const mine = state.pallets.filter((p) => p.pro && norm(p.pro) === norm(s.pro));
    const marks = mine.filter(isMark).length;
    const scans = mine.length - marks;
    const status = scans ? `✓ ${scans} pallet${scans > 1 ? 's' : ''} scanned` : marks ? '✋ Marked off by hand (sticker not scanned)' : '○ No pallet yet';
    const btn = marks
      ? `<button class="rs-act undo" data-unmark="${stripPick}">↩ Undo mark</button>`
      : scans ? '' : `<button class="rs-act" data-mark="${stripPick}">✓ Mark stop ${stripPick + 1} as here</button>`;
    panel = `<div class="rs-panel"><div class="rs-p-head">Stop ${stripPick + 1} of ${d.stops.length} · pro ${esc(s.pro)}</div>
      ${s.addr?.name ? `<div><b>${esc(s.addr.name)}</b><br>${esc(s.addr.street || '')}</div>` : '<div class="muted">No address saved</div>'}
      ${shipperOf(s.pro) ? `<div class="rs-ship">From: ${esc(shipperOf(s.pro))}</div>` : ''}
      ${s.addr?.near ? `<div class="rs-ship">⚠ Guess: manifest pro ${esc(s.addr.near)} is 1 digit off</div>` : ''}
      <div class="rs-p-status">${status}</div>${btn}<button class="rs-act" data-move-stop="${stripPick}">↔ Move to another driver</button><button class="rs-close" data-pick-close>Close</button></div>`;
  }
  return `<div class="run-strip">${boxes}</div><div class="rs-text">${have - handN} of ${d.stops.length} scanned${handN ? ` · ${handN} marked by hand ✋` : ''}${missing.length ? ` · missing stop ${missing.join(', ')}` : ' · all here ✓'}</div>${panel}`;
}
/** The shipper for a pro#, from today's (or a recent) manifest row with that exact pro#. */
function shipperOf(pro) {
  const row = (state.pool || []).find((r) => sameRow(r, pro));
  return row?.shipper || '';
}
/** Marks a stop off by hand, or takes the hand mark back off. */
function toggleMark(d, i) {
  const st = d.stops[i];
  if (!st) return;
  const marked = state.pallets.some((p) => isMark(p) && norm(p.code) === norm(st.pro));
  if (marked) {
    state.pallets = state.pallets.filter((p) => !(isMark(p) && norm(p.code) === norm(st.pro)));
    toast(`Mark removed from stop ${i + 1}`);
  } else {
    state.pallets.push({ code: `${st.pro}${MARK}`, at: Date.now(), driverId: d.id, pro: st.pro });
    toast(`Stop ${i + 1} marked off`);
  }
  save(); render();
}
function wireStrip(el, d) {
  el.querySelectorAll('[data-pick]').forEach((b) => { b.onclick = () => { const i = Number(b.dataset.pick); stripPick = stripPick === i ? null : i; render(); }; });
  el.querySelectorAll('[data-pick-close]').forEach((b) => { b.onclick = () => { stripPick = null; render(); }; });
  el.querySelectorAll('[data-move-stop]').forEach((b) => { b.onclick = () => openStop(d.id, Number(b.dataset.moveStop), 'pick'); });
  el.querySelectorAll('[data-mark]').forEach((b) => {
    b.onclick = () => {
      const s = d.stops[Number(b.dataset.mark)];
      state.pallets.push({ code: `${s.pro}${MARK}`, at: Date.now(), driverId: d.id, pro: s.pro });
      save(); toast(`Stop ${Number(b.dataset.mark) + 1} marked off`); render();
    };
  });
  el.querySelectorAll('[data-unmark]').forEach((b) => {
    b.onclick = () => {
      const s = d.stops[Number(b.dataset.unmark)];
      state.pallets = state.pallets.filter((p) => !(isMark(p) && norm(p.code) === norm(s.pro)));
      save(); toast('Mark removed'); render();
    };
  });
}
const dayOf = (t) => new Date(t).toLocaleDateString([], { weekday: 'short', month: 'numeric', day: 'numeric' });
/** "Was on Rudy's route Tue 12/1" / "received Mon 11/30" for a pro# seen on an earlier day. */
const backText = (v) => (v.name ? `📦 HELD OVER · was on ${v.name}'s route ${dayOf(v.at)}` : v.seen ? `📦 HELD OVER · on the ${dayOf(v.at)} paperwork` : `📦 HELD OVER · received ${dayOf(v.at)}`);
function heldHtml(r) {
  return r.heldSince ? `<div class="r-held">${esc(backText(r.heldSince))}</div>` : '';
}
/** Small tag on a stop in the stack list when its sheet was on an earlier day's route. */
function backTag(pro) {
  const v = earlierVisit(state.routed, state.received, pro, state.startedAt, Date.now(), state.pool);
  return v ? `<div class="addr held-tag">📦 Held over · ${esc(v.name ? `${v.name} ${dayOf(v.at)}` : v.seen ? `on ${dayOf(v.at)} paperwork` : `received ${dayOf(v.at)}`)}</div>` : '';
}
// Where this pallet goes, right under the stop number: the stop's address, else the
// manifest row for exactly this pro#, else a nudge to take the manifest photo.
function palletAddr(stop, r) {
  if (stop?.addr) return addrHtml(stop, true);
  const row = (state.pool || []).find((x) => sameRow(x, r.pro) || sameRow(x, r.code));
  if (row) return addrHtml({ pro: r.pro, addr: { name: row.name, street: row.street, city: row.city, from: 'manifest' } }, true);
  return '<div class="r-addr muted">No address yet: take the manifest photo for this run</div>';
}
function renderPallets(st) {
  const el = $('result');
  const r = lastResult;
  if (!r) {
    el.className = 'result idle';
    el.style.background = '';
    el.innerHTML = state.drivers.length
      ? '<div class="r-big">Scan a pallet</div><div class="r-mid">Pull the trigger on the pro# sticker</div>'
      : '<div class="r-big">No stacks yet</div><div class="r-mid">Scan the drivers\' paper stacks first (Stacks tab)</div>';
  } else if (r.ok && driverById(r.driverId)) {
    const d = driverById(r.driverId);
    const [c, cname] = colorOf(d);
    const index = Math.max(0, d.stops.findIndex((s) => norm(s.pro) === norm(r.pro)));
    const info = loadInfo(index, d.stops.length);
    el.className = 'result r-pop';
    el.style.background = c;
    el.innerHTML = `${r.remote ? '<div class="r-remote">📲 SCANNED ON OTHER PHONE</div>' : ''}<div class="r-color">${cname}</div><div class="r-name">${esc(d.name)}</div>
      ${multiRun(d) ? `<div class="r-run">RUN ${d.run || 1}</div>` : ''}
      ${heldHtml(r)}
      <div class="r-big">Stop ${info.stop} of ${info.total}</div>
      <div class="r-mid">${info.where}</div>
      ${palletAddr(d.stops[index], r)}
      <div class="r-small">${esc(r.code)}${r.count > 1 ? ` · pallet #${r.count} for this pro` : ''}</div>
      ${runStrip(d, index, st.scanned)}
      ${d.stops[index]?.photo ? `<img class="r-photo" data-photo="${esc(d.stops[index].pro)}" data-view="${esc(d.stops[index].pro)}" alt="Address photo">` : ''}`;
    el.querySelectorAll('[data-view]').forEach((b) => { b.onclick = () => showPhoto(b.dataset.view); });
    wireStrip(el, d);
    fillPhotos(el);
    wireRetry(el);
  } else {
    el.className = 'result bad r-pop';
    el.style.background = '';
    const a = r.addr;
    el.innerHTML = `${r.remote ? '<div class="r-remote">📲 SCANNED ON OTHER PHONE</div>' : ''}<div class="r-big">✕ NOT ON A RUN</div><div class="r-mid">${esc(r.code)}</div>${heldHtml(r)}${a
      ? `<div class="r-addr"><b>${esc(a.name)}</b><br>${esc(a.street || '')}<br>${esc(a.city || '')}</div><div class="r-small">Address from the manifest${a.at ? ` (${new Date(a.at).toLocaleDateString([], { weekday: 'short', month: 'numeric', day: 'numeric' })})` : ''}${a.pro && norm(a.pro) !== norm(r.code) ? ` · pro ${esc(a.pro)}` : ''}</div>`
      : '<div class="r-guess">⚠ NOT ON ANY MANIFEST</div><div class="r-small">This pro# is on no manifest you scanned. Set it aside and check the paperwork.</div>'}`;
  }
  // restart the pop animation
  void el.offsetWidth;

  $('pallet-summary').textContent = st.total
    ? `${st.have} of ${st.total} stops have a pallet${st.unknown ? ` · ${st.unknown} not in any stack` : ''}` : '';
  const recent = state.pallets.slice(-8).reverse();
  $('recent').innerHTML = recent.map((p) => {
    const d = p.driverId && driverById(p.driverId);
    const i = d ? d.stops.findIndex((s) => norm(s.pro) === norm(p.pro)) : -1;
    const where = d ? `${esc(label(d))}${i >= 0 ? ` · stop ${i + 1}` : ''}` : '<span class="miss">Not in any stack</span>';
    return `<li><span class="dot" style="background:${d ? colorOf(d)[0] : '#d32f2f'}"></span><span class="pro">${esc(p.code)}</span><span>${where}</span></li>`;
  }).join('');
}

function renderCheck(st) {
  const out = [];
  if (!state.drivers.length) {
    $('check').innerHTML = '<div class="empty">Nothing to check yet.</div>';
    return;
  }
  if (st.total && st.have === st.total && !st.unknown) out.push('<div class="all-good">✓ Every stop has a pallet</div>');

  const unknown = state.pallets.filter((p) => !p.driverId);
  if (unknown.length) {
    out.push(`<div class="check-group"><h3 style="background:#8e1414"><span>Pallets not in any stack</span><span>${unknown.length}</span></h3><ul>${
      unknown.map((p) => `<li><span class="pro">${esc(p.code)}</span><span>${timeOf(p.at)} <button class="x" data-del="${p.at}" aria-label="Clear">✕</button></span></li>`).join('')}</ul></div>`);
  }
  const sorted = [...state.drivers].sort((a, b) => a.name.localeCompare(b.name) || (a.run || 1) - (b.run || 1));
  for (const d of sorted) {
    const [c] = colorOf(d);
    const counts = new Map();
    for (const p of state.pallets) if (p.pro) counts.set(norm(p.pro), (counts.get(norm(p.pro)) || 0) + 1);
    const missing = d.stops.filter((s) => !counts.get(norm(s.pro))).length;
    out.push(`<div class="check-group"><h3 style="background:${c}"><span>${esc(label(d))}</span><span>${missing ? `${missing} missing` : '✓ all here'}</span></h3><ul>${
      d.stops.map((s, i) => {
        const n = counts.get(norm(s.pro)) || 0;
        return `<li><span>${i + 1}. <span class="pro">${esc(s.pro)}</span>${s.addr?.name ? ` <span class="muted">${esc(s.addr.name)}</span>` : ''}${s.photo ? ` <button class="snap-sm" data-view="${esc(s.pro)}" aria-label="Show address photo">🖼</button>` : ''}</span>${n ? `<span class="ok">✓ ${n > 1 ? `${n} pallets` : 'pallet'}</span>` : '<span class="miss">no pallet yet</span>'}</li>`;
      }).join('') || '<li>No sheets scanned</li>'}</ul></div>`);
  }
  $('check').innerHTML = out.join('');
  $('check').querySelectorAll('[data-view]').forEach((b) => { b.onclick = () => showPhoto(b.dataset.view); });
  $('check').querySelectorAll('[data-del]').forEach((b) => {
    b.onclick = () => { state.pallets = state.pallets.filter((p) => String(p.at) !== b.dataset.del || p.driverId); save(); render(); };
  });
}

// When a stack changes, an earlier "not in any stack" pallet may now match: re-check them.
function rematch() {
  let changed = false;
  for (const p of state.pallets) {
    const hit = findStop(state.drivers, p.code);
    const id = hit?.driver.id || null;
    const pro = hit ? hit.driver.stops[hit.index].pro : null;
    if (id !== p.driverId || pro !== p.pro) { p.driverId = id; p.pro = pro; changed = true; }
  }
  if (changed) save();
}

// A phone that keeps the page open (a browser tab, or the home-screen app) never
// reloads by itself, so it kept running old code after an update. Check the app's
// version (ETag) every minute and on return to the app; when it changed, reload
// once nothing is open. Everything is saved, so a reload loses nothing.
let appTag = '';
let updateReady = false;
async function checkUpdate() {
  try {
    const res = await fetch('/pallets/app.js', { method: 'HEAD', cache: 'no-store' });
    const tag = res.headers.get('etag') || res.headers.get('last-modified') || '';
    if (!tag) return;
    if (!appTag) appTag = tag;
    else if (tag !== appTag) updateReady = true;
  } catch { /* offline: try later */ }
  if (updateReady) reloadIfIdle();
}
function reloadIfIdle() {
  const busy = [...document.querySelectorAll('.sheet, #viewer, #camera')].some((el) => !el.hidden) || readingManifests > 0 || readingStacks.size > 0 || !!scanningId;
  if (!busy) location.reload();
}
checkUpdate();
setInterval(() => { if (document.visibilityState === 'visible') checkUpdate(); }, 60000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkUpdate(); });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/pallets/sw.js', { scope: '/pallets/' }).catch(() => {});
keepAwake();
render();
syncNow();
