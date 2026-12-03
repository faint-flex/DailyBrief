import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
import { parseAddress, answerText, MODELS } from '../src/pallet-read.js';

const IMG = 'data:image/jpeg;base64,/9j/AAAA';
const post = (body, headers = {}) => new Request('https://x.test/pallets/read', {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
});

test('parseAddress pulls the JSON out of a chatty answer', () => {
  const r = parseAddress('Sure! ```json\n{"name":"A-1 VAC & SEWING","street":"4069 W Charleston Blvd","city":"Las Vegas, NV 89102","pro":"006-365-941"}\n```');
  assert.deepEqual(r, { name: 'A-1 VAC & SEWING', street: '4069 W Charleston Blvd', city: 'Las Vegas, NV 89102', pro: '006365941', handwritten: '' });
  assert.equal(parseAddress('no idea'), null);
  assert.equal(parseAddress('{"name":"","street":""}'), null);
});

test('answerText handles the shapes models return', () => {
  assert.equal(answerText({ response: 'hi' }), 'hi');
  assert.equal(answerText({ response: { name: 'X' } }), '{"name":"X"}');
  assert.equal(answerText({ choices: [{ message: { content: 'yo' } }] }), 'yo');
});

test('/pallets/read falls back to the next model and returns the address', async () => {
  const calls = [];
  const env = { AI: { run: async (model, input) => {
    calls.push(model);
    assert.equal(input.messages[0].content[1].image_url.url, IMG);
    if (model === MODELS[0]) throw new Error('model unavailable');
    return { response: '{"name":"TJ MAXX 898","street":"4100 E Lone Mountain Rd","city":"N Las Vegas, NV 89081","pro":"005118262"}' };
  } } };
  const res = await worker.fetch(post({ image: IMG }), env);
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.name, 'TJ MAXX 898');
  assert.equal(out.model, MODELS[1]);
  assert.deepEqual(calls, MODELS.slice(0, 2));
});

test('/pallets/read refuses other sites and bad input', async () => {
  const env = { AI: { run: async () => ({}) } };
  assert.equal((await worker.fetch(post({ image: IMG }, { Origin: 'https://evil.test' }), env)).status, 403);
  assert.equal((await worker.fetch(post({ image: 'http://x/y.png' }), env)).status, 400);
  assert.equal((await worker.fetch(post({ image: IMG }), {})).status, 501);
});

test('stack mode returns every sheet with a pro#', async () => {
  const { parseStack } = await import('../src/pallet-read.js');
  const env = { AI: { run: async (model, input) => {
    assert.match(input.messages[0].content[0].text, /fanned out/);
    return { response: '{"sheets":[{"pro":"006365941","name":"A-1 VAC","street":"4069 W Charleston","city":"Las Vegas"},{"pro":"??","name":"x"}]}' };
  } } };
  const res = await worker.fetch(post({ image: IMG, mode: 'stack' }), env);
  const out = await res.json();
  assert.equal(out.sheets.length, 1);
  assert.equal(out.sheets[0].pro, '006365941');
  assert.equal(parseStack('nothing'), null);
});

test('the Las Vegas box wins when the model swaps consignee and shipper', async () => {
  const { parseStack, parseAddress } = await import('../src/pallet-read.js');
  const sheets = parseStack(JSON.stringify({ sheets: [
    { pro: '900602915', left: { name: 'ECOLAB SAN BERNARDINO DC', street: '531 E CENTRAL AVE', city: 'SAN BERNARDINO, CA 92408' },
      right: { name: 'BRADY LINEN SERVICES', street: '2501 LOSEE RD', city: 'NORTH LAS VEGAS, NV 89030' } },
    { pro: '006365941', left: { name: 'A-1 VAC & SEWING', street: '4069 W CHARLESTON BLVD', city: 'LAS VEGAS, NV 89102' },
      right: { name: 'CHINA FEIYUE USA', street: '5556 EDISON AVE', city: 'CHINO, CA 91710' } },
  ] }));
  assert.deepEqual(sheets.map((x) => x.name), ['BRADY LINEN SERVICES', 'A-1 VAC & SEWING']);
  const one = parseAddress('{"consignee":{"name":"SML MEDICAL","street":"1 Main","city":"Ontario, CA 91761"},"shipper":{"name":"Desert Clinic","street":"9 Rd","city":"Henderson, NV 89011"},"pro":"6"}');
  assert.equal(one.name, 'Desert Clinic');
});

