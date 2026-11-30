// 📅 Schedule tab — endpoints. Shifts come only for the 3 visible months (the server enforces it).
import { db } from "./db.mjs";
import { today } from "./time.mjs";
import { encryptSecret, decryptSecret, last4 } from "./secrets.mjs";
import { scheduleWindow, readCalendar, validIcalUrl, matchPeople, appMarker, hasAppMarker, addDays } from "./schedule.mjs";
import { robotConfig, setRobot, robotCheck, gcalAdd, gcalRemove } from "./gcal.mjs";

export class ScheduleError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = msg => new ScheduleError(400, msg);
const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && !isNaN(Date.parse(s));
const isTime = s => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(s || ""));
const dstr = d => (d == null ? null : (typeof d === "string" ? d.slice(0, 10) : new Date(d).toISOString().slice(0, 10)));
const firstName = n => String(n || "").split(/\s+/)[0];
const CALLOFF_PAST_DAYS = 45, CALLOFF_AHEAD_DAYS = 400;

async function calloffCalUrl() {
  const [r] = await db()`select value from settings where key = 'calloff_ical'`;
  return r?.value?.enc ? decryptSecret(r.value.enc) : null;
}

/** Everything the Schedule tab shows. */
export async function getSchedule(me, { force = false } = {}) {
  const sql = db();
  const t0 = today(), win = scheduleWindow(t0);
  const people = await sql`select id, name, initials, color, active, shift_ical_enc, shift_ical_last4, offsite_ical_enc, offsite_ical_last4 from people order by sort, name`;
  const active = people.filter(p => p.active);
  const calStatus = [];   // admin only: which links work
  const shifts = [];
  const jobs = [];
  for (const p of active) for (const kind of ["shift", "offsite"]) {
    const enc = kind === "shift" ? p.shift_ical_enc : p.offsite_ical_enc;
    const url = enc && decryptSecret(enc);
    if (!url) continue;
    jobs.push(readCalendar(url, win.from, win.to, { force, maxWaitMs: force ? 9000 : 3500 })
      .then(v => {
        for (const e of v.events) shifts.push({ pid: p.id, kind: kind === "offsite" ? "offsite" : "on", day: e.day, from: e.allDay ? null : e.from, to: e.allDay ? null : e.to, allDay: e.allDay });
        calStatus.push({ pid: p.id, kind, ok: true, count: v.events.length, at: v.at });
      })
      .catch(e => calStatus.push({ pid: p.id, kind, ok: false, error: e.message })));
  }
  // Call off calendar (Google): who's named in each event's title. Events the app made itself are skipped.
  const coUrl = await calloffCalUrl();
  const gCallOffs = [];
  if (coUrl) jobs.push(readCalendar(coUrl, addDays(t0, -CALLOFF_PAST_DAYS), addDays(t0, CALLOFF_AHEAD_DAYS), { force, maxWaitMs: force ? 9000 : 3500 })
    .then(v => {
      let unmatched = 0;
      for (const e of v.events) {
        if (hasAppMarker(e.desc)) continue;
        const ids = matchPeople(e.title, active);
        if (!ids.length) { unmatched++; continue; }
        for (const pid of ids) gCallOffs.push({ pid, day: e.day, title: e.title });
      }
      calStatus.push({ pid: null, kind: "calloff", ok: true, count: v.events.length, unmatched, at: v.at });
    })
    .catch(e => calStatus.push({ pid: null, kind: "calloff", ok: false, error: e.message })));
  await Promise.all(jobs);

  const [appCallOffs, ptoRows] = await Promise.all([
    sql`select * from calloffs where day >= ${addDays(t0, -CALLOFF_PAST_DAYS)} order by day`,
    sql`select * from pto_requests where status <> 'cancelled' and (to_day >= ${win.from} or person_id = ${me.id}) order by from_day`,
  ]);
  const inWin = d => d >= win.from && d <= win.to;
  // Everyone sees WHO is off on a visible day — never why.
  const callOffs = [];
  const seen = new Set();
  for (const c of [...appCallOffs.map(r => ({ pid: r.person_id, day: dstr(r.day) })), ...gCallOffs]) {
    const k = c.pid + c.day; if (seen.has(k) || !inWin(c.day)) continue; seen.add(k); callOffs.push({ pid: c.pid, day: c.day });
  }
  const pto = ptoRows.filter(r => r.status === "approved").map(r => ({ pid: r.person_id, from: dstr(r.from_day), to: dstr(r.to_day), partial: r.part_day, fromTime: r.from_time, toTime: r.to_time }))
    .filter(r => r.to >= win.from && r.from <= win.to);
  const mine = {
    callOffs: [
      ...appCallOffs.filter(r => r.person_id === me.id && dstr(r.day) >= t0).map(r => ({ id: Number(r.id), day: dstr(r.day), reason: r.reason || "", source: "app", synced: !!r.gcal_event_id, syncError: r.gcal_error || null })),
      ...gCallOffs.filter(c => c.pid === me.id && c.day >= t0 && !appCallOffs.some(r => r.person_id === me.id && dstr(r.day) === c.day)).map(c => ({ id: null, day: c.day, reason: c.title, source: "google" })),
    ].sort((a, b) => a.day.localeCompare(b.day)),
    pto: ptoRows.filter(r => r.person_id === me.id).map(ptoOut).sort((a, b) => b.from.localeCompare(a.from)),
  };
  const out = {
    window: { today: t0, current: win.current, from: win.from, to: win.to, months: win.months.map(m => ({ y: m.y, m: m.m, name: m.name, start: m.start, end: m.end })),
              locked: { name: win.locked.name, y: win.locked.y, finalizes: win.locked.finalizes } },
    people: active.filter(p => p.shift_ical_enc || p.offsite_ical_enc || shifts.some(s => s.pid === p.id)).map(p => p.id),
    shifts: shifts.filter(s => inWin(s.day)),
    callOffs, pto, mine,
  };
  if (me.is_admin) {
    const robot = await robotConfig().catch(() => null);
    const [co] = await sql`select value from settings where key = 'calloff_ical'`;
    out.admin = {
      calendars: people.filter(p => p.active).map(p => ({ id: p.id, shiftLast4: p.shift_ical_enc ? p.shift_ical_last4 : null, offsiteLast4: p.offsite_ical_enc ? p.offsite_ical_last4 : null })),
      calloffLast4: co?.value?.enc ? co.value.last4 : null,
      status: calStatus,
      robot: robot ? { email: robot.email, calendarId: robot.calendarId || "" } : null,
      ptoRequests: (await sql`select r.*, p.name from pto_requests r join people p on p.id = r.person_id
                              where r.status = 'pending' or (r.decided_at > now() - interval '14 days' and r.status in ('approved','denied')) order by r.status = 'pending' desc, r.from_day`)
        .map(r => ({ ...ptoOut(r), personId: r.person_id, name: r.name })),
    };
  }
  return out;
}
const ptoOut = r => ({ id: Number(r.id), from: dstr(r.from_day), to: dstr(r.to_day), partial: r.part_day, fromTime: r.from_time, toTime: r.to_time, note: r.note || "", status: r.status,
  synced: !!r.gcal_event_id, syncError: r.gcal_error || null, createdAt: r.created_at ? new Date(r.created_at).getTime() : null });

