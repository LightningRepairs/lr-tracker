// Auto book time on tickets: invoice lines → book-time minutes, using the keyword rules (settings "book_time_rules").
// A tech's manual Model + Repair type pick always wins; this only fills in when nothing was picked.
import { sheetsOf, ticketFromLines } from "./btmatch.mjs";
import { DEFAULT_BT_RULES, upgradeRules } from "./btrules-default.mjs";
import { ISSUE_TYPE_TO_DEVICE, subOk, effectiveDevice } from "./booktime.mjs";

export const rulesOf = v => (v && typeof v === "object" && v.v ? upgradeRules(v) : DEFAULT_BT_RULES);

const str = (v, n = 80) => String(v ?? "").trim().slice(0, n);
const kws = a => (Array.isArray(a) ? a : []).map(x => str(x, 60)).filter(Boolean).slice(0, 400);
const obj = o => (o && typeof o === "object" && !Array.isArray(o) ? o : {});
/** Admin save: keep only the known shape (strings / numbers), so nothing odd ends up in settings. */
export function cleanRules(b) {
  const r = obj(b);
  const out = {
    v: 1, base: DEFAULT_BT_RULES.base,
    tierPrices: (Array.isArray(r.tierPrices) ? r.tierPrices : DEFAULT_BT_RULES.tierPrices).slice(0, 5).map(x => Math.max(0, Math.round((Number(x) || 0) * 100) / 100)),
    addonKeywords: kws(r.addonKeywords),
    defaults: Object.fromEntries(Object.entries(obj(r.defaults)).map(([k, v]) => [str(k, 60), str(v)]).filter(([k, v]) => k && v)),
    labor: { categories: kws(obj(r.labor).categories), names: kws(obj(r.labor).names), profit: kws(obj(r.labor).profit), plain: kws(obj(r.labor).plain) },
    ignore: { deviceSales: obj(r.ignore).deviceSales !== false, categories: kws(obj(r.ignore).categories), names: kws(obj(r.ignore).names) },
    models: {}, repairs: {},
    specials: (Array.isArray(r.specials) ? r.specials : []).slice(0, 60).map(s => {
      const x = obj(s), a = x.addOnMinutes;
      return { label: str(x.label), keywords: kws(x.keywords), sub: str(x.sub, 60) || undefined, repair: str(x.repair) || "@tier",
               addOnMinutes: a === null || a === undefined || a === "" || !Number.isFinite(Number(a)) ? null : Math.max(0, Math.round(Number(a))) };
    }),
  };
  for (const [sub, rows] of Object.entries(obj(r.models)).slice(0, 60))
    out.models[str(sub, 60)] = Object.fromEntries(Object.entries(obj(rows)).slice(0, 80).map(([row, m]) => [str(row), { names: kws(obj(m).names), categories: kws(obj(m).categories) }]));
  for (const [sub, cols] of Object.entries(obj(r.repairs)).slice(0, 60))
    out.repairs[str(sub, 60)] = Object.fromEntries(Object.entries(obj(cols)).slice(0, 80).map(([col, k]) => [str(col), kws(k)]));
  if (JSON.stringify(out).length > 300000) throw new Error("Rules are too big");
  return out;
}

/** Sheets a ticket's Issue Type allows (its own first), and the tech's picked model if any. */
export function ctxFor(bookTimes, issueType, ts) {
  const mapped = issueType ? ISSUE_TYPE_TO_DEVICE[issueType] : null;
  if (!mapped) return { subs: null };
  const cat = bookTimes?.[mapped.category];
  const subs = Object.keys(cat?.subtypes || {}).filter(k => subOk(mapped, k)).sort((a, b) => (a === mapped.subtype ? -1 : b === mapped.subtype ? 1 : 0));
  const ctx = { subs: subs.length ? subs : null };
  if (ts?.device_row) { const d = effectiveDevice(issueType, ts); ctx.sub = d.subtype; ctx.row = d.row; }
  return ctx;
}

/** invoice_lines row → matcher line. `item` is the short title (`name` is the long description on bundles). */
export const lineOf = l => ({ name: l.item || l.name || "", desc: l.item && l.name !== l.item ? l.name || "" : "", category: l.category || "", price: Number(l.price) || 0, cost: Number(l.cost) || 0,
                              qty: Number(l.qty) || 1, bundle: !!l.bundle, labor: !!l.labor });

/** Auto book time for one ticket. null when it has no invoice lines. */
export function autoBookFor({ bookTimes, rules, issueType, ts, lines }) {
  if (!lines?.length) return null;
  const sheets = sheetsOf(bookTimes);
  const grid = sub => { for (const c of Object.values(bookTimes || {})) if (c?.subtypes?.[sub]) return c.subtypes[sub]; return null; };
  const r = ticketFromLines(lines.map(lineOf), rulesOf(rules), sheets, ctxFor(bookTimes, issueType, ts),
    (s, row, c) => grid(s)?.data?.[row]?.[c], (s, row, c) => grid(s)?.addOnData?.[row]?.[c], (s, row) => grid(s)?.data?.[row]?.["Misc Repair"]);
  return {
    method: r.method, minutes: r.minutes || 0, main: r.main || null,
    profit: r.profit ?? null, per100: r.per100 ?? null, fallbackRow: r.row || null,
    parts: r.items.map(x => ({
      name: x.line.name, ignored: x.m.kind === "ignore", col: x.col || x.m.col || x.defCol || null, row: x.row || x.m.row || null,
      role: x.role || null, minutes: x.minutes ?? null, note: x.note || null,
    })),
  };
}

/** Auto book time for many tickets at once: Map ticketId → summary (only tickets with invoice lines). */
export async function autoBookMap(sql, ids, { bookTimes, rules, issueTypeOf, stateOf }) {
  const out = new Map();
  if (!ids.length) return out;
  const rows = await sql`select ticket_id, item, name, category, price, cost, qty, bundle, labor from invoice_lines
                         where ticket_id = any(${ids}::bigint[]) and not deposit order by line_id`;
  const by = new Map();
  for (const l of rows) { const k = Number(l.ticket_id); if (!by.has(k)) by.set(k, []); by.get(k).push(l); }
  for (const [id, lines] of by) {
    try { const a = autoBookFor({ bookTimes, rules, issueType: issueTypeOf(id), ts: stateOf(id), lines }); if (a) out.set(id, a); }
    catch (e) { console.warn("auto book time", id, e.message); }
  }
  return out;
}
