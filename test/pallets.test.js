import test from 'node:test';
import assert from 'node:assert/strict';
import { norm, findStop, findExact, loadInfo } from '../public/pallets/match.js';

const drivers = [
  { id: 'a', name: 'Leo', stops: [{ pro: '006365941' }, { pro: '006347436' }, { pro: '943113724' }] },
  { id: 'b', name: 'Maria', stops: [{ pro: '00509298350' }, { pro: '005229142' }] },
];

test('norm drops leading zeros, spaces and dashes', () => {
  assert.equal(norm('006365941'), '6365941');
  assert.equal(norm(' 006-365 941 '), '6365941');
  assert.equal(norm('*006365941*'), '6365941');
  assert.equal(norm('0000'), '0000');
});

test('a sticker matches its sheet with or without leading zeros', () => {
  assert.deepEqual(findStop(drivers, '6365941'), { driver: drivers[0], index: 0 });
  assert.deepEqual(findStop(drivers, '005229142'), { driver: drivers[1], index: 1 });
});

test('a sticker with a piece suffix still matches', () => {
  assert.equal(findStop(drivers, '00634743601').index, 1);
  assert.equal(findStop(drivers, '006347436-2').driver.name, 'Leo');
});

test('an unknown pallet finds nothing', () => {
  assert.equal(findStop(drivers, '999999999'), null);
  assert.equal(findStop(drivers, '12'), null);
});

test('stack building only merges exact pros', () => {
  assert.equal(findExact(drivers, '00634743601'), null);
  assert.equal(findExact(drivers, '6347436').index, 1);
});

test('stop 1 loads last, the last stop loads first', () => {
  assert.equal(loadInfo(0, 8).where, 'Load LAST · at the doors');
  assert.equal(loadInfo(7, 8).where, 'Load FIRST · at the nose');
  assert.equal(loadInfo(2, 8).where, 'Load 6th of 8');
  assert.equal(loadInfo(0, 1).where, 'Only stop');
});

test('stack photo sheets pair with scanned stops, allowing one misread digit', async () => {
  const { pairSheets, nearlySame } = await import('../public/pallets/match.js');
  assert.ok(nearlySame('006341874', '006541874'));
  assert.ok(nearlySame('006371046', '0063701046'));
  assert.ok(!nearlySame('006341874', '006541883'));
  const stops = [{ pro: '006341874' }, { pro: '006341883' }, { pro: '006371046' }];
  const pairs = pairSheets(stops, [
    { pro: '006541874', name: 'GALLEHERDUFFY' }, // one digit off, unique
    { pro: '0063701046', name: 'ONE MONROE' }, // extra digit
    { pro: '999999999', name: 'nobody' },
  ]);
  assert.deepEqual(pairs.map((p) => [p.index, p.sheet.name]), [[0, 'GALLEHERDUFFY'], [2, 'ONE MONROE']]);
});

test('manifest pool matches a stop by pro, interline pro, or one digit off', async () => {
  const { poolMatch } = await import('../public/pallets/match.js');
  const pool = [{ pro: '5252550', alt: '', name: 'VIP TRANSPORT' }, { pro: '980005646', alt: '00277715130', name: 'ACUDOR' }];
  assert.equal(poolMatch(pool, '005252550').name, 'VIP TRANSPORT');
  assert.equal(poolMatch(pool, '00277715130').name, 'ACUDOR');
  assert.equal(poolMatch(pool, '005252551').name, 'VIP TRANSPORT');
  assert.equal(poolMatch(pool, '111111111'), null);
});

test('Stops lookup finds manifest addresses, route stops and partial pro#s', async () => {
  const { lookupAddress } = await import('../public/pallets/match.js');
  const pool = [
    { pro: '980005646', alt: '00277715130', name: 'ACUDOR', street: '4216 N PECOS RD', city: 'LAS VEGAS', at: 2 },
    { pro: '006365941', name: 'HASA', street: '1 A ST', city: 'HENDERSON', at: 1 },
  ];
  const drv = [{ id: 'r', name: 'Rudy', stops: [{ pro: '6365941' }, { pro: '7777777', addr: { name: 'TOTAL', street: '5 B', city: 'LV' } }] }];
  assert.equal(lookupAddress(drv, pool, '6365941')[0].name, 'HASA');
  assert.equal(lookupAddress(drv, pool, '6365941')[0].driver.name, 'Rudy');
  assert.equal(lookupAddress(drv, pool, '277715130')[0].name, 'ACUDOR');
  assert.equal(lookupAddress(drv, pool, '980005647')[0].name, 'ACUDOR'); // one digit off
  assert.equal(lookupAddress(drv, pool, '7777777')[0].name, 'TOTAL');
  assert.equal(lookupAddress(drv, pool, '5646')[0].name, 'ACUDOR'); // part of the number
  assert.equal(lookupAddress(drv, pool, '12').length, 0);
});

