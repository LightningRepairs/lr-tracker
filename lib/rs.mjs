// RepairShopr API client (server side only — the API key never reaches the browser).
// Docs: https://api-docs.repairshopr.com  — auth is "Authorization: Bearer <key>".
import { db } from "./db.mjs";
import { shopDate, today, startOfShopDayISO } from "./time.mjs";
import { decryptSecret } from "./secrets.mjs";
import crypto from "node:crypto";

export const RS_SUBDOMAIN = process.env.RS_SUBDOMAIN || "lightningrepair";
const BASE = process.env.RS_BASE_URL || `https://${RS_SUBDOMAIN}.repairshopr.com/api/v1`; // RS_BASE_URL: local testing only

export class RsError extends Error {}

// The DEFAULT key: the one saved in Admin Console → RepairShopr connection, or else Netlify's RS_API_KEY.
// Used for all reading, and for writes by anyone who doesn't have their own key.
let defaultKeyCache = { at: 0, key: null };
export function forgetDefaultKey() { defaultKeyCache = { at: 0, key: null }; }
export async function defaultKey() {
  if (Date.now() - defaultKeyCache.at < 30000) return defaultKeyCache.key;
  let key = null;
  try {
    const [row] = await db()`select value from settings where key = 'default_rs_api_key'`;
    key = row ? decryptSecret(row.value.enc) : null;
  } catch {}
  key = key || process.env.RS_API_KEY || null;
  defaultKeyCache = { at: Date.now(), key };
  return key;
}

// `key` = a specific person's API key (so RepairShopr records the change as them); omitted = default key.
// form = a URL-encoded string (some RS endpoints — worksheet answers — ignore JSON bodies and need form encoding).
export async function rs(path, { method = "GET", body, form, key } = {}) {
  key = key || await defaultKey();
  if (!key) throw new RsError("No RepairShopr API key — set the default key in Admin Console → RepairShopr connection (or RS_API_KEY in Netlify)");
  const res = await fetch(BASE + path, {
    method,
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json",
               "Content-Type": form != null ? "application/x-www-form-urlencoded; charset=UTF-8" : "application/json" },
    body: form != null ? form : body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) throw new RsError(`RepairShopr ${method} ${path} → HTTP ${res.status}: ${text.slice(0, 300)}`);
  return json;
}

