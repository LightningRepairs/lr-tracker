// 📅 Schedule: shifts come from each person's Google Calendar ("Secret address in iCal format" links —
// read-only, nothing to log into). Call-offs come from the shared "Call off" calendar plus call-offs
// made in the app; PTO requests live in the app (an admin approves them).
//
// Months: Mon–Sun weeks, and a week belongs to the month its Monday is in (so December 2026 is
// Mon Dec 7 – Sun Jan 3). Next month is "finalized" — and becomes visible — on the 16th of the month
// before it. People always see 3 months: the newest finalized month and the two before it.
import ICAL from "ical.js";
import crypto from "node:crypto";
import { db } from "./db.mjs";
import { cached } from "./rs.mjs";
import { SHOP_TZ, today, shopOffset } from "./time.mjs";

/* ---------- day math (YYYY-MM-DD strings, noon UTC so DST never bites) ---------- */
const pad = n => String(n).padStart(2, "0");
const P = s => new Date(s + "T12:00:00Z");
export const addDays = (s, n) => new Date(P(s).getTime() + n * 86400000).toISOString().slice(0, 10);
const dow = s => P(s).getUTCDay();
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function firstMonday(y, m) { let d = `${y}-${pad(m + 1)}-01`; while (dow(d) !== 1) d = addDays(d, 1); return d; }
export function trackMonth(y, m) {
  const ny = m === 11 ? y + 1 : y, nm = (m + 1) % 12;
  return { y, m, name: MONTHS[m], start: firstMonday(y, m), end: addDays(firstMonday(ny, nm), -1) };   // end = a Sunday
}
export function monthOf(day) {
  const y = +day.slice(0, 4), m = +day.slice(5, 7) - 1, t = trackMonth(y, m);
  return day >= t.start ? t : (m === 0 ? trackMonth(y - 1, 11) : trackMonth(y, m - 1));
}
const nextOf = t => trackMonth(t.m === 11 ? t.y + 1 : t.y, (t.m + 1) % 12);
const prevOf = t => trackMonth(t.m === 0 ? t.y - 1 : t.y, (t.m + 11) % 12);
/** A month is finalized (and shows up) on the 16th of the calendar month before it. */
export const finalizeDay = t => { const p = prevOf(t); return `${p.y}-${pad(p.m + 1)}-16`; };
/** The 3 months anyone can see right now, plus the next one (locked) and when it finalizes. */
export function scheduleWindow(t0 = today()) {
  const cur = monthOf(t0), nxt = nextOf(cur);
  const newest = t0 >= finalizeDay(nxt) ? nxt : cur;
  const months = [prevOf(prevOf(newest)), prevOf(newest), newest];
  const locked = nextOf(newest);
  return { today: t0, current: cur.start, months, from: months[0].start, to: newest.end, locked: { ...locked, finalizes: finalizeDay(locked) } };
}

