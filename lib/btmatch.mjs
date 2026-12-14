// Auto book time: match RepairShopr invoice lines to a book-time cell (sheet → model row → repair column).
// Pure functions, no I/O. The same code runs in public/index.html (admin preview) — keep the two in sync.
//
// Keyword syntax (case-insensitive; "-" and "_" count as spaces):
//   word       matches at the START of a word   ("port" hits "Port", "Ports", not "Support")
//   *word      matches ANYWHERE                 ("*oled" hits "IP14PMOLED")
// The LONGEST matching keyword wins, so "iphone 15 pro" beats "iphone 15", and "ip15pl" beats "ip15p".

export const norm = s => " " + String(s || "").toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim() + " ";
export function parseKw(k) {
  const raw = String(k || "").trim();
  if (!raw) return null;
  const any = raw.startsWith("*");
  const text = norm(any ? raw.slice(1) : raw).trim();
  return text ? { any, text, len: text.length } : null;
}
const BOUNDARY = /[^a-z0-9]/;
const SALE_RX = /(?:^|[^a-z0-9.])\d{1,4} ?(?:gb|tb)(?![a-z0-9])|(?:^|[^0-9])\d{15}(?![0-9])/;
/** Length of the longest keyword in `kws` found in normalized text `t` (0 = none). */
export function kwScore(t, kws) {
  let best = 0;
  for (const k of kws || []) {
    const p = typeof k === "string" ? parseKw(k) : k;
    if (!p || p.len <= best) continue;
    let i = t.indexOf(p.text);
    while (i >= 0) {
      if (p.any || BOUNDARY.test(t[i - 1] || " ")) { best = p.len; break; }
      i = t.indexOf(p.text, i + 1);
    }
  }
  return best;
}

const TIER_RX = /^Tier (\d) Software$/;
/** A sheet's column by name; word order doesn't matter ("Lvl 2 Cleaning" finds the console's "Cleaning Lvl 2"). */
const words = c => norm(c).trim().split(" ").sort().join(" ");
export function findCol(columns, name) {
  if (!name) return null;
  if ((columns || []).includes(name)) return name;
  const w = words(name);
  return (columns || []).find(c => words(c) === w) || null;
}
const ALL_TIERS = [1, 2, 3, 4, 5].map(n => `Tier ${n} Software`);
/** Software tier from a price: the tier whose price is closest, capped to the tiers that sheet has. */
export function tierByPrice(price, tierPrices, columns) {
  const have = (columns || []).map(c => +(TIER_RX.exec(c)?.[1] || 0)).filter(Boolean);
  if (!have.length || !(price > 0)) return null;
  let best = 1, d = Infinity;
  (tierPrices || []).forEach((p, i) => { const x = Math.abs(+p - price); if (x < d) { d = x; best = i + 1; } });
  const t = Math.min(best, Math.max(...have));
  return `Tier ${t} Software`;
}

/** Sheets: [{sub, category, label, rows:[...], columns:[...]}] — every sheet in the Book Time Database. */
export function sheetsOf(bookTimes) {
  const out = [];
  for (const [category, c] of Object.entries(bookTimes || {}))
    for (const [sub, g] of Object.entries(c?.subtypes || {})) out.push({ sub, category, label: g.label || sub, rows: g.rows || [], columns: g.columns || [] });
  return out;
}

/**
 * Match one invoice line.
 *   line  = {name, category, price}
 *   subs  = sheet keys allowed by the ticket's Issue Type (null = any sheet, for the admin preview)
 * Returns {kind:"ignore"|"match"|"none", sub, row, col, addon, addOnMinutes, why}
 *   kind "match" may still lack row (labor lines: model comes from the ticket) or col (part with no repair keyword).
 */
