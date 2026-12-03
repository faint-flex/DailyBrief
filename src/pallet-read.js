// Pallet Router: reads the consignee (who the freight goes to) off a photo of a
// delivery receipt, using a vision model on Workers AI in this Cloudflare account.
//
//   POST /pallets/read   { image: "data:image/jpeg;base64,..." }
//   -> { name, street, city, pro, model }

const MAX_IMAGE = 2_500_000; // characters of data URI (~1.8 MB photo)

// Tried in order; the first one that answers with usable JSON wins.
export const MODELS = [
  '@cf/meta/llama-4-scout-17b-16e-instruct',
  '@cf/mistralai/mistral-small-3.1-24b-instruct',
];

// The models sometimes swap the consignee and shipper boxes, so they are asked for
// both and the Worker keeps the one in the Las Vegas area (see chooseConsignee).
export const PROMPT = `This is a photo of a freight delivery receipt. It may be from DDP Delivery Services or another carrier (TOTAL Transportation, Daylight, Southwestern Motor Transport, and so on).
Read BOTH company boxes:
- "consignee": the box labeled CONSIGNEE (on DDP sheets the left box, under "CUSTOMER NUMBER").
- "shipper": the box labeled SHIPPER (on DDP sheets the right box).
Do not use BILL TO or the carrier's own address in the header (like 2711 E Craig Rd or 210 East Lambert Road).
Also read:
- "pro": the printed PRO number (DDP: "PRO LABEL NUMBER", usually 9 digits like 006365941; other carriers: "PRO NO", for example 3546485-00).
- "handwritten": any number written by hand on the sheet (often a 7 to 9 digit warehouse pro like 6356235), or "" if none.
Answer with JSON only, no other text:
{"consignee": {"name": "", "street": "", "city": "city, state zip"}, "shipper": {"name": "", "street": "", "city": ""}, "pro": "", "handwritten": ""}
Use "" for anything you cannot read.`;

export const STACK_PROMPT = `This photo shows a stack of freight delivery receipts fanned out, each sheet overlapping the next so the top strip of every sheet shows.
Each sheet strip has two company boxes side by side, a LEFT box and a RIGHT box. Read BOTH, exactly as printed, for every sheet.
Never use the terminal address in the header (2711 E Craig Rd).
For EVERY sheet also read the PRO LABEL NUMBER (the 9 digits under the barcode at the top right, like 006365941).
List each sheet once, from the TOP of the photo to the BOTTOM. Do not repeat sheets and do not invent sheets.
Answer with JSON only:
{"sheets": [{"pro": "006365941", "left": {"name": "", "street": "", "city": "city, state zip"}, "right": {"name": "", "street": "", "city": "city, state zip"}}]}
Use "" for anything you cannot read.`;

export const MANIFEST_PROMPT = `This is a photo of a printed LINE MANIFEST from a freight terminal. Each row (separated by dashed lines) is one shipment with:
PRO # (a 7 to 9 digit number at the start of the row), PIECES (the number in the PIECES column on that row: put it in "pieces"), CONSIGNEE NAME/CITY (company, street, city: this is who receives it, in or near Las Vegas), and SHIPPER NAME/CITY (who sent it: put the shipper's company name and city in "shipper", like "ACME SUPPLY, PHOENIX AZ"; never use it as the consignee).
Some rows are interline ("**I/L -"): the first line of the row may show a long line pro (10 to 11 digits) and a carrier code (letters), and the DDP pro (7 to 9 digits) is on the line under "**I/L -". Put the DDP pro in "pro" and the long line pro, if there is one, in "alt" (otherwise alt is ""). Never copy a number from these instructions: read every number from the photo. On those rows the consignee is still the company in the CONSIGNEE column (under CONSIGNEE NAME/CITY, next to the DDP pro). The carrier name printed at the top of the SHIPPER column (a trucking company such as SOUTHWESTERN MOTOR T or CROSSCOUNTRY FREIGHT) is never the consignee.
Under each pro is "DEST" and a 3-letter terminal code (usually LAS, sometimes another like RNO): put that code in "dest". A row with another DEST code still goes in the list, with its own consignee and city.
List EVERY row once, top to bottom. Do not invent rows.
Also read the header at the top: the LINE MANIFEST# number, the PAGE number, and the ORIGIN TERMINAL city. Set "total" to true if the word TOTAL is printed with the piece and weight totals (that makes it the last page of that manifest), otherwise false. When TOTAL is printed, put its PIECES number in "pieces" and its WEIGHT number in "weight" (otherwise "").
The last page can hold only the header and the TOTAL line, with no shipment rows at all, followed by DRIVER SIGN, DATE, SEAL NO and MILES lines. Then "rows" is [] and "total" is true.
Read only the dark, sharp printed text. Very faint, washed-out text showing through the paper from the sheet underneath is NOT on this page: never read rows from it.
Answer with JSON only:
{"manifest": "475682", "page": "1", "origin": "PHOENIX", "total": true, "pieces": "34", "weight": "5210", "rows": [{"pro": "5252550", "alt": "", "dest": "LAS", "pieces": "3", "name": "VIP TRANSPORT", "street": "6425 S JONES BLVD #1", "city": "LAS VEGAS", "shipper": "ACME SUPPLY, PHOENIX AZ"}]}
Use "" for anything you cannot read.`;

