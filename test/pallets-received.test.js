import test from 'node:test';
import assert from 'node:assert/strict';
import { manifestReceived } from '../public/pallets/match.js';

const pages = [
  { status: 'ok', manifest: '477611', page: '1', pros: ['006365941', '006347436', '943113724'] },
  { status: 'ok', manifest: '477611', page: '1', pros: ['006365941', '006347436', '943113724'] }, // scanned twice
  { status: 'ok', manifest: '477611', page: '2', pros: ['980005947'] },
  { status: 'ok', manifest: '480002', page: '1', pros: ['005229142', '00509298350'] },
  { status: 'failed' },
  { status: 'reading' },
];

test('no pallets: 0 of every line, a page scanned twice counts once', () => {
  const r = manifestReceived(pages, [], []);
  assert.deepEqual(r, {
    lines: 6, got: 0,
    missing: ['006365941', '006347436', '943113724', '005229142', '00509298350', '980005947'],
    byManifest: {
      477611: { lines: 4, got: 0, missing: ['006365941', '006347436', '943113724', '980005947'] },
      480002: { lines: 2, got: 0, missing: ['005229142', '00509298350'] },
    },
  });
});

test('sticker scans, hand marks and piece suffixes count; other pallets do not', () => {
  const pallets = [
    { code: '6365941', pro: '006365941' }, // scan matched to a stop
    { code: '005229142✓', pro: '005229142' }, // hand mark
    { code: '00634743601' }, // piece suffix, no stop
    { code: '111111111' }, // not on a manifest
  ];
  const r = manifestReceived(pages, pallets, []);
  assert.equal(r.got, 3);
  assert.deepEqual(r.byManifest['477611'], { lines: 4, got: 2, missing: ['943113724', '980005947'] });
  assert.deepEqual(r.byManifest['480002'], { lines: 2, got: 1, missing: ['00509298350'] });
});

test('an interline sticker counts for its manifest line', () => {
  const pool = [{ pro: '980005947', alt: '123456789' }];
  const r = manifestReceived(pages, [{ code: '123456789' }], pool);
  assert.equal(r.byManifest['477611'].got, 1);
});

test('all received, and pages with no manifest# count overall only', () => {
  const p = [{ status: 'ok', manifest: '', pros: ['555555555'] }, { status: 'ok', manifest: '9', pros: ['666666666'] }];
  const r = manifestReceived(p, [{ code: '555555555' }, { code: '666666666' }], []);
  assert.deepEqual(r, { lines: 2, got: 2, missing: [], byManifest: { 9: { lines: 1, got: 1, missing: [] } } });
});

test('not-received list follows page order even when page 2 was snapped first', () => {
  const p = [
    { status: 'ok', manifest: '5', page: '2', pros: ['333333333'] },
    { status: 'ok', manifest: '5', page: '1', pros: ['111111111', '222222222'] },
  ];
  const r = manifestReceived(p, [{ code: '222222222' }], []);
  assert.deepEqual(r.byManifest['5'].missing, ['111111111', '333333333']);
});