test('Stops search finds a stop by name, street or city and says whose route it is on', async () => {
  const { searchStops } = await import('../public/pallets/match.js');
  const pool = [
    { pro: '980005646', name: 'ACUDOR', street: '4216 N PECOS RD', city: 'LAS VEGAS', at: 2 },
    { pro: '006365941', name: 'MGM GRAND DOCK', street: '3799 S LAS VEGAS BLVD', city: 'LAS VEGAS', at: 1 },
    { pro: '006365950', name: 'HOME DEPOT 3604', street: '6625 S EASTERN AVE', city: 'LAS VEGAS', at: 3 },
    { pro: '006365951', name: 'GRAND CANYON PKWY STORAGE', street: '1 GRAND CANYON PKWY', city: 'LAS VEGAS', at: 4 },
  ];
  const drv = [{ id: 'r', name: 'Rudy', stops: [{ pro: '6365941' }] }];
  const mgm = searchStops(drv, pool, 'mgm');
  assert.equal(mgm.length, 1);
  assert.equal(mgm[0].driver.name, 'Rudy');
  assert.equal(mgm[0].index, 0);
  assert.equal(searchStops(drv, pool, 'eastern 6625')[0].name, 'HOME DEPOT 3604'); // words in any order
  assert.equal(searchStops(drv, pool, 'pecos')[0].driver, undefined); // not on a route
  const grand = searchStops(drv, pool, 'grand');
  assert.deepEqual(grand.map((r) => r.name), ['GRAND CANYON PKWY STORAGE', 'MGM GRAND DOCK']); // name starts with it first
  assert.equal(searchStops(drv, pool, '6365941')[0].rank, 0); // a pro# still works
  assert.equal(searchStops(drv, pool, '3799')[0].name, 'MGM GRAND DOCK'); // street number
  assert.equal(searchStops(drv, pool, 'x').length, 0);
  assert.equal(searchStops(drv, pool, 'zzz').length, 0);
});

test('the address book lists every stop once, newest first', async () => {
  const { addressBook } = await import('../public/pallets/match.js');
  const pool = [{ pro: '111111', name: 'A', at: 1 }, { pro: '222222', name: 'B', at: 3 }];
  const drv = [{ id: 'r', name: 'Rudy', stops: [{ pro: '0111111', at: 5 }, { pro: '333333', at: 2 }] }];
  const book = addressBook(drv, pool);
  assert.deepEqual(book.map((r) => norm(r.pro)), ['222222', '333333', '111111']);
  assert.equal(book.find((r) => r.name === 'A').driver.name, 'Rudy');
});

test('a DR suffix on a pro# still matches the manifest', async () => {
  const { poolMatch } = await import('../public/pallets/match.js');
  assert.equal(norm('00279297590DR'), '279297590');
  const pool = [{ pro: '980011111', alt: '00279297590', name: 'X' }, { pro: '279297590', name: 'Y' }];
  assert.equal(poolMatch([pool[0]], '00279297590DR').name, 'X');
  assert.equal(poolMatch([pool[1]], '00279297590DR').name, 'Y');
  assert.equal(norm('SHEET1'), 'SHEET1');
  assert.equal(norm('ABC'), 'ABC');
});

test('an off-run pallet one digit off the manifest gets no borrowed address', async () => {
  const { offRunAddress } = await import('../public/pallets/match.js');
  const pool = [{ pro: '6362816', name: 'FAMOUS NAMES', street: '3330 WEST HACIENDA', city: 'LAS VEGAS' }];
  assert.equal(offRunAddress(pool, '006362886'), null); // real case 11-30: not on any manifest
  assert.equal(offRunAddress(pool, '006362816').name, 'FAMOUS NAMES');
  assert.equal(offRunAddress(pool, '00636281600').name, 'FAMOUS NAMES'); // pro inside extra characters
  assert.equal(offRunAddress(pool, '111111111'), null);
});

test('a hand mark (pro# + ✓) matches its stop like a scan', async () => {
  const { findStop } = await import('../public/pallets/match.js');
  assert.equal(norm('6360001✓'), '6360001');
  const drv = [{ id: 'l', name: 'Leo', stops: [{ pro: '006360000' }, { pro: '006360001' }] }];
  assert.equal(findStop(drv, '6360001✓').index, 1);
});