/* ---------- call off (yourself) ---------- */
export async function callOff(me, { day, reason }) {
  const t0 = today();
  if (!isDay(day)) throw bad("Pick a day");
  if (day < t0) throw bad("You can't call off a day that's already passed");
  if (day > addDays(t0, CALLOFF_AHEAD_DAYS)) throw bad("That's more than a year out");
  const sql = db();
  const [row] = await sql`insert into calloffs (person_id, day, reason) values (${me.id}, ${day}, ${String(reason || "").trim().slice(0, 200)})
                          on conflict (person_id, day) do nothing returning id`;
  if (!row) throw bad("You already called off that day");
  // Also put it on the Google "Call off" calendar (no reason — the calendar is shared).
  let synced = false;
  try {
    const eventId = await gcalAdd({ summary: `${firstName(me.name)} — call off`, description: `Called off in the ticket tracker. ${appMarker("calloff", row.id)}`,
      start: { date: day }, end: { date: addDays(day, 1) }, transparency: "transparent" });
    if (eventId) { await sql`update calloffs set gcal_event_id = ${eventId} where id = ${row.id}`; synced = true; }
  } catch (e) { await sql`update calloffs set gcal_error = ${e.message.slice(0, 300)} where id = ${row.id}`; }
  return { ok: true, id: Number(row.id), synced };
}
export async function undoCallOff(me, { id }) {
  const sql = db();
  const [r] = await sql`select * from calloffs where id = ${Number(id) || 0}`;
  if (!r) throw new ScheduleError(404, "That call-off is already gone");
  if (r.person_id !== me.id && !me.is_admin) throw new ScheduleError(403, "That isn't your call-off");
  if (dstr(r.day) < today()) throw bad("That day already passed");
  try { await gcalRemove(r.gcal_event_id); } catch (e) { throw bad(`Couldn't remove it from Google Calendar: ${e.message}`); }
  await sql`delete from calloffs where id = ${r.id}`;
  return { ok: true };
}