// ---------- cache (rs_cache table) ----------
// Returns cached data if younger than ttlSec. Otherwise fetches — but if maxWaitMs is given and
// RepairShopr is slow, stops waiting and returns the older cached copy (marked stale) instead,
// so a page load never hangs on RepairShopr. (The scheduled refresh function keeps it current.)
const sleep = ms => new Promise(r => setTimeout(r, ms));
// 💸 Supabase bills egress (bytes read OUT of the database). The big cache rows (tickets, money, users…) are read
// many times a minute but change far less often, so each function instance keeps its own copy and only asks
// Postgres for the row's version — the full value is re-read only when it changed. The version is the content
// hash (vh) when known, else xmin (changes on every write).
// A refresh from RepairShopr that brings back IDENTICAL data only touches fetched_at (no re-save, no version change).
const memCache = new Map();   // key → { v, json }
const fromMem = (key, v) => { const m = memCache.get(key); return m && m.v === v ? JSON.parse(m.json) : undefined; };
const toMem = (key, v, value) => { if (v != null) memCache.set(key, { v, json: JSON.stringify(value) }); return value; };
// Timing / bookkeeping fields that don't change what anyone sees are left out of the hash.
const contentHash = v => crypto.createHash("sha1").update(JSON.stringify(v, (k, x) => (k === "fetchMs" || k === "at" ? undefined : x)) ?? "").digest("hex");
/** A cache row's value (null if none), read through the per-instance copy. */
export async function cacheValue(key, sql = db()) {
  const [m] = await sql`select coalesce(vh, xmin::text) as v from rs_cache where key = ${key}`;
  if (!m) { memCache.delete(key); return null; }
  const hit = fromMem(key, m.v);
  if (hit !== undefined) return hit;
  const [r] = await sql`select value, coalesce(vh, xmin::text) as v from rs_cache where key = ${key}`;
  return r ? toMem(key, r.v, r.value) : null;
}
export async function cached(key, ttlSec, loader, { maxWaitMs } = {}) {
  const sql = db();
  const [meta] = await sql`select coalesce(vh, xmin::text) as v, vh, extract(epoch from now() - fetched_at)::int as age from rs_cache where key = ${key}`;
  // The old value is only needed when it's still fresh, or as the fallback if RepairShopr fails / is slow.
  let old;
  const oldRow = async () => {
    if (!meta) return null;
    if (old === undefined) old = { value: await cacheValue(key, sql), age: meta.age };
    return old.value == null ? null : old;
  };
  if (meta && ttlSec > 0 && meta.age < ttlSec) { const row = await oldRow(); if (row) return { value: row.value, fresh: false, ageSec: row.age }; }
  const job = (async () => {
    const value = await loader();
    const h = contentHash(value);
    if (meta?.vh === h) {
      await sql`update rs_cache set fetched_at = now() where key = ${key}`;
    } else {
      await sql`insert into rs_cache (key, value, fetched_at, vh) values (${key}, ${sql.json(value)}, now(), ${h})
                on conflict (key) do update set value = excluded.value, fetched_at = now(), vh = excluded.vh`;
    }
    toMem(key, h, value);
    return value;
  })();
  job.catch(() => {}); // handled below; avoids unhandled-rejection noise if we stop waiting
  let outcome;
  try {
    outcome = await (maxWaitMs ? Promise.race([job.then(v => ({ v })), sleep(maxWaitMs).then(() => null)]) : job.then(v => ({ v })));
  } catch (e) {
    const row = await oldRow();
    if (row) return { value: row.value, fresh: false, ageSec: row.age, stale: true, error: e.message };
    throw e;
  }
  if (outcome) return { value: outcome.v, fresh: true, ageSec: 0 };
  const row = await oldRow();
  if (row) return { value: row.value, fresh: false, ageSec: row.age, stale: true, error: `RepairShopr took longer than ${maxWaitMs / 1000}s to answer` };
  throw new RsError(`RepairShopr took longer than ${maxWaitMs / 1000}s to answer — tickets will appear once the background refresh finishes (within a minute)`);
}
// 📌 Resolved tickets with NO invoice. Invoices the app already knows about (invoice_snap / invoice_lines) count
// first; the rest are asked from RepairShopr — each ticket at most once every 5 minutes, max 8 per page load.
// Returns the ids CONFIRMED to have no invoice (can't tell → not listed, so nobody gets nagged by mistake).
export async function ticketsWithoutInvoice(ids) {
  ids = [...new Set(ids.map(Number).filter(id => id > 0))];
  if (!ids.length) return new Set();
  const sql = db();
  const known = await sql`select ticket_id from invoice_snap where ticket_id = any(${ids}::bigint[])
                          union select ticket_id from invoice_lines where ticket_id = any(${ids}::bigint[])`;
  const has = new Set(known.map(r => Number(r.ticket_id)));
  const ask = ids.filter(id => !has.has(id)).slice(0, 8);
  const none = new Set();
  await Promise.all(ask.map(async id => {
    try {
      const { value } = await cached(`inv4t:${id}`, 300, async () => {
        const r = await rs(`/invoices?ticket_id=${id}`);
        return { has: (r?.invoices || []).some(i => Number(i.ticket_id) === id) };
      }, { maxWaitMs: 800 });
      if (value && value.has === false) none.add(id);
    } catch { /* can't tell — don't nag */ }
  }));
  if (ask.length) await sql`delete from rs_cache where key like 'inv4t:%' and fetched_at < now() - interval '2 days'`;
  return none;
}
export async function invalidate(key) { await db()`delete from rs_cache where key = ${key}`; }

/** After we change a ticket in RS (e.g. assign), patch our cached copy instead of re-pulling everything. */
export async function patchCachedTicket(ticketId, patch) {
  await db().begin(async tx => {
    const [row] = await tx`select value from rs_cache where key = 'tickets' for update`;
    if (!row) return;
    const t = (row.value.list || []).find(x => x.id === ticketId);
    if (!t) return;
    Object.assign(t, patch);
    await tx`update rs_cache set value = ${tx.json(row.value)}, vh = null where key = 'tickets'`;
  });
}

