// Pro number matching for Pallet Router. Pure functions, so they can be tested
// in Node and used in the page.

/** Uppercase letters and digits only, leading zeros and a letter suffix dropped. "006365941" -> "6365941", "00279297590DR" -> "279297590". */
export function norm(code) {
  // A letter suffix after the number (00279297590DR) is not on the manifest: drop it.
  const clean = String(code || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^(\d{6,})[A-Z]{1,3}$/, '$1');
  const stripped = clean.replace(/^0+/, '');
  return stripped || clean;
}

/** Every stop on every stack, as { driver, index }. */
function allStops(drivers) {
  const out = [];
  for (const driver of drivers) {
    driver.stops.forEach((stop, index) => out.push({ driver, index, key: norm(stop.pro) }));
  }
  return out;
}

/**
 * Finds the stack sheet for a scanned code.
 * An exact match wins. Otherwise a sticker may carry extra characters around the
 * pro# (a piece suffix, a carrier prefix), so a code that starts or ends with a
 * pro# of 6+ characters (or the other way round) also matches, if only one stop fits.
 * Returns { driver, index } or null.
 */
export function findStop(drivers, code) {
  const key = norm(code);
  if (key.length < 3) return null;
  const stops = allStops(drivers);
  const exact = stops.find((s) => s.key === key);
  if (exact) return { driver: exact.driver, index: exact.index };
  const loose = stops.filter((s) => {
    const [short, long] = s.key.length <= key.length ? [s.key, key] : [key, s.key];
    return short.length >= 6 && (long.startsWith(short) || long.endsWith(short));
  });
  if (loose.length === 1) return { driver: loose[0].driver, index: loose[0].index };
  return null;
}

/** Exact match only, used when building stacks so two different pros never merge. */
export function findExact(drivers, code) {
  const key = norm(code);
  for (const driver of drivers) {
    const index = driver.stops.findIndex((s) => norm(s.pro) === key);
    if (index !== -1) return { driver, index };
  }
  return null;
}

/**
 * Where a stop goes on the truck. Stop 1 comes off first, so it is loaded last,
 * at the doors; the last stop is loaded first, at the nose.
 */
export function loadInfo(index, total) {
  const stop = index + 1;
  const loadOrder = total - index;
  let where;
  if (total === 1) where = 'Only stop';
  else if (index === 0) where = 'Load LAST · at the doors';
  else if (index === total - 1) where = 'Load FIRST · at the nose';
  else where = `Load ${ordinal(loadOrder)} of ${total}`;
  return { stop, total, loadOrder, where };
}

export function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