/** The header of a manifest page: manifest#, page#, origin, and whether it is the last page (TOTAL line). */
export function parseManifestHeader(text) {
  const o = looseJson(text) || {};
  const num = (v) => String(v ?? '').replace(/\D/g, '').replace(/^0+(?=\d)/, '').slice(0, 12);
  const total = o.total === true || String(o.total).toLowerCase() === 'true';
  const h = { manifest: num(o.manifest), page: num(o.page).slice(0, 3), origin: clean(o.origin).slice(0, 40), last: total, listed: Array.isArray(o.rows) ? o.rows.length : 0 };
  // Pieces on every row the model listed (before any row is dropped), to check against the TOTAL.
  if (Array.isArray(o.rows) && o.rows.every((r) => num(r?.pieces))) h.rowPieces = o.rows.reduce((n, r) => n + Number(num(r.pieces)), 0);
  // Kept even when the model says no TOTAL: the app only uses them on a last page, and a page
  // with TOTAL figures but no usable rows is taken as the last page (see handlePalletRead).
  const pieces = num(o.pieces).slice(0, 6);
  const weight = num(o.weight).slice(0, 7);
  if (pieces) h.pieces = pieces;
  if (weight) h.weight = weight;
  return h;
}

/**
 * The JSON in a model's answer, even when it is broken. Smudged or see-through print can make
 * the model write a bad character inside one row (a stray quote, a trailing comma, a cut-off
 * answer), and one bad row used to lose the whole page, header and TOTAL included. Then the
 * header fields are picked out one by one and every row that still parses is kept.
 */
export function looseJson(text) {
  const t = String(text ?? '');
  const m = t.match(/\{[\s\S]*\}/);
  if (m) {
    try { return JSON.parse(m[0]); } catch { /* repaired below */ }
    try { return JSON.parse(m[0].replace(/,\s*([}\]])/g, '$1')); } catch { /* picked apart below */ }
  }
  const start = t.indexOf('{');
  if (start === -1) return null;
  const o = {};
  const head = t.slice(start, t.search(/"rows"\s*:/) > -1 ? t.search(/"rows"\s*:/) : undefined);
  for (const k of ['manifest', 'page', 'origin', 'pieces', 'weight']) {
    const v = head.match(new RegExp(`"${k}"\\s*:\\s*"?([^",}\\n]*)`));
    if (v) o[k] = v[1].trim();
  }
  const total = head.match(/"total"\s*:\s*"?(true|false)/i);
  if (total) o.total = total[1].toLowerCase() === 'true';
  const at = t.search(/"rows"\s*:\s*\[/);
  if (at > -1) {
    o.rows = [];
    for (const r of t.slice(at).matchAll(/\{[^{}]*(\{[^{}]*\}[^{}]*)*\}/g)) {
      try { o.rows.push(JSON.parse(r[0])); } catch { /* a row too broken to use */ }
    }
  }
  return Object.keys(o).length ? o : null;
}

const CARRIER = /MOTOR T|FREIGHT|TRANSPORT(ATION)? (INC|CO)|EXPRESS INC|\bLINES\b/;

/** Rows read off a line manifest, each with a usable pro#. */
export function parseManifest(text) {
  const o = looseJson(text);
  if (!o) return null;
  const list = Array.isArray(o) ? o : o.rows;
  if (!Array.isArray(list)) return null;
  const digits = (v) => clean(v).replace(/[^0-9A-Za-z]/g, '');
  const seen = new Map();
  const raw = list.slice(0, 120).map((x) => ({ x, pro: digits(x?.pro), alt: digits(x?.alt) }));
  // Interline rows ("**I/L -") print the long line pro above the DDP pro. The model can
  // take the line pro as "pro" and slide the DDP pro down onto a later interline row's
  // "alt" (manifest 477611: MGM got 00509298990, Spencer 2184 three rows down got alt
  // 980005947). A DDP-length alt on a row that already has a DDP pro belongs to the
  // nearest row above it that has only a line pro.
  const ddp = (v) => v.length >= 6 && v.length <= 9;
  for (let i = 1; i < raw.length; i += 1) {
    const cur = raw[i];
    if (!(ddp(cur.pro) && ddp(cur.alt))) continue;
    for (let j = i - 1; j >= 0; j -= 1) {
      const up = raw[j];
      if (up.pro.length >= 10 && !ddp(up.alt)) { [up.pro, up.alt, cur.alt] = [cur.alt, up.pro, '']; break; }
    }
  }
  for (const { x, pro, alt } of raw) {
    const row = { ...addrOf(x), pro, alt };
    // The DDP pro is 7 to 9 digits and a line pro is 10 or more: put them back if they came out swapped.
    if (row.pro.length >= 10 && row.alt.length >= 6 && row.alt.length <= 9) [row.pro, row.alt] = [row.alt, row.pro];
    if (CARRIER.test(row.name.toUpperCase()) && x?.alt) continue; // a carrier read as the consignee
    if (row.pro.length < 6 || (!row.name && !row.street)) continue;
    // Rows for another terminal (DEST RNO and so on) are kept as they are.
    const dest = clean(x?.dest).toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3);
    if (dest && dest !== 'LAS') row.dest = dest;
    const shipper = clean(typeof x?.shipper === 'object' ? [x.shipper?.name, x.shipper?.city].filter(Boolean).join(', ') : x?.shipper).slice(0, 60);
    // An out-of-area consignee is kept: interline freight goes on past Las Vegas (St George UT
    // and so on), and the app flags it. Only clear misreads are dropped: a trucking company read
    // as the consignee, or consignee and shipper swapped (the shipper column is the local one).
    if (!dest || dest === 'LAS') {
      if (!isLocal(row) && (CARRIER.test(row.name.toUpperCase()) || isLocal({ city: shipper }))) continue;
    }
    if (shipper && shipper.toUpperCase() !== row.name.toUpperCase()) row.shipper = shipper;
    if (!seen.has(row.pro)) seen.set(row.pro, row);
  }
  return seen.size ? [...seen.values()] : null;
}