/* ---------- reading Google Calendar secret iCal links ---------- */
export function validIcalUrl(u) {
  const s = String(u || "").trim();
  return /^https:\/\/calendar\.google\.com\/calendar\/ical\/[^\s]+\.ics$/i.test(s) || (process.env.ICAL_TEST_HOSTS && s.startsWith(process.env.ICAL_TEST_HOSTS)) ? s : null;
}
const hm = new Intl.DateTimeFormat("en-GB", { timeZone: SHOP_TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: SHOP_TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const localDay = ms => ymd.format(new Date(ms));
const localHour = ms => { const [h, m] = hm.format(new Date(ms)).split(":").map(Number); return h + m / 60; };
const dayStartMs = day => Date.parse(`${day}T00:00:00${shopOffset(day)}`);

/** Every event (repeats expanded) that touches [fromDay, toDay], in shop time. */
export function expandIcs(text, fromDay, toDay) {
  const comp = new ICAL.Component(ICAL.parse(text));
  for (const tz of comp.getAllSubcomponents("vtimezone")) {
    try { const z = new ICAL.Timezone(tz); if (!ICAL.TimezoneService.has(z.tzid)) ICAL.TimezoneService.register(z); } catch { /* bad zone — times fall back to UTC */ }
  }
  const fromMs = dayStartMs(fromDay), toMs = dayStartMs(addDays(toDay, 1));
  const masters = new Map(), exceptions = [];
  for (const v of comp.getAllSubcomponents("vevent")) {
    if (String(v.getFirstPropertyValue("status") || "").toUpperCase() === "CANCELLED") continue;
    const e = new ICAL.Event(v);
    if (e.isRecurrenceException()) exceptions.push(e); else masters.set(e.uid + "|" + masters.size, e);
  }
  const byUid = new Map(); for (const e of masters.values()) byUid.set(e.uid, e);
  for (const x of exceptions) { const m = byUid.get(x.uid); if (m) { try { m.relateException(x); } catch { /* ignore */ } } }
  const out = [];
  const push = (summary, desc, uid, s, e) => {
    if (s.isDate) {            // all-day: one entry per day (end date is exclusive)
      let d = s.toString().slice(0, 10); const last = addDays(e ? e.toString().slice(0, 10) : addDays(d, 1), -1);
      for (let i = 0; d <= last && i < 400; i++, d = addDays(d, 1)) if (d >= fromDay && d <= toDay) out.push({ uid, title: summary, desc, allDay: true, day: d });
      return;
    }
    const sm = s.toJSDate().getTime(), em = (e ? e.toJSDate() : s.toJSDate()).getTime();
    if (em <= fromMs || sm >= toMs) return;
    const day = localDay(sm), endDay = localDay(Math.max(sm, em - 1));
    out.push({ uid, title: summary, desc, allDay: false, day, from: localHour(sm), to: endDay === day ? localHour(em) || 24 : 24, startMs: sm, endMs: em });
  };
  for (const e of masters.values()) {
    const summary = String(e.summary || ""), desc = String(e.description || "");
    if (!e.isRecurring()) { push(summary, desc, e.uid, e.startDate, e.endDate); continue; }
    const it = e.iterator();
    for (let n = 0, next; (next = it.next()) && n < 3000; n++) {
      if (next.toJSDate().getTime() >= toMs) break;
      const occ = e.getOccurrenceDetails(next);
      if (String(occ.item.component.getFirstPropertyValue("status") || "").toUpperCase() === "CANCELLED") continue;
      push(String(occ.item.summary || summary), String(occ.item.description || desc), e.uid, occ.startDate, occ.endDate);
    }
  }
  return out.sort((a, b) => a.day.localeCompare(b.day) || (a.from ?? -1) - (b.from ?? -1));
}

const hash = s => crypto.createHash("sha256").update(String(s)).digest("hex").slice(0, 16);
/** One calendar's events for a day range, cached ~2 min (the every-minute job keeps it warm). */
export async function readCalendar(url, fromDay, toDay, { force = false, maxWaitMs } = {}) {
  const { value } = await cached(`ical:${hash(url)}:${fromDay}:${toDay}`, force ? 0 : 120, async () => {
    const r = await fetch(url, { headers: { Accept: "text/calendar" }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`Google answered HTTP ${r.status}${r.status === 404 ? " — the link is wrong or was reset" : ""}`);
    const text = await r.text();
    if (!/BEGIN:VCALENDAR/.test(text)) throw new Error("That link didn't return a calendar");
    return { events: expandIcs(text, fromDay, toDay), at: Date.now() };
  }, { maxWaitMs });
  return value;
}

/* ---------- people ↔ call-off titles ---------- */
// A call-off calendar event belongs to whoever is named in its title ("Drew — sick", "Zach call off").
// Full name wins; a first name only counts when nobody else shares it.
export function matchPeople(title, people) {
  const t = ` ${String(title || "").toLowerCase().replace(/[^a-z0-9' ]+/g, " ")} `;
  const has = w => w && t.includes(` ${w.toLowerCase().replace(/[^a-z0-9' ]+/g, " ").trim()} `);
  const full = people.filter(p => has(p.name));
  if (full.length) return full.map(p => p.id);
  const firsts = {}; for (const p of people) { const f = p.name.split(/\s+/)[0].toLowerCase(); (firsts[f] ||= []).push(p.id); }
  return Object.entries(firsts).filter(([f, ids]) => ids.length === 1 && has(f)).map(([, ids]) => ids[0]);
}
/** Events the app put in Google itself carry a marker, so they aren't counted twice. */
export const appMarker = (kind, id) => `[lr-${kind}:${id}]`;
export const hasAppMarker = desc => /\[lr-(calloff|pto):\d+\]/.test(String(desc || ""));
