// Pulls tickets + users from RepairShopr (through the cache), links people to RS users by name,
// and records who's assigned to what today. Used by page loads (with short time budgets) and by
// the scheduled background refresh (no budget).
import { db } from "./db.mjs";
import { today, shopDate } from "./time.mjs";
import { getTickets, getUsers } from "./rs.mjs";
import { ensureSchema } from "./migrate.mjs";
import crypto from "node:crypto";

export const DEFAULT_QUEUE_STATUSES = ["New", "In Progress", "Customer Reply", "Needs Parts Ordered", "Needs Called", "Waiting on Process"];

// The last ticket list (+ who's who, statuses, day) THIS server copy recorded. Recording the same thing again changes
// nothing, so it's skipped — the every-minute refresh no longer rewrites every ticket when RepairShopr had no news.
let lastSnapKey = null;
// light: just keep the RepairShopr copies fresh (page loads); people/settings are only read when there's news to record.
export async function syncFromRs({ force = false, ticketsWaitMs, usersWaitMs, light = false } = {}) {
  const sql = db();
  await ensureSchema();
  const t0 = today();

  let rsError = null, list = [], fresh = false, ageSec = null, rsUsers = [], fetchMs = null;
  const [tr, ur] = await Promise.allSettled([
    getTickets({ force, maxWaitMs: ticketsWaitMs }),
    getUsers({ force, maxWaitMs: usersWaitMs }),
  ]);
  if (light && !(tr.status === "fulfilled" && tr.value.fresh && !tr.value.error))
    return { light: true, rsError: tr.status === "rejected" ? (tr.reason?.message || String(tr.reason)) : (tr.value.error || (ur.status === "rejected" ? ur.reason?.message || String(ur.reason) : null)) };
  const peopleRows = await sql`select * from people order by sort, name`;
  const [qs] = await sql`select value from settings where key = 'queue_statuses'`;
  const queueStatuses = qs?.value || DEFAULT_QUEUE_STATUSES;
  const [ds] = await sql`select value from settings where key = 'diagnosis_eligible_statuses'`;
  const diagStatuses = ds?.value || [];
  if (tr.status === "fulfilled") {
    list = tr.value.value.list || [];
    fresh = tr.value.fresh;
    ageSec = tr.value.ageSec;
    fetchMs = tr.value.value.fetchMs ?? null;
    if (tr.value.error) rsError = `${tr.value.error} — showing tickets from ${Math.round(ageSec / 60)} min ago`;
  } else rsError = tr.reason?.message || String(tr.reason);
  if (ur.status === "fulfilled") rsUsers = ur.value;
  else rsError = rsError || ur.reason?.message || String(ur.reason);

  // Auto-link people to RS users by exact (case-insensitive) full name, if not linked yet.
  const linked = new Set(peopleRows.filter(p => p.rs_user_id != null).map(p => String(p.rs_user_id)));
  for (const p of peopleRows) {
    if (p.rs_user_id != null) continue;
    const match = rsUsers.find(u => u.name.trim().toLowerCase() === p.name.trim().toLowerCase() && !linked.has(String(u.id)));
    if (match) {
      await sql`update people set rs_user_id = ${match.id} where id = ${p.id} and rs_user_id is null`;
      p.rs_user_id = match.id; linked.add(String(match.id));
    }
  }
  const personByRsUser = new Map(peopleRows.filter(p => p.rs_user_id != null).map(p => [String(p.rs_user_id), p.id]));
  const zingy = peopleRows.find(p => /^zingy\b/i.test(p.name || "") && p.active !== false)?.id || null;   // support account
  if (fresh) {
    const snapKey = crypto.createHash("sha1").update(JSON.stringify([list, t0, [...personByRsUser], queueStatuses, diagStatuses, zingy])).digest("hex");
    if (snapKey !== lastSnapKey) { await snapshotTickets(sql, list, personByRsUser, t0, queueStatuses, diagStatuses, zingy); lastSnapKey = snapKey; }
  }
  return { peopleRows, list, rsUsers, rsError, personByRsUser, ageSec, fetchMs };
}

// Keep a last-seen copy of each RS ticket + today's assignee (RS only exposes the current one).
const norm = s => String(s || "").trim().toLowerCase();