// ---------- normalizers (defensive — field names confirmed where noted) ----------
// Check-in notes don't count as working a ticket: RepairShopr's "Initial Issue" comment, and any note made
// in the first 10 minutes after the ticket was created.
export const CHECKIN_WINDOW_MS = 10 * 60 * 1000;
export function isCheckInNote(c, ticketCreatedAt) {
  if (/^\s*initial issue\s*$/i.test(String(c.subject || ""))) return true;
  const a = Date.parse(c.created_at), b = Date.parse(ticketCreatedAt || "");
  return Number.isFinite(a) && Number.isFinite(b) && a - b < CHECKIN_WINDOW_MS;
}
// Device serial / IMEI numbers typed into a ticket's custom fields, kept ONLY as one-way hashes (so the
// Android Cleaner can find the ticket for a plugged-in phone). No custom-field text is ever stored —
// those fields can hold customer passwords.
const SERIAL_FIELD = /serial|s\s*\/\s*n|imei|meid/i, NOT_SERIAL = /pass|pin|code|lock|pattern/i;
export const serialKey = v => String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
export const serialHash = v => crypto.createHash("sha256").update("lr-serial:" + serialKey(v)).digest("hex").slice(0, 24);
function serialHashes(props) {
  const out = new Set();
  for (const [k, v] of Object.entries(props && typeof props === "object" ? props : {})) {
    if (!SERIAL_FIELD.test(k) || NOT_SERIAL.test(k) || v == null || typeof v === "object") continue;
    for (const part of [String(v), ...String(v).split(/[\s,;\/|]+/)]) if (serialKey(part).length >= 5) out.add(serialHash(part));
  }
  return [...out];
}
export function normTicket(t) {
  return {
    id: t.id,                                   // internal id (used in RS URLs) — confirmed
    num: t.number,                              // public ticket number — confirmed
    subject: t.subject || "(no subject)",
    status: t.status || "",
    issueType: t.problem_type || null,          // RS "Issue Type" field
    rsUserId: t.user_id ?? t.user?.id ?? null,  // assigned tech
    customer: t.customer_business_then_name || t.customer?.business_then_name || t.customer?.fullname || "",
    updatedAt: t.updated_at || null,
    resolvedAt: t.resolved_at || null,          // set by RS when the ticket goes to Resolved
    dueDay: t.due_date ? shopDate(t.due_date) : null, // YYYY-MM-DD in shop time (day only — time of day ignored)
    dueAt: t.due_date || null,
    createdAt: t.created_at || null,
    serialHashes: serialHashes(t.properties),
    // RS users who left a comment/note on this ticket today (activity signal; no comment text is kept).
    noteByToday: [...new Set((t.comments || []).filter(c => c.created_at && shopDate(c.created_at) === today() && c.user_id != null && !isCheckInNote(c, t.created_at)).map(c => String(c.user_id)))],
  };
}
export function normUser(u) {
  if (Array.isArray(u)) return { id: u[0], name: String(u[1] ?? "") };          // /users returns [id, name] pairs
  return { id: u.id, name: u.full_name || [u.firstname, u.lastname].filter(Boolean).join(" ") || u.email || `User ${u.id}` };
}

// ---------- tickets ----------
// Page 1 first (to learn how many pages), then the rest 4 at a time so RS isn't hit all at once.
async function fetchAllPages(basePath, maxPages) {
  const sep = basePath.includes("?") ? "&" : "?";
  const first = await rs(`${basePath}${sep}page=1`);
  const out = [...(first?.tickets || [])];
  const total = Math.min(first?.meta?.total_pages || 1, maxPages);
  const pages = [];
  for (let p = 2; p <= total; p++) pages.push(p);
  while (pages.length) {
    const batch = pages.splice(0, 4);
    for (const r of await Promise.all(batch.map(p => rs(`${basePath}${sep}page=${p}`)))) out.push(...(r?.tickets || []));
  }
  return { tickets: out, meta: first?.meta || null };
}

