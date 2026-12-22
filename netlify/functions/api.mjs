// All server endpoints for the Lightning Repairs tech tool, served at /api/*.
// Secrets live in Netlify environment variables: DATABASE_URL, SESSION_SECRET, RS_API_KEY
// (optional: RS_SUBDOMAIN, SHOP_TZ).
import crypto from "node:crypto";
import { db } from "../../lib/db.mjs";
import { signToken, verifyToken, signPublicToken, verifyPublicToken } from "../../lib/auth.mjs";
import { pinPeople, passwordLogin, pinLogin, changeOwn, setFirstPin, adminCredentials, checkUsername, checkPassword, SigninError,
         publicAccessInfo, setPublicPin, publicLogin, publicStillOn } from "../../lib/signin.mjs";
import { today, shopDate, shopOffset, shopTimeOfDay, startOfShopDayISO } from "../../lib/time.mjs";
import { effectiveDevice, creditedMinutes, repairMinutes, ticketBookMinutes, multiRepairMinutes, SPECIAL_COLS, subOk } from "../../lib/booktime.mjs";
import {
  getTickets, getUsers, assignTicket, setTicketIssueType, setTicketStatus, ticketStatusList, postComment, invalidate, patchCachedTicket, probeRs, RsError, RS_SUBDOMAIN,
  whoIsKey, defaultKey, forgetDefaultKey, setTicketDueDate, getMoney, listTimers, timerOp, getNotesToday, ticketsWithoutInvoice, cacheValue, rs,
} from "../../lib/rs.mjs";
import { encryptSecret, decryptSecret, last4 } from "../../lib/secrets.mjs";

// The logged-in person's own RepairShopr key, if they have one — so RS records the change as them.
// undefined → the default key is used.
const keyFor = me => decryptSecret(me.rs_api_key_enc) || undefined;
import { syncFromRs, DEFAULT_QUEUE_STATUSES } from "../../lib/sync.mjs";
import { syncTimers, syncTimersThrottled, rsTimerAction, rsTimerTotals } from "../../lib/timers.mjs";
import { ensureSchema } from "../../lib/migrate.mjs";
import { iosStoreUrl, ticketsForPhone, ticketByNumber, appInfo, cleanupNoteText, cleanRemoved, safeApps, editSafeApps, classifyApp, autoRules, editKeywords, rememberRemoved, forgetRemoved, checklistNoteText } from "../../lib/android.mjs";
import { consultConfig, searchProducts, setConsultProduct, openInvoice, billConsult } from "../../lib/consult.mjs";
import { getSchedule, callOff, undoCallOff, requestPto, cancelPto, decidePto, setScheduleCal, saveRobot } from "../../lib/schedule-api.mjs";
import { RS_ISSUE_TYPES, ISSUE_TYPE_TO_DEVICE } from "../../lib/booktime.mjs";
import { rulesOf, cleanRules, autoBookMap, autoBookFor } from "../../lib/autobook.mjs";
import { listWorksheets, saveWorksheets, addWorksheet, removeWorksheet, worksheetTemplates, worksheetRules, saveWorksheetRules } from "../../lib/worksheets.mjs";
import { DEFAULT_BT_RULES } from "../../lib/btrules-default.mjs";
import { buildReport, syncInvoiceSnaps, laborProducts, splitInvoice, rereadInvoices } from "../../lib/reports.mjs";
import { getAutoSettings, cleanAutoSettings, webhookInfo, setWebhook, sendCardReport, lastAutoRun, sendReportNow, discordReady, pingWebhook, getSendMessage, setSendMessage } from "../../lib/ccauto.mjs";
import { syncCardSales, syncPastDay, cardSalesFor, valorDiagnose, previousBusinessDay, cardToday, valorConfigured, valorReaders, namedReaders, ValorError } from "../../lib/valor.mjs";

// Time budgets so a page load always answers well inside Netlify's ~10s function limit.
const TICKETS_WAIT_MS = 4500, USERS_WAIT_MS = 3000;

export const config = { path: "/api/*" };

const POSITIONS = ["Technician", "Float", "Sales", "Assistant Manager", "Manager"];
const OFF_TODAY = "Off today";   // set by an admin on the Team tab: no book-time goal today (e.g. credited for a ticket closed while they're out)
// Daily goals per position, in minutes (null = no goal). Admin can change them; these are the defaults.
const DEFAULT_GOALS = {
  "Technician":        { book: 360, actual: 360 },
  "Float":             { book: 240, actual: 240 },
  "Sales":             null,
  "Assistant Manager": { book: 120, actual: 120 },
  "Manager":           null,
};
const OUTCOMES = ["diagnosis_completed", "diagnosis_incomplete", "repair_completed", "repair_incomplete"];
const PERSON_COLORS = ["var(--s1)", "var(--s2)", "var(--s3)", "var(--s4)", "var(--s5)", "#7a5af8", "#0f9fb5", "#b5651d"];

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
});
const ms = d => (d ? new Date(d).getTime() : null);
const dstr = d => (d == null ? null : (typeof d === "string" ? d.slice(0, 10) : shopDateFromDb(d)));
// DATE columns come back from postgres.js as JS Dates at UTC midnight — read them back as UTC.
function shopDateFromDb(d) { return new Date(d).toISOString().slice(0, 10); }

export default async (req, context) => {
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api/, "").replace(/\/+$/, "") || "/";
  try {
    if (req.method === "GET" && route === "/health") return json(await health(url.searchParams.get("rs") === "1"));
    // A plain link (new tab, no sign-in header): only ever redirects to apps.apple.com or a Google search.
    if (req.method === "GET" && route === "/ios/app-store") return new Response(null, { status: 302, headers: { Location: await iosStoreUrl(url.searchParams.get("bundle"), url.searchParams.get("name")), "Cache-Control": "public, max-age=86400" } });
    // 🔐 sign-in (no session yet)
    if (route.startsWith("/login")) {
      await ensureSchema();
      const who = { ip: context?.ip || req.headers.get("x-nf-client-connection-ip") || "unknown", ua: req.headers.get("user-agent") || "" };
      if (req.method === "GET" && route === "/login/people") return json(await pinPeople(url.searchParams.get("device")));
      const b = req.method === "POST" ? await req.json().catch(() => ({})) : {};
      // (The old 4-digit PIN sign-in and its first-time setup are gone: everyone signs in with email + password, then a 6-digit PIN.)
      if (req.method === "POST" && route === "/login/password") { const r = await passwordLogin(b, who); return json({ token: signToken(r.personId), ...r }); }
      if (req.method === "POST" && route === "/login/pin") { const r = await pinLogin(b, who); return json(r.public ? { token: signPublicToken(), public: true } : { token: signToken(r.personId), ...r }); }
      if (req.method === "POST" && route === "/login/public") { await publicLogin(b, who); return json({ token: signPublicToken(), public: true }); }
      throw new HttpError(404, "No such sign-in route");
    }

    await ensureSchema();
    // 🌐 Public access (other shops): ONLY these read-only routes — the Service Tools' lists. No RepairShopr, no writes.
    const bearer = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (verifyPublicToken(bearer)) {
      if (!(await publicStillOn())) throw new HttpError(401, "Public access was turned off");
      const pb = req.method === "POST" ? await req.json().catch(() => ({})) : {};
      if (req.method === "GET" && route === "/public/ping") return json({ public: true });
      if (req.method === "GET" && route === "/android/safe-apps") return json(await safeApps(url.searchParams.get("platform")));
      if (req.method === "GET" && route === "/android/auto-rules") return json(await autoRules(url.searchParams.get("platform")));
      if (req.method === "POST" && route === "/android/app-info") return json(await appInfo(pb.pkgs));
      throw new HttpError(403, "Not available with public access");
    }
    const me = await requireMe(req);
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};

    if (req.method === "GET" && route === "/state") return json(await stateFor(me, { force: url.searchParams.get("refresh") === "1" }));
    if (req.method === "GET" && route === "/schedule") return json(await getSchedule(me, { force: url.searchParams.get("refresh") === "1" }));
    if (req.method === "GET" && route === "/android/ticket-for-phone") return json(await ticketsForPhone({ imei: url.searchParams.get("imei"), serial: url.searchParams.get("serial") }));
    if (req.method === "GET" && route === "/android/safe-apps") return json(await safeApps(url.searchParams.get("platform")));
    if (req.method === "GET" && route === "/android/auto-rules") return json(await autoRules(url.searchParams.get("platform")));
    if (req.method === "GET" && route === "/android/ticket") return json({ ticket: await ticketByNumber(url.searchParams.get("num")) });
    if (req.method === "GET" && route === "/controller/tickets") return json({ tickets: await controllerTickets() });
    if (req.method === "GET" && route === "/controller/ticket") return json({ ticket: await controllerTicket(url.searchParams.get("num")) });
    if (req.method === "GET" && route === "/consult/config") return json(await consultConfig());
    if (req.method === "GET" && route === "/ticket-statuses") return json(await ticketStatuses());
    // 📋 Ticket worksheets (RepairShopr) — anyone signed in reads / fills them, using their own RS key when they have one.
    if (req.method === "GET" && route === "/worksheets") {
      const worksheets = await listWorksheets(url.searchParams.get("ticketId"), { key: keyFor(me) });   // learns templates first
      const [templates, rules] = await Promise.all([worksheetTemplates(), worksheetRules()]);
      return json({ worksheets, templates, rules });
    }
    if (req.method === "GET" && route === "/consult/open-invoice") return json(await openInvoice(url.searchParams.get("ticketId")));
    if (req.method === "POST") {
      switch (route) {
        case "/position":      return json(await setPosition(me, body));
        case "/me/signin":     return json(await changeOwn(me.id, body));
        case "/me/first-pin":  return json(await setFirstPin(me.id, body));
        case "/timer":         return json(await timerAction(me, body));
        case "/refurb":        return json(await refurbAction(me, body));
        case "/manual-time":   return json(await manualTime(me, body));
        case "/device":        return json(await setDevice(me, body));
        case "/outcome":       return json(await setOutcome(me, body));
        case "/note":          return json(await addNote(me, body));
        case "/assign":        return json(await assign(me, body));
        case "/issue-type":    return json(await setIssueType(me, body));
        case "/status":        return json(await setStatus(me, body));
        case "/credit":        return json(await setCredit(me, body));
        case "/diagnosis":     return json(await answerDiagnosis(me, body));
        case "/input/dismiss": return json(await dismissInput(me, body));
        case "/due":           return json(await setDueDate(me, body));
        case "/schedule/calloff":      return json(await callOff(me, body));
        case "/android/app-info":      return json(await appInfo(body.pkgs));
        case "/android/cleanup":       return json(await androidCleanup(me, body));
        case "/pctest/results":        return json(await pcTestResults(me, body));
        case "/controller/results":    return json(await controllerResults(me, body));
        case "/android/checklist":     return json(await androidChecklist(me, body));
        case "/android/forget-removed": return json(await forgetRemoved(body.pkg, body.platform));   // any staff, from the scanner
        case "/android/classify":      return json(await classifyApp(body, { admin: !!(me.is_admin || me.is_keyholder) }));   // anyone adds; only admins remove/move
        case "/consult/bill":          return json(await billConsult(me, body, { invoiceKey: keyFor(me) }));
        case "/worksheets/save":       return json(await saveWorksheets(body.ticketId, body.items, { userName: await rsNameOf(me), key: keyFor(me) }));
        case "/worksheets/add":        return json(await addWorksheet(body.ticketId, { templateId: body.templateId, title: body.title, key: keyFor(me) }));
        case "/worksheets/remove":
          if (!me.is_admin && !me.is_keyholder) throw new HttpError(403, "Only admins and keyholders can remove a worksheet");
          return json(await removeWorksheet(body.ticketId, body.wsId, { key: keyFor(me) }));
        case "/schedule/calloff-undo": return json(await undoCallOff(me, body));
        case "/schedule/pto":          return json(await requestPto(me, body));
        case "/schedule/pto-cancel":   return json(await cancelPto(me, body));
      }
      // 🔑 Admins + keyholders: Mobile Scanner list upkeep (remove/move apps, keywords, removed-before list).
      if (["/admin/android-keywords", "/admin/android-forget", "/admin/android-safe", "/admin/android-classify"].includes(route)) {
        if (!me.is_admin && !me.is_keyholder) throw new HttpError(403, "Admins and keyholders only");
        switch (route) {
          case "/admin/android-keywords":   return json(await editKeywords(body));
          case "/admin/android-forget":     return json(await forgetRemoved(body.pkg, body.platform));
          case "/admin/android-safe":       return json(await editSafeApps(body));
          case "/admin/android-classify":   return json(await classifyApp(body));
        }
      }
      if (route.startsWith("/admin/")) {
        if (!me.is_admin) throw new HttpError(403, "Admins only");
        switch (route) {
          case "/admin/booktime-cell":      return json(await setBookTimeCell(body));
          case "/admin/booktime-structure": return json(await editBookTimeStructure(body));
          case "/admin/booktime-import":    return json(await importBookTimes(me, body));
          case "/admin/booktime-undo-import": return json(await undoBookTimeImport());
          case "/admin/threshold":          return json(await setSetting("over_book_threshold_pct", Math.max(0, Math.round(Number(body.value) || 0))));
          case "/admin/manual-time-note":   return json(await setSetting("manual_time_note", !!body.on));
          case "/admin/role-goal":          return json(await setRoleGoal(body));
          case "/admin/labor-category":     return json(await setLaborCategory(body));
          case "/admin/show-team-book":     return json(await setSetting("show_team_book", !!body.on));
          case "/admin/reader-name":        return json(await setReaderName(body));
          case "/admin/notifications-seen": return json(await markNotificationsSeen(me, body));
          case "/admin/cc-auto":            await setSetting("cc_auto", cleanAutoSettings(body || {})); return json({ ok: true, settings: await getAutoSettings() });
          case "/admin/cc-auto-webhook":    try { return json({ ok: true, webhook: await setWebhook(body.url, body.which === "send" ? "send" : "auto") }); } catch (e) { throw new HttpError(400, e.message); }
          case "/admin/cc-send-message":    return json({ ok: true, message: await setSendMessage(body.message) });
          case "/admin/webhook-ping":       try { await pingWebhook(body.which === "send" ? "send" : "auto", me.name); return json({ ok: true }); } catch (e) { throw new HttpError(400, e.message); }
          case "/admin/cc-auto-test":       try { return json(await sendCardReport({ reason: "test", settings: body && body.settings ? cleanAutoSettings(body.settings) : undefined })); } catch (e) { throw new HttpError(400, e.message); }
          case "/admin/show-money":         return json(await setSetting("show_money", !!body.on));
          case "/admin/diag-min-total":     return json(await setSetting("diag_min_repair_total", Math.max(0, Math.round(Number(body.value) || 0))));
          case "/admin/open-hours":         return json(await setSetting("open_hours", cleanOpenHours(body)));
          case "/admin/revoke":             return json(await revokeCredit(me, body));
          case "/admin/diag-assign":        return json(await assignDiagnosis(me, body));
          case "/admin/position":           return json(await adminSetPosition(body));
          case "/admin/booktime-rules":     return json(await saveBtRules(body));
          case "/admin/worksheet-rules":    return json({ ok: true, rules: await saveWorksheetRules(body.rules) });
          case "/admin/booktime-reread":    return json(await btReread(body));
          case "/admin/eligible-statuses":  return json(await setSetting("diagnosis_eligible_statuses", (body.statuses || []).map(String).slice(0, 50)));
          case "/admin/queue-statuses":     return json(await setSetting("queue_statuses", (body.statuses || []).map(String).slice(0, 50)));
          case "/admin/person":             return json(await upsertPerson(me, body));
          case "/admin/person-delete":      return json(await deletePerson(me, body));
          case "/admin/person-key":         return json(await setPersonKey(body));
          case "/admin/default-key":        return json(await setDefaultKey(body));
          case "/admin/credentials":        return json(await adminCredentials(body));
          case "/admin/public-pin":         return json(await setPublicPin(body));
          case "/admin/consult-search":     return json(await searchProducts(body.q));
          case "/admin/consult-product":    return json(await setConsultProduct(body));
          case "/admin/pto-decide":         return json(await decidePto(me, body));
          case "/admin/schedule-cal":       return json(await setScheduleCal(body));
          case "/admin/gcal-robot":         return json(await saveRobot(body));
        }
      }
    }
    if (req.method === "GET" && route === "/admin/keys") {
      if (!me.is_admin) throw new HttpError(403, "Admins only");
      return json(await keysInfo());
    }
    if (req.method === "GET" && route === "/card-sales") return json(await cardSales(me, url.searchParams));
    if (req.method === "GET" && route === "/card-sales/info") return json(await cardSalesInfo(me));
    if (req.method === "POST" && route === "/card-sales/send") return json(await cardSalesSend(me, body));
    if (req.method === "GET" && route === "/admin/valor-test") {
      if (!me.is_admin) throw new HttpError(403, "Admins only");
      return json(await valorDiagnose());
    }
    if (req.method === "GET" && route === "/admin/report") {
      if (!me.is_admin) throw new HttpError(403, "Admins only");
      return json(await report(url.searchParams));
    }
    if (req.method === "GET" && route === "/admin/worksheets") {
      if (!me.is_admin) throw new HttpError(403, "Admins only");
      const [templates, rules] = await Promise.all([worksheetTemplates(), worksheetRules()]);
      return json({ templates, rules });
    }
    if (req.method === "GET" && route === "/admin/booktime-preview") {
      if (!me.is_admin) throw new HttpError(403, "Admins only");
      return json(await btPreview(url.searchParams));
    }
    if (req.method === "GET" && route === "/admin/booktime-backup") {
      if (!me.is_admin) throw new HttpError(403, "Admins only");
      const [b] = await db()`select value from settings where key = 'book_times_backup'`;
      return json(b?.value ? { at: b.value.at, by: b.value.by } : null);
    }
    if (req.method === "GET" && route === "/admin/public-access") {
      if (!me.is_admin) throw new HttpError(403, "Admins only");
      return json(await publicAccessInfo());
    }
    if (req.method === "GET" && route === "/admin/rs-check") {
      if (!me.is_admin) throw new HttpError(403, "Admins only");
      return json(await rsCheck());
    }
    throw new HttpError(404, `No route ${req.method} ${route}`);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    if (e instanceof RsError) return json({ error: e.message }, 502);
    if (e instanceof ValorError) return json({ error: e.message }, 502);
    if (e && Number.isInteger(e.status) && e.status >= 400 && e.status < 500) return json({ error: e.message, ...(e.extra || {}) }, e.status);
    console.error(e);
    return json({ error: e.message || "Server error" }, 500);
  }
};