/**
 * True when manifest rows look made up rather than read: the model fills a TOTAL-only page
 * (or faint bleed-through) with counting pros (110000000, 110000001, ...) or puts the
 * manifest# in as a pro. Real manifests never have 5 consecutive pros. (Many rows to one
 * address is real: several pallets to one store.)
 */
export function looksInvented(rows, manifest = '') {
  if (!rows?.length) return false;
  if (manifest && rows.some((r) => r.pro === manifest || r.alt === manifest)) return true;
  const nums = rows.map((r) => Number(r.pro)).filter(Number.isFinite);
  let run = 1;
  for (let i = 1; i < nums.length; i += 1) {
    run = nums[i] - nums[i - 1] === 1 ? run + 1 : 1;
    if (run >= 5) return true;
  }
  return false;
}

/** True when an address is in the Las Vegas area, where every delivery from this terminal goes. */
export function isLocal(a) {
  const t = `${a?.street || ''} ${a?.city || ''}`.toUpperCase();
  return /\bNV\b|NEVADA|LAS\s*VEG|VEGAS|\bN\.?\s?L\.?\s?V\b|\bL\.?\s?V\b|HENDERS|BOULDER\s*C|SUMMERLIN|SPRING VALLEY|\b89\d{3}\b/.test(t);
}

const addrOf = (x) => ({ name: clean(x?.name), street: clean(x?.street), city: clean(x?.city) });

/** Picks the consignee: the box that is local, or the first one when both or neither are. */
export function chooseConsignee(first, second) {
  const a = addrOf(first);
  const b = addrOf(second);
  if (!a.name && !a.street) return b;
  if (isLocal(b) && !isLocal(a)) return b;
  return a;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/** Pulls the text out of the different shapes Workers AI models answer with. */
export function answerText(out) {
  if (!out) return '';
  if (typeof out === 'string') return out;
  if (typeof out.response === 'string') return out.response;
  if (out.response && typeof out.response === 'object') return JSON.stringify(out.response);
  const c = out.choices?.[0]?.message?.content;
  if (typeof c === 'string') return c;
  return '';
}

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);

/** Every sheet listed in a stack answer, with a usable pro#. */
export function parseStack(text) {
  const m = String(text).match(/\{[\s\S]*\}/);
  if (!m) return null;
  let o;
  try { o = JSON.parse(m[0]); } catch { return null; }
  const list = Array.isArray(o) ? o : o.sheets;
  if (!Array.isArray(list)) return null;
  const sheets = list.slice(0, 60).map((x) => ({
    ...(x?.left || x?.right ? chooseConsignee(x.left, x.right) : addrOf(x)),
    pro: clean(x?.pro).replace(/[^0-9A-Za-z]/g, ''),
  }))
    .filter((x) => x.pro.length >= 6);
  // Some models list the sheets twice (second time without names): keep the first good copy of each pro.
  const seen = new Map();
  for (const x of sheets) {
    const prev = seen.get(x.pro);
    if (!prev || (!prev.name && x.name)) seen.set(x.pro, x);
  }
  sheets.length = 0;
  sheets.push(...seen.values());
  return sheets.length ? sheets : null;
}