async function loadTickets() {
  const started = Date.now();
  const open = await fetchAllPages(`/tickets?status=${encodeURIComponent("Not Closed")}`, 20);
  let resolved = { tickets: [] };
  try {
    resolved = await fetchAllPages(`/tickets?status=Resolved&resolved_after=${encodeURIComponent(startOfShopDayISO())}`, 4);
  } catch (e) { /* non-fatal: we just won't show resolved-today tickets */ }
  const t0 = today();
  const resolvedToday = resolved.tickets.filter(t => t.resolved_at && shopDate(t.resolved_at) === t0);
  const seen = new Set();
  const list = [];
  for (const t of [...open.tickets, ...resolvedToday]) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    list.push(normTicket(t));
  }
  return { list, openMeta: open.meta, fetchMs: Date.now() - started };
}

/** Open tickets + tickets resolved today, normalized. Page loads re-pull it once it's 20s old (the every-minute job also renews it). */
export const FRESH_SEC = 20;
export async function getTickets({ force = false, maxWaitMs } = {}) {
  // force = fetch now, but keep the old copy as a fallback if RS fails
  return cached("tickets", force ? 0 : FRESH_SEC, loadTickets, { maxWaitMs });
}

// ---------- money: today's payments + invoices ----------
// Neither endpoint has a "today" filter, so we read from the newest backwards until we're past today.
const num = v => (v == null || v === "" ? 0 : Number(v) || 0);
async function todaysPayments(t0) {
  const out = [];
  for (let page = 1; page <= 8; page++) {
    const r = await rs(`/payments?page=${page}`);
    const list = r?.payments || [];
    const dayOf = p => shopDate(p.applied_at && /^\d{4}-\d{2}-\d{2}$/.test(p.applied_at) ? p.applied_at + "T12:00:00Z" : (p.applied_at || p.created_at));
    const today = list.filter(p => dayOf(p) === t0);
    out.push(...today);
    // stop once a whole page is older than today (newest-first), or we ran out
    if (!list.length || list.every(p => dayOf(p) < t0) || page >= (r?.meta?.total_pages || 1)) break;
  }
  return out.map(p => ({ id: p.id, amount: num(p.payment_amount), method: p.payment_method || "Other", customer: p.customer?.fullname || p.customer?.business_then_name || "" }));
}
// Every invoice CHANGED today — including old invoices that got a line added today. (Money counts on the
// day each line was added, not the invoice's own date; the line items themselves are read in reports.mjs.)
async function todaysInvoices(t0) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const r = await rs(`/invoices?since_updated_at=${encodeURIComponent(startOfShopDayISO())}&page=${page}`);
    const list = r?.invoices || [];
    out.push(...list);
    if (!list.length || page >= (r?.meta?.total_pages || 1)) break;
  }
  return out.map(i => ({ id: i.id, number: i.number, total: num(i.total), subtotal: num(i.subtotal), tax: num(i.tax), userId: i.user_id ?? null, ticketId: i.ticket_id ?? null,
    updatedAt: i.updated_at || null, date: i.date ? String(i.date).slice(0, 10) : (i.created_at ? shopDate(i.created_at) : t0) }));
}
// Who each invoice's ticket is assigned to. Open + resolved-today tickets come from the tickets cache;
// older tickets invoiced today are looked up one by one (max 15 per pass) and remembered for the day.
async function invoiceTicketOwners(invoices, t0) {
  const sql = db();
  const tc = { value: await cacheValue("tickets", sql) };
  const mc = { value: await cacheValue("money", sql) };
  const fromList = new Map((tc?.value?.list || []).map(t => [String(t.id), t.rsUserId ?? null]));
  const remembered = mc?.value?.day === t0 ? (mc.value.extraOwners || {}) : {};
  const extraOwners = {};
  const missing = [];
  for (const i of invoices) {
    if (i.ticketId == null) continue;
    const k = String(i.ticketId);
    if (fromList.has(k)) continue;
    if (k in remembered) extraOwners[k] = remembered[k]; else if (!missing.includes(k)) missing.push(k);
  }
  const lookups = missing.slice(0, 15);
  while (lookups.length) {
    await Promise.all(lookups.splice(0, 5).map(async k => {
      try { const r = await rs(`/tickets/${k}`); const t = r?.ticket || r; extraOwners[k] = t?.user_id ?? t?.user?.id ?? null; } catch { /* next pass */ }
    }));
  }
  for (const i of invoices) {
    if (i.ticketId == null) continue;
    const k = String(i.ticketId);
    i.ticketUserId = fromList.has(k) ? fromList.get(k) : (extraOwners[k] ?? null);
  }
  return extraOwners;
}
/** Today's payments + invoices; page loads re-pull once 20s old (the every-minute job keeps it fresh too). */
export async function getMoney({ force = false, maxWaitMs } = {}) {
  return cached("money", force ? 0 : FRESH_SEC, async () => {
    const t0 = today();
    // Payments and invoices are independent: a key without payment permission still gets invoices (Reports never use payments).
    const [pr, invoices] = await Promise.all([todaysPayments(t0).then(v => ({ v }), e => ({ e })), todaysInvoices(t0)]);
    const extraOwners = await invoiceTicketOwners(invoices, t0);
    const paymentsError = pr.e ? (/HTTP 40[13]/.test(pr.e.message) ? "RepairShopr says this API key isn't allowed to view payments" : pr.e.message) : null;
    return { day: t0, payments: pr.v || [], paymentsError, invoices, extraOwners };
  }, { maxWaitMs });
}