test('manifest mode returns every row with its consignee', async () => {
  const env = { AI: { run: async (model, input) => {
    assert.match(input.messages[0].content[0].text, /LINE MANIFEST/);
    return { response: '{"rows":[{"pro":"5252550","alt":"","name":"VIP TRANSPORT","street":"6425 S JONES BLVD #1","city":"LAS VEGAS"},{"pro":"980005646","alt":"00277715130","name":"ACUDOR","street":"4216 NORTH PECOS RD","city":"LAS VEGAS"},{"pro":"x","name":"junk"}]}' };
  } } };
  const out = await (await worker.fetch(post({ image: IMG, mode: 'manifest' }), env)).json();
  assert.deepEqual(out.rows.map((r) => [r.pro, r.alt, r.name]), [['5252550', '', 'VIP TRANSPORT'], ['980005646', '00277715130', 'ACUDOR']]);
});

test('manifest header: number, page, origin and last page', async () => {
  const { parseManifestHeader } = await import('../src/pallet-read.js');
  const h = parseManifestHeader('```json\n{"manifest": "00475682", "page": "1", "origin": "PHOENIX", "total": true, "rows": [{"pro":"1"},{"pro":"2"}]}\n```');
  assert.deepEqual(h, { manifest: '475682', page: '1', origin: 'PHOENIX', last: true, listed: 2 });
  assert.deepEqual(parseManifestHeader('{"rows": []}'), { manifest: '', page: '', origin: '', last: false, listed: 0, rowPieces: 0 });
});

test('a manifest row for another terminal (DEST RNO) is kept; a carrier read as consignee is not', async () => {
  const { parseManifest } = await import('../src/pallet-read.js');
  const rows = parseManifest(JSON.stringify({ rows: [
    { pro: '5243448', dest: 'RNO', name: 'STARBUCKS COFFEE', street: '2525 STARBUCKS WAY', city: 'MINDEN' },
    { pro: '5252771', dest: 'LAS', name: "SMITH'S", street: '9710 W SKYE CANYON P', city: 'LAS VEGAS' },
    { pro: '980005646', dest: 'LAS', name: 'SOUTHWESTERN MOTOR T', street: '501 COMMERCE PARKWAY', city: 'KATY' },
  ] }));
  assert.deepEqual(rows.map((r) => r.name), ['STARBUCKS COFFEE', "SMITH'S"]);
  assert.equal(rows[0].dest, 'RNO');
});

test('an interline row with pro and line pro swapped is put right', async () => {
  const { parseManifest } = await import('../src/pallet-read.js');
  const rows = parseManifest(JSON.stringify({ rows: [{ pro: '00277715130', alt: '980005646', name: 'ACUDOR', street: '4216 NORTH PECOS RD', city: 'LAS VEGAS' }] }));
  assert.equal(rows[0].pro, '980005646');
  assert.equal(rows[0].alt, '00277715130');
});

test('a manifest row keeps its shipper', async () => {
  const { parseManifest } = await import('../src/pallet-read.js');
  const rows = parseManifest(JSON.stringify({ rows: [
    { pro: '5252550', name: 'VIP TRANSPORT', street: '6425 S JONES BLVD #1', city: 'LAS VEGAS', shipper: 'ACME SUPPLY, PHOENIX AZ' },
    { pro: '5252551', name: 'HASA', street: '1 A ST', city: 'HENDERSON NV', shipper: { name: 'POOL CO', city: 'TEMPE AZ' } },
    { pro: '5252552', name: 'TOTAL', street: '5 B ST', city: 'LAS VEGAS' },
  ] }));
  assert.deepEqual(rows.map((r) => r.shipper), ['ACME SUPPLY, PHOENIX AZ', 'POOL CO, TEMPE AZ', undefined]);
});

test('a TOTAL-only last page (no rows, faint bleed-through) is a good read, not a failure', async () => {
  const env = { AI: { run: async (model, input) => {
    assert.match(input.messages[0].content[0].text, /bleed-through|showing through/);
    // Real case: manifest 477302 page 5, INLAND EMPIRE, TOTAL 272 pieces, 44021 lb, no pro rows.
    return { response: '```json\n{"manifest": "477302", "page": "5", "origin": "INLAND EMPIRE", "total": true, "pieces": "272", "weight": "44,021", "rows": []}\n```' };
  } } };
  const res = await worker.fetch(post({ image: IMG, mode: 'manifest' }), env);
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.deepEqual(out.rows, []);
  assert.equal(out.manifest, '477302');
  assert.equal(out.page, '5');
  assert.equal(out.last, true);
  assert.equal(out.pieces, '272');
  assert.equal(out.weight, '44021');
});

test('a page with no rows and no TOTAL is still a failed read', async () => {
  const env = { AI: { run: async () => ({ response: '{"manifest": "477302", "page": "3", "total": false, "rows": []}' }) } };
  const res = await worker.fetch(post({ image: IMG, mode: 'manifest' }), env);
  assert.equal(res.status, 422);
});