/* ---------------- auth ---------------- */
// 💸 The database's change counter (see migrate.mjs → setupVersioning). null if it isn't set up.
async function dbVersion() {
  try { return (await db()`select v::text as v from lr_version where id = 1`)[0]?.v ?? null; } catch { return null; }
}
const meMemo = new Map();   // person id → { v, me } — the signed-in person's row, re-read only when something changed
async function requireMe(req) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const pid = verifyToken(token);
  if (!pid) throw new HttpError(401, "Not logged in");
  const v = await dbVersion();
  const m = meMemo.get(pid);
  if (v != null && m && m.v === v) return structuredClone(m.me);
  const [me] = await db()`select * from people where id = ${pid} and active`;
  if (!me) { meMemo.delete(pid); throw new HttpError(401, "Not logged in"); }
  if (v != null) meMemo.set(pid, { v, me: structuredClone(me) });
  return me;
}

// 💸 /state without re-reading everything: first the same RepairShopr refreshes a page load always triggered
// (each just a tiny check unless its copy is due), then the change counter. Nothing changed since this person's
// last answer → the same answer again from memory (with the current server time). Anything changed → rebuilt.
const stateMemo = new Map();   // person id → { key, at, data }
const STATE_MEMO_MAX_MS = 5 * 60 * 1000;   // rebuilt at least this often anyway
async function freshenFromRs() {
  const sync = await syncFromRs({ light: true, ticketsWaitMs: TICKETS_WAIT_MS, usersWaitMs: USERS_WAIT_MS });
  if (sync.rsError) return sync.rsError;
  try { await syncTimersThrottled(() => db()`select * from people order by sort, name`, { maxAgeSec: 20, maxWaitMs: 2500 }); } catch {}
  try { await getNotesToday({ maxWaitMs: 2000 }); } catch {}
  try { if ((await loadSettings(db())).showMoney) await getMoney({ maxWaitMs: 2500 }); } catch {}
  return null;
}
async function stateFor(me, { force = false } = {}) {
  let rsError = null;
  if (!force) { try { rsError = await freshenFromRs(); } catch (e) { rsError = e.message; } }
  const v = await dbVersion();
  const key = v == null ? null : `${v}|${today()}`;
  const m = stateMemo.get(me.id);
  if (!force && !rsError && key && m && m.key === key && Date.now() - m.at < STATE_MEMO_MAX_MS) return { ...m.data, serverNow: Date.now() };
  const data = await buildState(me, { force });
  if (key && !data.rsError) stateMemo.set(me.id, { key, at: Date.now(), data }); else stateMemo.delete(me.id);
  return data;
}

async function health(withRs) {
  const env = {
    DATABASE_URL: !!process.env.DATABASE_URL,
    SESSION_SECRET: (process.env.SESSION_SECRET || "").length >= 16,
    RS_API_KEY: !!process.env.RS_API_KEY,
  };
  let database = "ok";
  try {
    const [{ n }] = await db()`select count(*)::int as n from people`;
    database = `ok (${n} people)`;
  } catch (e) { database = `error: ${e.message}`; }
  const out = { env, database, rsSubdomain: RS_SUBDOMAIN, today: today() };
  if (withRs) out.repairshopr = await probeRs();
  return out;
}

/* ---------------- state ---------------- */
// Only the settings the page needs, re-read only when one changed (xmin = row version) — saves database egress.
const STATE_SETTING_KEYS = ["book_times", "book_time_rules", "over_book_threshold_pct", "diagnosis_eligible_statuses", "diag_min_repair_total",
  "open_hours", "manual_time_note", "show_money", "show_team_book", "role_goals", "queue_statuses"];
const settingsMem = new Map();   // key → { v, json }
async function loadSettings(sql) {
  const vers = await sql`select key, xmin::text as v from settings where key = any(${STATE_SETTING_KEYS})`;
  const s = {}, need = [];
  for (const r of vers) { const m = settingsMem.get(r.key); if (m && m.v === r.v) s[r.key] = JSON.parse(m.json); else need.push(r.key); }
  if (need.length) for (const r of await sql`select key, value, xmin::text as v from settings where key = any(${need})`) {
    s[r.key] = r.value; settingsMem.set(r.key, { v: r.v, json: JSON.stringify(r.value) });
  }
  return {
    bookTimes: s.book_times || {},
    // Auto book time keyword rules (Admin → Book Time Database → Auto-select rules). Defaults until first saved.
    btRules: rulesOf(s.book_time_rules), btRulesCustom: !!s.book_time_rules,
    overBookThresholdPct: Number(s.over_book_threshold_pct ?? 15),
    diagnosisEligibleStatuses: s.diagnosis_eligible_statuses || [],
    // Repair total needed to earn diagnosis credit AND repair credit on the same ticket.
    diagMinRepairTotal: Number(s.diag_min_repair_total ?? 119),
    // Shop open hours per weekday (0 = Sunday) + special dates — the "on pace" ticks run across them.
    openHours: openHoursOf(s.open_hours),
    manualTimeNote: s.manual_time_note === true,
    showMoney: s.show_money !== false,
    showTeamBook: s.show_team_book === true, // Team tab "Team book time" bar (off unless turned on)
    positions: POSITIONS,
    roleGoals: Object.fromEntries(POSITIONS.map(p => [p, s.role_goals && p in s.role_goals ? s.role_goals[p] : DEFAULT_GOALS[p]])), // Team tab "Today's money" panel (on by default)
    // Statuses that count as "in the queue" — only these show under "Your assigned tickets".
    queueStatuses: s.queue_statuses || DEFAULT_QUEUE_STATUSES,
  };
}

