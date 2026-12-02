// Scores the live manifest reader against hand-checked manifest photos.
//   node tools/manifest-eval.mjs [runs=3] [url]
// Per row: pro, name, street, city exact (spaces/case ignored); missing rows count as wrong.
// A pro that lands on the wrong row (sticker would match the wrong address) is counted too.
import fs from 'node:fs';
const runs = Number(process.argv[2] || 3);
const url = process.argv[3] || 'https://daily-brief.lyfesgrocery.workers.dev/pallets/read';
const dir = new URL('../test/fixtures/', import.meta.url);
const truth = JSON.parse(fs.readFileSync(new URL('manifest-truth.json', dir), 'utf8'));
const n = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9#]/g, '');
const pro = (s) => String(s || '').replace(/\D/g, '').replace(/^0+/, '');
const tot = { pro: 0, name: 0, street: 0, city: 0, rows: 0, wrongPlace: 0, extra: 0 };
for (const [file, rows] of Object.entries(truth)) {
  const image = `data:image/jpeg;base64,${fs.readFileSync(new URL(file, dir)).toString('base64')}`;
  for (let r = 0; r < runs; r += 1) {
    const out = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image, mode: 'manifest' }) }).then((x) => x.json());
    const got = out.rows || [];
    const byPro = new Map(got.map((g) => [pro(g.pro), g]));
    for (const [p, name, street, city] of rows) {
      tot.rows += 1;
      const g = byPro.get(pro(p));
      if (!g) continue;
      tot.pro += 1;
      if (n(g.name) === n(name)) tot.name += 1; else if (n(g.street) !== n(street)) tot.wrongPlace += 1;
      if (n(g.street) === n(street)) tot.street += 1;
      if (n(g.city) === n(city)) tot.city += 1;
    }
    const want = new Set(rows.map((x) => pro(x[0])));
    tot.extra += got.filter((g) => !want.has(pro(g.pro))).length;
    console.error(`${file} run ${r + 1}: ${got.length} rows (${out.model || out.error})`);
  }
}
const pct = (k) => `${Math.round((100 * tot[k]) / tot.rows)}%`;
console.log(JSON.stringify({ rows: tot.rows, pro: pct('pro'), name: pct('name'), street: pct('street'), city: pct('city'), wrongAddressForPro: tot.wrongPlace, extraRows: tot.extra }));