export function matchLine(line, rules, sheets, subs = null) {
  const name = norm(line.name), cat = norm(String(line.category || "").replace(/;/g, " ; "));
  const R = rules || {};
  const ig = R.ignore || {};
  const ign = kwScore(name, ig.names), igc = kwScore(cat, ig.categories);
  if (ign || igc) return { kind: "ignore", why: ign ? "name" : "category" };
  const addon = !!kwScore(name, R.addonKeywords || ["add on"]);   // "ADD-ON: …", "ZSU - …" = sold as an add-on
  const allowed = s => !subs || subs.includes(s);
  const sheetBy = Object.fromEntries((sheets || []).map(s => [s.sub, s]));

  // 1. Model row. An RS-category hit locks the line to that sheet; the longest name keyword picks the row.
  let catBest = null;
  for (const [sub, rows] of Object.entries(R.models || {})) {
    if (!allowed(sub) || !sheetBy[sub]) continue;
    for (const [row, m] of Object.entries(rows || {})) {
      if (!sheetBy[sub].rows.includes(row)) continue;
      const sc = kwScore(cat, m.categories);
      if (sc && (!catBest || sc > catBest.sc)) catBest = { sub, row, sc };
    }
  }
  let model = null;
  for (const [sub, rows] of Object.entries(R.models || {})) {
    if (!allowed(sub) || !sheetBy[sub] || (catBest && sub !== catBest.sub)) continue;
    for (const [row, m] of Object.entries(rows || {})) {
      if (!sheetBy[sub].rows.includes(row)) continue;
      const sc = kwScore(name, m.names);
      if (sc && (!model || sc > model.sc)) model = { sub, row, sc };
    }
  }
  if (!model && catBest) model = catBest;

  // 2. Repair column — special rules and the sheet's repair keywords compete; longest keyword wins.
  const repairSubs = model ? [model.sub] : (subs || Object.keys(sheetBy)).filter(s => sheetBy[s]);
  let rep = null;
  for (const sp of R.specials || []) {
    if (sp.sub && !repairSubs.includes(sp.sub)) continue;
    const sc = kwScore(name, sp.keywords);
    if (!sc || (rep && sc <= rep.sc)) continue;
    // No sheet on the rule or the line: the first allowed sheet that has that repair type.
    const sub = sp.sub || (repairSubs.length === 1 ? repairSubs[0] : !subs ? null : (sp.repair === "@tier"
      ? repairSubs.find(s => sheetBy[s].columns.some(c => TIER_RX.test(c))) : repairSubs.find(s => findCol(sheetBy[s].columns, sp.repair))) || null);
    let col = sp.repair;
    if (col === "@tier") col = tierByPrice(+line.price, R.tierPrices, sub ? sheetBy[sub].columns : ALL_TIERS);
    if (!col) continue;
    if (sub) { col = findCol(sheetBy[sub].columns, col); if (!col) continue; }
    rep = { sc, col, sub, addOnMinutes: sp.addOnMinutes ?? null, special: sp.label || sp.keywords?.[0] };
  }
  {
    let best = null;
    for (const sub of repairSubs) {
      for (const [key, kws] of Object.entries(R.repairs?.[sub] || {})) {
        const col = findCol(sheetBy[sub].columns, key);   // word order doesn't matter: "Cleaning Lvl 2" = "Lvl 2 Cleaning"
        if (!col) continue;
        const sc = kwScore(name, kws);
        if (sc && (!best || sc > best.sc)) best = { sc, col, sub };
      }
    }
    if (best && (!rep || best.sc > rep.sc)) rep = best;   // longest keyword wins; a tie goes to the special rule
  }
  // Selling a device isn't a service: storage size / IMEI and no repair word → ignored.
  if (!rep && R.ignore?.deviceSales !== false && SALE_RX.test(name)) return { kind: "ignore", why: "device sale" };
  if (!model && !rep) return { kind: "none", addon };
  const sub = model?.sub || rep?.sub || null;
  return { kind: "match", sub, row: model?.row || null, col: rep?.col || null, sc: rep?.sc || 0, addon, addOnMinutes: rep?.addOnMinutes ?? null, special: rep?.special || null };
}

/**
 * matchLine, plus two second chances when the line's short title gives no repair:
 *   1. the line's description (line.desc), e.g. "Windows laptop hinge repair - using rivets…";
 *   2. outside the Issue Type's sheets — only when the line names BOTH a model and a repair there
 *      ("Laptop Rivet Repair" on a ticket whose Issue Type says something else).
 */