// force = the ⟳ Refresh button: pull from RepairShopr right now (waits a bit longer for it).
async function buildState(me, { force = false } = {}) {
  const sql = db();
  const t0 = today();
  const [sync, settings, attendanceRows] = await Promise.all([
    syncFromRs({ force, ticketsWaitMs: force ? 7000 : TICKETS_WAIT_MS, usersWaitMs: USERS_WAIT_MS }),
    loadSettings(sql),
    sql`select person_id, position from attendance where work_date = ${t0}`,
  ]);
  const { peopleRows, rsUsers, personByRsUser } = sync;
  let rsError = sync.rsError;
  // Timers: ⟳ forces a sync; otherwise page loads sync with RS once it's 20s old (short wait, then carry on).
  if (!rsError) {
    try { await syncTimersThrottled(peopleRows, { maxAgeSec: force ? 0 : 20, maxWaitMs: force ? 6000 : 2500 }); }
    catch (e) { if (force) rsError = `Timers: ${e.message}`; }
  }
  const rsList = sync.list;

  // Tickets not on RS's open list but touched today (e.g. resolved) still need to show up.
  const openIds = new Set(rsList.map(t => t.id));
  const extraIdRows = await sql`
    select ticket_id from work_log where work_date = ${t0}
    union select ticket_id from time_entries where work_date = ${t0}
    union select ticket_id from timers where state in ('running','paused')
    union select ticket_id from notes where work_date = ${t0}
    union select ticket_id from completions where work_date = ${t0}
    union select ticket_id from diag_prompts where state = 'pending' and created_at >= ${startOfShopDayISO()}
    union select ticket_id from push_log where work_date = ${t0}`;
  const extraIds = extraIdRows.map(r => Number(r.ticket_id)).filter(id => id > 0 && !openIds.has(id));
  const ids = [...openIds, ...extraIds];

  const [stateRows, workRows, assignRows, noteRows, timerRows, totalRows, todayRows, bookTodayRows, spentTodayRows, runningRows, queueRows, promptRows, diagCreditRows, appNoteRows, moneyCache, pushTodayRows] = await Promise.all([
    sql`select * from ticket_state where ticket_id = any(${ids}::bigint[])`,
    sql`select * from work_log where ticket_id = any(${ids}::bigint[]) and work_date = ${t0}`,
    sql`select * from assignment_log where ticket_id = any(${ids}::bigint[]) and work_date = ${t0}`,
    sql`select ticket_id, person_id, created_at from notes where ticket_id = any(${ids}::bigint[]) and work_date = ${t0}`,
    sql`select * from timers where ticket_id = any(${ids}::bigint[]) and state <> 'idle'`,
    sql`select ticket_id, person_id, sum(seconds)::int as s from time_entries where ticket_id = any(${ids}::bigint[]) group by 1,2`,
    sql`select ticket_id, person_id, sum(seconds)::int as s from time_entries where ticket_id = any(${ids}::bigint[]) and work_date = ${t0} group by 1,2`,
    sql`select c.*, coalesce(json_agg(json_build_object('personId', s.person_id, 'pct', s.pct) order by s.pct desc) filter (where s.person_id is not null), '[]') as shares
        from completions c left join credit_shares s on s.ticket_id = c.ticket_id and s.work_date = c.work_date
        where c.work_date = ${t0} group by c.ticket_id, c.work_date`,
    sql`select person_id, sum(seconds)::int as s from time_entries where work_date = ${t0} group by 1`,
    sql`select person_id, ticket_id, running_since from timers where state = 'running'`,
    sql`select ticket_id, person_id from queue_log where ticket_id = any(${ids}::bigint[]) and work_date = ${t0}`,
    sql`select * from diag_prompts where state = 'pending' and created_at >= ${startOfShopDayISO()}`,   // answer the same day or lose it
    sql`select ticket_id, person_id, credited_minutes::int as m from work_log where work_date = ${t0} and outcome = 'diagnosis_completed'`,
    sql`select distinct person_id from notes where work_date = ${t0}`,
    cacheValue("money", sql).then(value => [{ value }]),
    sql`select ticket_id, person_id, to_status, created_at from push_log where work_date = ${t0}`,
  ]);
  // Refurbs: mine (open + done today) with their timers; everyone's done-today minutes count as book time.
  const [myRefurbRows, refurbDoneRows] = await Promise.all([
    sql`select r.*, t.state as timer_state, t.running_since,
           (select coalesce(sum(seconds),0)::int from time_entries e where e.ticket_id = -r.id and e.person_id = r.person_id) as spent
        from refurbs r left join timers t on t.ticket_id = -r.id and t.person_id = r.person_id
        where r.person_id = ${me.id} and r.state = 'open' order by r.created_at`,
    sql`select * from refurbs where state = 'done' and done_date = ${t0}`,
  ]);

  const stateById = new Map(stateRows.map(r => [Number(r.ticket_id), r]));
  // Today's completions: worth the picked repair type's minutes (0 until one is picked).
  const issueTypeById = new Map(rsList.map(t => [t.id, t.issueType]));
  // Pending diagnosis questions — only while the ticket still sits in a diagnosis status and diagnosis is unclaimed.
  const diagSet = new Set(settings.diagnosisEligibleStatuses.map(x => String(x).trim().toLowerCase()));
  const statusById = new Map(rsList.map(t => [t.id, t.status]));
  const promptBy = new Map();
  for (const pr of promptRows) {
    const id = Number(pr.ticket_id);
    if (stateById.get(id)?.diagnosis_locked) continue;
    if (!diagSet.has(String(statusById.get(id) || "").trim().toLowerCase())) continue;
    promptBy.set(id, { id: Number(pr.id), personId: pr.person_id, fromStatus: pr.from_status, toStatus: pr.to_status, at: ms(pr.created_at) });
  }
  // ⚡ Auto book time from each ticket's invoice lines — used wherever nobody picked a repair type by hand.
  let autoBy = new Map();
  try {
    autoBy = await autoBookMap(sql, ids, { bookTimes: settings.bookTimes, rules: settings.btRules,
      issueTypeOf: id => issueTypeById.get(id) ?? stateById.get(id)?.rs_problem_type, stateOf: id => stateById.get(id) });
  } catch (e) { console.warn("auto book time", e.message); }
  const completionBy = new Map();
  for (const c of bookTodayRows) {
    const id = Number(c.ticket_id);
    const ts = stateById.get(id);
    let mins = c.book_minutes || 0;   // refurbs (id < 0): frozen when completed
    if (c.revoked) mins = 0;          // 🚫 an admin took this ticket's book time away
    else if (id > 0) {
      const dev = effectiveDevice(issueTypeById.get(id) ?? ts?.rs_problem_type, ts);
      mins = dev.repairType ? ticketBookMinutes(settings.bookTimes, dev, dev.repairType, ts?.addons || []) : (autoBy.get(id)?.minutes ?? 0);
    }
    if (id > 0 || c.revoked) { if (c.book_minutes !== mins) await sql`update completions set book_minutes = ${mins} where ticket_id = ${id} and work_date = ${t0}`; }
    completionBy.set(id, {
      resolvedAt: ms(c.resolved_at), assignedPerson: c.assigned_person || null, primaryPerson: c.primary_person || null,
      assignedRsUser: c.assigned_rs_user != null ? Number(c.assigned_rs_user) : null,
      bookMinutes: mins, shares: c.shares || [], revoked: !!c.revoked,
    });
  }
  // 📌 Needs your input: resolved today with no invoice (unless someone said none is needed).
  try {
    const dis = await sql`select ticket_id, kind from input_dismiss where ticket_id = any(${[...completionBy.keys()]}::bigint[])`;
    for (const d of dis) { const c = completionBy.get(Number(d.ticket_id)); if (c) (c.dismissed ||= []).push(d.kind); }
    const check = [...completionBy.entries()].filter(([id, c]) => id > 0 && !(c.dismissed || []).includes("invoice")).map(([id]) => id);
    const none = await ticketsWithoutInvoice(check);
    for (const id of none) completionBy.get(id).noInvoice = true;
  } catch (e) { console.warn("invoice check", e.message); }
  const group = (rows) => { const m = new Map(); for (const r of rows) { const k = Number(r.ticket_id); if (!m.has(k)) m.set(k, []); m.get(k).push(r); } return m; };
  const pushBy = group(pushTodayRows);
  const workBy = group(workRows), assignBy = group(assignRows), notesBy = group(noteRows), timersBy = group(timerRows), queueBy = group(queueRows);
  const totalBy = group(totalRows), todayBy = group(todayRows);

  const baseTickets = [
    ...rsList,
    ...extraIds.map(id => {
      const s = stateById.get(id) || {};
      return { id, num: s.rs_number ? Number(s.rs_number) : null, subject: s.rs_subject || `Ticket ${id}`, status: s.rs_status || "", issueType: s.rs_problem_type || null, rsUserId: s.rs_user_id ?? null, customer: s.rs_customer || "", notOpen: true };
    }),
  ];

  const tickets = baseTickets.map(t => {
    const s = stateById.get(t.id) || {};
    const timers = {};
    for (const r of timersBy.get(t.id) || []) timers[r.person_id] = { state: r.state, runningSince: ms(r.running_since), totalSec: 0, todaySec: 0 };
    for (const r of totalBy.get(t.id) || []) (timers[r.person_id] ||= { state: "idle", runningSince: null, totalSec: 0, todaySec: 0 }).totalSec = r.s;
    for (const r of todayBy.get(t.id) || []) (timers[r.person_id] ||= { state: "idle", runningSince: null, totalSec: 0, todaySec: 0 }).todaySec = r.s;
    return {
      id: t.id, num: t.num, subject: t.subject, status: t.status, issueType: t.issueType, customer: t.customer || "",
      dueDay: t.dueDay || null, createdAt: t.createdAt || null,
      notOpen: !!t.notOpen,
      assignedRsUserId: t.rsUserId ?? null,
      assignedTo: t.rsUserId != null ? (personByRsUser.get(String(t.rsUserId)) || null) : null,
      deviceOverrideCategory: s.device_category || null,
      deviceOverrideSubtype: s.device_subtype || null,
      deviceRow: s.device_row || null,
      repairType: s.repair_type || null,
      addons: Array.isArray(s.addons) ? s.addons : [],
      autoBook: autoBy.get(t.id) || null,
      diagnosisClaimedBy: s.diagnosis_claimed_by || null, diagnosisClaimedAt: dstr(s.diagnosis_claimed_at),
      diagnosisLocked: !!s.diagnosis_locked, preDiagnosed: !!s.pre_diagnosed,
      repairClaimedBy: s.repair_claimed_by || null, repairClaimedAt: dstr(s.repair_claimed_at),
      repairLocked: !!s.repair_locked,
      workLog: (workBy.get(t.id) || []).map(w => ({ personId: w.person_id, date: dstr(w.work_date), outcome: w.outcome, creditedMinutes: w.credited_minutes, loggedAt: ms(w.logged_at), revoked: w.revoked_minutes != null })),
      assignmentLog: (assignBy.get(t.id) || []).map(a => ({ personId: a.person_id, date: dstr(a.work_date) })),
      notes: (notesBy.get(t.id) || []).map(n => ({ author: n.person_id, date: t0, at: ms(n.created_at) })),
      queuedToday: (queueBy.get(t.id) || []).map(q => q.person_id), // people who had it in their queue today
      pushedToday: (pushBy.get(t.id) || []).map(p => ({ personId: p.person_id, at: ms(p.created_at), toStatus: p.to_status })),
      completion: completionBy.get(t.id) || null,
      diagPrompt: promptBy.get(t.id) || null,
      timers,
    };
  });

  // RepairShopr timers (mirrored in rs_timers) count toward time spent, same as the app's own timer.
  const ticketById = new Map(tickets.map(t => [t.id, t]));
  let rsTimerRows = [];
  try { rsTimerRows = await rsTimerTotals(ids); } catch (e) { console.warn("rs timers", e.message); }
  for (const r of rsTimerRows) {
    const pid = r.rsUserId != null ? personByRsUser.get(r.rsUserId) : null;
    const t = pid && ticketById.get(r.ticketId);
    if (!t) continue;
    const x = (t.timers[pid] ||= { state: "idle", runningSince: null, totalSec: 0, todaySec: 0 });
    x.totalSec += r.seconds; if (r.today) x.todaySec += r.seconds;
    x.rs = true;
    if (r.status === "running") { x.state = "running"; x.runningSince = ms(r.fetchedAt); }
    else if (r.status === "paused" && x.state !== "running") x.state = "paused";
    else if (r.status === "stopped" && x.state === "idle") x.state = "logged";
  }

  // Finished-today refurbs ride along as tickets (id = -refurb id) so they show in Completed tickets
  // (My Day + Team) with the same credit editor. They're never "open", so they're never in a queue.
  if (refurbDoneRows.length) {
    const negIds = refurbDoneRows.map(r => -Number(r.id));
    const [rfTotal, rfToday] = await Promise.all([
      sql`select ticket_id, person_id, sum(seconds)::int as s from time_entries where ticket_id = any(${negIds}::bigint[]) group by 1,2`,
      sql`select ticket_id, person_id, sum(seconds)::int as s from time_entries where ticket_id = any(${negIds}::bigint[]) and work_date = ${t0} group by 1,2`,
    ]);
    for (const r of refurbDoneRows) {
      const id = -Number(r.id);
      const timers = {};
      for (const x of rfTotal) if (Number(x.ticket_id) === id) (timers[x.person_id] ||= { state: "idle", runningSince: null, totalSec: 0, todaySec: 0 }).totalSec = x.s;
      for (const x of rfToday) if (Number(x.ticket_id) === id) (timers[x.person_id] ||= { state: "idle", runningSince: null, totalSec: 0, todaySec: 0 }).todaySec = x.s;
      const label = String(r.label || "").replace(/^#/, "");
      tickets.push({
        id, isRefurb: true, refurbId: Number(r.id), refurbOwner: r.person_id, num: null, subject: label ? `Refurb #${label}` : "Refurb",
        status: "Resolved", issueType: r.issue_type, customer: "", notOpen: true, dueDay: null,
        assignedTo: r.person_id, assignedRsUserId: null, deviceOverrideSubtype: r.subtype || null, deviceRow: r.model || null,
        repairType: null, addons: [], label: r.label, model: r.model, subtype: r.subtype, repairs: r.repairs || [], bookMinutes: r.book_minutes,
        state: "done", doneAt: ms(r.done_at), workLog: [], assignmentLog: [], notes: [], queuedToday: [],
        completion: completionBy.get(id) || null, diagPrompt: null, timers,
      });
    }
  }

  const personToday = {};
  for (const p of peopleRows) personToday[p.id] = { bookSec: 0, spentSec: 0, runningSince: null, runningTicketId: null };
  // 📖 Admins also get WHAT makes up each person's book time (Team book time → click a name): one line per ticket.
  const bookItems = me.is_admin ? {} : null;
  const addItem = (pid, item) => { if (bookItems) (bookItems[pid] ||= []).push(item); };
  // + diagnosis credits claimed today
  for (const r of diagCreditRows) if (personToday[r.person_id]) {
    personToday[r.person_id].bookSec += (r.m || 0) * 60;
    addItem(r.person_id, { ticketId: Number(r.ticket_id), kind: "diagnosis", sec: (r.m || 0) * 60 });
  }
  // Book time = each ticket resolved today, worth its repair type's minutes, split by credit shares.
  for (const [id, c] of completionBy) {
    for (const sh of c.shares) if (personToday[sh.personId]) {
      const sec = Math.round((c.bookMinutes || 0) * 60 * sh.pct / 100);
      personToday[sh.personId].bookSec += sec;
      addItem(sh.personId, { ticketId: id, kind: id < 0 ? "refurb" : "repair", sec, pct: sh.pct, fullSec: (c.bookMinutes || 0) * 60, revoked: !!c.revoked });
    }
  }
  for (const r of spentTodayRows) if (personToday[r.person_id]) personToday[r.person_id].spentSec = r.s;
  for (const r of runningRows) if (personToday[r.person_id]) { personToday[r.person_id].runningSince = ms(r.running_since); personToday[r.person_id].runningTicketId = Number(r.ticket_id); }
  for (const r of rsTimerRows) {
    const pid = r.rsUserId != null ? personByRsUser.get(r.rsUserId) : null;
    if (!pid || !personToday[pid]) continue;
    if (r.today) personToday[pid].spentSec += r.seconds;
    if (r.status === "running") { personToday[pid].runningSince = ms(r.fetchedAt); personToday[pid].runningTicketId = r.ticketId; }
  }

  // Who has shown up today (Team tab lists only them). Any one signal is enough.
  const activeToday = {};
  const mark = (pid, why) => { if (pid && personToday[pid]) (activeToday[pid] ||= new Set()).add(why); };
  for (const a of attendanceRows) if (a.position !== OFF_TODAY) mark(a.person_id, "logged in");
  for (const t of rsList) for (const uid of t.noteByToday || []) mark(personByRsUser.get(uid), "RepairShopr note");
  // 📝 Every ticket someone left a note on today (RepairShopr comment feed + notes made in the app).
  const notedToday = [];
  try {
    const nt = (await getNotesToday({ force, maxWaitMs: force ? 6000 : 2000 })).value;
    const byTicket = {};
    if (nt?.day === t0) for (const [tid, uids] of Object.entries(nt.notes)) {
      const set = (byTicket[tid] ||= { people: new Set(), others: new Set() });
      for (const uid of uids) { const pid = personByRsUser.get(String(uid)); if (pid) set.people.add(pid); else set.others.add(String(uid)); }
    }
    for (const t of rsList) for (const uid of t.noteByToday || []) {   // belt and braces: comments embedded in the ticket list
      const pid = personByRsUser.get(uid); const set = (byTicket[t.id] ||= { people: new Set(), others: new Set() });
      if (pid) set.people.add(pid); else set.others.add(uid);
    }
    for (const r of await sql`select distinct ticket_id, person_id from notes where work_date = ${t0}`) {
      (byTicket[r.ticket_id] ||= { people: new Set(), others: new Set() }).people.add(r.person_id);
    }
    const rsName = uid => rsUsers.find(u => String(u.id) === String(uid))?.name || `RS user ${uid}`;
    for (const [tid, v] of Object.entries(byTicket)) {
      if (!v.people.size) continue;
      for (const pid of v.people) mark(pid, "RepairShopr note");
      const ex = nt?.extra?.[tid];
      notedToday.push({ ticketId: Number(tid), people: [...v.people], others: [...v.others].map(rsName),
        ticket: ex ? { num: ex.num, subject: ex.subject, customer: ex.customer, status: ex.status,
                       assignedTo: ex.rsUserId != null ? (personByRsUser.get(String(ex.rsUserId)) || null) : null } : null });
    }
  } catch (e) { console.warn("notes today", e.message); }
  for (const r of appNoteRows) mark(r.person_id, "note");
  for (const [pid, p] of Object.entries(personToday)) if (p.spentSec > 0 || p.runningSince) mark(pid, "timer");
  for (const c of completionBy.values()) for (const sh of c.shares) mark(sh.personId, "credit");
  for (const r of diagCreditRows) mark(r.person_id, "credit");
  for (const r of refurbDoneRows) mark(r.person_id, "refurb");
  const mc = moneyCache[0]?.value;
  if (mc?.day === t0) for (const i of mc.invoices || []) mark(i.userId != null ? personByRsUser.get(String(i.userId)) : null, "invoice");
  mark(me.id, "logged in");

  // 📊 Team stats per person (ticket ids; refurbs are -refurb id):
  //   Resolved   = primary on a resolved ticket or a finished refurb.
  //   Diagnosed  = claimed diagnosis credit.
  //   Pushed     = resolved + diagnosed + moved from the queue to a waiting status (even with no diagnosis claimed).
  //   Interacted = pushed + left a note + holds any share of the credit (each ticket once).
  const teamStats = {};
  const statTickets = {};   // short info for tickets in the lists that aren't in today's ticket list
  {
    const st = pid => (teamStats[pid] ||= { resolved: new Set(), diagnosed: new Set(), pushed: new Set(), interacted: new Set() });
    const [pushRows, diagRows] = await Promise.all([
      sql`select ticket_id, person_id, to_status from push_log where work_date = ${t0}`,
      sql`select ticket_id, person_id from work_log where work_date = ${t0} and outcome = 'diagnosis_completed'`,
    ]);
    for (const [id, c] of completionBy) {
      if (c.primaryPerson && c.shares.some(sh => sh.personId === c.primaryPerson)) st(c.primaryPerson).resolved.add(id);
      for (const sh of c.shares) st(sh.personId).interacted.add(id);
    }
    for (const r of diagRows) st(r.person_id).diagnosed.add(Number(r.ticket_id));
    for (const r of pushRows) st(r.person_id).pushed.add(Number(r.ticket_id));
    for (const n of notedToday) for (const pid of n.people) st(pid).interacted.add(n.ticketId);
    for (const x of Object.values(teamStats)) {
      for (const id of [...x.resolved, ...x.diagnosed]) x.pushed.add(id);
      for (const id of x.pushed) x.interacted.add(id);
    }
    const known = new Set(tickets.map(t => t.id));
    const missing = [...new Set(Object.values(teamStats).flatMap(x => [...x.interacted]))].filter(id => !known.has(id));
    const noteInfo = new Map(notedToday.filter(n => n.ticket).map(n => [n.ticketId, n.ticket]));
    const stRows = missing.length ? await sql`select ticket_id, rs_number, rs_subject, rs_status, rs_customer from ticket_state where ticket_id = any(${missing}::bigint[])` : [];
    for (const r of stRows) statTickets[Number(r.ticket_id)] = { num: r.rs_number ? Number(r.rs_number) : null, subject: r.rs_subject || "", status: r.rs_status || "", customer: r.rs_customer || "" };
    for (const id of missing) if (!statTickets[id] && noteInfo.has(id)) { const t = noteInfo.get(id); statTickets[id] = { num: t.num, subject: t.subject, status: t.status, customer: t.customer || "" }; }
  }
  const teamStatsOut = Object.fromEntries(Object.entries(teamStats).map(([pid, x]) => [pid, Object.fromEntries(Object.entries(x).map(([k, v]) => [k, [...v]]))]));

  // 💰 Today's money (Team tab): payments received + invoiced, split by who created each invoice.
  let money = null;
  if (settings.showMoney) try {
    const m = (await getMoney({ force, maxWaitMs: force ? 6000 : 2500 })).value;
    if (m && m.day === t0) {
      const nameOfRs = uid => {
        const pid = uid != null ? personByRsUser.get(String(uid)) : null;
        if (pid) return { personId: pid, name: peopleRows.find(p => p.id === pid)?.name || pid };
        const u = rsUsers.find(x => String(x.id) === String(uid));
        return { personId: null, name: u ? u.name : (uid != null ? `RS user ${uid}` : "Unknown") };
      };
      const byMethod = {}, byWho = {};
      for (const p of m.payments) byMethod[p.method] = (byMethod[p.method] || 0) + p.amount;
      // Value ADDED to invoices today: every line added today (on any invoice, however old), for whoever added it.
      // Bench fees / lines with no one recorded count for no one. Lines show up within about a minute.
      const lines = await sql`select * from invoice_lines where day = ${t0} and not deposit`;
      let addedTotal = 0;
      const invoicesTouched = new Set();
      for (const l of lines) {
        const amt = Number(l.price) * Number(l.qty);
        addedTotal += amt; invoicesTouched.add(String(l.invoice_id));
        const w = nameOfRs(l.user_id), k = w.personId || w.name;
        (byWho[k] ||= { ...w, total: 0, subtotal: 0, count: 0, _inv: new Set() });
        byWho[k].subtotal += amt; byWho[k].total += amt; byWho[k]._inv.add(String(l.invoice_id));
      }
      for (const w of Object.values(byWho)) { w.count = w._inv.size; delete w._inv; }
      money = {
        paymentsTotal: m.payments.reduce((a, p) => a + p.amount, 0), paymentsCount: m.payments.length, paymentsError: m.paymentsError || null,
        byMethod: Object.entries(byMethod).map(([method, amount]) => ({ method, amount })).sort((a, b) => b.amount - a.amount),
        addedTotal, lineCount: lines.length, invoiceCount: invoicesTouched.size,
        byWho: Object.values(byWho).sort((a, b) => b.total - a.total),
      };
    }
  } catch (e) { console.warn("money", e.message); }

  let cardReaders = [], notifications = null, ccAuto = null;
  if (me.is_admin) {
    try { cardReaders = await namedReaders(); } catch {}
    try { ccAuto = { settings: await getAutoSettings(), webhook: await webhookInfo("auto"), sendWebhook: await webhookInfo("send"), sendMessage: await getSendMessage(), last: await lastAutoRun() }; } catch (e) { console.warn("cc auto", e.message); }
    try { notifications = await notificationsFor(me); } catch (e) { console.warn("notifications", e.message); }
  }
  return {
    money,
    cardReaders,
    notifications,
    ccAuto,
    me: me.id,
    today: t0,
    serverNow: Date.now(),
    rsSubdomain: RS_SUBDOMAIN,
    rsError,
    people: peopleRows.map(p => ({
      id: p.id, name: p.name, initials: p.initials, color: p.color, isAdmin: p.is_admin, isKeyholder: !!p.is_keyholder,
      positions: p.positions || [],
      defaultPosition: (p.positions || []).includes(p.default_position) ? p.default_position : ((p.positions || [])[0] || null),
      rsUserId: p.rs_user_id != null ? Number(p.rs_user_id) : null,
      hasPin: !!p.pin_hash, active: p.active, hasKey: !!p.rs_api_key_enc,
      ...(me.is_admin ? { username: p.username || "", hasPassword: !!p.password_hash, hasPin6: !!p.pin6_hash, pinLocked: !!p.pin_locked } : {}),
      ...(p.id === me.id ? { username: p.username || "", hasPassword: !!p.password_hash, hasPin6: !!p.pin6_hash } : {}),
      ...(me.is_admin ? { keyLast4: p.rs_api_key_last4 || null, keyOwner: p.rs_api_key_owner || null } : {}),
    })),
    attendance: attendanceRows.map(a => ({ personId: a.person_id, position: a.position })),
    settings,
    tickets,
    personToday,
    bookItems,
    notedToday,
    teamStats: teamStatsOut,
    statTickets,
    refurbs: myRefurbRows.map(r => ({
      id: Number(r.id), label: r.label, issueType: r.issue_type, subtype: r.subtype, model: r.model, repairs: r.repairs || [],
      state: r.state, bookMinutes: r.book_minutes, doneAt: ms(r.done_at), createdAt: ms(r.created_at),
      timerState: r.timer_state || "idle", runningSince: ms(r.running_since), spentSec: r.spent || 0,
    })),
    activeToday: Object.fromEntries(Object.entries(activeToday).map(([k, v]) => [k, [...v]])),
    rsUsers: me.is_admin ? rsUsers : [],
  };
}

/* ---------------- mutations ---------------- */
// Admin, Team tab: someone's role for today, "Off today", or null = back to their default (as if they hadn't signed in).
async function adminSetPosition({ personId, position }) {
  const [p] = await db()`select id from people where id = ${String(personId || "")} and active`;
  if (!p) throw new HttpError(404, "Unknown person");
  if (position == null || position === "") { await db()`delete from attendance where person_id = ${p.id} and work_date = ${today()}`; return { ok: true }; }
  if (!POSITIONS.includes(position) && position !== OFF_TODAY) throw new HttpError(400, "Pick a role");
  await db()`insert into attendance (person_id, work_date, position) values (${p.id}, ${today()}, ${position})
             on conflict (person_id, work_date) do update set position = excluded.position`;
  return { ok: true };
}
async function setPosition(me, { position }) {
  if (!(me.positions || []).includes(position)) throw new HttpError(400, "That position isn't assigned to you");
  await db()`insert into attendance (person_id, work_date, position) values (${me.id}, ${today()}, ${position})
             on conflict (person_id, work_date) do update set position = excluded.position`;
  return { ok: true };
}

const ticketIdOf = v => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, "Bad ticket id"); return n; };