async function snapshotTickets(sql, list, personByRsUser, t0, queueStatuses, diagStatuses = [], zingy = null) {
  if (!list.length) return;
  // Status each ticket had at the LAST check — so we can spot a move from the queue into a diagnosis status.
  const before = new Map((await sql`select ticket_id, rs_status, diagnosis_locked, first_resolved from ticket_state
                                     where ticket_id = any(${list.map(t => t.id)}::bigint[])`)
    .map(r => [Number(r.ticket_id), r]));
  const rows = list.map(t => ({
    ticket_id: t.id, rs_number: t.num ?? null, rs_subject: t.subject, rs_status: t.status,
    rs_problem_type: t.issueType, rs_user_id: t.rsUserId ?? null, rs_customer: t.customer || null,
  }));
  await sql`
    insert into ticket_state ${sql(rows, "ticket_id", "rs_number", "rs_subject", "rs_status", "rs_problem_type", "rs_user_id", "rs_customer")}
    on conflict (ticket_id) do update set
      rs_number = excluded.rs_number, rs_subject = excluded.rs_subject, rs_status = excluded.rs_status,
      rs_problem_type = excluded.rs_problem_type, rs_user_id = excluded.rs_user_id, rs_customer = excluded.rs_customer, rs_synced_at = now()`;
  const assigned = list
    .map(t => ({ ticket_id: t.id, person_id: personByRsUser.get(String(t.rsUserId)), work_date: t0 }))
    .filter(r => r.person_id);
  if (assigned.length) {
    await sql`insert into assignment_log ${sql(assigned, "ticket_id", "person_id", "work_date")} on conflict do nothing`;
  }
  // "Was in your queue today": assigned to you while in an in-the-queue status. Diagnosis credit
  // later requires this (the ticket then moving on to Awaiting Client / Awaiting Parts).
  const inQueue = new Set(queueStatuses);
  const queued = list
    .filter(t => inQueue.has(t.status))
    .map(t => ({ ticket_id: t.id, person_id: personByRsUser.get(String(t.rsUserId)), work_date: t0 }))
    .filter(r => r.person_id);
  if (queued.length) {
    await sql`insert into queue_log ${sql(queued, "ticket_id", "person_id", "work_date")} on conflict do nothing`;
  }
  // Diagnosis credit question: assigned ticket moved from an in-the-queue status into a diagnosis
  // status since the last check, and nobody has ever claimed diagnosis on it.
  const inQ = new Set(queueStatuses.map(norm)), inDiag = new Set(diagStatuses.map(norm));
  for (const t of list) {
    const prev = before.get(t.id);
    const person = personByRsUser.get(String(t.rsUserId));
    if (!prev) continue;
    if (prev.first_resolved) continue;   // resolved before (even earlier today) → no more push / diagnosis credit
    // Nobody assigned when it moved: push credit → Zingy; the diagnosis question waits on the Team tab
    // ("⚠ No one credited") for an admin to give it to the right person.
    if (!person) {
      if (inQ.has(norm(prev.rs_status)) && inDiag.has(norm(t.status))) {
        // The push goes to the Zingy support account (moveable like any credit); the diagnosis question waits for an admin.
        if (zingy) await sql`insert into push_log (ticket_id, person_id, work_date, from_status, to_status)
                             values (${t.id}, ${zingy}, ${t0}, ${prev.rs_status}, ${t.status}) on conflict do nothing`;
        if (!prev.diagnosis_locked)
          await sql`insert into diag_prompts (ticket_id, person_id, from_status, to_status) values (${t.id}, null, ${prev.rs_status}, ${t.status})
                    on conflict (ticket_id) where state = 'pending' do nothing`;
      }
      continue;
    }
    if (inQ.has(norm(prev.rs_status)) && inDiag.has(norm(t.status))) {
      await sql`insert into push_log (ticket_id, person_id, work_date, from_status, to_status)
                values (${t.id}, ${person}, ${t0}, ${prev.rs_status}, ${t.status}) on conflict do nothing`;
      if (prev.diagnosis_locked) continue;
      await sql`insert into diag_prompts (ticket_id, person_id, from_status, to_status)
                values (${t.id}, ${person}, ${prev.rs_status}, ${t.status})
                on conflict (ticket_id) where state = 'pending' do nothing`;
    }
  }
  // Completed today: resolved today → credit whoever it was assigned to at that moment (first time
  // we see it resolved; later reassignments don't move it — use the credit editor for that).
  const done = list.filter(t => t.status === "Resolved" && t.resolvedAt && shopDate(t.resolvedAt) === t0);
  // Remember the first day each ticket was resolved (RS's resolved date too, for ones resolved before we saw them).
  const seenResolved = list.filter(t => t.status === "Resolved" || t.resolvedAt)
    .map(t => ({ id: t.id, d: t.resolvedAt ? shopDate(t.resolvedAt) : t0 })).filter(x => x.d);
  for (const x of seenResolved) {
    await sql`update ticket_state set first_resolved = ${x.d} where ticket_id = ${x.id} and (first_resolved is null or first_resolved > ${x.d})`;
  }
  const dayStr = d => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d || ""));
  for (const t of done) {
    // Resolved on an earlier day already (re-opened by a client reply, then closed again) → no second resolve credit.
    const prevFirst = before.get(t.id)?.first_resolved;
    if (prevFirst && dayStr(prevFirst) < t0) continue;
    const [earlier] = await sql`select 1 from completions where ticket_id = ${t.id} and work_date < ${t0} limit 1`;
    if (earlier) continue;
    // Resolved while assigned to nobody (or to someone not in the app) → the Zingy support account gets it;
    // an admin can hand it to the right person from the Team tab.
    const person = personByRsUser.get(String(t.rsUserId)) || zingy || null;
    const [row] = await sql`
      insert into completions (ticket_id, work_date, resolved_at, assigned_person, assigned_rs_user, primary_person)
      values (${t.id}, ${t0}, ${t.resolvedAt}, ${person}, ${t.rsUserId ?? null}, ${person})
      on conflict (ticket_id, work_date) do nothing
      returning ticket_id`;
    if (row && person) {
      await sql`insert into credit_shares (ticket_id, work_date, person_id, pct) values (${t.id}, ${t0}, ${person}, 100) on conflict do nothing`;
    }
  }
}