test('a sheet on yesterday\'s route is NOT held over unless its sticker was scanned (12-7)', async () => {
  const { noteRoutes, mergeRouted, earlierVisit, mergeDocs } = await import('../public/pallets/merge.js');
  const H = 3600000;
  const day1 = Date.UTC(2026, 11, 1, 12); // Tue 4 AM PT
  // Day 1: Rudy's stack has Pama LN (006372502) at stop 3.
  const routed = {};
  noteRoutes(routed, [{ name: 'Rudy', stops: [{ pro: '006370001', at: day1 }, { pro: '006370002', at: day1 + 1 }, { pro: '006372502', at: day1 + 2 }] }]);
  // Same shift: not flagged.
  assert.equal(earlierVisit(routed, {}, '6372502', day1 - H, day1 + H), null);
  // New day (state carried like the New day button does), day 2 shift.
  const day2 = day1 + 24 * H;
  const kept = mergeRouted(routed, {}, day2 - 7 * 24 * H);
  assert.equal(earlierVisit(kept, {}, '006372502', day2, day2 + 60000), null); // route only: not held over
  assert.deepEqual(earlierVisit(kept, { 6372502: day1 + 9 }, '006372502', day2, day2 + 60000), { at: day1 + 9, name: '' });
  // Today's scan doesn't overwrite yesterday's.
  noteRoutes(kept, [{ name: 'Rudy', stops: [{ pro: '006372502', at: day2 + 5 }] }]);
  assert.equal(kept['6372502'].at, day1 + 2);
  // New day not tapped: still flagged because it was more than 12 hours ago.
  assert.ok(earlierVisit(routed, { 6372502: day1 + 9 }, '6372502', day1 - H, day2 + H));
  // A fresh pro is not flagged; a pallet only received yesterday says received.
  assert.equal(earlierVisit(kept, {}, '6379999', day2, day2 + 1), null);
  assert.deepEqual(earlierVisit({}, { 6379999: day1 }, '006379999', day2, day2 + 1), { at: day1, name: '' });
  // Two phones: the other phone's new day keeps routes; older than 8 days drop off.
  const a = { startedAt: day1, drivers: [], pallets: [], routed: { 6372502: { at: day1, name: 'Rudy' }, 1111111: { at: day1 - 20 * 24 * H, name: 'Leo' } } };
  const b = { startedAt: day2, drivers: [], pallets: [], routed: {} };
  const m = mergeDocs(a, b);
  assert.deepEqual(m.routed, { 6372502: { at: day1, name: 'Rudy' } });
});

test('Las Vegas-area addresses are local in any spelling the readers give; St George is not', async () => {
  const { isLocal } = await import('../src/pallet-read.js');
  const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../public/pallets/app.js', import.meta.url), 'utf8'));
  const appRx = new RegExp(src.match(/const isLocalAddr = .*?\/(.*)\/\.test/)[1]);
  const appLocal = (a) => appRx.test(`${a.street || ''} ${a.city || ''}`.toUpperCase());
  const local = ['NORTH LAS VEGAS, NV 89030', 'N LAS VEGAS', 'NORTH LAS VEGA', 'NLV', 'N.L.V.', 'LASVEGAS', 'LAS VEGA5 NV', 'LAS VEGAS, NV 89101', 'HENDERSN', 'LV 89101', 'Las Vegas'];
  for (const city of local) {
    assert.ok(isLocal({ city }), city);
    assert.ok(appLocal({ city }), `app: ${city}`);
  }
  for (const city of ['SAINT GEORGE, UT 84790-8144', 'ST GEORGE UT', 'PHOENIX, AZ 85043', 'VERNON, CA 90058']) {
    assert.equal(isLocal({ city }), false, city);
    assert.equal(appLocal({ city }), false, `app: ${city}`);
  }
});

test('a pro# only on an earlier day\'s manifest (pool) is NOT held over (12-7)', async () => {
  const { earlierVisit } = await import('../public/pallets/merge.js');
  const day2 = Date.UTC(2026, 11, 2, 12); const day1 = day2 - 86400000;
  const pool = [{ pro: '6372502', name: 'PAMA LN', at: day1 }, { pro: '6370009', name: 'TODAY', at: day2 + 5 }];
  assert.equal(earlierVisit({}, {}, '006372502', day2, day2 + 60000, pool), null);
  assert.equal(earlierVisit({}, {}, '6370009', day2, day2 + 60000, pool), null);
  assert.equal(earlierVisit({ 6372502: { at: day1, name: 'Rudy' } }, {}, '6372502', day2, day2 + 1, pool), null);
});