async function finalizeRunning(tx, ticketId, personId, t0) {
  await tx`
    insert into time_entries (ticket_id, person_id, work_date, seconds, kind)
    select ticket_id, person_id, ${t0}, greatest(0, round(extract(epoch from now() - running_since)))::int, 'timer'
      from timers where ticket_id = ${ticketId} and person_id = ${personId} and state = 'running' and running_since is not null`;
}

// Close out the app's own (local) timer on a ticket — used when RepairShopr's timer takes over.
async function settleLocalTimers(me, { exceptTicket, onlyTicket, to }) {
  const t0 = today();
  await db().begin(async tx => {
    const rows = await tx`select ticket_id from timers where person_id = ${me.id} and state = 'running' for update`;
    for (const r of rows) {
      const tid = Number(r.ticket_id);
      if (exceptTicket != null && tid === exceptTicket) continue;
      if (onlyTicket != null && tid !== onlyTicket) continue;
      await finalizeRunning(tx, tid, me.id, t0);
      await tx`update timers set state = ${to}, running_since = null where ticket_id = ${tid} and person_id = ${me.id}`;
    }
  });
}

async function timerAction(me, { ticketId, action }) {
  if (!["start", "pause", "stop"].includes(action)) throw new HttpError(400, "Bad timer action");
  if (Number(ticketId) < 0) return refurbTimer(me, Number(ticketId), action);
  const id = ticketIdOf(ticketId);
  const myKey = keyFor(me);
  if (myKey && me.rs_user_id != null) {
    // RepairShopr's timer is the real one: drive it with this person's key.
    await rsTimerAction(me, myKey, id, action);
    if (action === "start") await settleLocalTimers(me, { to: "paused" });                 // nothing else may run
    else await settleLocalTimers(me, { onlyTicket: id, to: action === "stop" ? "logged" : "paused" });
    if (action === "stop") await db()`update timers set state = 'logged' where ticket_id = ${id} and person_id = ${me.id} and state = 'paused'`;
    return { ok: true, rs: true };
  }
  return localTimer(me, id, action);
}
// The app's own timer (people without a key, and every refurb). One running timer per person.
async function localTimer(me, id, action) {
  const t0 = today();
  await db().begin(async tx => {
    await tx`insert into timers (ticket_id, person_id) values (${id}, ${me.id}) on conflict do nothing`;
    const [cur] = await tx`select * from timers where ticket_id = ${id} and person_id = ${me.id} for update`;
    if (action === "start") {
      if (cur.state === "running") return;
      // only one running timer per person: auto-PAUSE (not stop) whatever else is running
      const others = await tx`select ticket_id from timers where person_id = ${me.id} and state = 'running' and ticket_id <> ${id} for update`;
      for (const o of others) {
        await finalizeRunning(tx, o.ticket_id, me.id, t0);
        await tx`update timers set state = 'paused', running_since = null where ticket_id = ${o.ticket_id} and person_id = ${me.id}`;
      }
      await tx`update timers set state = 'running', running_since = now() where ticket_id = ${id} and person_id = ${me.id}`;
    } else {
      await finalizeRunning(tx, id, me.id, t0);
      const next = action === "pause" ? (cur.state === "running" ? "paused" : cur.state) : "logged";
      await tx`update timers set state = ${next}, running_since = null where ticket_id = ${id} and person_id = ${me.id}`;
    }
  });
  return { ok: true };
}

// SETS this person's total logged time on the ticket to exactly `minutes` (not additive), and stops the timer.
// (Nothing is pushed to RepairShopr's timer. If the admin setting is on, a private note records it.)
async function manualTime(me, { ticketId, minutes }) {
  const isRefurb = Number(ticketId) < 0;
  const id = isRefurb ? Number(ticketId) : ticketIdOf(ticketId);
  if (isRefurb) await myRefurb(me, -id);
  const target = Math.round(Number(minutes) * 60);
  if (!Number.isFinite(target) || target < 0 || target > 24 * 3600) throw new HttpError(400, "Enter minutes between 0 and 1440");
  const t0 = today();
  const myKey = isRefurb ? null : keyFor(me);
  // Stop my RepairShopr timer on this ticket first, so its time is final.
  if (myKey && me.rs_user_id != null) { try { await rsTimerAction(me, myKey, id, "stop"); } catch (e) { console.warn("rs stop", e.message); } }
  const [{ rsSec }] = me.rs_user_id != null && !isRefurb
    ? await db()`select coalesce(sum(seconds),0)::int as "rsSec" from rs_timers where ticket_id = ${id} and rs_user_id = ${me.rs_user_id}`
    : [{ rsSec: 0 }];
  await db().begin(async tx => {
    await tx`insert into timers (ticket_id, person_id) values (${id}, ${me.id}) on conflict do nothing`;
    await tx`select 1 from timers where ticket_id = ${id} and person_id = ${me.id} for update`;
    const [{ s }] = await tx`select coalesce(sum(seconds),0)::int as s from time_entries where ticket_id = ${id} and person_id = ${me.id}`;
    const delta = target - (s + rsSec);  // running segment is discarded: the typed number IS the total
    if (delta !== 0) await tx`insert into time_entries (ticket_id, person_id, work_date, seconds, kind) values (${id}, ${me.id}, ${t0}, ${delta}, 'manual')`;
    await tx`update timers set state = 'logged', running_since = null where ticket_id = ${id} and person_id = ${me.id}`;
  });
  const [note] = await db()`select value from settings where key = 'manual_time_note'`;
  if (note?.value === true && !isRefurb) {
    try { await postComment(id, me.name, `${me.name} reports spending ${Math.round(target / 60)} minutes on this ticket (entered in the ticket tracker).`, myKey); }
    catch (e) { console.warn("manual-time note", e.message); }
  }
  return { ok: true };
}

async function recomputeCredits(tx, ticketId) {
  const [s] = await tx`select * from ticket_state where ticket_id = ${ticketId}`;
  const bookTimes = (await tx`select value from settings where key = 'book_times'`)[0]?.value || {};
  const dev = effectiveDevice(s?.rs_problem_type, s);
  const rows = await tx`select id, outcome from work_log where ticket_id = ${ticketId} and work_date = ${today()} and outcome <> 'diagnosis_completed'`;
  for (const r of rows) {
    await tx`update work_log set credited_minutes = ${creditedMinutes(bookTimes, dev, r.outcome)},
             repair_type = ${r.outcome === "repair_completed" ? dev.repairType : null} where id = ${r.id}`;
  }
}

const clean = (v, max = 120) => (v == null || v === "" ? null : String(v).slice(0, max));

async function setDevice(me, { ticketId, category, subtype, row, repairType, addons }) {
  const id = ticketIdOf(ticketId);
  const rt = clean(repairType);
  if (rt && SPECIAL_COLS.includes(rt)) throw new HttpError(400, `${rt} isn't a repair type`);
  // Add-ons only make sense on top of a main repair; never the main repair itself.
  const ao = rt ? [...new Set((Array.isArray(addons) ? addons : []).map(a => clean(a)).filter(a => a && a !== rt && !SPECIAL_COLS.includes(a)))].slice(0, 8) : [];
  await db().begin(async tx => {
    await tx`
      insert into ticket_state (ticket_id, device_category, device_subtype, device_row, repair_type, addons, updated_at)
      values (${id}, ${clean(category)}, ${clean(subtype)}, ${clean(row)}, ${rt}, ${tx.json(ao)}, now())
      on conflict (ticket_id) do update set device_category = excluded.device_category, device_subtype = excluded.device_subtype,
        device_row = excluded.device_row, repair_type = excluded.repair_type, addons = excluded.addons, updated_at = now()`;
    await recomputeCredits(tx, id);
  });
  return { ok: true };
}

function reverseEffects(s, outcome, personId) {
  if (outcome === "diagnosis_completed" && s.diagnosis_claimed_by === personId) {
    s.diagnosis_claimed_by = null; s.diagnosis_claimed_at = null; s.diagnosis_locked = false;
  } else if (outcome === "repair_completed" && s.repair_claimed_by === personId) {
    s.repair_claimed_by = null; s.repair_claimed_at = null; s.repair_locked = false;
    if (!s.diagnosis_claimed_by && !s.pre_diagnosed) s.diagnosis_locked = false;
  }
}
function applyEffects(s, outcome, personId, t0) {
  if (outcome === "diagnosis_completed") {
    s.diagnosis_claimed_by = personId; s.diagnosis_claimed_at = t0; s.diagnosis_locked = true;
  } else if (outcome === "repair_completed") {
    s.repair_claimed_by = personId; s.repair_claimed_at = t0; s.repair_locked = true; s.diagnosis_locked = true;
  }
}

async function setOutcome(me, { ticketId, outcome }) {
  const id = ticketIdOf(ticketId);
  const next = outcome || null;
  if (next && !OUTCOMES.includes(next)) throw new HttpError(400, "Bad outcome");
  const t0 = today();
  await db().begin(async tx => {
    await tx`insert into ticket_state (ticket_id) values (${id}) on conflict do nothing`;
    const [s] = await tx`select * from ticket_state where ticket_id = ${id} for update`;
    const [existing] = await tx`select * from work_log where ticket_id = ${id} and person_id = ${me.id} and work_date = ${t0}`;
    if (existing) reverseEffects(s, existing.outcome, me.id);
    if (next) {
      if (next.startsWith("diagnosis") && s.diagnosis_locked) throw new HttpError(409, "Diagnosis credit on this ticket is already claimed/closed");
      if (next.startsWith("repair") && s.repair_locked) throw new HttpError(409, "Repair credit on this ticket is already claimed");
      applyEffects(s, next, me.id, t0);
    }
    await tx`update ticket_state set
      diagnosis_claimed_by = ${s.diagnosis_claimed_by}, diagnosis_claimed_at = ${s.diagnosis_claimed_at}, diagnosis_locked = ${s.diagnosis_locked},
      repair_claimed_by = ${s.repair_claimed_by}, repair_claimed_at = ${s.repair_claimed_at}, repair_locked = ${s.repair_locked},
      updated_at = now()
      where ticket_id = ${id}`;
    if (existing && !next) {
      await tx`delete from work_log where id = ${existing.id}`;
    } else if (existing) {
      await tx`update work_log set outcome = ${next}, logged_at = now() where id = ${existing.id}`;
    } else if (next) {
      await tx`insert into work_log (ticket_id, person_id, work_date, outcome) values (${id}, ${me.id}, ${t0}, ${next})`;
    }
    await recomputeCredits(tx, id);
  });
  return { ok: true };
}

async function addNote(me, { ticketId, text }) {
  const id = ticketIdOf(ticketId);
  const body = String(text || "").trim().slice(0, 4000);
  if (!body) throw new HttpError(400, "Note is empty");
  const sql = db();
  const [n] = await sql`insert into notes (ticket_id, person_id, work_date, body) values (${id}, ${me.id}, ${today()}, ${body}) returning id`;
  let rsPosted = false, rsError = null;
  try {
    await postComment(id, me.name, body, keyFor(me));
    rsPosted = true;
    await sql`update notes set rs_posted = true where id = ${n.id}`;
    await invalidate(`comments:${id}`);
  } catch (e) { rsError = e.message; }
  return { ok: true, rsPosted, rsError };
}

// 🧹 Android Cleaner finished: note on the ticket (under the tech's name, like any app note) + a record.
async function androidCleanup(me, { ticketId, device, removed, keepData, platform }) {
  const id = ticketIdOf(ticketId);
  const list = cleanRemoved(removed, platform);
  if (!list.length) throw new HttpError(400, "Nothing was removed");
  const dev = { name: String(device?.name || "").slice(0, 80), model: String(device?.model || "").slice(0, 40), serial: String(device?.serial || "").replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 40),
                imei: String(device?.imei || "").replace(/[^0-9, ]/g, "").slice(0, 40), ios: String(device?.ios || "").replace(/[^0-9.]/g, "").slice(0, 12) };
  await rememberRemoved(list, platform).catch(e => console.error("android_removed", e.message));
  const r = await addNote(me, { ticketId: id, text: cleanupNoteText({ device: dev, removed: list, keepData: !!keepData, platform }) });
  await db()`insert into android_cleanups (ticket_id, person_id, device, removed, keep_data, note_posted)
             values (${id}, ${me.id}, ${db().json(dev)}, ${db().json(list)}, ${!!keepData}, ${r.rsPosted})`;
  return { ok: true, notePosted: r.rsPosted, noteError: r.rsError };
}

// 🧹 "Before you hand it back" checklist → a note listing only the boxes that were ticked (none ticked → no note).
async function androidChecklist(me, { ticketId, checked, platform }) {
  const id = ticketIdOf(ticketId);
  const text = checklistNoteText(checked, platform);
  if (!text) return { ok: true, notePosted: false, nothing: true };
  const r = await addNote(me, { ticketId: id, text });
  return { ok: true, notePosted: r.rsPosted, noteError: r.rsError };
}

async function assign(me, { ticketId, personId }) {
  const id = ticketIdOf(ticketId);
  const sql = db();
  if (!me.is_admin && !me.is_keyholder && personId !== me.id) throw new HttpError(403, "You can only assign tickets to yourself");
  let rsUserId = null;
  if (personId) {
    const [p] = await sql`select * from people where id = ${personId} and active`;
    if (!p) throw new HttpError(400, "Unknown person");
    if (p.rs_user_id == null) throw new HttpError(400, `${p.name} isn't linked to a RepairShopr user yet (Admin Console → Users)`);
    rsUserId = Number(p.rs_user_id);
  }
  await assignTicket(id, rsUserId, keyFor(me));
  await patchCachedTicket(id, { rsUserId });
  await sql`update ticket_state set rs_user_id = ${rsUserId} where ticket_id = ${id}`;
  if (personId) await sql`insert into assignment_log (ticket_id, person_id, work_date) values (${id}, ${personId}, ${today()}) on conflict do nothing`;
  return { ok: true };
}

// Changes the Issue Type on the RepairShopr ticket itself (only RS's own types allowed), and resets
// the model/repair picks since they belonged to the old type.
/* ---------------- 🚫 admin: take a ticket's book time away (today) — and give it back ---------------- */
// kind "repair": the whole completed ticket counts 0m for everyone sharing it.  kind "diagnosis": one person's diagnosis credit.
async function revokeCredit(me, { ticketId, kind, personId, undo }) {
  const id = Number(ticketId);
  if (!Number.isInteger(id) || id === 0) throw new HttpError(400, "Bad ticket id");
  const t0 = today(), sql = db();
  if (kind === "repair") {
    const [c] = await sql`select * from completions where ticket_id = ${id} and work_date = ${t0}`;
    if (!c) throw new HttpError(404, "That ticket isn't completed today");
    if (undo) {
      // Refurbs keep their minutes on the refurb; tickets get recalculated on the next page load.
      const [r] = id < 0 ? await sql`select book_minutes from refurbs where id = ${-id}` : [null];
      await sql`update completions set revoked = false, revoked_by = null${id < 0 ? sql`, book_minutes = ${r?.book_minutes || 0}` : sql``} where ticket_id = ${id} and work_date = ${t0}`;
    } else {
      await sql`update completions set revoked = true, revoked_by = ${me.id}, book_minutes = 0 where ticket_id = ${id} and work_date = ${t0}`;
    }
    return { ok: true };
  }
  if (kind === "diagnosis") {
    const pid = String(personId || "");
    const [w] = await sql`select * from work_log where ticket_id = ${id} and person_id = ${pid} and work_date = ${t0} and outcome = 'diagnosis_completed'`;
    if (!w) throw new HttpError(404, "No diagnosis credit for that person on that ticket today");
    if (undo) { if (w.revoked_minutes != null) await sql`update work_log set credited_minutes = ${w.revoked_minutes}, revoked_minutes = null where id = ${w.id}`; }
    else if (w.revoked_minutes == null) await sql`update work_log set revoked_minutes = ${w.credited_minutes || 0}, credited_minutes = 0 where id = ${w.id}`;
    return { ok: true };
  }
  throw new HttpError(400, "Unknown kind");
}

/** "⚠ No one credited": a diagnosis question on a ticket that moved while unassigned → an admin gives it to someone
 *  (answer "complete" = full diagnosis credit, "incomplete" = none, "pre" = checked in pre-diagnosed, never asks again). */
async function assignDiagnosis(me, { ticketId, personId, answer }) {
  const id = ticketIdOf(ticketId);
  if (!["complete", "incomplete", "pre"].includes(answer)) throw new HttpError(400, "Pick an answer");
  const sql = db();
  if (answer !== "pre" || personId) {
    const [p] = await sql`select id from people where id = ${String(personId || "")}`;
    if (!p) throw new HttpError(400, "Pick who did it");
  }
  await expireOldDiagPrompts();
  let [pr] = await sql`select * from diag_prompts where ticket_id = ${id} and state = 'pending'`;
  if (!pr) {
    // Team tab → Pushed: no question open (it was already answered, or never asked) — an admin can still give it.
    const [ts] = await sql`select diagnosis_locked, rs_status from ticket_state where ticket_id = ${id}`;
    if (ts?.diagnosis_locked) throw new HttpError(409, "Diagnosis credit on this ticket was already given");
    const [pl] = await sql`select from_status, to_status from push_log where ticket_id = ${id} order by created_at desc limit 1`;
    [pr] = await sql`insert into diag_prompts (ticket_id, person_id, from_status, to_status) values (${id}, ${personId ? String(personId) : null}, ${pl?.from_status || null}, ${pl?.to_status || ts?.rs_status || null})
                     on conflict (ticket_id) where state = 'pending' do nothing returning *`;
    if (!pr) [pr] = await sql`select * from diag_prompts where ticket_id = ${id} and state = 'pending'`;
  }
  if (personId) await sql`update diag_prompts set person_id = ${String(personId)} where id = ${pr.id}`;
  return answerDiagnosis(me, { ticketId: id, complete: answer === "complete", bigRepair: true, preDiagnosed: answer === "pre" });
}

