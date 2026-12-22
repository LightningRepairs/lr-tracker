// Valor PayTech (card terminal) — today's card sales. SERVER ONLY: these keys can void/refund sales,
// so they live in Netlify env vars and never reach the browser. Nothing here sends card numbers or
// transaction ids to the browser.
import crypto from "node:crypto";
import { db } from "./db.mjs";
import { cached } from "./rs.mjs";
import { shopDate, today } from "./time.mjs";

const BASE = process.env.VALOR_BASE_URL || "https://securelink.valorpaytech.com/api/v1"; // VALOR_BASE_URL: local testing only
export class ValorError extends Error {}

// Card readers, from Netlify env vars. Reader 1: VALOR_APP_ID / VALOR_APP_KEY / VALOR_EPI (+ optional VALOR_NAME).
// Reader 2: VALOR_APP_KEY_2 / VALOR_EPI_2 (+ optional VALOR_APP_ID_2 if it differs, VALOR_NAME_2). Same pattern for _3, _4.
// Pasted values sometimes pick up spaces or quotes — strip them.
const clean = v => String(v ?? "").trim().replace(/^["']+|["']+$/g, "").trim();
export function valorReaders() {
  const env = process.env, out = [];
  for (let n = 1; n <= 4; n++) {
    const sfx = n === 1 ? "" : `_${n}`;
    const appid = clean(env[`VALOR_APP_ID${sfx}`]) || clean(env.VALOR_APP_ID), appkey = clean(env[`VALOR_APP_KEY${sfx}`]), epi = clean(env[`VALOR_EPI${sfx}`]);
    if (appid && appkey && epi) out.push({ id: String(n), name: (clean(env[`VALOR_NAME${sfx}`]) || `Reader ${n}`).slice(0, 40), appid, appkey, epi });
  }
  return out;
}
export const valorConfigured = () => valorReaders().length > 0;
/** Readers with the names an admin gave them in the app (else VALOR_NAME… or "Reader N"). Safe for the browser. */
export async function namedReaders() {
  const [row] = await db()`select value from settings where key = 'card_reader_names'`;
  const custom = row?.value || {};
  return valorReaders().map(r => ({ id: r.id, name: String(custom[r.id] || r.name).slice(0, 40), defaultName: r.name }));
}
const readerById = id => valorReaders().find(r => r.id === String(id));

// Built exactly like the call that works by hand: the endpoint's own parameters first, then
// appid / appkey / epi last (keys URI-escaped, EPI as-is), and PowerShell-style headers.
const PS_HEADERS = { "User-Agent": "Mozilla/5.0 (Windows NT; Windows NT 10.0; en-US) WindowsPowerShell/5.1.19041.1" };
function valorUrl(reader, path, params, { keysFirst = false } = {}) {
  const own = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  const auth = `appid=${encodeURIComponent(reader.appid)}&appkey=${encodeURIComponent(reader.appkey)}&epi=${reader.epi}`;
  return `${BASE}/${path}?${keysFirst ? `${auth}&${own}` : `${own}&${auth}`}`;
}
async function valorRaw(reader, path, params, opts = {}) {
  const res = await fetch(valorUrl(reader, path, params, opts), { headers: opts.headers || PS_HEADERS, signal: AbortSignal.timeout(9000) });
  const text = await res.text();
  return { res, text };
}
async function valor(reader, path, params) {
  if (!reader) throw new ValorError("Valor isn't set up yet — add VALOR_APP_ID, VALOR_APP_KEY and VALOR_EPI in Netlify → Environment variables.");
  let res, text;
  try { ({ res, text } = await valorRaw(reader, path, params)); }
  catch (e) { throw new ValorError(`Couldn't reach Valor: ${e.message}`); }
  let json = null; try { json = JSON.parse(text); } catch {}
  // Never echo the URL (it carries the keys). Do pass on Valor's own explanation.
  if (!res.ok) {
    let why = json?.message || json?.msg || json?.error || json?.errors || json?.description || text;
    why = (typeof why === "string" ? why : JSON.stringify(why)).split(reader.appkey).join("•••").split(reader.appid).join("•••").replace(/\s+/g, " ").slice(0, 200);
    throw new ValorError(`Valor (${reader.name}) ${path} → HTTP ${res.status}${why ? `: ${why}` : ""}`);
  }
  if (json && (json.status === "error" || json.error_no || json.error_code) && !Array.isArray(json.data) && !json.openBatchDetails) {
    throw new ValorError(`Valor (${reader.name}) ${path}: ${String(json.message || json.msg || json.error || "error").slice(0, 200)}`);
  }
  return json;
}

const cents = v => { const n = Number(v); return Number.isFinite(n) ? Math.round(n) : 0; };
const yes = v => v === true || v === 1 || String(v).toLowerCase() === "1" || String(v).toLowerCase() === "true" || String(v).toLowerCase() === "yes";
// Shop-local day of a transaction: Valor's TIME is shop-local; TXN_ORIG_DATE is UTC.
function txnDay(t) {
  if (t.TXN_ORIG_DATE) { const d = new Date(String(t.TXN_ORIG_DATE).replace(" ", "T") + (/[zZ]|[+-]\d\d:?\d\d$/.test(t.TXN_ORIG_DATE) ? "" : "Z")); if (!isNaN(d)) return shopDate(d); }
  const m = String(t.TIME || "").match(/(\d{4})-(\d{2})-(\d{2})/); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const us = String(t.TIME || "").match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/); if (us) return `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
  return null;
}
function txnClock(t) {
  const m = String(t.TIME || "").match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp][Mm])?/);
  if (m) return m[3] ? `${Number(m[1])}:${m[2]} ${m[3].toUpperCase()}` : (() => { const h = Number(m[1]); return `${((h + 11) % 12) + 1}:${m[2]} ${h < 12 ? "AM" : "PM"}`; })();
  return "";
}
// Only what the report needs — no card numbers, names, auth codes or transaction ids.
function slim(t) {
  const type = String(t.TXN_TYPE || "").toUpperCase();
  const idSrc = t.TXN_ID ?? t.TRANSACTION_ID ?? t.RRN ?? t.REF_TXN_ID ?? t.TRAN_NO ?? JSON.stringify([t.TIME, t.TXN_ORIG_DATE, t.NET_AMOUNT, t.TXN_TYPE, t.CARD_SCHEME]);
  return {
    key: crypto.createHash("sha256").update(String(idSrc)).digest("hex").slice(0, 32), // for de-duplicating only
    day: txnDay(t), time: txnClock(t), sortAt: String(t.TXN_ORIG_DATE || t.TIME || ""),
    type: type.includes("REFUND") || type.includes("RETURN") ? "refund" : type.includes("VOID") ? "void" : "sale",
    rawType: type.slice(0, 30),
    amount: cents(t.NET_AMOUNT ?? t.BASE_AMOUNT), base: cents(t.BASE_AMOUNT ?? t.NET_AMOUNT),
    void: yes(t.IS_VOID) || type.includes("VOID"), reversal: yes(t.IS_REVERSAL),
    scheme: String(t.CARD_SCHEME || "").slice(0, 20), cardType: String(t.CARD_TYPE || "").slice(0, 20),
  };
}
// Same parameters as the call that works by hand (no transaction_status — Valor rejected it with HTTP 400).
// Declined / failed attempts are dropped here instead.
// Valor may return the whole account's transactions for any EPI. If a row says which terminal ran it,
// keep only this reader's rows. (Field name varies, so look for any field whose name mentions EPI.)
const epiFieldOf = t => Object.keys(t).find(k => /(^|_)EPI(_|$)|EPI_?(ID|NO|NUM)/i.test(k));
const rowEpi = t => { const k = epiFieldOf(t); return k != null && t[k] != null && String(t[k]).trim() !== "" ? String(t[k]).trim() : null; };
// Declined / failed attempts: Valor's field names vary, so look at EVERY status-like field (not just the first one
// found — a blank STATUS used to hide a "DECLINED" in another field), plus yes/no flags.
const STATUSY = /STATUS|RESP|RESULT|MSG|MESSAGE|REASON|DESC|APPROV|DECLIN|STATE/i, PRIVATE = /CARD_?N|PAN|NAME|MASK|AUTH|TOKEN|EMAIL|PHONE|ADDR|ZIP|CVV|EXP/i;
const BAD_WORDS = /DECLIN|DENIED|DENY|REJECT|FAIL|ERROR|NOT\s*APPROVED|UNAPPROVED|INSUFF|DO\s*NOT\s*HONOU?R|PICK\s*UP|TIME\s*OUT|TIMED\s*OUT|CANCEL|ABORT|NOT\s*(ALLOWED|PERMITTED)/;
const statusFields = t => Object.keys(t).filter(k => STATUSY.test(k) && !PRIVATE.test(k));
// Seen 12/21/26 (Valor's own export): a refund refused because "Direct refund is not allowed on prepaid cards" —
// STATUS "Declined", a REASON FOR DECLINE, and NO approval code and NO RRN, where every approved row has both.
const blank = v => v == null || String(v).replace(/['"\s]/g, "") === "";
export function declined(t) {
  for (const k of Object.keys(t)) {
    const v = t[k];
    if (/^(IS_)?DECLINED$/i.test(k) && yes(v)) return true;
    if (/^(IS_)?APPROVED$/i.test(k) && v != null && v !== "" && !yes(v)) return true;
    if (/DECLIN/i.test(k) && !/^(IS_)?DECLINED$/i.test(k) && typeof v === "string" && !blank(v)) return true;   // e.g. REASON_FOR_DECLINE filled in
  }
  // An approval code field and an RRN field are both there, and both empty → it never went through.
  const approvalKey = Object.keys(t).find(k => /APPROV\w*_?CODE|AUTH\w*_?CODE/i.test(k)), rrnKey = Object.keys(t).find(k => /(^|_)RRN$/i.test(k));
  if (approvalKey && rrnKey && blank(t[approvalKey]) && blank(t[rrnKey])) return true;
  return statusFields(t).some(k => {
    if (typeof t[k] !== "string") return false;
    const v = t[k].toUpperCase();
    if (/NOT\s*APPROVED|UNAPPROVED/.test(v)) return true;
    if (/NO\s*ERRORS?\b|WITHOUT\s*ERROR|SUCCESS|APPROV/.test(v)) return false;   // "No Error", "Success", "Approved"
    return BAD_WORDS.test(v);
  });
}
async function fetchTxns(reader, dateFilter) {
  const out = [], bad = [];
  for (let page = 0; page < 10; page++) {
    const r = await valor(reader, "txnfetch", { date_filter: String(dateFilter), limit: "200", offset: String(page * 200), version: "2" });
    const list = (Array.isArray(r?.data) ? r.data : []).filter(t => { const e = rowEpi(t); return e == null || e === String(reader.epi); });
    // Key = the transaction itself (not which reader asked), so the same sale can never be saved twice.
    for (const t of list) { const x = slim(t); x.reader = reader.id; (declined(t) ? bad : out).push(x); }
    if ((Array.isArray(r?.data) ? r.data.length : 0) < 200) break;
  }
  out.declinedKeys = bad.map(x => x.key);
  return out;
}
async function saveTxns(list) {
  const sql = db();
  // A payment saved earlier that Valor now reports as declined comes back off the report.
  if (list.declinedKeys?.length) await sql`delete from card_txns where txn_key = any(${list.declinedKeys})`;
  for (const t of list) {
    if (!t.day) continue;
    await sql`insert into card_txns (txn_key, reader, day, time, sort_at, type, raw_type, amount_cents, base_cents, is_void, is_reversal, scheme, card_type)
              values (${t.key}, ${t.reader}, ${t.day}, ${t.time}, ${t.sortAt}, ${t.type}, ${t.rawType}, ${t.amount}, ${t.base}, ${t.void}, ${t.reversal}, ${t.scheme}, ${t.cardType})
              on conflict (txn_key) do update set day = excluded.day, time = excluded.time, type = excluded.type, raw_type = excluded.raw_type,
                amount_cents = excluded.amount_cents, base_cents = excluded.base_cents, is_void = excluded.is_void, is_reversal = excluded.is_reversal,
                fetched_at = now()`;
  }
}

/** Pull today's card transactions from one reader and save them (throttled: once per `maxAgeSec`). */
async function syncReader(reader, { maxAgeSec, maxWaitMs }) {
  return cached(`valor_today_${reader.id}`, maxAgeSec, async () => {
    // Valor's "today" (1) / "yesterday" (2) are UTC days: from 7 PM Eastern on, "today" comes back EMPTY and the
    // shop's evening is under "yesterday". Pull both, so today's report (and dropping declines) works all evening.
    const [a, b] = await Promise.all([fetchTxns(reader, 1), fetchTxns(reader, 2)]);
    const seen = new Set(), list = [];
    for (const t of [...a, ...b]) if (!seen.has(t.key)) { seen.add(t.key); list.push(t); }
    list.declinedKeys = [...new Set([...(a.declinedKeys || []), ...(b.declinedKeys || [])])];
    await saveTxns(list);
    let batch = null;
    try {
      const b = await valor(reader, "openbatch", { limit: "1", offset: "0" });
      const d = b?.openBatchDetails?.[0];
      if (d) batch = { totalCents: cents(d.transaction_total_amount), count: Number(d.total_transactions) || 0 };
    } catch { /* optional cross-check */ }
    return { day: today(), count: list.filter(t => t.day === today()).length, batch, at: new Date().toISOString() };
  }, { maxWaitMs });
}
/** Every reader (or just one). One reader failing doesn't stop the others. */
export async function syncCardSales({ maxAgeSec = 300, maxWaitMs, reader = null } = {}) {
  const readers = valorReaders().filter(r => !reader || r.id === String(reader));
  const results = await Promise.all(readers.map(r => syncReader(r, { maxAgeSec, maxWaitMs }).then(v => ({ r, v }), e => ({ r, e }))));
  return {
    count: results.reduce((a, x) => a + (x.v?.value?.count || 0), 0),
    fresh: results.some(x => x.v?.fresh),
    batches: results.filter(x => x.v?.value?.batch).map(x => ({ reader: x.r.id, name: x.r.name, ...x.v.value.batch })),
    at: results.map(x => x.v?.value?.at).filter(Boolean).sort()[0] || null,
    errors: results.filter(x => x.e || x.v?.error).map(x => `${x.r.name}: ${x.e ? x.e.message : x.v.error}`),
  };
}
/** A past day straight from Valor, saved. Yesterday = date_filter 2; further back (Monday → Saturday)
 *  tries date_filter 3 (a wider recent range) and keeps only that day. What the app saved on that
 *  day (every 5 minutes) is the backup if Valor doesn't return it. */
export async function syncPastDay(day, reader = null) {
  const yesterday = new Date(Date.parse(today() + "T12:00:00Z") - 86400e3).toISOString().slice(0, 10);
  const errors = [];
  for (const r of valorReaders().filter(r => !reader || r.id === String(reader))) {
    try {
      const list = await fetchTxns(r, day === yesterday ? 2 : 3);
      const mine = list.filter(t => t.day === day); mine.declinedKeys = list.declinedKeys;
      await saveTxns(mine);
    } catch (e) { errors.push(e.message); }
  }
  return errors;
}

/** Admin "Test Valor": tries each reader a few ways and reports what Valor says (keys scrubbed). */
export async function valorDiagnose() {
  const scrub = (r, s) => String(s).split(r.appkey).join("•••").split(r.appid).join("•••").replace(/\s+/g, " ").slice(0, 220);
  let ip = null;
  try { ip = (await (await fetch("https://api.ipify.org?format=json", { signal: AbortSignal.timeout(4000) })).json()).ip; } catch {}
  const out = { serverIp: ip, readers: [] };
  for (const r of valorReaders()) {
    const tries = [
      ["openbatch (same as your PowerShell)", "openbatch", { limit: "200", offset: "0" }, {}],
      ["txnfetch today (same as your PowerShell)", "txnfetch", { date_filter: "1", limit: "200", offset: "0", version: "2" }, {}],
      ["txnfetch today, keys first", "txnfetch", { date_filter: "1", limit: "200", offset: "0", version: "2" }, { keysFirst: true }],
      ["txnfetch today, no User-Agent", "txnfetch", { date_filter: "1", limit: "200", offset: "0", version: "2" }, { headers: {} }],
      ["txnfetch today, without version", "txnfetch", { date_filter: "1", limit: "200", offset: "0" }, {}],
    ];
    const results = [];
    for (const [label, path, params, opts] of tries) {
      try {
        const { res, text } = await valorRaw(r, path, params, opts);
        let j = null; try { j = JSON.parse(text); } catch {}
        const rows = Array.isArray(j?.data) ? j.data.length : j?.openBatchDetails ? j.openBatchDetails.length : null;
        let epis = "";
        if (Array.isArray(j?.data) && j.data.length) {
          const f = epiFieldOf(j.data[0]);
          if (f) { const counts = {}; for (const t of j.data) { const e = String(t[f] ?? "?"); counts[e === String(r.epi) ? "this reader" : "…" + e.slice(-4)] = (counts[e === String(r.epi) ? "this reader" : "…" + e.slice(-4)] || 0) + 1; }
            epis = `${f}: ` + Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", "); }
          else epis = "no EPI field on rows (fields: " + Object.keys(j.data[0]).filter(k => !/CARD_?NUM|PAN|NAME|MASK|AUTH|TOKEN/i.test(k)).slice(0, 25).join(",") + ")";
        }
        results.push({ label, status: res.status, ok: res.ok && rows != null, rows, epis, says: res.ok && rows != null ? "" : scrub(r, j?.message || j?.msg || j?.error || text) });
      } catch (e) { results.push({ label, status: 0, ok: false, says: scrub(r, e.message) }); }
    }
    // What the status-like fields say, over the last few days (date_filter 3) — values only, long digit runs masked.
    try {
      const { text } = await valorRaw(r, "txnfetch", { date_filter: "3", limit: "200", offset: "0", version: "2" }, {});
      const rows = (JSON.parse(text)?.data || []);
      const seen = {};
      for (const t of rows) for (const k of statusFields(t)) { const v = String(t[k] ?? "").replace(/\d{4,}/g, "#").slice(0, 40); (seen[k] ||= {})[v] = (seen[k][v] || 0) + 1; }
      const lines = Object.entries(seen).map(([k, vals]) => `${k}: ` + Object.entries(vals).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([v, n]) => `"${v}" ×${n}`).join(", "));
      results.push({ label: `status fields, last few days (${rows.length} rows, ${rows.filter(declined).length} counted as declined)`, status: 200, ok: true, rows: null,
        says: "", epis: lines.join("\n      ↳ ") || `no status-like fields (fields: ${rows[0] ? Object.keys(rows[0]).filter(k => !PRIVATE.test(k)).slice(0, 30).join(",") : "none"})` });
    } catch (e) { results.push({ label: "status fields", status: 0, ok: false, says: scrub(r, e.message) }); }
    // 🔎 Every refund / return row of the last few days, field by field (no card / name / auth fields; long numbers masked),
    // so a refund that was really DECLINED can be told apart from a real one.
    try {
      const { text } = await valorRaw(r, "txnfetch", { date_filter: "3", limit: "200", offset: "0", version: "2" }, {});
      const rows = (JSON.parse(text)?.data || []).filter(t => /REFUND|RETURN/i.test(String(t.TXN_TYPE || "")));
      const show = t => Object.keys(t).filter(k => !PRIVATE.test(k) && !/(^|_)EPI|TXN_?ID|TRANSACTION_?ID|RRN|REF_TXN|TRAN_NO|INVOICE|TOKEN/i.test(k))
        .map(k => `${k}=${String(t[k] ?? "").replace(/\d{6,}/g, "#").slice(0, 40)}`).join(" · ");
      results.push({ label: `refund rows, last few days (${rows.length})`, status: 200, ok: true, rows: null, says: "",
        epis: rows.map(t => `${declined(t) ? "[counted as declined] " : "[counted as REAL] "}${show(t)}`).join("\n      ↳ ") || "none" });
    } catch (e) { results.push({ label: "refund rows", status: 0, ok: false, says: scrub(r, e.message) }); }
    out.readers.push({ id: r.id, name: r.name, epiLast4: String(r.epi).slice(-4), appKeyLength: r.appkey.length, appIdLength: r.appid.length, results });
  }
  return out;
}

/** "Today" for card reports: on a Sunday (closed) it's Saturday, so "today" = Saturday and the previous day = Friday. */
export function cardToday(day = today()) {
  const d = new Date(day + "T12:00:00Z");
  if (d.getUTCDay() === 0) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
/** The previous business day (closed Sundays): Monday → Saturday. */
export function previousBusinessDay(day = today()) {
  const d = new Date(day + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - 1);
  if (d.getUTCDay() === 0) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/** One day's card sales from the saved snapshot. Voids are excluded; refunds subtract. */
export async function cardSalesFor(day, reader = null) {
  const rows = reader
    ? await db()`select * from card_txns where day = ${day} and reader = ${String(reader)} order by sort_at, time`
    : await db()`select * from card_txns where day = ${day} order by sort_at, time`;
  const names = Object.fromEntries((await namedReaders()).map(r => [r.id, r.name]));
  const txns = rows.map(r => ({ time: r.time, type: r.is_void || r.is_reversal ? "void" : r.type, amount: r.amount_cents, scheme: r.scheme, cardType: r.card_type,
    reader: names[r.reader] || `Reader ${r.reader}` }));
  const sales = txns.filter(t => t.type === "sale"), refunds = txns.filter(t => t.type === "refund"), voids = txns.filter(t => t.type === "void");
  const sum = l => l.reduce((a, t) => a + Math.abs(t.amount), 0);
  const byBrand = {};
  for (const t of sales) byBrand[t.scheme || "Other"] = (byBrand[t.scheme || "Other"] || 0) + Math.abs(t.amount);
  for (const t of refunds) byBrand[t.scheme || "Other"] = (byBrand[t.scheme || "Other"] || 0) - Math.abs(t.amount);
  return {
    day, txns,
    salesCount: sales.length, salesCents: sum(sales), refundCount: refunds.length, refundCents: sum(refunds), voidCount: voids.length,
    netCents: sum(sales) - sum(refunds),
    byBrand: Object.entries(byBrand).map(([brand, c]) => ({ brand, cents: c })).sort((a, b) => b.cents - a.cents),
  };
}