/** True when two pro#s differ by at most one character (a misread, an extra or a missing digit). */
export function nearlySame(a, b) {
  a = norm(a); b = norm(b);
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 6) return false;
  let i = 0; let j = 0; let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i += 1; j += 1; continue; }
    edits += 1;
    if (edits > 1) return false;
    if (a.length > b.length) i += 1;
    else if (b.length > a.length) j += 1;
    else { i += 1; j += 1; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/**
 * Pairs sheets read off a stack photo with the stops scanned by barcode.
 * Exact pro# first; otherwise a unique near match. Returns [{ index, sheet }].
 */
export function pairSheets(stops, sheets) {
  const out = [];
  const used = new Set();
  for (const sheet of sheets) {
    let index = stops.findIndex((s, k) => !used.has(k) && norm(s.pro) === norm(sheet.pro));
    if (index === -1) {
      const near = stops.map((s, k) => k).filter((k) => !used.has(k) && nearlySame(stops[k].pro, sheet.pro));
      if (near.length === 1) [index] = near;
    }
    if (index !== -1) { used.add(index); out.push({ index, sheet }); }
  }
  return out;
}

/** The manifest row for a pro#: exact on the pro or the interline pro, else a unique one-digit-off match. */
export function poolMatch(pool, pro) {
  const key = norm(pro);
  const exact = pool.find((r) => norm(r.pro) === key || (r.alt && norm(r.alt) === key));
  if (exact) return exact;
  const near = pool.filter((r) => nearlySame(r.pro, pro));
  return near.length === 1 ? near[0] : null;
}

/** True when the manifest row is for exactly this pro# (or its interline pro), not a near miss. */
export function sameRow(row, pro) {
  const key = norm(pro);
  return !!row && (norm(row.pro) === key || (!!row.alt && norm(row.alt) === key));
}

/**
 * The manifest row for a pallet that matched no stop: exact (pro or interline pro),
 * or a sticker that holds the pro# inside extra characters. Never a one-digit-off
 * row: a near miss is a different pro# that is not on the manifest, so it gets no
 * borrowed address. Returns the row or null.
 */
export function offRunAddress(pool, code) {
  const key = norm(code);
  const exact = (pool || []).find((r) => sameRow(r, key));
  if (exact) return exact;
  const loose = (pool || []).filter((r) => [r.pro, r.alt].some((v) => v && norm(v).length >= 6 && (key.startsWith(norm(v)) || key.endsWith(norm(v)))));
  return loose.length === 1 ? loose[0] : null;
}

/**
 * Address lookup by pro# for the Stops tab: every manifest row and every stop that
 * has an address. Best first: exact (or the interline pro), then one digit off,
 * then a pro# that contains what was typed (3+ digits). At most `limit` results.
 * Each result: { pro, alt, name, street, city, at, driver, index, rank }.
 */
export function lookupAddress(drivers, pool, query, limit = 10) {
  const q = norm(query);
  if (q.length < 3) return [];
  const out = [];
  for (const r of addressBook(drivers, pool)) {
    let rank = -1;
    if (norm(r.pro) === q || (r.alt && norm(r.alt) === q)) rank = 0;
    else if (nearlySame(r.pro, q)) rank = 1;
    else if (norm(r.pro).includes(q) || (r.alt && norm(r.alt).includes(q))) rank = 2;
    if (rank >= 0) out.push({ ...r, rank });
  }
  return out.sort((a, b) => a.rank - b.rank || (b.at || 0) - (a.at || 0)).slice(0, limit);
}

/** Every pro# with an address or on a route, newest first: manifest rows merged with route stops. */
export function addressBook(drivers, pool) {
  const byPro = new Map();
  for (const r of pool || []) byPro.set(norm(r.pro), { pro: r.pro, alt: r.alt || '', name: r.name, street: r.street, city: r.city, at: r.at });
  for (const driver of drivers || []) {
    driver.stops.forEach((s, index) => {
      const k = norm(s.pro);
      const have = byPro.get(k);
      const a = s.addr?.name ? s.addr : null;
      const closeUp = a && a.from !== 'stack' && a.from !== 'manifest';
      if (have) Object.assign(have, { driver, index }, closeUp || !have.name ? { name: a?.name || have.name, street: a?.street || have.street, city: a?.city || have.city } : {});
      else byPro.set(k, { pro: s.pro, alt: '', name: a?.name || '', street: a?.street || '', city: a?.city || '', at: s.at, driver, index });
    });
  }
  return [...byPro.values()].sort((a, b) => (b.at || 0) - (a.at || 0) || norm(a.pro).localeCompare(norm(b.pro)));
}

const words = (s) => String(s || '').toUpperCase().replace(/[^0-9A-Z]+/g, ' ').trim();

/** Key for an address as the manifest printed it: name + street, case and punctuation ignored. '' when both are blank. */
export function addrKey(a) {
  const n = words(a?.name); const st = words(a?.street);
  return n || st ? `${n}|${st}` : '';
}

/**
 * The same store printed a little differently another week ("3200 LAS VEGAS BLVD S"
 * vs "3200 S LAS VEGAS BLVD"): same name and same street number. Only when exactly
 * one saved fix fits, so two stores on one street never mix.
 */
function looseFix(k, fixes) {
  const [name, street] = k.split('|');
  const num = (street.match(/\d+/) || [''])[0];
  if (!name || !num) return '';
  const fits = Object.keys(fixes).filter((x) => { const [n, st] = x.split('|'); return n === name && (st.match(/\d+/) || [''])[0] === num; });
  return fits.length === 1 ? fits[0] : '';
}

/**
 * Applies a saved hand fix to a manifest row: when the row's printed name + street
 * was fixed before, the fixed address is used. The row keeps `orig` (the printed key)
 * so fixing it again replaces the same fix.
 */
export function fixRow(row, fixes = {}) {
  let k = row?.orig || addrKey(row);
  if (k && !fixes[k]) k = looseFix(k, fixes) || k;
  const f = k && fixes[k];
  if (!f) return row;
  return { ...row, name: f.name, street: f.street, city: f.city, orig: k };
}

/**
 * Stops tab search: a pro# (digits only) or words from the name, street or city
 * ("mgm", "eastern 6625"). Every word must appear in the name, street or city;
 * a pallet with no pro# sticker can still be found by what is written on it.
 * Pro# hits keep their ranks 0-2 from lookupAddress. Word hits rank 3 when the
 * name starts with the first word, 4 when a word starts a word, else 5; a stop
 * on a route comes before one that is not. At most `limit` results.
 */
export function searchStops(drivers, pool, query, limit = 50) {
  const q = words(query);
  if (!q) return [];
  const byPro = /^\d+$/.test(q) ? lookupAddress(drivers, pool, q, limit) : [];
  const seen = new Set(byPro.map((r) => norm(r.pro)));
  const terms = q.split(' ');
  if (terms.join('').length < 2) return byPro;
  const hits = [];
  for (const r of addressBook(drivers, pool)) {
    if (seen.has(norm(r.pro))) continue;
    const name = words(r.name);
    const hay = ` ${name} ${words(r.street)} ${words(r.city)} `;
    if (!terms.every((t) => hay.includes(t))) continue;
    const rank = name.startsWith(terms[0]) ? 3 : terms.some((t) => hay.includes(` ${t}`)) ? 4 : 5;
    hits.push({ ...r, rank });
  }
  hits.sort((a, b) => a.rank - b.rank || (b.driver ? 1 : 0) - (a.driver ? 1 : 0) || (b.at || 0) - (a.at || 0));
  return [...byPro, ...hits].slice(0, limit);
}

/**
 * Moves stop `fromIndex` (0-based) of stack `fromId` onto stack `toId` so it becomes
 * stop `toIndex + 1` there. Both stacks renumber themselves (stop numbers are list
 * positions). Works within one stack too. Returns { stop, from, to, index } or null.
 */
export function moveStopTo(drivers, fromId, fromIndex, toId, toIndex) {
  const from = drivers.find((d) => d.id === fromId);
  const to = drivers.find((d) => d.id === toId);
  if (!from || !to || !from.stops[fromIndex]) return null;
  const [stop] = from.stops.splice(fromIndex, 1);
  const index = Math.max(0, Math.min(Number(toIndex) || 0, to.stops.length));
  to.stops.splice(index, 0, stop);
  return { stop, from, to, index };
}

/**
 * "X of Y lines received" for the manifest section. A line is a pro# read off a
 * manifest page (a page scanned twice counts once). It is received when a pallet
 * for it is on today's list: a sticker scan or a hand mark ("✓" code), matched
 * exactly, by its interline pro (from the pool row), or with a piece suffix/prefix
 * around a 6+ character pro#, like findStop. Pages without a manifest# count
 * toward the overall total only. Each manifest also lists its lines not received yet
 * (`missing`, pro#s as printed, in page order) so the app can show which stops are
 * still out. Returns { lines, got, missing, byManifest: { [num]: { lines, got, missing } } }.
 */
export function manifestReceived(pages = [], pallets = [], pool = []) {
  const scans = [...new Set(pallets.map((p) => norm(p.pro || p.code)).filter((k) => k.length >= 3))];
  const scanSet = new Set(scans);
  const hit = (key) => scanSet.has(key) || (key.length >= 6 && scans.some((s) => s.length > key.length && (s.startsWith(key) || s.endsWith(key))));
  const seen = new Map(); // line key -> { num: manifest#, pro: as printed, order }
  const sorted = pages.map((p, i) => ({ p, i })).sort((a, b) => (Number(a.p.page) || 999) - (Number(b.p.page) || 999) || a.i - b.i);
  for (const { p } of sorted) {
    if (p.status !== 'ok' || !Array.isArray(p.pros)) continue;
    for (const pro of p.pros) {
      const k = norm(pro);
      if (k.length < 3) continue;
      const had = seen.get(k);
      if (!had) seen.set(k, { num: p.manifest || '', pro: String(pro) });
      else if (!had.num && p.manifest) had.num = p.manifest;
    }
  }
  const out = { lines: 0, got: 0, missing: [], byManifest: {} };
  for (const [k, { num, pro }] of seen) {
    const row = pool.find((r) => norm(r.pro) === k);
    const got = hit(k) || (!!row?.alt && hit(norm(row.alt)));
    out.lines += 1; if (got) out.got += 1; else out.missing.push(pro);
    if (num) {
      const m = out.byManifest[num] || (out.byManifest[num] = { lines: 0, got: 0, missing: [] });
      m.lines += 1; if (got) m.got += 1; else m.missing.push(pro);
    }
  }
  return out;
}