/* ---------------- 🖥️ PC Tester → ticket note ----------------
   LR Apps → PC Tester posts its results here when a run finishes (or on Retry / Upload again). The note is hidden and
   never emailed. A Retry after a slow answer must not post twice: each run has a key (ticket + start + finish time —
   the same on Retry, new when a test is redone) remembered in pctest_uploads; a post that went through before an error is
   recognised on the ticket by the note's own text. Only the key is kept, not the results. */
async function pcTestResults(me, { ticket, summary, results } = {}) {
  const num = String(ticket ?? "").trim();
  if (!/^\d{1,10}$/.test(num)) throw new HttpError(400, "Type the ticket number (digits only)");
  if (typeof summary !== "string" || !summary.trim()) throw new HttpError(400, "The results summary is empty");
  if (summary.length > 10000) throw new HttpError(400, "The results summary is too long");
  if (!results || results.schema !== "lr-pc-test/1") throw new HttpError(400, "These results come from a different version of the PC Tester — reload the page");
  let t;
  try { t = await ticketByNumber(num); }
  catch (e) { throw new HttpError(e.status === 404 ? 404 : 502, e.status === 404 ? `Ticket #${num} wasn't found in RepairShopr` : `Couldn't look up ticket #${num}: ${e.message}`); }
  const id = Number(t.id);
  const key = crypto.createHash("sha256").update(`${num}|${results.startedAt || ""}|${results.finishedAt || ""}`).digest("hex").slice(0, 32);
  const ref = "PT-" + key.slice(0, 8).toUpperCase();
  const sql = db();
  const [mine] = await sql`insert into pctest_uploads (key, ticket_id, ref, person_id) values (${key}, ${id}, ${ref}, ${me.id})
                           on conflict (key) do nothing returning key`;
  if (!mine) {
    const [u] = await sql`select state, extract(epoch from now() - updated_at)::int as age from pctest_uploads where key = ${key}`;
    if (u?.state === "posted") return { ok: true, ticketId: id, duplicate: true };
    if (u?.state === "posting" && u.age < 30) throw new HttpError(409, "Still uploading — wait a few seconds, then press Retry");
    // An earlier try stopped part-way: if its note made it onto the ticket anyway, don't post another.
    try {
      const r = await rs(`/tickets/${id}`);
      if ((r?.ticket?.comments || r?.comments || []).some(c => flat(c.body) === flat(summary.trim()))) {   // the note's own text (no Ref line)
        await sql`update pctest_uploads set state = 'posted', updated_at = now() where key = ${key}`;
        return { ok: true, ticketId: id, duplicate: true };
      }
    } catch (e) { throw new HttpError(502, `Couldn't reach RepairShopr to check ticket #${num} — try again in a minute`); }
    await sql`update pctest_uploads set state = 'posting', updated_at = now(), person_id = ${me.id} where key = ${key}`;
  }
  const body = summary.trim();
  try { await postComment(id, me.name, body, keyFor(me)); }
  catch (e) {
    await sql`delete from pctest_uploads where key = ${key} and state = 'posting'`;
    throw new HttpError(502, `RepairShopr didn't take the note: ${e.message}`);
  }
  await sql`update pctest_uploads set state = 'posted', updated_at = now() where key = ${key}`;
  // Like any note left from the toolkit: shows on the ticket's notes / counts as a note today.
  await sql`insert into notes (ticket_id, person_id, work_date, body, rs_posted) values (${id}, ${me.id}, ${today()}, ${body.slice(0, 4000)}, true)`;
  await invalidate(`comments:${id}`);
  return { ok: true, ticketId: id };
}

/* ---------------- 🎮 Controller Tester → ticket ----------------
   Ticket list: from the ticket copy the toolkit already keeps (refreshed every minute) — no extra RepairShopr calls.
   Send: a hidden, never-emailed note on the ticket, then the PDF report to a Discord webhook (CONTROLLER_PDF_WEBHOOK,
   a Netlify environment variable) with just "#<ticket number>" as the message — attaching it to the ticket is handled
   from Discord. Pressing Send again after an error never posts a second note or a second PDF: the app's send key is
   remembered in controller_uploads (just the key + two yes/no flags — no PDF, no results, no calibration numbers). */
const tidy = s => String(s || "").trim().replace(/\s+/g, " ").toLowerCase();
const ctTicket = t => ({ id: Number(t.id), number: String(t.num ?? t.number ?? ""), customer: t.customer || "", subject: t.subject || "", status: t.status || "" });
async function controllerTickets() {
  const list = (await cacheValue("tickets"))?.list || [];
  return list.filter(t => tidy(t.issueType) === "game controller" && tidy(t.status) !== "resolved").map(ctTicket)
    .sort((a, b) => Number(b.number) - Number(a.number));
}
async function controllerTicket(num) {
  const n = String(num ?? "").trim();
  if (!/^\d{1,10}$/.test(n)) throw new HttpError(400, "Type the ticket number (digits only)");
  try { return ctTicket(await ticketByNumber(n)); }
  catch (e) { if (e.status === 404) return null; throw new HttpError(502, `Couldn't look up ticket #${n}: ${e.message}`); }
}
async function controllerPdfToDiscord(num, file) {
  const hook = String(process.env.CONTROLLER_PDF_WEBHOOK || "").trim();
  if (!hook) return "The note posted, but the PDF wasn't sent: CONTROLLER_PDF_WEBHOOK isn't set in Netlify.";
  try {
    const form = new FormData();
    form.append("payload_json", JSON.stringify({ content: `#${num}`, allowed_mentions: { parse: [] } }));
    form.append("files[0]", new Blob([file.bytes], { type: "application/pdf" }), file.name);
    const r = await fetch(hook + (hook.includes("?") ? "&" : "?") + "wait=true", { method: "POST", body: form, signal: AbortSignal.timeout(20000) });
    if (!r.ok) return `The note posted, but Discord didn't take the PDF (HTTP ${r.status}).`;   // never echo the webhook address
    return null;
  } catch (e) { return `The note posted, but the PDF couldn't be sent to Discord (${e.name === "TimeoutError" ? "timed out" : "connection failed"}).`; }
}
// The ticket note: the app's text, plus a line about the PDF when one is being sent. (No "Ref" line: an interrupted send
// is recognised by the note's own text, compared without spacing differences.)
const controllerNoteBody = (note, withPdf) => `${note}${withPdf ? "\n\n📎 PDF of test results will be uploaded shortly." : ""}`;
const flat = s => String(s ?? "").replace(/<br\s*\/?>/gi, "\n").replace(/\s+/g, " ").trim();
async function controllerResults(me, b = {}) {
  const num = String(b.ticket ?? "").trim();
  if (!/^\d{1,10}$/.test(num)) throw new HttpError(400, "Type the ticket number (digits only)");
  if (!b.results || b.results.schema !== "lr-controller-test/1") throw new HttpError(400, "These results come from a different version of the Controller Tester — reload the page");
  const note = String(b.note ?? "").trim();
  if (!note || note.length > 10000) throw new HttpError(400, note ? "The note is too long" : "The note is empty");
  const sendKey = String(b.key ?? "").trim();
  if (!/^[\w.-]{6,80}$/.test(sendKey)) throw new HttpError(400, "Missing send key — reload the page");
  const files = Array.isArray(b.files) ? b.files : [];
  if (files.length > 2) throw new HttpError(400, "Too many files");
  let pdf = null;
  if (files[0]) {
    const bytes = Buffer.from(String(files[0].base64 || ""), "base64");
    if (bytes.length > 8 * 1024 * 1024) throw new HttpError(400, "The PDF is too big");
    if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") throw new HttpError(400, "The first file isn't a PDF");
    pdf = { bytes, name: (String(files[0].name || "").replace(/[^\w.\- ]+/g, "").trim() || `controller-test-${num}`).replace(/(\.pdf)?$/i, ".pdf") };
  }
  const t = await controllerTicket(num);   // the server's own lookup — the id from the page isn't trusted
  if (!t) throw new HttpError(404, `Ticket #${num} wasn't found in RepairShopr`);
  const sql = db();
  const key = crypto.createHash("sha256").update(`${num}|${sendKey}`).digest("hex").slice(0, 32);
  const ref = "CT-" + key.slice(0, 8).toUpperCase();
  const [mine] = await sql`insert into controller_uploads (key, ticket_id, ref, person_id) values (${key}, ${t.id}, ${ref}, ${me.id}) on conflict (key) do nothing returning key`;
  const isNew = !!mine;
  const [u] = await sql`select note_posted, pdf_sent, extract(epoch from now() - updated_at)::int as age from controller_uploads where key = ${key}`;
  if (!u.note_posted) {
    if (!isNew && u.age < 30) throw new HttpError(409, "Still sending — wait a few seconds, then press Send again");
    // An earlier try stopped part-way: if its note made it onto the ticket anyway, don't post another.
    let already = false;
    if (!isNew) {
      try { const r = await rs(`/tickets/${t.id}`), want = flat(controllerNoteBody(note, !!pdf)); already = (r?.ticket?.comments || r?.comments || []).some(c => flat(c.body) === want); }
      catch (e) { throw new HttpError(502, `Couldn't reach RepairShopr to check ticket #${num} — try again in a minute`); }
    }
    if (!already) {
      await sql`update controller_uploads set updated_at = now() where key = ${key}`;
      try { await postComment(t.id, me.name, controllerNoteBody(note, !!pdf), keyFor(me), String(b.subject || "Controller test")); }
      catch (e) {
        await sql`delete from controller_uploads where key = ${key} and not note_posted`;   // nothing went out: Send again starts clean
        throw new HttpError(502, `RepairShopr didn't take the note: ${e.message}`);
      }
    }
    await sql`update controller_uploads set note_posted = true, updated_at = now() where key = ${key}`;
    await sql`insert into notes (ticket_id, person_id, work_date, body, rs_posted) values (${t.id}, ${me.id}, ${today()}, ${"Controller test results posted"}, true)`;
    await invalidate(`comments:${t.id}`);
  }
  let warning = null;
  if (pdf && !u.pdf_sent) {
    warning = await controllerPdfToDiscord(num, pdf);
    if (!warning) await sql`update controller_uploads set pdf_sent = true, updated_at = now() where key = ${key}`;
  }
  return warning ? { ok: true, ticketId: t.id, warning } : { ok: true, ticketId: t.id };
}

/* ---------------- ticket status (My Day: your queue + Awaiting Client) ---------------- */
const AWAITING_CLIENT = /(awaiting|waiting\s+on)\s*(client|customer)/i;
/** Statuses to offer: RepairShopr's own list when its API gives it, else every status seen + the configured ones. */
async function ticketStatuses() {
  const st = await ticketStatusList().catch(() => ({ list: null }));
  if (st?.list?.length) return { statuses: st.list, from: "repairshopr" };
  const settings = await loadSettings(db());
  const seen = new Set(["Resolved", ...(settings.queueStatuses || []), ...(settings.diagnosisEligibleStatuses || [])]);
  try { for (const t of (await getTickets({ maxWaitMs: 2500 })).value?.list || []) if (t.status) seen.add(t.status); } catch (e) {}
  for (const r of await db()`select distinct rs_status from ticket_state where rs_status is not null and rs_synced_at > now() - interval '60 days'`) seen.add(r.rs_status);
  return { statuses: [...seen].sort((a, b) => a.localeCompare(b)), from: "seen" };
}
/** Change a ticket's status in RepairShopr — only your own tickets, while they're in your queue or Awaiting Client. */
async function setStatus(me, { ticketId, status }) {
  const id = ticketIdOf(ticketId);
  const to = String(status || "").trim().slice(0, 60);
  if (!to) throw new HttpError(400, "Pick a status");
  const list = (await getTickets({ maxWaitMs: 4000 })).value?.list || [];
  const t = list.find(x => x.id === id);
  if (!t) throw new HttpError(404, "That ticket isn't on the open list");
  if (me.rs_user_id == null || String(t.rsUserId) !== String(me.rs_user_id)) throw new HttpError(403, "You can only change the status of tickets assigned to you");
  const settings = await loadSettings(db());
  const inQueue = (settings.queueStatuses || []).some(q => q.trim().toLowerCase() === String(t.status || "").trim().toLowerCase());
  if (!inQueue && !AWAITING_CLIENT.test(t.status || "")) throw new HttpError(403, "Only tickets in your queue or Awaiting Client can be changed here");
  if (t.status === to) return { ok: true, status: to };
  await setTicketStatus(id, to, keyFor(me));
  // The cached list updates now; ticket_state keeps the old status until the next sync, which then sees the move
  // (push / diagnosis question work exactly as if it was changed in RepairShopr).
  await patchCachedTicket(id, { status: to });
  return { ok: true, status: to };
}

async function setIssueType(me, { ticketId, issueType }) {
  const id = ticketIdOf(ticketId);
  if (!RS_ISSUE_TYPES.includes(issueType)) throw new HttpError(400, "Not a RepairShopr Issue Type");
  await setTicketIssueType(id, issueType, keyFor(me));
  await patchCachedTicket(id, { issueType });
  await db().begin(async tx => {
    await tx`insert into ticket_state (ticket_id, rs_problem_type) values (${id}, ${issueType})
             on conflict (ticket_id) do update set rs_problem_type = excluded.rs_problem_type,
               device_category = null, device_subtype = null, device_row = null, repair_type = null, updated_at = now()`;
    await recomputeCredits(tx, id);
  });
  return { ok: true };
}

// Set how a completed ticket's credit is split. Only the PRIMARY (or an admin) can do this. shares =
// [{ personId, pct }] in whole percents summing to 100; primary = who owns it from now on. Changing the
// primary also re-assigns the ticket to that person in RepairShopr.
async function setCredit(me, { ticketId, shares, primary }) {
  const id = Number(ticketId);
  if (!Number.isInteger(id) || id === 0) throw new HttpError(400, "Bad ticket id");
  const isRefurb = id < 0;   // refurbs live only in the app — nothing to re-assign in RepairShopr
  const t0 = today();
  const sql = db();
  const list = (Array.isArray(shares) ? shares : []).map(x => ({ personId: String(x.personId || ""), pct: Math.round(Number(x.pct)) }))
    .filter(x => x.personId && x.pct > 0);
  const merged = new Map();
  for (const x of list) merged.set(x.personId, (merged.get(x.personId) || 0) + x.pct);
  const total = [...merged.values()].reduce((a, b) => a + b, 0);
  if (merged.size && total !== 100) throw new HttpError(400, `Shares must add up to 100% (they add up to ${total}%)`);
  const [c] = await sql`select * from completions where ticket_id = ${id} and work_date = ${t0}`;
  if (!c) throw new HttpError(404, "That ticket isn't completed today");
  // Primary: as given; else keep the current primary if they still have a share; else the biggest share.
  let newPrimary = null;
  if (merged.size) {
    const biggest = [...merged].sort((a, b) => b[1] - a[1])[0][0];
    newPrimary = primary ? String(primary) : (merged.has(c.primary_person) ? c.primary_person : biggest);
    if (!merged.has(newPrimary)) throw new HttpError(400, "The primary has to be one of the people getting credit");
  }
  const owner = c.primary_person || c.assigned_person;
  if (!me.is_admin && owner !== me.id) throw new HttpError(403, "Only the primary on this ticket (or an admin) can change its credit");
  const people = new Map((await sql`select id, name, rs_user_id from people where active`).map(r => [r.id, r]));
  for (const pid of merged.keys()) if (!people.has(pid)) throw new HttpError(400, `Unknown person: ${pid}`);

  // New primary → re-assign the ticket in RepairShopr first (if that fails, nothing changes).
  if (newPrimary && newPrimary !== c.primary_person && !isRefurb) {
    const p = people.get(newPrimary);
    if (p.rs_user_id == null) throw new HttpError(400, `${p.name} isn't linked to a RepairShopr user yet (Admin Console → Users)`);
    await assignTicket(id, Number(p.rs_user_id), keyFor(me));
    await patchCachedTicket(id, { rsUserId: Number(p.rs_user_id) });
    await sql`update ticket_state set rs_user_id = ${Number(p.rs_user_id)} where ticket_id = ${id}`;
  }
  await sql.begin(async tx => {
    await tx`delete from credit_shares where ticket_id = ${id} and work_date = ${t0}`;
    const rows = [...merged].map(([person_id, pct]) => ({ ticket_id: id, work_date: t0, person_id, pct }));
    if (rows.length) await tx`insert into credit_shares ${tx(rows, "ticket_id", "work_date", "person_id", "pct")}`;
    await tx`update completions set primary_person = ${newPrimary} where ticket_id = ${id} and work_date = ${t0}`;
  });
  return { ok: true, reassigned: !isRefurb && !!newPrimary && newPrimary !== c.primary_person };
}