test('an address fixed by hand is used again when the manifest prints it the same way', async () => {
  const { fixRow, addrKey } = await import('../public/pallets/match.js');
  const printed = { pro: '6365999', name: 'SPENCER GIFTS', street: '3200 LAS VEGAS BLVD S', city: 'LAS VEGAS' };
  const k = addrKey(printed);
  assert.equal(k, addrKey({ name: 'Spencer Gifts.', street: '3200 las vegas blvd s' })); // case and dots ignored
  const fixes = { [k]: { name: 'SPENCER GIFTS #1043', street: '3200 LAS VEGAS BLVD S STE 1', city: 'LAS VEGAS', at: 5 } };
  const row = fixRow(printed, fixes);
  assert.equal(row.name, 'SPENCER GIFTS #1043');
  assert.equal(row.orig, k);
  assert.equal(row.pro, '6365999');
  assert.equal(fixRow({ ...printed, name: 'OTHER' }, fixes).name, 'OTHER'); // only the same printed address
  // Next week: new pro#, street printed a bit differently, same store number on the street.
  assert.equal(fixRow({ pro: '6400001', name: 'SPENCER GIFTS', street: '3200 S LAS VEGAS BLVD', city: 'LV' }, fixes).name, 'SPENCER GIFTS #1043');
  assert.equal(fixRow({ pro: '6400002', name: 'SPENCER GIFTS', street: '4300 MEADOWS LN', city: 'LV' }, fixes).name, 'SPENCER GIFTS'); // another store
  assert.equal(addrKey({}), '');
});

test('hand fixes sync between phones and survive a new day', async () => {
  const { mergeDocs, mergeFixes } = await import('../public/pallets/merge.js');
  const f = mergeFixes({ k: { name: 'A', street: '', city: '', at: 1 } }, { k: { name: 'B', street: '', city: '', at: 2 }, j: { name: 'C', at: 3 } });
  assert.equal(f.k.name, 'B'); // newest fix wins
  assert.equal(f.j.name, 'C');
  const day = Date.UTC(2026, 11, 2);
  const yesterday = { startedAt: day - 86400000, drivers: [], pallets: [], pool: [], fixes: { k: { name: 'FIXED', street: '', city: '', at: day - 86400000 } } };
  const today = { startedAt: day, drivers: [], pallets: [], pool: [], fixes: {} };
  assert.equal(mergeDocs(yesterday, today).fixes.k.name, 'FIXED');
  // A pool row fixed by hand beats the other phone's unfixed copy of the same pro#.
  const a = { ...today, pool: [{ pro: '111111', name: 'RAW', at: day }] };
  const b = { ...today, pool: [{ pro: '111111', name: 'FIXED', at: day, fixedAt: day + 60000 }] };
  assert.equal(mergeDocs(a, b).pool[0].name, 'FIXED');
  assert.equal(mergeDocs(b, a).pool[0].name, 'FIXED');
});

test('a held-over sheet is marked again on a new shift, but an undo sticks within the shift', async () => {
  const { markedThisShift } = await import('../public/pallets/merge.js');
  const h = 3600000;
  const yesterday = Date.UTC(2026, 11, 2, 9);
  const today = yesterday + 24 * h;
  // 12-3: marked the afternoon of 12-2 (sheet still on yesterday's stack), then held over to 12-3.
  const seen = { 931038133: { at: yesterday + 13 * h, shift: yesterday } };
  assert.equal(markedThisShift(seen, '931038133', today, today + h), false);
  assert.equal(markedThisShift(seen, '931038133', yesterday, yesterday + 14 * h), true);
  // New day not tapped: a mark from 12+ hours ago doesn't block today's.
  assert.equal(markedThisShift(seen, '931038133', yesterday, today + h), false);
  // The other phone started the day 20 minutes later: same shift.
  assert.equal(markedThisShift({ 1: { at: today, shift: today } }, '1', today + 20 * 60000, today + h), true);
  // Entries from before this change (a plain time) don't block a mark.
  assert.equal(markedThisShift({ 1: yesterday }, '1', today, today + h), false);
});

test('only an earlier STICKER scan counts as here, never a route or manifest (12-7)', async () => {
  const { receivedEarlier } = await import('../public/pallets/merge.js');
  const h = 3600000; const today = Date.UTC(2026, 11, 7, 9); const yesterday = today - 24 * h;
  assert.equal(receivedEarlier({ 6365941: yesterday }, '006365941', today, today + h), true);
  assert.equal(receivedEarlier({}, '006365941', today, today + h), false); // only on a route: not here
  assert.equal(receivedEarlier({ 6365941: today + 10 }, '6365941', today, today + h), false); // scanned this shift
});