export function bestMatch(line, rules, sheets, subs) {
  const ok = m => m.kind === "match" && m.col;
  let m = matchLine(line, rules, sheets, subs);
  if (ok(m) || m.kind === "ignore") return m;
  // (an item name that already found a repair never gets ignored because of words in its description)
  if (line.desc) {
    const d = matchLine({ ...line, name: line.desc }, rules, sheets, subs);
    // Item says nothing ("PartOrder-2049363") and the description is a device sale or an accessory ("Revvl 7 Tempered
    // glass", "iPhone SE 2022 - … - 64GB") → ignored: we count repairs, not sales.
    if (d.kind === "ignore") return { ...d, viaDesc: true };
    if (ok(d) && d.kind !== "ignore") return { ...d, viaDesc: true };
  }
  if (subs) {
    for (const l of line.desc ? [line, { ...line, name: line.desc }] : [line]) {
      const x = matchLine(l, rules, sheets, null);
      if (ok(x) && x.row) return { ...x, outsideIssueType: true };
    }
  }
  return m;
}

/** Is this invoice line a labor SKU? (catalog products only — bundles never are) */
export function isLaborLine(line, rules) {
  if (line.bundle) return false;
  if (line.labor) return true;
  return !!(kwScore(norm(String(line.category || "").replace(/;/g, " ; ")), rules?.labor?.categories) || kwScore(norm(line.name), rules?.labor?.names));
}
const blank = v => v == null || v === "" || !Number.isFinite(+v);
/** Labor SKU kind: "pcb" = board-level labor (Soldering / PCB Repair) — never a book-time repair, its profit feeds the
 *  fallback; "plain" = the labor half of some repair ("… Repair (Modular)", "Hardware Repair") — counts nothing, ever. */
export function laborKind(line, rules, m = null) {
  if (!isLaborLine(line, rules)) return null;
  const t = norm(line.name), L = rules?.labor || {};
  const p = kwScore(t, L.profit), q = kwScore(t, L.plain);
  // A LONGER repair keyword wins ("15 minute consult" beats "consultation"); a tie goes to profit ("soldering").
  if (p && p >= q) return m?.col && (m.sc || 0) > p ? null : "pcb";
  return q ? "plain" : null;
}

/**
 * Book time for a whole ticket from its invoice lines.
 *   lines   = [{name, category, price, cost, qty, bundle, labor}]   name = the line's short title (RS "item")
 *   ctx     = {subs, sub, row}  — sheets allowed by the Issue Type, and the tech's picked model (if any)
 *   cell(sub,row,col) / addOnCell(sub,row,col) / per100(sub,row) → minutes from the Book Time Database
 *
 * ONE full repair per invoice; everything else is an add-on:
 *   main = a repair with NO add-on time (screens) if there is one, else the highest-priced repair.
 *   other repairs → their add-on minutes (none set → the sheet's Default repair's add-on minutes).
 *   unrecognized parts / bundles → the sheet's Default repair as an add-on ("catch-all").
 *   labor SKUs with no repair keyword → nothing (the generic "hardware diagnosis & repair" SKU).
 *   a bundle and its own part → counted once.
 * No repair recognized at all → invoice profit × that model's Misc Repair minutes per $100.
 */
