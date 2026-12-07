// Merges two copies of the day (two phones sharing one code). Pure, so the
// phone and the server use the same rules and both end up with the same copy.
//
// A doc is { startedAt, drivers, pallets, pool, gone }.
// - A day started more than 12 hours later replaces the older one (a phone that
//   was off since yesterday), but addresses (pool) carry over. Closer than that,
//   both are the same shift: everything merges and the later start time is kept.
// - Drivers (one stack = one run) merge by id; the most recent edit (rev) wins.
// - Pallet scans are added from both phones; pool rows merge by pro#, newest wins.
// - gone remembers deleted stacks and cleared pallets, so they stay deleted.
// - received maps pro# -> when its pallet was first scanned. It carries over between
//   days like the pool, so a pallet held over to tomorrow says when it came in.
// - routed maps pro# -> { at, name }: the first time a sheet with that pro# went on a
//   driver's stack. It carries over like received, so a sheet that comes back on
//   tomorrow's route is flagged "was on Rudy's route Tue 12/1".
import { norm } from './match.js';

const DAY = 86400000;
const SAME_SHIFT = 12 * 3600000;
const POOL_DAYS = 8; // the phone keeps 7 days; a day of slack

/**
 * True when this pro# was already marked as here by itself (held over) during this shift.
 * seen: pro# -> { at, shift: the startedAt it was marked under }. A shift started within
 * 12 hours counts as the same one (two phones can start a few minutes apart).
 */
export function markedThisShift(seen, pro, startedAt, now = Date.now()) {
  const v = seen?.[pro];
  // Marked over 12 hours ago is another shift too, for a phone where New day wasn't tapped.
  return !!v && typeof v === 'object' && v.shift >= (startedAt || 0) - SAME_SHIFT && now - v.at < SAME_SHIFT;
}

export const palletKey = (p) => `${p.at}-${p.code}`;

/** pro# -> first scan time, earliest wins, older than `cutoff` dropped. */
export function mergeReceived(a = {}, b = {}, cutoff = 0) {
  const out = {};
  for (const src of [a, b]) {
    for (const [k, t] of Object.entries(src || {})) {
      if (typeof t !== 'number' || t < cutoff) continue;
      if (!(k in out) || t < out[k]) out[k] = t;
    }
  }
  return Object.fromEntries(Object.keys(out).sort().map((k) => [k, out[k]]));
}

/** pro# -> { at, name } of its first route, earliest wins, older than `cutoff` dropped. */
export function mergeRouted(a = {}, b = {}, cutoff = 0) {
  const out = {};
  for (const src of [a, b]) {
    for (const [k, v] of Object.entries(src || {})) {
      if (!v || typeof v.at !== 'number' || v.at < cutoff) continue;
      const have = out[k];
      if (!have || v.at < have.at || (v.at === have.at && String(v.name) < String(have.name))) out[k] = { at: v.at, name: String(v.name || '') };
    }
  }
  return Object.fromEntries(Object.keys(out).sort().map((k) => [k, out[k]]));
}

/** Adds every stop on today's stacks to `routed` (first time only). Returns true if anything was added. */
export function noteRoutes(routed, drivers, now = Date.now()) {
  let added = false;
  for (const d of drivers || []) {
    for (const s of d.stops || []) {
      const k = norm(s.pro);
      if (!k || k in routed) continue;
      routed[k] = { at: s.at || now, name: d.name || '' };
      added = true;
    }
  }
  return added;
}

/**
 * Was this pro# here on an earlier day? Earlier = before today's New day, or more
 * than 12 hours ago (in case New day wasn't tapped). Returns { at, name } (name is ''
 * when only the pallet was scanned, not its sheet; seen: true when it was only on an
 * earlier day's manifest or stack address) or null.
 */
export function earlierVisit(routed = {}, received = {}, pro, startedAt = 0, now = Date.now(), pool = []) {
  const k = norm(pro);
  if (!k) return null;
  const before = (t) => typeof t === 'number' && (t < startedAt || now - t > SAME_SHIFT);
  const r = routed[k];
  if (r && before(r.at)) return { at: r.at, name: r.name || '' };
  if (before(received[k])) return { at: received[k], name: '' };
  // Older days' manifest pages and stack addresses (kept 7 days in the pool) also count.
  const row = (pool || []).find((x) => before(x.at) && (norm(x.pro) === k || (x.alt && norm(x.alt) === k)));
  if (row) return { at: row.at, name: '', seen: true };
  return null;
}

/** True only when this pro#'s pallet STICKER was scanned on an earlier shift. Being on
 * an earlier route or manifest never counts: that is paperwork, not a pallet (12-7). */