/* ---------- PTO ---------- */
export async function requestPto(me, b) {
  const t0 = today(), from = b.from, to = b.to || b.from;
  if (!isDay(from)) throw bad("Pick the first day");
  if (!isDay(to) || to < from) throw bad("The last day can't be before the first day");
  if (from < t0) throw bad("PTO has to start today or later");
  if (to > addDays(from, 60)) throw bad("That's more than 60 days — split it into separate requests");
  const partial = !!b.partial;
  if (partial && (from !== to)) throw bad("Part-day PTO is for one day — pick the same first and last day");
  if (partial && (!isTime(b.fromTime) || !isTime(b.toTime) || b.toTime <= b.fromTime)) throw bad("Pick the start and end time");
  const sql = db();
  const [row] = await sql`insert into pto_requests (person_id, from_day, to_day, part_day, from_time, to_time, note)
                          values (${me.id}, ${from}, ${to}, ${partial}, ${partial ? b.fromTime : null}, ${partial ? b.toTime : null}, ${String(b.note || "").trim().slice(0, 300)})
                          returning id`;
  await sql`insert into notifications (kind, person_id, data) values ('pto_request', ${me.id}, ${sql.json({ id: Number(row.id), from, to, partial, fromTime: partial ? b.fromTime : null, toTime: partial ? b.toTime : null })})`;
  return { ok: true, id: Number(row.id) };
}
export async function cancelPto(me, { id }) {
  const sql = db();
  const [r] = await sql`select * from pto_requests where id = ${Number(id) || 0}`;
  if (!r || r.person_id !== me.id) throw new ScheduleError(404, "That request is gone");
  if (r.status !== "pending") throw bad("Only a pending request can be cancelled — ask Samuel to change an approved one");
  await sql`update pto_requests set status = 'cancelled' where id = ${r.id}`;
  return { ok: true };
}
export async function decidePto(me, { id, approve }) {
  const sql = db();
  const [r] = await sql`select r.*, p.name from pto_requests r join people p on p.id = r.person_id where r.id = ${Number(id) || 0}`;
  if (!r) throw new ScheduleError(404, "That request is gone");
  if (r.status !== "pending" && !(r.status === "approved" && !approve)) throw bad("That request was already decided");
  if (!approve) {
    if (r.gcal_event_id) { try { await gcalRemove(r.gcal_event_id); } catch (e) { throw bad(`Couldn't remove it from Google Calendar: ${e.message}`); } }
    await sql`update pto_requests set status = 'denied', decided_by = ${me.id}, decided_at = now(), gcal_event_id = null where id = ${r.id}`;
    return { ok: true, status: "denied" };
  }
  await sql`update pto_requests set status = 'approved', decided_by = ${me.id}, decided_at = now() where id = ${r.id}`;
  let synced = false;
  try {
    const from = dstr(r.from_day), to = dstr(r.to_day);
    const when = r.part_day
      ? { start: { dateTime: `${from}T${r.from_time}:00`, timeZone: process.env.SHOP_TZ || "America/Indiana/Indianapolis" }, end: { dateTime: `${from}T${r.to_time}:00`, timeZone: process.env.SHOP_TZ || "America/Indiana/Indianapolis" } }
      : { start: { date: from }, end: { date: addDays(to, 1) } };
    const eventId = await gcalAdd({ summary: `${firstName(r.name)} — PTO`, description: `Approved PTO (ticket tracker). ${appMarker("pto", r.id)}`, ...when, transparency: "transparent" });
    if (eventId) { await sql`update pto_requests set gcal_event_id = ${eventId}, gcal_error = null where id = ${r.id}`; synced = true; }
  } catch (e) { await sql`update pto_requests set gcal_error = ${e.message.slice(0, 300)} where id = ${r.id}`; }
  return { ok: true, status: "approved", synced };
}

/* ---------- admin: calendar links + robot ---------- */
export async function setScheduleCal({ personId, kind, url }) {
  const sql = db();
  const clean = url === null || url === "" ? null : validIcalUrl(url);
  if (url && !clean) throw bad("That isn't a Google Calendar secret link — it should start with https://calendar.google.com/calendar/ical/ and end with .ics");
  let test = null;
  if (clean) {   // try it right away so a bad link shows up now, not later
    const w = scheduleWindow();
    try { const v = await readCalendar(clean, kind === "calloff" ? today() : w.from, kind === "calloff" ? addDays(today(), 60) : w.to, { force: true, maxWaitMs: 9000 }); test = { count: v.events.length }; }
    catch (e) { throw bad(`Couldn't read that calendar: ${e.message}`); }
  }
  if (kind === "calloff") {
    if (clean) await sql`insert into settings (key, value) values ('calloff_ical', ${sql.json({ enc: encryptSecret(clean), last4: last4(clean.replace(/\/basic\.ics$/, "")) })})
                         on conflict (key) do update set value = excluded.value`;
    else await sql`delete from settings where key = 'calloff_ical'`;
    return { ok: true, test };
  }
  if (!["shift", "offsite"].includes(kind)) throw bad("Unknown calendar");
  const [p] = await sql`select id from people where id = ${String(personId || "")}`;
  if (!p) throw new ScheduleError(404, "Unknown person");
  const enc = clean ? encryptSecret(clean) : null, l4 = clean ? last4(clean.replace(/\/basic\.ics$/, "")) : null;
  if (kind === "shift") await sql`update people set shift_ical_enc = ${enc}, shift_ical_last4 = ${l4} where id = ${p.id}`;
  else await sql`update people set offsite_ical_enc = ${enc}, offsite_ical_last4 = ${l4} where id = ${p.id}`;
  return { ok: true, test };
}
export async function saveRobot({ json, calendarId, remove }) {
  try {
    if (remove) { await setRobot(null); return { ok: true, robot: null }; }
    const robot = await setRobot(json ? String(json) : "", calendarId);
    let check = null;
    if (robot.calendarId) { try { check = await robotCheck(); } catch (e) { check = { ok: false, error: e.message }; } }
    return { ok: true, robot, check };
  } catch (e) { throw bad(e.message); }
}