// The real answer the live reader gave for manifest 477302 page 5 (TOTAL only): counting pros, one address.
const INVENTED = JSON.stringify({ manifest: '477302', page: '5', origin: 'INLAND EMPIRE', total: true,
  rows: [{ pro: '110000000', alt: '477302', name: 'SUNSET TRANSPORT', street: '2555 S JONES BLVD', city: 'LAS VEGAS' },
    ...Array.from({ length: 26 }, (_, i) => ({ pro: String(110000001 + i), alt: '', name: 'SUNSET TRANSPORT', street: '2555 S JONES BLVD', city: 'LAS VEGAS' }))] });

test('made-up rows on a TOTAL page are thrown out; the page still confirms the last page', async () => {
  const env = { AI: { run: async () => ({ response: INVENTED }) } };
  const out = await (await worker.fetch(post({ image: IMG, mode: 'manifest' }), env)).json();
  assert.deepEqual(out.rows, []);
  assert.equal(out.last, true);
  assert.equal(out.manifest, '477302');
  assert.equal(out.unsure, true);
});

test('made-up rows from one model fall through to the next model', async () => {
  let n = 0;
  const env = { AI: { run: async () => (n++ === 0 ? { response: INVENTED }
    : { response: '{"manifest":"477302","page":"5","total":true,"pieces":"272","weight":"44021","rows":[]}' }) } };
  const out = await (await worker.fetch(post({ image: IMG, mode: 'manifest' }), env)).json();
  assert.deepEqual(out.rows, []);
  assert.equal(out.pieces, '272');
  assert.equal(out.unsure, undefined);
});

test('looksInvented leaves real manifest pages alone', async () => {
  const { looksInvented } = await import('../src/pallet-read.js');
  const real = [
    { pro: '5252550', alt: '', name: 'VIP TRANSPORT', street: '6425 S JONES BLVD #1' },
    { pro: '980005646', alt: '00277715130', name: 'ACUDOR', street: '4216 NORTH PECOS RD' },
    { pro: '6362816', alt: '', name: 'BRADY LINEN SERVICES', street: '2501 LOSEE RD' },
    { pro: '6362817', alt: '', name: 'BRADY LINEN SERVICES', street: '2501 LOSEE RD' },
    { pro: '6362818', alt: '', name: 'MGM GRAND', street: '3799 LAS VEGAS BLVD S' },
  ];
  assert.equal(looksInvented(real, '477302'), false);
  assert.equal(looksInvented([], '477302'), false);
  assert.equal(looksInvented(null), false);
});

test('manifest pieces per row add up so a short read can be flagged against the TOTAL', async () => {
  const { parseManifestHeader } = await import('../src/pallet-read.js');
  // 477277 page 1: 12 rows, 109 pieces on the paper.
  const pcs = [30, 1, 3, 4, 1, 1, 1, 5, 1, 1, 45, 16];
  const h = parseManifestHeader(JSON.stringify({ manifest: '477277', page: '1', total: false, rows: pcs.map((n, i) => ({ pro: String(i), pieces: String(n) })) }));
  assert.equal(h.rowPieces, 109);
  // One row dropped by the reader: the sum comes up short.
  assert.equal(parseManifestHeader(JSON.stringify({ rows: pcs.slice(1).map((n) => ({ pieces: String(n) })) })).rowPieces, 79);
  // A row with no pieces read: no sum, so no false alarm.
  assert.equal(parseManifestHeader(JSON.stringify({ rows: [{ pieces: '3' }, { pieces: '' }] })).rowPieces, undefined);
  // TOTAL-only page counts as 0.
  assert.equal(parseManifestHeader('{"total": true, "pieces": "272", "rows": []}').rowPieces, 0);
});

test('an interline row to St George UT is kept; a swapped consignee/shipper row is not', async () => {
  const { parseManifest, looksInvented } = await import('../src/pallet-read.js');
  const rows = parseManifest(JSON.stringify({ rows: [
    { pro: '6390011', dest: 'LAS', name: 'SPENCER GIFTS 2184', street: '1770 RED CLIFFS DR #1207', city: 'SAINT GEORGE, UT 84790', shipper: 'SPENCER GIFTS, PHOENIX AZ' },
    { pro: '6390012', dest: 'LAS', name: 'ACME SUPPLY', street: '1 MAIN ST', city: 'PHOENIX AZ', shipper: 'DESERT CLINIC, HENDERSON NV' },
    { pro: '6390013', dest: 'LAS', name: 'GLIDE INSTALLATIONS LLC', street: '4305 N LAMB BLVD STE 20', city: 'LAS VEGAS, NV 89115', shipper: 'COE DIST, SANTA FE SPRINGS' },
  ] }));
  assert.deepEqual(rows.map((r) => r.name), ['SPENCER GIFTS 2184', 'GLIDE INSTALLATIONS LLC']);
  // Several pallets to one store is real, not made up.
  const store = Array.from({ length: 6 }, (_, i) => ({ pro: String(6390020 + i * 7), name: 'SPENCER GIFTS 2184', street: '1770 RED CLIFFS DR' }));
  assert.equal(looksInvented(store, '477302'), false);
});