export function ticketFromLines(lines, rules, sheets, ctx, cell, addOnCell, per100) {
  const R = rules || {};
  const items = (lines || []).map(l => { const m = bestMatch(l, R, sheets, ctx?.subs || null); return { line: l, m, labor: isLaborLine(l, R), kind: laborKind(l, R, m) }; });
  const counted = items.filter(x => x.m.kind !== "ignore");
  const sheet = sub => sheets.find(s => s.sub === sub);
  const rowFor = sub => counted.find(x => x.m.sub === sub && x.m.row)?.m.row || (ctx?.sub === sub ? ctx?.row : null)
    || (sheet(sub)?.rows.length === 1 ? sheet(sub).rows[0] : null);
  const price = x => (+x.line.price || 0) * (+x.line.qty || 1);
  const defCol = sub => findCol(sheet(sub)?.columns, R.defaults?.[sub]);

  // 1. Specific repairs: a repair keyword / special rule hit, with a book time in that cell.
  const reps = new Map();
  const addRep = (x, sub, col) => {
    let row = (x.m.sub === sub && x.m.row) || rowFor(sub);
    if (!row) { row = sheet(sub)?.rows[0]; x.note = "model assumed"; }
    const full = row ? +cell(sub, row, col) : NaN;
    if (!(full > 0)) { x.note = "no book time in that cell"; return; }
    x.row = row; x.col = col;
    const key = `${sub}|${row}|${col}`;
    const r = { x, key, sub, row, col, full, price: price(x), flagged: x.m.addon, fixedAddOn: x.m.addOnMinutes };
    const had = reps.get(key);
    if (had) { (r.price > had.price ? had : r).x.note = "duplicate"; if (r.price <= had.price) return; }
    reps.set(key, r);
  };
  for (const x of counted) {
    if (x.kind || x.m.kind !== "match" || !x.m.col) continue;
    addRep(x, x.m.sub, x.m.col);
  }
  const list = [...reps.values()];
  if (!list.length) {
    // Profit fallback, on the WHOLE invoice (every line that isn't ignored) — but only when something besides plain
    // labor is on it (a part, a bundle, PCB labor). Plain labor SKUs on their own are not a repair.
    if (!counted.some(x => x.kind === "pcb" || !x.labor)) {
      for (const x of counted) x.note = "labor SKU on its own — not a repair";
      return { method: "none", minutes: 0, items };
    }
    const pool = counted;
    const cost = pool.reduce((s, x) => s + (+x.line.cost || 0) * (+x.line.qty || 1), 0);
    const profit = pool.reduce((s, x) => s + price(x), 0) - cost;
    const sub = counted.find(x => x.m.sub && (!ctx?.subs || ctx.subs.includes(x.m.sub)))?.m.sub || ctx?.sub || ctx?.subs?.[0] || null;
    const row = sub ? (rowFor(sub) || sheet(sub)?.rows[0] || null) : null;
    const p = sub && row ? +per100(sub, row) : NaN;
    if (!counted.length) return { method: "none", minutes: 0, items };
    return { method: "fallback", minutes: Number.isFinite(p) && profit > 0 ? Math.round(profit * p / 100) : 0, profit, per100: Number.isFinite(p) ? p : null, sub, row, items };
  }

  // 2. The one main repair.
  const noAddOn = r => r.fixedAddOn == null && blank(addOnCell(r.sub, r.row, r.col));
  let pool = list.filter(r => !r.flagged && r.fixedAddOn == null); if (!pool.length) pool = list.filter(r => !r.flagged); if (!pool.length) pool = list;
  if (pool.some(noAddOn)) pool = pool.filter(noAddOn);
  const main = pool.reduce((a, b) => (b.price > a.price || (b.price === a.price && b.full > a.full) ? b : a));
  const defAddOn = (sub, row) => { const c = defCol(sub); const v = c ? addOnCell(sub, row, c) : null; return blank(v) ? 0 : +v; };
  let total = 0;
  for (const r of list) {
    if (r === main) { r.minutes = r.full; r.x.role = "main"; }
    else {
      const a = r.fixedAddOn != null ? +r.fixedAddOn : addOnCell(r.sub, r.row, r.col);
      if (blank(a)) { r.minutes = defAddOn(r.sub, r.row); r.x.note = `no add-on time set → ${defCol(r.sub) || "0"} add-on`; }
      else r.minutes = +a;
      r.x.role = "add-on";
    }
    r.x.minutes = r.minutes; total += r.minutes;
  }

  // 3. Catch-all: unrecognized parts / bundles → the Default repair as an add-on (once per model). Labor SKUs → nothing.
  const used = new Set(list.map(r => r.key));
  for (const x of counted) {
    if (x.role || x.note === "duplicate") continue;
    if (x.kind === "pcb") { x.note = "profit labor (PCB / consult) — counts only on its own, by profit"; continue; }
    if (x.kind === "plain") { x.note = "labor — part of the main repair"; continue; }
    if (x.labor) { x.note = "labor SKU, no book time — not counted"; continue; }
    const sub = x.m.sub && sheet(x.m.sub) && (!ctx?.subs || ctx.subs.includes(x.m.sub)) ? x.m.sub : main.sub;
    const row = sub === main.sub ? (x.m.row && x.m.sub === sub ? x.m.row : main.row) : (rowFor(sub) || sheet(sub)?.rows[0]);
    const col = defCol(sub);
    if (!col || !row) { x.note = "no Default repair for that sheet"; continue; }
    const key = `${sub}|${row}|${col}`;
    if (used.has(key)) { x.note = "duplicate"; continue; }
    used.add(key);
    x.row = row; x.defCol = col; x.role = "add-on (default)"; x.minutes = defAddOn(sub, row); total += x.minutes;
  }
  return { method: "match", minutes: Math.round(total), items, main: { sub: main.sub, row: main.row, col: main.col } };
}