// ---------- notes left today (any ticket) ----------
// RepairShopr's flat comment feed, filtered to comments written today. Only WHO commented on WHICH
// ticket is kept — no comment text. Tickets we don't already have get looked up (max 20 per pass).
export async function getNotesToday({ force = false, maxWaitMs } = {}) {
  return cached("notes_today", force ? 0 : FRESH_SEC * 3, async () => {
    const t0 = today(), since = encodeURIComponent(startOfShopDayISO());
    const raw = {}, byTicket = {};
    for (let page = 1; page <= 15; page++) {
      const r = await rs(`/ticket_comments?comment_created_after=${since}&per_page=100&page=${page}`);
      const list = r?.comments || [];
      for (const c of list) {
        if (c.user_id == null || !c.created_at || shopDate(c.created_at) !== t0) continue;   // skip system/auto messages
        if (/^\s*initial issue\s*$/i.test(String(c.subject || ""))) continue;              // the check-in note
        (raw[c.ticket_id] ||= []).push({ uid: String(c.user_id), at: c.created_at });
      }
      if (!list.length || page >= (r?.meta?.total_pages || 1)) break;
    }
    // Ticket details for ones not in the open/resolved-today list.
    const sql = db();
    const tc = { value: await cacheValue("tickets", sql) };
    const prev = { value: await cacheValue("notes_today", sql) };
    const known = new Set((tc?.value?.list || []).map(t => String(t.id)));
    const createdAt = new Map((tc?.value?.list || []).map(t => [String(t.id), t.createdAt]));
    const remembered = prev?.value?.day === t0 ? (prev.value.extra || {}) : {};
    const extra = {};
    const missing = [];
    for (const id of Object.keys(raw)) {
      if (known.has(id)) continue;
      if (remembered[id]) extra[id] = remembered[id]; else missing.push(id);
    }
    const look = missing.slice(0, 20);
    while (look.length) {
      await Promise.all(look.splice(0, 5).map(async id => {
        try { const r = await rs(`/tickets/${id}`); const t = normTicket(r?.ticket || r); extra[id] = { num: t.num, subject: t.subject, customer: t.customer, status: t.status, rsUserId: t.rsUserId, createdAt: t.createdAt }; }
        catch { /* next pass */ }
      }));
    }
    // Notes made in the first 10 minutes of a ticket's life are check-in notes — not counted.
    for (const [id, list] of Object.entries(raw)) {
      const made = createdAt.get(id) || extra[id]?.createdAt || null;
      for (const n of list) if (!isCheckInNote({ created_at: n.at }, made)) (byTicket[id] ||= new Set()).add(n.uid);
    }
    return { day: t0, notes: Object.fromEntries(Object.entries(byTicket).map(([k, v]) => [k, [...v]])), extra };
  }, { maxWaitMs });
}

/** RS users, cached 10 min. */
export async function getUsers({ force = false, maxWaitMs } = {}) {
  const r = await cached("users", force ? 0 : 600, async () => {
    const res = await rs(`/users`);
    const raw = res?.users || (Array.isArray(res) ? res : []);
    return raw.map(normUser).filter(u => u.id != null);
  }, { maxWaitMs });
  return r.value;
}