/** Finds the JSON object in a model's answer and keeps only the fields we use. */
export function parseAddress(text) {
  const m = String(text).match(/\{[\s\S]*\}/);
  if (!m) return null;
  let o;
  try { o = JSON.parse(m[0]); } catch { return null; }
  return pickAddress(o);
}

function pickAddress(o) {
  const digits = (v) => clean(v).replace(/[^0-9A-Za-z]/g, '');
  const place = o.consignee || o.shipper ? chooseConsignee(o.consignee, o.shipper) : addrOf(o);
  const r = { ...place, pro: digits(o.pro), handwritten: digits(o.handwritten) };
  return r.name || r.street ? r : null;
}

// A small per-instance limit so a stranger can't burn the free AI allowance.
const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  list.push(now);
  hits.set(ip, list);
  return list.length > 30;
}

export async function handlePalletRead(request, env) {
  if (request.method !== 'POST') return json({ error: 'POST a photo.' }, 405);
  if (!env.AI) return json({ error: 'Workers AI is not set up on this deployment.' }, 501);
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return json({ error: 'Not allowed.' }, 403);
  if (limited(request.headers.get('CF-Connecting-IP') || 'local')) return json({ error: 'Too many photos at once. Wait a minute.' }, 429);

  let image;
  let stack = false;
  let manifest = false;
  try {
    const raw = await request.text();
    if (raw.length > MAX_IMAGE + 200) return json({ error: 'That photo is too big.' }, 413);
    const body = JSON.parse(raw);
    image = body.image;
    stack = body.mode === 'stack';
    manifest = body.mode === 'manifest';
  } catch {
    return json({ error: 'Send JSON with an image.' }, 400);
  }
  if (typeof image !== 'string' || !/^data:image\/(jpeg|png|webp);base64,/.test(image)) return json({ error: 'Send the photo as a data URL.' }, 400);

  const tried = [];
  let totalOnly = null; // a TOTAL page whose rows were made up or unreadable: the header is still good
  let emptyPage = false; // an earlier model read the header and saw no rows: later models' rows aren't trusted
  for (const model of MODELS) {
    try {
      const out = await env.AI.run(model, {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: manifest ? MANIFEST_PROMPT : stack ? STACK_PROMPT : PROMPT },
            { type: 'image_url', image_url: { url: image } },
          ],
        }],
        max_tokens: manifest ? 3000 : stack ? 2500 : 200,
        temperature: 0,
      });
      const text = answerText(out);
      if (manifest) {
        const head = parseManifestHeader(text);
        const rows = parseManifest(text);
        if (looksInvented(rows, head.manifest)) {
          tried.push(`${model}: made-up rows`);
          if (head.last && head.manifest && !totalOnly) totalOnly = { rows: [], ...head, listed: 0, rowPieces: 0, unsure: true, model };
          continue;
        }
        // 12-3, manifest 477909 page 3 (TOTAL only, next sheet showing through): Llama read the
        // header and no rows, then Mistral read rows off the see-through print. Those are not kept.
        if (rows && emptyPage) {
          tried.push(`${model}: ${rows.length} rows on a page an earlier model saw empty, not kept`);
          if (head.last && head.manifest && !totalOnly) totalOnly = { rows: [], ...head, listed: 0, rowPieces: 0, unsure: true, model };
          continue;
        }
        if (rows) return json({ rows, ...head, model });
        // The last page can be the TOTAL line alone (no rows): still a good read.
        if (head.last && head.manifest) return json({ rows: [], ...head, listed: 0, model });
        // Rows the model listed but none usable (see-through print from the next sheet), with the
        // TOTAL pieces and weight read: the last page, flagged to check, if no other model does better.
        if (head.manifest && head.pieces && head.weight && !totalOnly) totalOnly = { rows: [], ...head, last: true, listed: 0, rowPieces: 0, unsure: true, model };
        if (head.manifest && !head.listed) emptyPage = true;
        tried.push(`${model}: manifest ${head.manifest || '?'} page ${head.page || '?'} total ${head.last} pieces ${head.pieces || '-'} listed ${head.listed}, none usable`);
        continue;
      } else if (stack) {
        const sheets = parseStack(text);
        if (sheets) return json({ sheets, model });
      } else {
        const found = parseAddress(text);
        if (found) return json({ ...found, model });
      }
      tried.push(`${model}: no address in answer`);
    } catch (err) {
      tried.push(`${model}: ${String(err?.message || err).slice(0, 160)}`);
    }
  }
  if (totalOnly) return json({ ...totalOnly, tried });
  return json({ error: 'Could not read an address from that photo.', tried }, 422);
}