export function receivedEarlier(received = {}, pro, startedAt = 0, now = Date.now()) {
  const t = received[norm(pro)];
  return typeof t === 'number' && (t < startedAt || now - t > SAME_SHIFT);
}

// A row fixed by hand counts as changed when it was fixed (fixedAt), so the fix wins.
const rowTime = (r) => Math.max(r.at || 0, r.fixedAt || 0);
function mergePool(a = [], b = []) {
  const byPro = new Map();
  for (const r of [...a, ...b]) {
    const k = norm(r.pro);
    const have = byPro.get(k);
    if (!have || rowTime(r) > rowTime(have)) byPro.set(k, r);
  }
  return [...byPro.values()].sort((x, y) => (x.at || 0) - (y.at || 0) || norm(x.pro).localeCompare(norm(y.pro)));
}

/**
 * Hand-fixed addresses: printed key (addrKey) -> { name, street, city, at }. The newest
 * fix of a key wins. Kept for good (they are small), so a regular customer the
 * manifest prints wrong is fixed once.
 */
export function mergeFixes(a = {}, b = {}) {
  const out = {};
  for (const src of [a, b]) {
    for (const [k, v] of Object.entries(src || {})) {
      if (!v || typeof v.at !== 'number') continue;
      if (!out[k] || v.at > out[k].at || (v.at === out[k].at && JSON.stringify(v) > JSON.stringify(out[k]))) out[k] = { name: String(v.name || ''), street: String(v.street || ''), city: String(v.city || ''), at: v.at };
    }
  }
  return Object.fromEntries(Object.keys(out).sort().map((k) => [k, out[k]]));
}

function pickNewer(x, y) {
  const rx = x.rev || 0; const ry = y.rev || 0;
  if (rx !== ry) return rx > ry ? x : y;
  return JSON.stringify(x) >= JSON.stringify(y) ? x : y; // same time: pick the same one on both phones
}

/** The parts of the day that are shared. Pallet matches are worked out on each phone. */
export function shareable(s) {
  return {
    startedAt: s.startedAt || 0,
    drivers: s.drivers || [],
    pallets: (s.pallets || []).map((p) => ({ code: p.code, at: p.at })),
    pool: s.pool || [],
    pages: s.pages || [],
    gone: s.gone || {},
    received: s.received || {},
    routed: s.routed || {},
    fixes: s.fixes || {},
  };
}

export function mergeDocs(a, b) {
  a = shareable(a || {}); b = shareable(b || {});
  const startedAt = Math.max(a.startedAt, b.startedAt);
  const cutoff = startedAt - POOL_DAYS * DAY;
  const pool = mergePool(a.pool, b.pool).filter((r) => !r.at || r.at >= cutoff);
  const received = mergeReceived(a.received, b.received, cutoff);
  const routed = mergeRouted(a.routed, b.routed, cutoff);
  const fixes = mergeFixes(a.fixes, b.fixes);
  if (Math.abs(a.startedAt - b.startedAt) > SAME_SHIFT) {
    const newer = b.startedAt > a.startedAt ? b : a;
    return { ...mergeDocs(newer, newer), pool, received, routed, fixes };
  }
  const gone = { ...a.gone };
  for (const [k, v] of Object.entries(b.gone)) gone[k] = Math.max(gone[k] || 0, v);

  const drivers = new Map();
  for (const d of [...a.drivers, ...b.drivers]) drivers.set(d.id, drivers.has(d.id) ? pickNewer(drivers.get(d.id), d) : d);
  const keptDrivers = [...drivers.values()]
    .filter((d) => !(gone[`d:${d.id}`] >= (d.rev || 0)))
    .sort((x, y) => String(x.id).localeCompare(String(y.id)));

  const pallets = new Map();
  for (const p of [...a.pallets, ...b.pallets]) pallets.set(palletKey(p), p);
  const keptPallets = [...pallets.values()]
    .filter((p) => !gone[`p:${palletKey(p)}`])
    .sort((x, y) => x.at - y.at || String(x.code).localeCompare(String(y.code)));

  // Manifest pages scanned today, by id; a re-read of the same page keeps the newest.
  const pages = new Map();
  for (const p of [...a.pages, ...b.pages]) if (!pages.has(p.id) || (p.at || 0) > (pages.get(p.id).at || 0)) pages.set(p.id, p);
  const keptPages = [...pages.values()].sort((x, y) => (x.at || 0) - (y.at || 0) || String(x.id).localeCompare(String(y.id)));

  return { startedAt, drivers: keptDrivers, pallets: keptPallets, pool, pages: keptPages, gone, received, routed, fixes };
}

/** One fixed form, so two copies with the same content compare equal. */
export const canon = (doc) => JSON.stringify(mergeDocs(doc, doc));