// ⏰ Diagnosis questions are answered the same day or lost: at midnight any still-open question expires
// (the every-minute job does this too). Expired = gone for good; it doesn't block a new push asking again.
async function expireOldDiagPrompts(sql = db()) {
  await sql`update diag_prompts set state = 'expired', answered_at = now() where state = 'pending' and created_at < ${startOfShopDayISO()}`;
}
// Answer the "Is the diagnosis 100% completed?" question.
//  complete = false            → question goes away; diagnosis can still be claimed later (next queue → diagnosis move).
//  complete = true, big = true  → diagnosis credit = the ticket's Diagnostics book time (30m).
//  complete = true, big = false → diagnosis credit taken but worth 0m (repair credit still counts when resolved).
// Diagnosis can only ever be claimed ONCE per ticket — any person, any day.
async function answerDiagnosis(me, { ticketId, complete, bigRepair, preDiagnosed }) {
  const id = ticketIdOf(ticketId);
  const t0 = today();
  await expireOldDiagPrompts();
  return db().begin(async tx => {
    const [pr] = await tx`select * from diag_prompts where ticket_id = ${id} and state = 'pending' for update`;
    if (!pr) throw new HttpError(404, "There's no diagnosis question open for this ticket (they expire at midnight)");
    if (pr.person_id !== me.id && !me.is_admin) throw new HttpError(403, "That question belongs to whoever had the ticket");
    if (preDiagnosed) {
      // Checked in already diagnosed: no diagnosis credit, and the question never comes back for this ticket.
      await tx`insert into ticket_state (ticket_id) values (${id}) on conflict do nothing`;
      await tx`update ticket_state set diagnosis_locked = true, pre_diagnosed = true, updated_at = now() where ticket_id = ${id}`;
      await tx`update diag_prompts set state = 'prediagnosed', answered_at = now() where id = ${pr.id}`;
      return { ok: true, claimed: false, preDiagnosed: true };
    }
    if (!complete) {
      await tx`update diag_prompts set state = 'declined', answered_at = now() where id = ${pr.id}`;
      return { ok: true, claimed: false };
    }
    await tx`insert into ticket_state (ticket_id) values (${id}) on conflict do nothing`;
    const [ts] = await tx`select * from ticket_state where ticket_id = ${id} for update`;
    if (ts.diagnosis_locked) {
      await tx`update diag_prompts set state = 'declined', answered_at = now() where id = ${pr.id}`;
      throw new HttpError(409, "Diagnosis credit on this ticket was already claimed");
    }
    const bookTimes = (await tx`select value from settings where key = 'book_times'`)[0]?.value || {};
    const dev = effectiveDevice(ts.rs_problem_type, ts);
    const minutes = bigRepair ? (creditedMinutes(bookTimes, dev, "diagnosis_completed") || 30) : 0;
    await tx`update ticket_state set diagnosis_claimed_by = ${pr.person_id}, diagnosis_claimed_at = ${t0}, diagnosis_locked = true, updated_at = now() where ticket_id = ${id}`;
    await tx`insert into work_log (ticket_id, person_id, work_date, outcome, credited_minutes)
             values (${id}, ${pr.person_id}, ${t0}, 'diagnosis_completed', ${minutes})
             on conflict (ticket_id, person_id, work_date) do update set outcome = 'diagnosis_completed', credited_minutes = ${minutes}, logged_at = now()`;
    await tx`update diag_prompts set state = 'claimed', answered_at = now() where id = ${pr.id}`;
    return { ok: true, claimed: true, minutes };
  });
}

// 📌 "No invoice needed" / "Skip" on a Needs-your-input reminder for a ticket resolved today.
async function dismissInput(me, { ticketId, kind }) {
  const id = ticketIdOf(ticketId);
  if (!["invoice", "actual"].includes(kind)) throw new HttpError(400, "Unknown reminder");
  const [c] = await db()`select * from completions where ticket_id = ${id} and work_date = ${today()}`;
  if (!c) throw new HttpError(404, "That ticket wasn't resolved today");
  if (!me.is_admin && ![c.primary_person, c.assigned_person].includes(me.id)) throw new HttpError(403, "Only whoever resolved it (or an admin) can do that");
  await db()`insert into input_dismiss (ticket_id, kind, person_id) values (${id}, ${kind}, ${me.id})
             on conflict (ticket_id, kind) do update set person_id = excluded.person_id, created_at = now()`;
  return { ok: true };
}

// Change a ticket's due DATE in RepairShopr (made with the logged-in person's key). The time of day it
// already had is kept; a ticket with no due date gets 5:00 PM.
async function setDueDate(me, { ticketId, day }) {
  const id = ticketIdOf(ticketId);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || "")) || isNaN(Date.parse(day))) throw new HttpError(400, "Pick a valid date");
  const t = (await cacheValue("tickets"))?.list?.find(x => x.id === id);
  const time = t?.dueAt ? shopTimeOfDay(t.dueAt) : "17:00:00";
  const iso = `${day}T${time}${shopOffset(day)}`;
  await setTicketDueDate(id, iso, keyFor(me));
  await patchCachedTicket(id, { dueDay: day, dueAt: iso });
  return { ok: true, dueDay: day };
}

/* ---------------- admin ---------------- */
// Reports tab: today's numbers are "live" (pulls RepairShopr first, within a few seconds); past days come from snapshots.
async function report(params) {
  const t0 = today();
  const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(v || "") && !isNaN(Date.parse(v));
  const from = isDay(params.get("from")) ? params.get("from") : t0;
  const to = isDay(params.get("to")) ? params.get("to") : from;
  if (from > to) throw new HttpError(400, "From must be before To");
  if ((Date.parse(to) - Date.parse(from)) / 86400e3 > 366) throw new HttpError(400, "Pick a range of a year or less");
  let warning = null;
  if (to >= t0) {
    const live = (async () => {
      const m = (await getMoney({ maxWaitMs: 5000 })).value;
      if (m?.day === t0) await syncInvoiceSnaps(m.invoices, { maxFetch: 8 });
    })();
    live.catch(e => { warning = `Couldn't refresh from RepairShopr: ${e.message}`; });
    await Promise.race([live.catch(() => {}), new Promise(r => setTimeout(r, 6000))]);
  }
  const r = await buildReport({ from, to: to > t0 ? t0 : to });
  let labor = null;
  try { const l = await laborProducts(); labor = { category: l.category, found: l.found, categories: l.categories, productCount: l.productIds.length }; }
  catch (e) { labor = { error: e.message }; }
  return { ...r, today: t0, labor, warning };
}
async function setLaborCategory({ name }) {
  const n = String(name || "").trim();
  if (!n || n.length > 80) throw new HttpError(400, "Enter a category name");
  await setSetting("labor_category", n);
  await invalidate("labor_products");
  try { const l = await laborProducts({ force: true }); return { ok: true, found: l.found, productCount: l.productIds.length, categories: l.categories }; }
  catch (e) { return { ok: true, error: e.message }; }
}
/* ---------------- 💳 card sales (Valor) ---------------- */
// Anyone who CAN work Sales / Float / Assistant Manager / Manager (whatever role they're in right now),
// or an admin. Only today + the previous business day.
const CARD_SALES_ROLES = ["Sales", "Float", "Assistant Manager", "Manager"];
async function canSeeCardSales(me) {
  return !!me.is_admin || (me.positions || []).some(p => CARD_SALES_ROLES.includes(p));
}
// What the Card sales tab needs to draw itself (no Valor call).
async function cardSalesInfo(me) {
  if (!(await canSeeCardSales(me))) throw new HttpError(403, "Card sales reports need the Sales, Float, Assistant Manager or Manager role (ask an admin)");
  const t0 = cardToday();   // Sunday → Saturday (closed Sundays)
  return { configured: valorConfigured(), today: t0, previous: previousBusinessDay(t0), readers: (await namedReaders()).map(r => ({ id: r.id, name: r.name })),
           discord: await discordReady().catch(() => false) };
}
// Same report as the download, posted straight to the shop's Discord channel instead.
async function cardSalesSend(me, b) {
  const params = new URLSearchParams({ day: String(b.day || ""), reader: String(b.reader || "") });
  const d = await cardSales(me, params, { via: "discord" });
  const label = d.reader ? (d.readers.find(x => x.id === d.reader) || {}).name || "Reader" : "All readers";
  try { await sendReportNow({ d, label, isToday: d.day === d.today && d.live, by: me.name }); }
  catch (e) { throw new HttpError(400, e.message); }
  return { ok: true, day: d.day, reader: label };
}
// One report, pulled from Valor right now. reader = a reader id, or "all".
async function cardSales(me, params, { via = "download" } = {}) {
  if (!(await canSeeCardSales(me))) throw new HttpError(403, "Card sales reports need the Sales, Float, Assistant Manager or Manager role (ask an admin)");
  // On a Sunday "today" means Saturday and the previous day Friday (closed Sundays).
  const real = today(), t0 = cardToday(real), prev = previousBusinessDay(t0);
  const day = params.get("day") || t0;
  if (day !== t0 && day !== prev) throw new HttpError(403, "Card sales can only be pulled for today and the previous business day");
  if (!valorConfigured()) throw new HttpError(400, "Valor isn't set up yet — add the VALOR_ keys in Netlify and redeploy");
  const readers = (await namedReaders()).map(r => ({ id: r.id, name: r.name }));
  const reader = params.get("reader") === "all" ? null : (readers.some(r => r.id === params.get("reader")) ? params.get("reader") : readers[0].id);
  let errors = [];
  if (day === real) {
    const r = await syncCardSales({ maxAgeSec: 0, reader });
    errors = r.errors;
  } else {
    errors = await syncPastDay(day, reader);
  }
  const r = await cardSalesFor(day, reader);
  // Valor failed and the app has nothing saved for that day → say so instead of handing back an empty "$0.00" report.
  if (errors.length && !r.txns.length) throw new HttpError(502, errors.join(" · "));
  // 🔔 Let the admins know who pulled a report (and how often they've been doing it).
  try {
    const readerName = reader ? (readers.find(x => x.id === reader) || {}).name : "All readers";
    // Only downloads notify the admins — Discord sends don't.
    if (via === "download") await db()`insert into notifications (kind, person_id, data) values ('cc_report', ${me.id}, ${db().json({ day, reader: readerName, via, position: (await db()`select position from attendance where person_id = ${me.id} and work_date = ${t0}`)[0]?.position || null })})`;
  } catch (e) { console.warn("notify", e.message); }
  return { today: t0, previous: prev, live: t0 === real, readers, reader, ...r, warning: errors.length ? errors.join(" · ") : null };
}