test('manifest 477611: interline MGM row gets its DDP pro back from the row below', async () => {
  const { parseManifest } = await import('../src/pallet-read.js');
  const fs = await import('node:fs');
  // The live reader's answer for test/fixtures/manifest-477611.jpeg (12-2 on shift).
  const text = fs.readFileSync(new URL('./fixtures/manifest-477611-llama.json', import.meta.url), 'utf8');
  const rows = parseManifest(text);
  assert.equal(rows.length, 12);
  const mgm = rows.find((r) => r.name.startsWith('MGM'));
  assert.equal(mgm.pro, '980005947');
  assert.equal(mgm.alt, '00509298990');
  const stg = rows.find((r) => r.pro === '5236495');
  assert.equal(stg.alt, '');
  assert.match(stg.city, /SAINT GEORGE/);
});

// Manifest 477909 page 3 (12-3): the last page, header + TOTAL 35 pcs / 33955 lb + signature lines,
// with the next sheet's rows showing through the paper. It came back "not read".
test('broken JSON from see-through print still gives the header and every row that parses', async () => {
  const { parseManifestHeader, parseManifest } = await import('../src/pallet-read.js');
  const text = '{"manifest": "477909", "page": "3", "origin": "PHOENIX", "total": true, "pieces": "35", "weight": "33955", "rows": ['
    + '{"pro": "5252550", "name": "VIP TRANSPORT", "street": "6425 S JONES BLVD", "city": "LAS VEGAS"},'
    + '{"pro": "54711", "name": "SEP MANUF"ACTURING", "street": "", "city": "LAS VEGAS"},'
    + '{"pro": "5252551", "name": "HASA", "street": "1 A ST", "city": "HENDERSON NV"}, ]}';
  const h = parseManifestHeader(text);
  assert.deepEqual([h.manifest, h.page, h.origin, h.last, h.pieces, h.weight], ['477909', '3', 'PHOENIX', true, '35', '33955']);
  assert.deepEqual(parseManifest(text).map((r) => r.pro), ['5252550', '5252551']);
  // A cut-off answer keeps the header too.
  assert.equal(parseManifestHeader('{"manifest": "477909", "page": "3", "total": true, "pieces": "35", "rows": [{"pro": "54').last, true);
});

test('a trailing comma no longer loses the page', async () => {
  const { parseManifest } = await import('../src/pallet-read.js');
  const rows = parseManifest('{"rows": [{"pro": "5252550", "name": "VIP TRANSPORT", "street": "1 A ST", "city": "LAS VEGAS",},]}');
  assert.equal(rows[0].pro, '5252550');
});

test('TOTAL figures with only unusable (see-through) rows is the last page, flagged to check', async () => {
  const env = { AI: { run: async () => ({ response: JSON.stringify({ manifest: '477909', page: '3', origin: 'PHOENIX', total: false, pieces: '35', weight: '33955',
    rows: [{ pro: '5471', name: '', street: '', city: '', pieces: '11' }, { pro: '', name: 'SEP MANUFACTURING', street: '', city: 'LAS VEGAS', pieces: '3' }] }) }) } };
  const res = await worker.fetch(post({ image: IMG, mode: 'manifest' }), env);
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.deepEqual(out.rows, []);
  assert.deepEqual([out.manifest, out.page, out.last, out.pieces, out.weight, out.rowPieces, out.unsure], ['477909', '3', true, '35', '33955', 0, true]);
});

test('rows a fallback model reads off a page the first model saw empty are not kept (see-through)', async () => {
  // Live 12-3 on manifest 477909 page 3: Llama header + no rows; Mistral then listed see-through rows.
  let n = 0;
  const env = { AI: { run: async () => (n++ === 0
    ? { response: '{"manifest":"477909","page":"3","origin":"PHOENIX","total":false,"rows":[]}' }
    : { response: JSON.stringify({ manifest: '477909', page: '3', total: true, pieces: '35', weight: '33955',
      rows: [{ pro: '947114703', name: 'CARIBBEAN PALACE', street: '3575 LAS VEGAS BLVD', city: 'LAS VEGAS', pieces: '11' }] }) }) } };
  const out = await (await worker.fetch(post({ image: IMG, mode: 'manifest' }), env)).json();
  assert.deepEqual(out.rows, []);
  assert.deepEqual([out.last, out.pieces, out.rowPieces, out.unsure], [true, '35', 0, true]);
});