/** Times single calls to RS — for /api/health?rs=1. Returns counts/timing only, no ticket data. */
export async function probeRs() {
  const out = {};
  let t = Date.now();
  try {
    const r = await rs(`/tickets?status=${encodeURIComponent("Not Closed")}&page=1`);
    out.notClosedPage1 = { ms: Date.now() - t, ticketsOnPage: (r?.tickets || []).length, meta: r?.meta || null };
  } catch (e) { out.notClosedPage1 = { ms: Date.now() - t, error: e.message }; }
  t = Date.now();
  try {
    const r = await rs(`/users`);
    out.users = { ms: Date.now() - t, count: (r?.users || []).length };
  } catch (e) { out.users = { ms: Date.now() - t, error: e.message }; }
  return out;
}

/** A ticket's comments (for "left a note today"). Cached 60s per ticket. */
export async function getTicketComments(ticketId) {
  const { value } = await cached(`comments:${ticketId}`, 60, async () => {
    const r = await rs(`/tickets/${ticketId}`);
    const t = r?.ticket || r || {};
    return (t.comments || []).map(c => ({
      createdAt: c.created_at, userId: c.user_id ?? null, tech: c.tech || "", hidden: !!c.hidden,
    }));
  });
  return value;
}

export async function setTicketIssueType(ticketId, issueType, key) {
  return rs(`/tickets/${ticketId}`, { method: "PUT", body: { problem_type: issueType }, key });
}

export async function setTicketDueDate(ticketId, dueIso, key) {
  return rs(`/tickets/${ticketId}`, { method: "PUT", body: { due_date: dueIso }, key });
}

export async function setTicketStatus(ticketId, status, key) {
  return rs(`/tickets/${ticketId}`, { method: "PUT", body: { status }, key });
}
/** RepairShopr's ticket status list (Admin → Ticket settings). null if this account's API doesn't expose it. */
export async function ticketStatusList() {
  return (await cached("ticket_statuses", 6 * 3600, async () => {
    try {
      const r = await rs(`/tickets/settings`);
      const raw = r?.ticket_status_list || r?.statuses || r?.ticket_statuses || r?.settings?.ticket_status_list || null;
      const list = Array.isArray(raw) ? raw.map(x => (typeof x === "string" ? x : x?.name || x?.status || "")).filter(Boolean) : null;
      return { list };
    } catch (e) { return { list: null, error: e.message }; }
  })).value;
}

export async function assignTicket(ticketId, rsUserId, key) {
  return rs(`/tickets/${ticketId}`, { method: "PUT", body: { user_id: rsUserId }, key });
}

// ---------- RepairShopr ticket timers ----------
// A timer always belongs to whoever owns the key that started it.
export async function listTimers(params = {}, { maxPages = 8, key } = {}) {
  const qs = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const r = await rs(`/ticket_timers?${qs}${qs ? "&" : ""}page=${page}`, { key });
    out.push(...(r?.ticket_timers || []));
    if (!r?.meta || page >= (r.meta.total_pages || 1)) break;
  }
  return out;
}
export async function createTimer(ticketId, key) {        // starts (or resumes) MY timer on a ticket
  const r = await rs(`/ticket_timers`, { method: "POST", body: { ticket_id: ticketId }, key });
  return r?.ticket_timer || r;
}
export async function timerOp(timerId, op, key) {          // op: start | pause | stop
  const r = await rs(`/ticket_timers/${timerId}/${op}`, { method: "POST", key });
  return r?.ticket_timer || r;
}

/** Which RepairShopr user an API key belongs to. */
export async function whoIsKey(key) {
  const r = await rs(`/me`, { key });
  return { id: r?.user_id ?? null, name: r?.user_name || r?.user_email || "Unknown user" };
}

/** Posts a private (hidden, not emailed) comment. `tech` is the name RS shows on the comment. */
export async function postComment(ticketId, techName, body, key, subject = "Update") {
  return rs(`/tickets/${ticketId}/comment`, {
    method: "POST",
    body: { subject: String(subject || "Update").slice(0, 120), body, tech: techName, hidden: true, do_not_email: true },
    key,
  });
}