/* ---------------- 🔔 notifications (admins) ---------------- */
// Business days back from `day` (Sundays skipped) on which this person pulled a CC report, counting `day`.
function ccStreak(daysSet, day) {
  let n = 0, d = new Date(day + "T12:00:00Z");
  for (let i = 0; i < 60; i++) {
    if (d.getUTCDay() !== 0) { if (daysSet.has(d.toISOString().slice(0, 10))) n++; else break; }
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return n;
}
async function notificationsFor(me) {
  const sql = db();
  const rows = await sql`select n.*, p.name from notifications n left join people p on p.id = n.person_id
                         where not (n.kind = 'cc_report' and coalesce(n.data->>'via', 'download') = 'discord') order by n.id desc limit 40`;
  if (!rows.length) return { items: [], unread: 0 };
  // For CC report pulls: on how many days (shop time) has each person pulled one recently?
  const ccPeople = [...new Set(rows.filter(r => r.kind === "cc_report").map(r => r.person_id))];
  const hist = ccPeople.length ? await sql`select person_id, created_at from notifications where kind = 'cc_report' and coalesce(data->>'via', 'download') <> 'discord' and person_id = any(${ccPeople})
                                           and created_at > now() - interval '45 days'` : [];
  const daysBy = {};
  for (const h of hist) (daysBy[h.person_id] ||= []).push({ day: shopDate(h.created_at), at: +new Date(h.created_at) });
  const items = rows.map(r => {
    const x = { id: Number(r.id), kind: r.kind, personId: r.person_id, name: r.name || r.person_id, at: ms(r.created_at), data: r.data || {}, mine: r.person_id === me.id };
    if (r.kind === "cc_report") {
      const upTo = (daysBy[r.person_id] || []).filter(h => h.at <= x.at);
      const days = new Set(upTo.map(h => h.day));
      x.streak = ccStreak(days, shopDate(r.created_at));                              // business days in a row
      x.last7 = [...days].filter(d => d > shopDate(new Date(x.at - 7 * 86400e3))).length; // distinct days in the last week
    }
    return x;
  });
  return { items, unread: items.filter(i => i.id > Number(me.notif_seen_id || 0) && !i.mine).length };
}
async function markNotificationsSeen(me, { upTo }) {
  const id = Math.max(0, Math.floor(Number(upTo) || 0));
  await db()`update people set notif_seen_id = greatest(notif_seen_id, ${id}) where id = ${me.id}`;
  return { ok: true };
}

async function setReaderName({ id, name }) {
  if (!valorReaders().some(r => r.id === String(id))) throw new HttpError(400, "That card reader isn't set up in Netlify");
  const sql = db();
  const [row] = await sql`select value from settings where key = 'card_reader_names'`;
  const names = { ...(row?.value || {}) };
  const n = String(name || "").trim().slice(0, 40);
  if (n) names[String(id)] = n; else delete names[String(id)];   // blank = back to the default name
  await setSetting("card_reader_names", names);
  return { ok: true, readers: await namedReaders() };
}

/* ---------------- refurbs (app-only) ---------------- */
async function myRefurb(me, refurbId) {
  const [r] = await db()`select * from refurbs where id = ${refurbId}`;
  if (!r) throw new HttpError(404, "That refurb doesn't exist anymore");
  if (r.person_id !== me.id && !me.is_admin) throw new HttpError(403, "That refurb belongs to someone else");
  return r;
}
async function refurbMinutes(r) {
  const bookTimes = (await db()`select value from settings where key = 'book_times'`)[0]?.value || {};
  const mapped = ISSUE_TYPE_TO_DEVICE[r.issue_type];
  if (!mapped || !r.model) return 0;
  const subtype = subOk(mapped, r.subtype) ? r.subtype : mapped.subtype;
  const dev = { category: mapped.category, subtype, row: r.model };
  return multiRepairMinutes(bookTimes, dev, r.repairs || []);   // biggest repair full, the rest as add-ons
}
async function refurbAction(me, b) {
  const sql = db();
  const text = (v, n) => String(v ?? "").trim().slice(0, n);
  if (b.action === "create") {
    const [{ n }] = await sql`select count(*)::int as n from refurbs where person_id = ${me.id} and state = 'open'`;
    if (n >= 30) throw new HttpError(400, "You already have 30 open refurbs — finish or delete some first");
    const [r] = await sql`insert into refurbs (person_id, label) values (${me.id}, ${text(b.label, 80)}) returning id`;
    return { ok: true, id: Number(r.id) };
  }
  const r = await myRefurb(me, Number(b.id));
  if (b.action === "update") {
    if (r.state === "done") throw new HttpError(400, "Undo the completion before changing it");
    // The refurb # comes first and is locked once it's in.
    const hasLabel = !!String(r.label || "").trim();
    if (b.label !== undefined && hasLabel && text(b.label, 80) !== r.label) throw new HttpError(400, "The refurb # can't be changed once it's entered");
    if (!hasLabel && (b.issueType !== undefined || b.model !== undefined || b.subtype !== undefined || b.repairs !== undefined) && !text(b.label, 80))
      throw new HttpError(400, "Enter the refurb # first");
    const issueType = b.issueType !== undefined ? (RS_ISSUE_TYPES.includes(b.issueType) ? b.issueType : null) : r.issue_type;
    const typeChanged = issueType !== r.issue_type;
    const model = b.model !== undefined ? (text(b.model, 120) || null) : (typeChanged ? null : r.model);
    const subtype = b.subtype !== undefined ? (text(b.subtype, 40) || null) : (typeChanged ? null : r.subtype);
    const repairs = b.repairs !== undefined ? [...new Set((Array.isArray(b.repairs) ? b.repairs : []).map(x => text(x, 80)).filter(x => x && !SPECIAL_COLS.includes(x)))].slice(0, 12)
                                            : (typeChanged || model !== r.model ? [] : r.repairs);
    const label = b.label !== undefined ? text(b.label, 80) : r.label;
    await sql`update refurbs set label = ${label}, issue_type = ${issueType}, subtype = ${subtype}, model = ${model}, repairs = ${sql.json(repairs)} where id = ${r.id}`;
    return { ok: true };
  }
  if (b.action === "complete") {
    if (r.state === "done") return { ok: true };
    const minutes = await refurbMinutes(r);
    if (!String(r.label || "").trim()) throw new HttpError(400, "Enter the refurb # first");
    if (!r.model || !(r.repairs || []).length) throw new HttpError(400, "Pick the model and at least one repair first");
    await localTimer({ id: r.person_id }, -Number(r.id), "stop").catch(() => {});
    const t0 = today();
    await sql.begin(async tx => {
      await tx`update refurbs set state = 'done', book_minutes = ${minutes}, done_at = now(), done_date = ${t0} where id = ${r.id}`;
      // A finished refurb is a completion (ticket_id = -refurb id): it lands in Completed tickets and its credit can be shared.
      await tx`insert into completions (ticket_id, work_date, resolved_at, assigned_person, primary_person, book_minutes)
               values (${-Number(r.id)}, ${t0}, now(), ${r.person_id}, ${r.person_id}, ${minutes})
               on conflict (ticket_id, work_date) do update set resolved_at = now(), book_minutes = excluded.book_minutes`;
      await tx`delete from credit_shares where ticket_id = ${-Number(r.id)} and work_date = ${t0}`;
      await tx`insert into credit_shares (ticket_id, work_date, person_id, pct) values (${-Number(r.id)}, ${t0}, ${r.person_id}, 100)`;
    });
    return { ok: true, minutes };
  }
  if (b.action === "reopen") {
    if (r.state !== "done") return { ok: true };
    if (r.done_date && dstr(r.done_date) !== today()) throw new HttpError(400, "Only today's completed refurbs can be undone");
    await sql.begin(async tx => {
      await tx`update refurbs set state = 'open', book_minutes = null, done_at = null, done_date = null where id = ${r.id}`;
      await tx`delete from credit_shares where ticket_id = ${-Number(r.id)}`;
      await tx`delete from completions where ticket_id = ${-Number(r.id)}`;
    });
    return { ok: true };
  }
  if (b.action === "delete") {
    if (r.state === "done") throw new HttpError(400, "Undo the completion before deleting it");
    await sql.begin(async tx => {
      await tx`delete from timers where ticket_id = ${-Number(r.id)}`;
      await tx`delete from time_entries where ticket_id = ${-Number(r.id)}`;
      await tx`delete from refurbs where id = ${r.id}`;
    });
    return { ok: true };
  }
  throw new HttpError(400, "Unknown refurb action");
}
async function refurbTimer(me, negId, action) {
  const r = await myRefurb(me, -negId);
  if (r.person_id !== me.id) throw new HttpError(403, "Only the person doing the refurb runs its timer");
  if (r.state === "done" && action === "start") throw new HttpError(400, "Undo the completion to start its timer again");
  if (action === "start" && !String(r.label || "").trim()) throw new HttpError(400, "Enter the refurb # first");
  if (action === "start") {
    // Never two timers: pause my RepairShopr timer if one is running (the app's own ones are paused by localTimer).
    const myKey = keyFor(me);
    if (myKey && me.rs_user_id != null) {
      try {
        const running = await listTimers({ user_id: me.rs_user_id, status: "running" }, { maxPages: 2, key: myKey });
        for (const t of running) await timerOp(t.id, "pause", myKey);
        if (running.length) await syncTimers(await db()`select * from people`).catch(() => {});
      } catch (e) { console.warn("refurb: pause RS timer", e.message); }
    }
  }
  return localTimer(me, negId, action);
}

// Permanently remove a person (e.g. a test account) and everything tied to them in the app.
// Nothing in RepairShopr is touched. Real staff should be Deactivated instead (keeps their history).
async function deletePerson(me, { id, confirmName }) {
  const sql = db();
  const [p] = await sql`select * from people where id = ${String(id || "")}`;
  if (!p) throw new HttpError(404, "Unknown person");
  if (p.id === me.id) throw new HttpError(400, "You can't delete yourself");
  if (String(confirmName || "").trim().toLowerCase() !== p.name.trim().toLowerCase()) throw new HttpError(400, "Type their full name exactly to confirm");
  await sql.begin(async tx => {
    for (const t of ["attendance", "work_log", "timers", "time_entries", "notes", "assignment_log", "queue_log", "credit_shares", "diag_prompts", "refurbs", "notifications"]) {
      await tx.unsafe(`delete from ${t} where person_id = $1`, [p.id]).catch(e => { if (!/does not exist/.test(e.message)) throw e; });
    }
    await tx`update completions set assigned_person = null where assigned_person = ${p.id}`;
    await tx`update completions set primary_person = null where primary_person = ${p.id}`;
    await tx`update ticket_state set diagnosis_claimed_by = null where diagnosis_claimed_by = ${p.id}`;
    await tx`update ticket_state set repair_claimed_by = null where repair_claimed_by = ${p.id}`;
    await tx`delete from people where id = ${p.id}`;
  });
  return { ok: true };
}

async function setRoleGoal({ position, book, actual }) {
  if (!POSITIONS.includes(position)) throw new HttpError(400, "Unknown position");
  const mins = v => { const n = Math.round(Number(v)); if (!Number.isFinite(n) || n < 0 || n > 1440) throw new HttpError(400, "Goals must be between 0 and 24 hours"); return n; };
  const sql = db();
  const [row] = await sql`select value from settings where key = 'role_goals'`;
  const goals = { ...(row?.value || {}) };
  goals[position] = book == null ? null : { book: mins(book), actual: mins(actual ?? book) };
  return setSetting("role_goals", goals);
}
/** The name RepairShopr shows for a worksheet answer: this person's RS user name (else their name in the app). */
async function rsNameOf(me) {
  try {
    if (me.rs_user_id != null) {
      const u = ((await cacheValue("users")) || []).find(x => String(x.id) === String(me.rs_user_id));
      if (u?.name) return u.name;
    }
  } catch (e) { console.warn("rs name", e.message); }
  return me.name;
}

/* ---------------- ⚡ auto book time rules ---------------- */
async function saveBtRules(b) {
  const sql = db();
  if (b?.reset) { await sql`delete from settings where key = 'book_time_rules'`; return { ok: true, rules: DEFAULT_BT_RULES, custom: false }; }
  let rules;
  try { rules = cleanRules(b?.rules); } catch (e) { throw new HttpError(400, e.message); }
  await setSetting("book_time_rules", rules);
  return { ok: true, rules, custom: true };
}
/** Invoices saved before 113 have no short title (item) yet — re-read up to 15 of them in the chosen window now. */
async function btReread(b) {
  const sql = db();
  const days = Math.max(1, Math.min(60, Number(b?.days) || 14));
  // Same tickets the Recent list shows: any ticket with a line in the window (its older lines too).
  const stale = () => sql`select distinct invoice_id from invoice_lines where coalesce(item, '') = '' and not deposit
                          and ticket_id in (select distinct ticket_id from invoice_lines where ticket_id is not null and day >= current_date - ${days}::int)`;
  const rows = (await stale()).slice(0, 15);
  const r = await rereadInvoices(rows.map(x => Number(x.invoice_id)));
  return { ...r, left: (await stale()).length };
}
/** Recent tickets with invoice lines — the admin page runs the (draft) rules over them in the browser. */
async function btPreview(params) {
  const sql = db();
  const days = Math.max(1, Math.min(60, Number(params.get("days")) || 14));
  const lines = await sql`select l.ticket_id, l.invoice_id, l.day, l.item, l.name, l.category, l.price, l.cost, l.qty, l.bundle, l.labor
                          from invoice_lines l
                          where l.ticket_id in (select distinct ticket_id from invoice_lines where ticket_id is not null and day >= current_date - ${days}::int)
                            and not l.deposit order by l.ticket_id desc, l.line_id`;
  const ids = [...new Set(lines.map(l => Number(l.ticket_id)))].slice(0, 200);
  const [states, comps] = await Promise.all([
    sql`select ticket_id, rs_number, rs_subject, rs_problem_type, device_subtype, device_row, repair_type, addons from ticket_state where ticket_id = any(${ids}::bigint[])`,
    sql`select distinct on (ticket_id) ticket_id, work_date, book_minutes from completions where ticket_id = any(${ids}::bigint[]) order by ticket_id, work_date desc`,
  ]);
  const st = new Map(states.map(r => [Number(r.ticket_id), r])), cp = new Map(comps.map(r => [Number(r.ticket_id), r]));
  const dkey = d => (d ? new Date(d).toISOString().slice(0, 10) : null);
  return { days, tickets: ids.map(id => {
    const s = st.get(id) || {}, c = cp.get(id);
    const ls = lines.filter(l => Number(l.ticket_id) === id);
    return {
      id, num: s.rs_number || null, subject: s.rs_subject || "", issueType: s.rs_problem_type || null,
      deviceSubtype: s.device_subtype || null, deviceRow: s.device_row || null, repairType: s.repair_type || null, addons: Array.isArray(s.addons) ? s.addons : [],
      completedOn: c ? dkey(c.work_date) : null, bookMinutes: c ? c.book_minutes : null, lastDay: dkey(ls.reduce((a, l) => (dkey(l.day) > a ? dkey(l.day) : a), "")),
      lines: ls.map(l => ({ item: l.item || null, name: l.name || "", category: l.category || "", price: Number(l.price), cost: Number(l.cost), qty: Number(l.qty), bundle: !!l.bundle, labor: !!l.labor })),
    };
  }) };
}

async function setSetting(key, value) {
  const sql = db();
  await sql`insert into settings (key, value) values (${key}, ${sql.json(value)}) on conflict (key) do update set value = excluded.value`;
  return { ok: true };
}

/* ---------- 🕙 Open hours: a time range (or closed) for each weekday, plus special dates (holidays…) ---------- */
const DEFAULT_DAY = { start: "10:00", end: "18:00" };
function openHoursOf(v) {
  if (v?.week) return { week: v.week, special: v.special || {} };
  const one = v?.start ? { start: v.start, end: v.end } : DEFAULT_DAY;   // older single setting → every day the same
  return { week: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(d => [d, d === 0 ? { closed: true } : { ...one }])), special: {} };   // closed Sundays
}
function cleanOpenHours(b) {
  const hm = v => { const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(v || "").trim()); if (!m) throw new HttpError(400, "Use a time like 10:00 or 18:30"); return m[1].padStart(2, "0") + ":" + m[2]; };
  const day = (d, label) => {
    if (!d || d.closed) return { closed: true };
    const start = hm(d.start), end = hm(d.end);
    if (end <= start) throw new HttpError(400, `${label}: closing time has to be after opening time`);
    return { start, end };
  };
  const NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const week = Object.fromEntries(NAMES.map((n, i) => [i, day(b?.week?.[i], n)]));
  const special = {};
  for (const [date, d] of Object.entries(b?.special || {}).slice(0, 100)) {
    // "2026-12-24" = that date only · "07-04" = every year on that date · "nth:11:4:4" = every year, 4th Thursday of
    // November (month:weekday 0=Sun:which, -1 = last)
    if (!/^\d{4}-\d{2}-\d{2}$|^\d{2}-\d{2}$|^nth:(1[0-2]|[1-9]):[0-6]:(-1|[1-5])$/.test(date)) throw new HttpError(400, "Bad date");
    special[date] = day(d, date);
  }
  return { week, special };
}

async function setBookTimeCell({ cat, sub, rowIdx, colIdx, value, addon }) {
  const sql = db();
  return sql.begin(async tx => {
    const [r] = await tx`select value from settings where key = 'book_times' for update`;
    const bt = r?.value || {};
    const g = bt?.[cat]?.subtypes?.[sub];
    if (!g) throw new HttpError(400, "Unknown category/sub-type");
    const col = g.columns[colIdx];
    if (col == null) throw new HttpError(400, "Unknown cell");
    const trimmed = String(value ?? "").trim();
    // Misc Repair is "minutes per $100 of profit" (decimals OK, e.g. 25.55); everything else is whole minutes.
    const v = trimmed === "" ? null : (col === "Misc Repair" ? Math.max(0, Math.round((Number(trimmed) || 0) * 100) / 100) : Math.max(0, Math.round(Number(trimmed) || 0)));
    const row = g.rows[rowIdx];
    if (row == null) throw new HttpError(400, "Unknown cell");
    if (addon) {                                 // add-on minutes for this one model + repair type
      if (SPECIAL_COLS.includes(col)) throw new HttpError(400, `${col} can't be an add-on`);
      g.addOnData ||= {}; g.addOnData[row] ||= {};
      if (v == null) delete g.addOnData[row][col]; else g.addOnData[row][col] = v;
      await tx`update settings set value = ${tx.json(bt)} where key = 'book_times'`;
      return { ok: true, value: v };
    }
    g.data[row][col] = v;
    await tx`update settings set value = ${tx.json(bt)} where key = 'book_times'`;
    return { ok: true, value: g.data[row][col] };
  });
}

/* ---------- Book Time Database import (from the Excel / CSV export) ----------
   Each sub-type in the file REPLACES that sheet's models, repair types and minutes (sheets not in the file are left
   alone). Diagnostics and Misc Repair always stay. dryRun = just say what would change. The sheet as it was before
   the last import is kept, so it can be undone. */
