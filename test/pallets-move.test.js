import test from 'node:test';
import assert from 'node:assert/strict';
import { moveStopTo } from '../public/pallets/match.js';

const pros = (d) => d.stops.map((s) => s.pro);
const day = () => [
  { id: 'j', name: 'Jason', stops: ['J1', 'J2', 'J3', 'J4', 'J5', 'J6', 'J7'].map((pro) => ({ pro })) },
  { id: 'm', name: 'Martin', stops: ['M1', 'M2', 'M3', 'M4'].map((pro) => ({ pro })) },
];

test("Jason's stop 6 becomes Martin's stop 3 and both routes renumber", () => {
  const ds = day();
  const r = moveStopTo(ds, 'j', 5, 'm', 2);
  assert.equal(r.stop.pro, 'J6');
  assert.equal(r.index, 2);
  assert.deepEqual(pros(ds[0]), ['J1', 'J2', 'J3', 'J4', 'J5', 'J7']); // J7 is now stop 6
  assert.deepEqual(pros(ds[1]), ['M1', 'M2', 'J6', 'M3', 'M4']); // M3 is now stop 4
});

test('a stop can go first or last on the other route', () => {
  let ds = day();
  moveStopTo(ds, 'j', 0, 'm', 0);
  assert.deepEqual(pros(ds[1]), ['J1', 'M1', 'M2', 'M3', 'M4']);
  ds = day();
  moveStopTo(ds, 'j', 0, 'm', 4);
  assert.deepEqual(pros(ds[1]), ['M1', 'M2', 'M3', 'M4', 'J1']);
  ds = day();
  moveStopTo(ds, 'j', 0, 'm', 99); // past the end = last
  assert.deepEqual(pros(ds[1]), ['M1', 'M2', 'M3', 'M4', 'J1']);
});

test('the stop keeps its address and photo', () => {
  const ds = day();
  ds[0].stops[1] = { pro: 'J2', addr: { name: 'ACME', street: '1 MAIN ST' }, photo: true };
  moveStopTo(ds, 'j', 1, 'm', 1);
  assert.deepEqual(ds[1].stops[1], { pro: 'J2', addr: { name: 'ACME', street: '1 MAIN ST' }, photo: true });
});

test('moving within one route works too', () => {
  const ds = day();
  moveStopTo(ds, 'j', 5, 'j', 1);
  assert.deepEqual(pros(ds[0]), ['J1', 'J6', 'J2', 'J3', 'J4', 'J5', 'J7']);
});

test('a missing stack or stop changes nothing', () => {
  const ds = day();
  assert.equal(moveStopTo(ds, 'j', 9, 'm', 0), null);
  assert.equal(moveStopTo(ds, 'x', 0, 'm', 0), null);
  assert.equal(moveStopTo(ds, 'j', 0, 'x', 0), null);
  assert.deepEqual(ds, day());
});