const btNum = (col, raw) => {
  const t = String(raw ?? "").trim(); if (t === "" || /^n\/?a$/i.test(t) || t === "—" || t === "-") return null;
  const n = Number(t.replace(/[$,]/g, "")); if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `“${t}” isn't a number of minutes (${col})`);
  return col === "Misc Repair" ? Math.round(n * 100) / 100 : Math.round(n);
};
async function importBookTimes(me, { subs, dryRun }) {
  if (!Array.isArray(subs) || !subs.length) throw new HttpError(400, "Nothing to import — no book time sheets found in that file");
  return db().begin(async tx => {
    const [r] = await tx`select value from settings where key = 'book_times' for update`;
    const bt = r?.value || {}, before = JSON.parse(JSON.stringify(bt));
    const report = [], skipped = [];
    for (const s of subs.slice(0, 60)) {
      const g = bt?.[s.cat]?.subtypes?.[s.sub];
      if (!g) { skipped.push(`${s.cat}/${s.sub}`); continue; }
      const clean = x => String(x ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
      const rows = [], cols = [];
      for (const x of s.rows || []) { const v = clean(x); if (v && !rows.some(y => y.toLowerCase() === v.toLowerCase())) rows.push(v); }
      for (const x of s.columns || []) { const v = clean(x); if (v && !cols.some(y => y.toLowerCase() === v.toLowerCase())) cols.push(v); }
      if (!rows.length) throw new HttpError(400, `${g.label}: no models in the file`);
      for (const c of [...SPECIAL_COLS].reverse()) if (g.columns.includes(c) && !cols.includes(c)) cols.unshift(c);   // Diagnostics / Misc Repair stay if the sheet has them
      const data = {}, addOnData = {};
      for (const row of rows) {
        data[row] = {};
        const srcRow = Object.entries(s.data || {}).find(([k]) => clean(k).toLowerCase() === row.toLowerCase())?.[1];
        for (const c of cols) {
          const raw = srcRow ? Object.entries(srcRow).find(([k]) => clean(k).toLowerCase() === c.toLowerCase())?.[1] : undefined;
          let v = raw === undefined ? (SPECIAL_COLS.includes(c) ? (g.data?.[row]?.[c] ?? null) : null) : btNum(c, raw);
          if (c === "Misc Repair" && v == null) v = g.data?.[row]?.[c] ?? 30;   // a blank Misc Repair keeps its number (30 for a new model)
          data[row][c] = v;
        }
        // Add-ons: from the file if it has them, otherwise keep this model's current add-on minutes.
        const srcAo = s.hasAddons ? Object.entries(s.addOnData || {}).find(([k]) => clean(k).toLowerCase() === row.toLowerCase())?.[1] : g.addOnData?.[row];
        for (const c of cols) {
          if (SPECIAL_COLS.includes(c) || data[row][c] == null) continue;
          const raw = srcAo ? Object.entries(srcAo).find(([k]) => clean(k).toLowerCase() === c.toLowerCase())?.[1] : undefined;
          const v = raw === undefined ? null : btNum(`${c} add-on`, raw);
          if (v != null) (addOnData[row] ||= {})[c] = v;
        }
      }
      // What changes, for the confirm box.
      const addedRows = rows.filter(x => !g.rows.includes(x)), goneRows = g.rows.filter(x => !rows.includes(x));
      const addedCols = cols.filter(x => !g.columns.includes(x)), goneCols = g.columns.filter(x => !cols.includes(x));
      let cells = 0;
      for (const row of rows) for (const c of cols) {
        if ((g.data?.[row]?.[c] ?? null) !== data[row][c]) cells++;
        if ((g.addOnData?.[row]?.[c] ?? null) !== (addOnData[row]?.[c] ?? null)) cells++;
      }
      const reordered = !addedRows.length && !goneRows.length && rows.join("\u0001") !== g.rows.join("\u0001");
      if (cells || addedRows.length || goneRows.length || addedCols.length || goneCols.length || reordered || cols.join("\u0001") !== g.columns.join("\u0001"))
        report.push({ label: g.label, cells, addedRows, goneRows, addedCols, goneCols, reordered });
      Object.assign(g, { rows, columns: cols, data, addOnData });
    }
    if (!dryRun && report.length) {
      await tx`insert into settings (key, value) values ('book_times_backup', ${tx.json({ at: new Date().toISOString(), by: me.name, value: before })})
               on conflict (key) do update set value = excluded.value`;
      await tx`update settings set value = ${tx.json(bt)} where key = 'book_times'`;
    }
    return { ok: true, dryRun: !!dryRun, changes: report, skipped };
  });
}
async function undoBookTimeImport() {
  return db().begin(async tx => {
    const [b] = await tx`select value from settings where key = 'book_times_backup' for update`;
    if (!b?.value?.value) throw new HttpError(400, "There's no import to undo");
    await tx`update settings set value = ${tx.json(b.value.value)} where key = 'book_times'`;
    await tx`delete from settings where key = 'book_times_backup'`;
    return { ok: true };
  });
}

// Add/remove a model (row) or repair type (column) in one Book Time Database sub-type.
/** A renamed model / repair type keeps its auto book time keywords (saved rules only — the starting rules match by name). */
async function renameInBtRules(tx, sub, kind, old, label) {
  const [r] = await tx`select value from settings where key = 'book_time_rules' for update`;
  const R = r?.value; if (!R) return;
  const move = (o, a, b) => { if (o && a in o && !(b in o)) { o[b] = o[a]; delete o[a]; } };
  if (kind === "row") move(R.models?.[sub], old, label);
  else {
    move(R.repairs?.[sub], old, label);
    if (R.defaults?.[sub] === old) R.defaults[sub] = label;
    for (const sp of R.specials || []) if (sp.sub === sub && sp.repair === old) sp.repair = label;
  }
  await tx`update settings set value = ${tx.json(R)} where key = 'book_time_rules'`;
}
async function editBookTimeStructure({ cat, sub, op, name, index, to }) {
  return db().begin(async tx => {
    const [r] = await tx`select value from settings where key = 'book_times' for update`;
    const bt = r?.value || {};
    const label = Array.isArray(name) ? "" : String(name ?? "").trim().slice(0, 60);
    // Sub-types (sections like Phone / Tablet / Watch): add one, rename one, remove an added one, re-order them.
    if (op === "addSub") {
      const c = bt?.[cat];
      if (!c) throw new HttpError(400, "Unknown category");
      if (!label) throw new HttpError(400, "Name is empty");
      if (Object.values(c.subtypes).some(s => s.label.toLowerCase() === label.toLowerCase())) throw new HttpError(400, `"${label}" already exists`);
      let key = "c_" + (label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 30) || "sub"), n = 2;
      while (c.subtypes[key]) key = key.replace(/_\d+$/, "") + "_" + n++;
      // Starts with the same repair types as the category's first sheet (no models) — rename / remove as needed.
      const first = Object.values(c.subtypes)[0];
      const columns = first ? [...first.columns] : ["Diagnostics", "Misc Repair"];
      if (!columns.includes("Misc Repair")) columns.splice(columns[0] === "Diagnostics" ? 1 : 0, 0, "Misc Repair");
      // Keep an explicit section order (the database doesn't keep key order), new section at the bottom.
      const BUILTIN = { mobile: ["phone", "tablet", "watch"], computer: ["moduleLaptops", "desktop", "allInOne"], gaming: ["handheld", "console", "controller"], misc: ["misc"] }[cat] || [];
      if (!Array.isArray(c.order)) c.order = [...BUILTIN.filter(k => c.subtypes[k]), ...Object.keys(c.subtypes).filter(k => !BUILTIN.includes(k))];
      c.order = c.order.filter(k => c.subtypes[k]);
      c.subtypes[key] = { label, rows: [], columns, data: {}, addOnData: {} };
      c.order.push(key);
      await tx`update settings set value = ${tx.json(bt)} where key = 'book_times'`;
      return { ok: true, key };
    }
    if (op === "orderSubs") {
      // Section order on the page (and in exports): the full list of section keys, top to bottom.
      const c = bt?.[cat];
      if (!c) throw new HttpError(400, "Unknown category");
      const keys = Object.keys(c.subtypes), want = (Array.isArray(name) ? name : []).map(String);
      if (want.length !== keys.length || !keys.every(k => want.includes(k))) throw new HttpError(400, "Section list doesn't match — reload and try again");
      c.order = want;
      await tx`update settings set value = ${tx.json(bt)} where key = 'book_times'`;
      return { ok: true };
    }
    const g = bt?.[cat]?.subtypes?.[sub];
    if (!g) throw new HttpError(400, "Unknown category/sub-type");
    if (op === "renameSub") {
      if (!label) throw new HttpError(400, "Name is empty");
      if (Object.entries(bt[cat].subtypes).some(([k, s]) => k !== sub && s.label.toLowerCase() === label.toLowerCase())) throw new HttpError(400, `"${label}" already exists`);
      g.label = label;   // only the name people see; the key (and everything pointing at it) stays
      await tx`update settings set value = ${tx.json(bt)} where key = 'book_times'`;
      return { ok: true };
    }
    if (op === "delSub") {
      if (!/^c_/.test(sub)) throw new HttpError(400, "Only sections you added can be removed");
      delete bt[cat].subtypes[sub];
      if (Array.isArray(bt[cat].order)) bt[cat].order = bt[cat].order.filter(k => k !== sub);
      await tx`update ticket_state set device_subtype = null, device_row = null, repair_type = null, addons = '[]' where device_subtype = ${sub}`;
      await tx`update refurbs set subtype = null, model = null where subtype = ${sub} and state = 'open'`;
      await tx`update settings set value = ${tx.json(bt)} where key = 'book_times'`;
      return { ok: true };
    }
    if (op === "addRow" || op === "addCol") {
      if (!label) throw new HttpError(400, "Name is empty");
      const list = op === "addRow" ? g.rows : g.columns;
      if (list.some(x => x.toLowerCase() === label.toLowerCase())) throw new HttpError(400, `"${label}" already exists`);
      if (op === "addRow") { g.rows.push(label); g.data[label] = Object.fromEntries(g.columns.map(c => [c, c === "Misc Repair" ? 30 : null])); }
      else { g.columns.push(label); for (const row of g.rows) g.data[row][label] = null; }
    } else if (op === "moveCol") {
      // Re-order repair types. Diagnostics / Misc Repair stay first; the rest move among themselves.
      const from = Number(index), dest = Number(to), firstFree = g.columns.filter(c => SPECIAL_COLS.includes(c)).length;
      const col = g.columns[from];
      if (col == null || SPECIAL_COLS.includes(col) || !Number.isInteger(dest)) throw new HttpError(400, "Unknown repair type");
      const [c] = g.columns.splice(from, 1); g.columns.splice(Math.max(firstFree, Math.min(g.columns.length, dest)), 0, c);
    } else if (op === "renameCol") {
      // Rename a repair type: keeps every model's minutes + add-on minutes, and moves tickets/refurbs that use it.
      const old = g.columns[index];
      if (old == null) throw new HttpError(400, "Unknown repair type");
      if (SPECIAL_COLS.includes(old)) throw new HttpError(400, `${old} can't be renamed`);
      if (!label) throw new HttpError(400, "Name is empty");
      if (SPECIAL_COLS.some(x => x.toLowerCase() === label.toLowerCase())) throw new HttpError(400, `"${label}" is a reserved name`);
      if (label !== old && g.columns.some(x => x.toLowerCase() === label.toLowerCase() && x !== old)) throw new HttpError(400, `"${label}" already exists`);
      if (label !== old) {
        g.columns[index] = label;
        await renameInBtRules(tx, sub, "col", old, label);
        for (const r of Object.values(g.data || {})) if (old in r) { r[label] = r[old]; delete r[old]; }
        for (const r of Object.values(g.addOnData || {})) if (old in r) { r[label] = r[old]; delete r[old]; }
        const inSheet = (issueType, ts) => { const d = effectiveDevice(issueType, ts); return d.category === cat && d.subtype === sub; };
        const tix = await tx`select ticket_id, rs_problem_type, device_subtype, repair_type, addons from ticket_state where repair_type = ${old} or addons ? ${old}`;
        for (const t of tix.filter(t => inSheet(t.rs_problem_type, t))) {
          const ao = (Array.isArray(t.addons) ? t.addons : []).map(a => (a === old ? label : a));
          await tx`update ticket_state set repair_type = ${t.repair_type === old ? label : t.repair_type}, addons = ${tx.json(ao)} where ticket_id = ${t.ticket_id}`;
        }
        const refs = await tx`select id, issue_type, subtype, repairs from refurbs where repairs ? ${old}`;
        for (const x of refs.filter(x => inSheet(x.issue_type, { device_subtype: x.subtype }))) {
          await tx`update refurbs set repairs = ${tx.json((x.repairs || []).map(r => (r === old ? label : r)))} where id = ${x.id}`;
        }
      }
    } else if (op === "moveRow") {
      // Re-order models: move the one at `index` to position `to` (the minutes travel with it — they're keyed by name).
      const from = Number(index), dest = Math.max(0, Math.min(g.rows.length - 1, Number(to)));
      if (!Number.isInteger(from) || g.rows[from] == null || !Number.isInteger(dest)) throw new HttpError(400, "Unknown model");
      const [m] = g.rows.splice(from, 1); g.rows.splice(dest, 0, m);
    } else if (op === "renameRow") {
      // Rename a model: keeps its minutes and add-on minutes, and moves tickets/refurbs that use the old name.
      const old = g.rows[index];
      if (old == null) throw new HttpError(400, "Unknown model");
      if (!label) throw new HttpError(400, "Name is empty");
      if (label !== old && g.rows.some(x => x.toLowerCase() === label.toLowerCase() && x !== old)) throw new HttpError(400, `"${label}" already exists`);
      if (label !== old) {
        g.rows[index] = label;
        g.data[label] = g.data[old] || {}; delete g.data[old];
        if (g.addOnData?.[old]) { g.addOnData[label] = g.addOnData[old]; delete g.addOnData[old]; }
        await renameInBtRules(tx, sub, "row", old, label);
        await tx`update ticket_state set device_row = ${label} where device_category = ${cat} and device_subtype = ${sub} and device_row = ${old}`;
        const refs = await tx`select id, issue_type, subtype from refurbs where model = ${old}`;
        const mine = refs.filter(x => { const m = ISSUE_TYPE_TO_DEVICE[x.issue_type]; if (!m || m.category !== cat) return false;
          const st = subOk(m, x.subtype) ? x.subtype : m.subtype; return st === sub; }).map(x => x.id);
        if (mine.length) await tx`update refurbs set model = ${label} where id = any(${mine})`;
      }
    } else if (op === "delRow") {
      const row = g.rows[index];
      if (row == null) throw new HttpError(400, "Unknown model");
      g.rows.splice(index, 1); delete g.data[row]; if (g.addOnData) delete g.addOnData[row];
    } else if (op === "delCol") {
      const col = g.columns[index];
      if (col == null) throw new HttpError(400, "Unknown repair type");
      if (col === "Misc Repair") throw new HttpError(400, "Misc Repair is used by automatic book time on every sheet — it can't be removed");
      g.columns.splice(index, 1); for (const row of g.rows) delete g.data[row][col];
      for (const r of Object.values(g.addOnData || {})) delete r[col];
    } else throw new HttpError(400, "Bad operation");
    await tx`update settings set value = ${tx.json(bt)} where key = 'book_times'`;
    return { ok: true };
  });
}

// Save (or remove, key = null) a person's own RepairShopr API key. The key is checked with RS first:
// it has to work, and it has to belong to the RS user this person is linked to (or it links them).
async function setPersonKey({ personId, key }) {
  const sql = db();
  const [p] = await sql`select * from people where id = ${personId}`;
  if (!p) throw new HttpError(404, "Unknown person");
  const k = String(key || "").trim();
  if (!k) {
    await sql`update people set rs_api_key_enc = null, rs_api_key_last4 = null, rs_api_key_owner = null where id = ${p.id}`;
    return { ok: true, removed: true };
  }
  let who;
  try { who = await whoIsKey(k); }
  catch (e) { throw new HttpError(400, `RepairShopr didn't accept that key (${e.message.replace(/^RepairShopr /, "").slice(0, 120)})`); }
  if (p.rs_user_id != null && who.id != null && String(p.rs_user_id) !== String(who.id)) {
    throw new HttpError(400, `That key belongs to ${who.name} in RepairShopr, not ${p.name}. Check you copied the right key (or fix ${p.name}'s RepairShopr link first).`);
  }
  if (p.rs_user_id == null && who.id != null) {
    const [other] = await sql`select name from people where rs_user_id = ${who.id} and id <> ${p.id}`;
    if (other) throw new HttpError(400, `That key belongs to ${who.name} in RepairShopr, who is already ${other.name} in this app — not ${p.name}.`);
    await sql`update people set rs_user_id = ${who.id} where id = ${p.id}`;
  }
  await sql`update people set rs_api_key_enc = ${encryptSecret(k)}, rs_api_key_last4 = ${last4(k)}, rs_api_key_owner = ${who.name} where id = ${p.id}`;
  return { ok: true, owner: who.name };
}

// The default key (used for reading, and for anyone without their own key). key = null → go back to Netlify's RS_API_KEY.
async function setDefaultKey({ key }) {
  const sql = db();
  const k = String(key || "").trim();
  if (!k) {
    await sql`delete from settings where key = 'default_rs_api_key'`;
    forgetDefaultKey();
    return { ok: true, removed: true };
  }
  let who;
  try { who = await whoIsKey(k); }
  catch (e) { throw new HttpError(400, `RepairShopr didn't accept that key (${e.message.replace(/^RepairShopr /, "").slice(0, 120)})`); }
  const value = { enc: encryptSecret(k), last4: last4(k), owner: who.name };
  await sql`insert into settings (key, value) values ('default_rs_api_key', ${sql.json(value)}) on conflict (key) do update set value = excluded.value`;
  forgetDefaultKey();
  await invalidate("tickets");
  return { ok: true, owner: who.name };
}

async function keysInfo() {
  const [row] = await db()`select value from settings where key = 'default_rs_api_key'`;
  if (row) return { default: { source: "admin", last4: row.value.last4, owner: row.value.owner } };
  if (process.env.RS_API_KEY) {
    let owner = null;
    try { owner = (await whoIsKey(process.env.RS_API_KEY)).name; } catch {}
    return { default: { source: "netlify", last4: last4(process.env.RS_API_KEY), owner } };
  }
  return { default: { source: "none" } };
}

function slug(name) { return String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "person"; }

async function upsertPerson(me, b) {
  const sql = db();
  if (b.create) {
    const name = String(b.name || "").trim();
    if (!name) throw new HttpError(400, "Name required");
    const email = await checkUsername(b.email, null);          // required: it's how they sign in
    const pw = checkPassword(b.password);
    let id = slug(name.split(" ")[0]);
    const existing = new Set((await sql`select id from people`).map(r => r.id));
    for (let i = 2; existing.has(id); i++) id = `${slug(name.split(" ")[0])}${i}`;
    const initials = (b.initials || name.split(/\s+/).map(w => w[0]).join("").slice(0, 2)).toUpperCase();
    const [{ n }] = await sql`select count(*)::int as n from people`;
    await sql`insert into people (id, name, initials, color, positions, sort, username, password_hash, password_set_at)
              values (${id}, ${name}, ${initials}, ${PERSON_COLORS[n % PERSON_COLORS.length]}, ${["Technician"]}::text[], ${n},
                      ${email}, extensions.crypt(${pw}, extensions.gen_salt('bf', 10)), now())`;
    return { ok: true, id };
  }
  const [p] = await sql`select * from people where id = ${b.id}`;
  if (!p) throw new HttpError(404, "Unknown person");
  if (b.positions !== undefined) {
    const pos = (b.positions || []).filter(x => POSITIONS.includes(x));
    await sql`update people set positions = ${pos}::text[] where id = ${p.id}`;
  }
  if (b.defaultPosition !== undefined) {
    const cur = b.positions !== undefined ? (b.positions || []) : (p.positions || []);
    if (!cur.includes(b.defaultPosition)) throw new HttpError(400, "Pick one of their assigned positions as the default");
    await sql`update people set default_position = ${b.defaultPosition} where id = ${p.id}`;
  }
  if (b.keyholder !== undefined) await sql`update people set is_keyholder = ${!!b.keyholder} where id = ${p.id}`;
  if (b.rsUserId !== undefined) {
    const v = b.rsUserId === null || b.rsUserId === "" ? null : Number(b.rsUserId);
    if (v != null) await sql`update people set rs_user_id = null where rs_user_id = ${v} and id <> ${p.id}`;
    await sql`update people set rs_user_id = ${v} where id = ${p.id}`;
  }
  if (b.name !== undefined) {   // rename (keeps their id, history, PIN and links); initials follow the new name
    const name = String(b.name).trim().replace(/\s+/g, " ").slice(0, 60);
    if (!name) throw new HttpError(400, "Name can't be empty");
    const initials = name.split(" ").map(w => w[0]).join("").slice(0, 2).toUpperCase();
    await sql`update people set name = ${name}, initials = ${initials} where id = ${p.id}`;
  }
  if (b.color !== undefined) {   // their color: avatar + Calendar entries
    const c = String(b.color || "").trim().toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(c)) throw new HttpError(400, "Pick a color");
    await sql`update people set color = ${c} where id = ${p.id}`;
  }
  if (b.active !== undefined) {
    if (p.id === me.id && !b.active) throw new HttpError(400, "You can't deactivate yourself");
    await sql`update people set active = ${!!b.active} where id = ${p.id}`;
  }
  return { ok: true };
}

async function rsCheck() {
  const out = { ok: false, errors: [] };
  try {
    const r = await getTickets({ force: true, maxWaitMs: 8000 });
    if (r.error) out.errors.push(r.error);
    const list = r.value.list;
    out.fetchMs = r.value.fetchMs ?? null;
    out.ticketCount = list.length;
    out.openMeta = r.value.openMeta;
    out.statuses = countBy(list, t => t.status || "(blank)");
    out.issueTypes = countBy(list, t => t.issueType || "(blank)");
    // One raw ticket, fetched just for this check — never cached, and custom fields (can hold customer passwords) removed.
    try { const raw = (await rs(`/tickets?status=${encodeURIComponent("Not Closed")}&page=1`))?.tickets?.[0]; if (raw) { delete raw.properties; out.sampleRaw = raw; } } catch {}
    out.ok = true;
  } catch (e) { out.errors.push(e.message); }
  try {
    out.users = await getUsers({ force: true, maxWaitMs: 4000 });
  } catch (e) { out.errors.push(e.message); }
  return out;
}
function countBy(list, fn) {
  const m = {};
  for (const x of list) { const k = fn(x); m[k] = (m[k] || 0) + 1; }
  return Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ value: k, count: n }));
}
