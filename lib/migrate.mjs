// Small self-applying schema updates, so new features don't need you to paste SQL into Supabase.
// Runs once per server instance; every step is safe to repeat.
import { db } from "./db.mjs";

const OLD_DIAG_DEFAULT = ["Needs Called", "Awaiting Client", "Awaiting Parts", "Backburner", "Waiting on Customer", "Waiting for Parts"];
const NEW_DIAG_DEFAULT = ["Awaiting Client", "Awaiting Parts"];

// 4th Book Time Database category for RS Issue Types "Service/Consult" and "Other/Misc".
// Starts blank (N/A) — fill in minutes and add models/repair types in the Admin Console.
const MISC_MIN_PER_100 = 30;   // default "Misc Repair": minutes of book time per $100 of profit
const MISC_CATEGORY = {
  label: "Consult/Misc Device Book Times",
  subtypes: {
    misc: {
      label: "Consult/Misc Device",
      rows: ["Service/Consult", "Other/Misc Device"],
      columns: ["Diagnostics"],
      data: { "Service/Consult": { "Diagnostics": null }, "Other/Misc Device": { "Diagnostics": null } },
      addOnData: {},
    },
  },
};

let done = null;
export function ensureSchema() {
  if (!done) done = run().catch(e => { done = null; console.error("ensureSchema", e); });
  return done;
}
async function run() {
  const sql = db();
  // A ticket resolved on a given day, and who was assigned at that moment.
  try {
    await sql`create table if not exists completions (
      ticket_id         bigint not null,
      work_date         date not null,
      resolved_at       timestamptz,
      assigned_person   text references people(id),
      assigned_rs_user  bigint,
      book_minutes      int,          -- frozen once the day is over
      created_at        timestamptz not null default now(),
      primary key (ticket_id, work_date))`;
    await sql`alter table completions enable row level security`;
    // How a completion's book-time credit is split (percent; rows for one completion sum to 100).
    await sql`create table if not exists credit_shares (
      ticket_id   bigint not null,
      work_date   date not null,
      person_id   text not null references people(id),
      pct         int not null check (pct between 1 and 100),
      primary key (ticket_id, work_date, person_id))`;
    await sql`alter table credit_shares enable row level security`;
    // The "primary" owns the ticket's credit (decides the split) and is who it's assigned to in RS.
    await sql`alter table completions add column if not exists primary_person text references people(id)`;
    await sql`update completions c set primary_person = (
                select s.person_id from credit_shares s where s.ticket_id = c.ticket_id and s.work_date = c.work_date
                order by (s.person_id = c.assigned_person) desc, s.pct desc limit 1)
              where c.primary_person is null`;
  } catch (e) { if (!/already exists/.test(e.message)) throw e; }
  // Diagnosis-credit questions: created when a ticket assigned to someone moves from an in-the-queue
  // status into a diagnosis status. pending → claimed (Yes) or declined (No).
  try {
    await sql`create table if not exists diag_prompts (
      id           bigserial primary key,
      ticket_id    bigint not null,
      person_id    text not null references people(id),
      from_status  text,
      to_status    text,
      state        text not null default 'pending',
      created_at   timestamptz not null default now(),
      answered_at  timestamptz)`;
    await sql`alter table diag_prompts enable row level security`;
    await sql`create unique index if not exists diag_prompts_one_pending on diag_prompts (ticket_id) where state = 'pending'`;
  } catch (e) { if (!/already exists/.test(e.message)) throw e; }
  // Mirror of RepairShopr ticket timers (synced every minute + after every timer button press).
  try {
    await sql`create table if not exists rs_timers (
      id            bigint primary key,
      ticket_id     bigint not null,
      rs_user_id    bigint,
      status        text not null,          -- running | paused | stopped
      start_time    timestamptz,
      end_time      timestamptz,
      seconds       int not null default 0, -- active seconds as of fetched_at
      rs_updated_at timestamptz,
      fetched_at    timestamptz not null default now())`;
    await sql`alter table rs_timers enable row level security`;
    await sql`create index if not exists rs_timers_user_status on rs_timers (rs_user_id, status)`;
    await sql`create index if not exists rs_timers_ticket on rs_timers (ticket_id)`;
  } catch (e) { if (!/already exists/.test(e.message)) throw e; }
  // Each person's own RepairShopr API key (encrypted) — changes they push to RS are made as them.
  await sql`alter table people add column if not exists rs_api_key_enc text`;
  await sql`alter table people add column if not exists rs_api_key_last4 text`;
  await sql`alter table people add column if not exists rs_api_key_owner text`;
  // Role used on the Team tab for anyone who hasn't logged in and picked one today.
  await sql`alter table people add column if not exists default_position text`;
  // 🔐 Username + password sign-in, 6-digit PIN, and the computers each person signed in on this week.
  for (const c of ["username text", "password_hash text", "pin6_hash text", "pin_locked boolean not null default false", "pin_fails int not null default 0", "password_set_at timestamptz"])
    await sql.unsafe(`alter table people add column if not exists ${c}`);
  await sql`create unique index if not exists people_username on people (lower(username))`;
  await sql`create table if not exists trusted_devices (
    device_hash      text not null,
    person_id        text not null references people(id) on delete cascade,
    last_password_at timestamptz not null default now(),
    last_pin_at      timestamptz,
    user_agent       text,
    created_at       timestamptz not null default now(),
    primary key (device_hash, person_id))`;
  await sql`alter table trusted_devices enable row level security`;
  // RepairShopr's status is "Waiting on Process", not "Awaiting Process".
  await sql`update settings set value = (
              select coalesce(jsonb_agg(case when v = 'Awaiting Process' then 'Waiting on Process' else v end), '[]'::jsonb)
              from jsonb_array_elements_text(value) as v)
            where key = 'queue_statuses' and value ? 'Awaiting Process'`;
  // Who had a ticket in their queue (assigned to them + in an "in the queue" status), by day.
  try {
    await sql`create table if not exists queue_log (
      ticket_id bigint not null,
      person_id text not null references people(id),
      work_date date not null,
      primary key (ticket_id, person_id, work_date))`;
    await sql`alter table queue_log enable row level security`;
  } catch (e) { if (!/already exists/.test(e.message)) throw e; }
  // Diagnosis credit = was in your queue today, now Awaiting Client / Awaiting Parts (only if still on the old default list).
  await sql`update settings set value = ${sql.json(NEW_DIAG_DEFAULT)}
            where key = 'diagnosis_eligible_statuses' and value = ${sql.json(OLD_DIAG_DEFAULT)}`;
  // Reports: one row per invoice (snapshotted from RepairShopr while it's that invoice's day), with
  // revenue / cost / labor worked out from its line items. Past days stay frozen.
  try {
    await sql`create table if not exists invoice_snap (
      invoice_id     bigint primary key,
      day            date not null,
      number         text,
      ticket_id      bigint,
      creator_rs_user bigint,
      owner_rs_user  bigint,          -- who gets credit: the ticket's assignee, else the invoice creator
      subtotal       numeric not null default 0,
      tax            numeric not null default 0,
      total          numeric not null default 0,
      cost           numeric not null default 0,
      labor_amount   numeric not null default 0,
      labor_qty      numeric not null default 0,
      lines          jsonb,
      lines_ok       boolean not null default false,
      rs_updated_at  timestamptz,
      fetched_at     timestamptz not null default now())`;
    await sql`alter table invoice_snap enable row level security`;
    await sql`create index if not exists invoice_snap_day on invoice_snap (day)`;
    // One row per invoice LINE: money counts on the day the line was added, for whoever added it.
    await sql`create table if not exists invoice_lines (
      line_id     bigint primary key,
      invoice_id  bigint not null,
      ticket_id   bigint,
      day         date not null,           -- shop day the line was ADDED
      user_id     bigint,                  -- who added it (null = system line, e.g. Bench Fee)
      name        text,
      product_id  bigint,
      qty         numeric not null default 0,
      price       numeric not null default 0,
      cost        numeric not null default 0,
      labor       boolean not null default false,
      deposit     boolean not null default false,  -- bench fee / no one recorded → counts for no one
      created_at  timestamptz,
      updated_at  timestamptz)`;
    await sql`alter table invoice_lines enable row level security`;
    await sql`create index if not exists invoice_lines_day on invoice_lines (day)`;
    await sql`create index if not exists invoice_lines_invoice on invoice_lines (invoice_id)`;
    // legacy = saved under the old "whole invoice on its own date" rule (only those feed reports before line crediting began).
    await sql`alter table invoice_snap add column if not exists legacy boolean not null default true`;
    // 2 = line items saved WITH who added each line (user_id) — older snapshots get re-pulled.
    await sql`alter table invoice_snap add column if not exists lines_v int not null default 1`;
    // Bundle-aware lines: RS "item" (the short title — `name` is the long description on bundles), bundle header flag,
    // product category; invoice-level hardwarecost (the only place bundle part cost shows up).
    await sql`alter table invoice_lines add column if not exists item text`;
    await sql`alter table invoice_lines add column if not exists bundle boolean not null default false`;
    await sql`alter table invoice_lines add column if not exists category text`;
    await sql`alter table invoice_snap add column if not exists hardwarecost numeric`;
    await sql`create index if not exists invoice_lines_ticket on invoice_lines (ticket_id)`;
    await sql`alter table invoice_snap add column if not exists reread_failed_at timestamptz`;
    // 📋 Worksheet fields a rule filled in (e.g. No Power = YES → "Untestable"), so undoing the trigger can clear them.
    await sql`create table if not exists worksheet_auto (ws_id bigint not null, ticket_id bigint not null, slug text not null, primary key (ws_id, slug))`;
    await sql`alter table worksheet_auto enable row level security`;
    // 🚫 Admin "revoke book time": a completed ticket counting 0m, or one person's diagnosis credit taken away (kept for undo).
    await sql`alter table completions add column if not exists revoked boolean not null default false`;
    await sql`alter table completions add column if not exists revoked_by text`;
    await sql`alter table work_log add column if not exists revoked_minutes int`;
    // Diagnosis questions for tickets that moved while assigned to nobody wait for an admin (person = null).
    await sql`alter table diag_prompts alter column person_id drop not null`;
  } catch (e) { if (!/already exists/.test(e.message)) throw e; }
  // 📤 Pushed to the next stage: a ticket assigned to someone moved from the queue to a waiting status
  // (Awaiting Parts / Client …) — logged whether or not diagnosis credit was (or could be) claimed.
  try {
    await sql`create table if not exists push_log (
      ticket_id   bigint not null,
      person_id   text not null,
      work_date   date not null,
      from_status text,
      to_status   text,
      created_at  timestamptz not null default now(),
      primary key (ticket_id, person_id, work_date))`;
    await sql`alter table push_log enable row level security`;
  } catch (e) { if (!/already exists/.test(e.message)) throw e; }
  try { await sql`alter table ticket_state add column if not exists rs_customer text`; } catch (e) { if (!/already exists/.test(e.message)) throw e; }
  // 📅 Schedule: each person's Google Calendar secret iCal links (encrypted), call-offs and PTO made in the app.
  try {
    for (const c of ["shift_ical_enc", "shift_ical_last4", "offsite_ical_enc", "offsite_ical_last4"]) await sql.unsafe(`alter table people add column if not exists ${c} text`);
    await sql`create table if not exists calloffs (
      id            bigserial primary key,
      person_id     text not null references people(id) on delete cascade,
      day           date not null,
      reason        text not null default '',
      gcal_event_id text,
      gcal_error    text,
      created_at    timestamptz not null default now(),
      unique (person_id, day))`;
    await sql`alter table calloffs enable row level security`;
    await sql`create table if not exists pto_requests (
      id            bigserial primary key,
      person_id     text not null references people(id) on delete cascade,
      from_day      date not null,
      to_day        date not null,
      part_day      boolean not null default false,
      from_time     text,
      to_time       text,
      note          text not null default '',
      status        text not null default 'pending',   -- pending | approved | denied | cancelled
      decided_by    text,
      decided_at    timestamptz,
      gcal_event_id text,
      gcal_error    text,
      created_at    timestamptz not null default now())`;
    await sql`alter table pto_requests enable row level security`;
    await sql`create index if not exists pto_requests_days on pto_requests (to_day)`;
  } catch (e) { if (!/already exists/.test(e.message)) throw e; }
  // 🧹 Android Cleaner: Google Play names/icons per package (looked up once), and a record of each cleanup.
  try {
    await sql`create table if not exists android_app_meta (
      pkg        text primary key,
      name       text,
      icon       text,
      fetched_at timestamptz not null default now())`;
    await sql`alter table android_app_meta enable row level security`;
    await sql`create table if not exists android_cleanups (
      id          bigserial primary key,
      ticket_id   bigint not null,
      person_id   text references people(id) on delete set null,
      device      jsonb,
      removed     jsonb not null default '[]',
      keep_data   boolean not null default false,
      note_posted boolean not null default false,
      created_at  timestamptz not null default now())`;
    await sql`alter table android_cleanups enable row level security`;
    // 🧹 Every app ever removed with the Android Cleaner (it pre-selects them on the next phone).
    await sql`create table if not exists android_removed (
      pkg      text primary key,
      name     text,
      times    int not null default 1,
      first_at timestamptz not null default now(),
      last_at  timestamptz not null default now())`;
    await sql`alter table android_removed enable row level security`;
    // 🍎 The iOS Cleaner remembers its removals in the same table, kept apart by platform.
    await sql`alter table android_removed add column if not exists platform text not null default 'android'`;
    const [pk] = await sql`select string_agg(a.attname, ',' order by a.attname) as cols from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
                           where i.indrelid = 'android_removed'::regclass and i.indisprimary`;
    if (pk?.cols !== "pkg,platform") {
      await sql`alter table android_removed drop constraint if exists android_removed_pkey`;
      await sql`alter table android_removed add primary key (platform, pkg)`;
    }
    // ⏱ Consult Timer: one row per billed consult (client_id = the browser's id for it, so a retry never bills twice).
    await sql`create table if not exists consults (
      id             bigserial primary key,
      client_id      text not null unique,
      ticket_id      bigint not null,
      ticket_number  text,
      person_id      text references people(id) on delete set null,
      consult_type   text not null,
      started_at     timestamptz,
      stopped_at     timestamptz,
      active_ms      bigint not null default 0,
      paused_ms      bigint not null default 0,
      billed_minutes int not null,
      product_id     bigint,
      qty            numeric not null,
      unit_price     numeric not null,
      total          numeric not null,
      invoice_id     bigint,
      invoice_number text,
      new_invoice    boolean not null default false,
      note           text,
      note_posted    boolean not null default false,
      created_at     timestamptz not null default now())`;
    await sql`alter table consults enable row level security`;
  } catch (e) { if (!/already exists/.test(e.message)) throw e; }
  // 📌 Needs-your-input reminders someone answered "No invoice needed" / "Skip" on.
  try {
    await sql`create table if not exists input_dismiss (
      ticket_id  bigint not null,
      kind       text not null,             -- invoice | actual
      person_id  text,
      created_at timestamptz not null default now(),
      primary key (ticket_id, kind))`;
    await sql`alter table input_dismiss enable row level security`;
  } catch (e) { if (!/already exists/.test(e.message)) throw e; }
  // Refurbs: app-only work items (RepairShopr's API has no refurbs). Book time comes from the
  // Book Time Database; the timer uses ticket_id = -refurb id in timers / time_entries.
  try {
    await sql`create table if not exists refurbs (
      id           bigserial primary key,
      person_id    text not null references people(id),
      label        text not null default '',
      issue_type   text,
      subtype      text,
      model        text,
      repairs      jsonb not null default '[]',
      state        text not null default 'open',   -- open | done
      book_minutes int,                             -- frozen when completed
      created_at   timestamptz not null default now(),
      done_at      timestamptz,
      done_date    date)`;
    await sql`alter table refurbs enable row level security`;
    await sql`create index if not exists refurbs_person_state on refurbs (person_id, state)`;
    await sql`create index if not exists refurbs_done_date on refurbs (done_date)`;
  } catch (e) { if (!/already exists/.test(e.message)) throw e; }
  // Finished refurbs are "completions" too (ticket_id = -refurb id), so they show in Completed tickets and
  // their credit can be shared. One-time backfill for refurbs finished before that.
  try {
    const [rv] = await sql`select value from settings where key = 'refurb_completions_v'`;
    if (!rv) await sql.begin(async sql => {
    await sql`insert into completions (ticket_id, work_date, resolved_at, assigned_person, primary_person, book_minutes)
              select -r.id, r.done_date, coalesce(r.done_at, now()), r.person_id, r.person_id, r.book_minutes
              from refurbs r where r.state = 'done' and r.done_date is not null
              on conflict (ticket_id, work_date) do nothing`;
    await sql`insert into credit_shares (ticket_id, work_date, person_id, pct)
              select -r.id, r.done_date, r.person_id, 100 from refurbs r
              where r.state = 'done' and r.done_date is not null
                and not exists (select 1 from credit_shares s where s.ticket_id = -r.id and s.work_date = r.done_date)
              on conflict do nothing`;
    await sql`insert into settings (key, value) values ('refurb_completions_v', ${sql.json(1)}) on conflict (key) do nothing`;
    });
  } catch (e) { console.warn("refurb completions backfill", e.message); }
  // Card sales from Valor, saved as they happen so the previous business day can still be reported.
  // No card numbers / transaction ids — txn_key is a hash used only to avoid duplicates.
  try {
    await sql`create table if not exists card_txns (
      txn_key      text primary key,
      day          date not null,
      time         text,
      sort_at      text,
      type         text not null,          -- sale | refund | void
      raw_type     text,
      amount_cents bigint not null default 0,
      base_cents   bigint not null default 0,
      is_void      boolean not null default false,
      is_reversal  boolean not null default false,
      scheme       text,
      card_type    text,
      fetched_at   timestamptz not null default now())`;
    await sql`alter table card_txns enable row level security`;
    await sql`create index if not exists card_txns_day on card_txns (day)`;
    await sql`alter table card_txns add column if not exists reader text not null default '1'`;  // which card reader
    // One-time: rows saved before update 34 used a different duplicate-check key (reader EPI + id), so
    // re-pulls saved every sale a second time. Clear them; Valor is re-read on the next report.
    const [cv] = await sql`select value from settings where key = 'card_txns_version'`;
    if (!cv || Number(cv.value) < 2) {
      await sql`delete from card_txns`;
      await sql`insert into settings (key, value) values ('card_txns_version', ${sql.json(2)}) on conflict (key) do update set value = excluded.value`;
    }
  } catch (e) { if (!/already exists/.test(e.message)) throw e; }
  // 🔔 Notifications for admins (e.g. someone downloaded a CC report). Each admin's "seen up to" id lives on people.
  try {
    await sql`create table if not exists notifications (
      id          bigserial primary key,
      kind        text not null,
      person_id   text references people(id),
      data        jsonb not null default '{}',
      created_at  timestamptz not null default now())`;
    await sql`alter table notifications enable row level security`;
    await sql`create index if not exists notifications_kind_person on notifications (kind, person_id, created_at)`;
  } catch (e) { if (!/already exists/.test(e.message)) throw e; }
  await sql`alter table people add column if not exists notif_seen_id bigint not null default 0`;
  // Add-ons on tickets (repair types done on top of the main repair).
  await sql`alter table ticket_state add column if not exists addons jsonb not null default '[]'`;
  // First day a ticket was ever seen resolved. Once resolved, a ticket never earns push, diagnosis or resolve
  // credit again (only "interacted"). Filled in from past completions (only fills blanks / earlier dates).
  await sql`alter table ticket_state add column if not exists first_resolved date`;
  // "Not a diagnosis — checked in pre-diagnosed": diagnosis closed for good, nobody gets diagnosis credit.
  await sql`alter table ticket_state add column if not exists pre_diagnosed boolean not null default false`;
  // 🔑 Keyholder: a few extra powers without being an admin (assign tickets to anyone; Mobile Scanner list upkeep).
  await sql`alter table people add column if not exists is_keyholder boolean not null default false`;
  try {
    await sql`update ticket_state ts set first_resolved = c.d from (select ticket_id, min(work_date) d from completions where ticket_id > 0 group by ticket_id) c
              where c.ticket_id = ts.ticket_id and (ts.first_resolved is null or ts.first_resolved > c.d)`;
  } catch (e) { console.warn("first_resolved backfill", e.message); }
  // Book Time Database v2: an editable "Add-on" row (addOns keyed by repair type) and a "Misc Repair" column
  // (then "$ of profit per 1 minute"; v3 below turns it into minutes per $100) right after Diagnostics on every sheet. Drops add-ons that aren't repairs anymore.
  try {
    const [v] = await sql`select value from settings where key = 'book_times_v'`;
    if (!v || Number(v.value) < 2) {
      await sql.begin(async tx => {
        const [row] = await tx`select value from settings where key = 'book_times' for update`;
        const bt = row?.value;
        if (bt) {
          const RENAME = { "Camera Lens Only": "Camera Lens", "Lvl 1 Cleaning": "Cleaning Lvl 1", "Lvl 2 Cleaning": "Cleaning Lvl 2" };
          for (const cat of Object.values(bt)) for (const g of Object.values(cat.subtypes || {})) {
            const ao = {};
            for (const [k, val] of Object.entries(g.addOns || {})) {
              const name = g.columns.includes(k) ? k : (RENAME[k] && g.columns.includes(RENAME[k]) ? RENAME[k] : null);
              if (name && !/tune\s*up|backup/i.test(name)) ao[name] = val;   // tuneups/backups → software tiers; SSD clone, Second Repair → dropped
            }
            g.addOns = ao;
            if (!g.columns.includes("Misc Repair")) {
              const at = g.columns[0] === "Diagnostics" ? 1 : 0;
              g.columns.splice(at, 0, "Misc Repair");
              for (const r of g.rows) (g.data[r] ||= {})["Misc Repair"] = 5;
            }
          }
          await tx`update settings set value = ${tx.json(bt)} where key = 'book_times'`;
        }
        await tx`insert into settings (key, value) values ('book_times_v', ${tx.json(2)}) on conflict (key) do update set value = excluded.value`;
      });
    }
  } catch (e) { console.error("book_times v2", e.message); }
  await sql`update settings set value = jsonb_set(value, '{misc}', ${sql.json(MISC_CATEGORY)})
            where key = 'book_times' and not (value ? 'misc')`;
  // Book Time Database v3: "Misc Repair" flips from "$ profit per 1 min" to "minutes per $100 of profit"
  // ($150 profit at 25.55 → 38 min). Every sheet gets the column, and every row starts at 30.
  try {
    const [v] = await sql`select value from settings where key = 'book_times_v'`;
    if (!v || Number(v.value) < 3) {
      await sql.begin(async tx => {
        const [row] = await tx`select value from settings where key = 'book_times' for update`;
        const bt = row?.value;
        if (bt) {
          for (const cat of Object.values(bt)) for (const g of Object.values(cat.subtypes || {})) {
            if (!g.columns.includes("Misc Repair")) g.columns.splice(g.columns[0] === "Diagnostics" ? 1 : 0, 0, "Misc Repair");
            for (const r of g.rows) (g.data[r] ||= {})["Misc Repair"] = MISC_MIN_PER_100;
          }
          await tx`update settings set value = ${tx.json(bt)} where key = 'book_times'`;
        }
        await tx`insert into settings (key, value) values ('book_times_v', ${tx.json(3)}) on conflict (key) do update set value = excluded.value`;
      });
    }
  } catch (e) { console.error("book_times v3", e.message); }
  // Book Time Database v4: add-on minutes per CELL (an iPhone battery add-on ≠ a Samsung battery add-on) instead of
  // one Add-on row per sheet. Each sheet's old add-on value is copied to every model that has that repair.
  try {
    const [v] = await sql`select value from settings where key = 'book_times_v'`;
    if (!v || Number(v.value) < 4) {
      await sql.begin(async tx => {
        const [row] = await tx`select value from settings where key = 'book_times' for update`;
        const bt = row?.value;
        if (bt) {
          for (const cat of Object.values(bt)) for (const g of Object.values(cat.subtypes || {})) {
            const ao = g.addOnData || {};
            for (const [col, mins] of Object.entries(g.addOns || {})) {
              if (mins == null) continue;
              for (const r of g.rows) if (g.data?.[r]?.[col] != null) (ao[r] ||= {})[col] = mins;
            }
            g.addOnData = ao; delete g.addOns;
          }
          await tx`update settings set value = ${tx.json(bt)} where key = 'book_times'`;
        }
        await tx`insert into settings (key, value) values ('book_times_v', ${tx.json(4)}) on conflict (key) do update set value = excluded.value`;
      });
    }
  } catch (e) { console.error("book_times v4", e.message); }
  // Book Time Database v5: on the sheets with no cleaning columns, "Device Tuneup" becomes "Tuneup/Lvl 1" (controllers get
  // a new one: 15 min, 10 as an add-on) and a new "Liquid/Lvl 2" is added (30 min, 15 as an add-on, every model).
  // Tickets/refurbs follow the rename.
  try {
    const [v] = await sql`select value from settings where key = 'book_times_v'`;
    if (!v || Number(v.value) < 5) {
      await sql.begin(async tx => {
        const [row] = await tx`select value from settings where key = 'book_times' for update`;
        const bt = row?.value;
        const OLD = "Device Tuneup", T1 = "Tuneup/Lvl 1", L2 = "Liquid/Lvl 2";
        const SHEETS = ["phone", "tablet", "watch", "c_music_player", "controller", "c_audio_equipment"];
        let renamed = false;
        if (bt) {
          for (const cat of Object.values(bt)) for (const [sub, g] of Object.entries(cat.subtypes || {})) {
            if (!SHEETS.includes(sub) || !Array.isArray(g.columns)) continue;
            const i = g.columns.indexOf(OLD);
            if (i >= 0 && !g.columns.includes(T1)) {
              g.columns[i] = T1; renamed = true;
              for (const r of Object.values(g.data || {})) if (OLD in r) { r[T1] = r[OLD]; delete r[OLD]; }
              for (const r of Object.values(g.addOnData || {})) if (OLD in r) { r[T1] = r[OLD]; delete r[OLD]; }
            }
            if (sub === "controller" && !g.columns.includes(T1)) {   // controllers never had a tuneup: 15 min, 10 as an add-on
              const l2 = g.columns.indexOf(L2); g.columns.splice(l2 >= 0 ? l2 : g.columns.length, 0, T1); g.data ||= {}; g.addOnData ||= {};
              for (const r of g.rows || []) { (g.data[r] ||= {})[T1] = 15; (g.addOnData[r] ||= {})[T1] = 10; }
            }
            if (!g.columns.includes(L2)) {
              const at = g.columns.indexOf(T1);
              g.columns.splice(at >= 0 ? at + 1 : g.columns.length, 0, L2);
              g.data ||= {}; g.addOnData ||= {};
              for (const r of g.rows || []) { (g.data[r] ||= {})[L2] = 30; (g.addOnData[r] ||= {})[L2] = 15; }
            }
          }
          await tx`update settings set value = ${tx.json(bt)} where key = 'book_times'`;
        }
        // "Device Tuneup" only ever existed on those sheets, so every ticket/refurb using it moves over.
        if (renamed) {
          const tix = await tx`select ticket_id, repair_type, addons from ticket_state where repair_type = ${OLD} or addons ? ${OLD}`;
          for (const t of tix) {
            const ao = (Array.isArray(t.addons) ? t.addons : []).map(a => (a === OLD ? T1 : a));
            await tx`update ticket_state set repair_type = ${t.repair_type === OLD ? T1 : t.repair_type}, addons = ${tx.json(ao)} where ticket_id = ${t.ticket_id}`;
          }
          const refs = await tx`select id, repairs from refurbs where repairs ? ${OLD}`;
          for (const x of refs) await tx`update refurbs set repairs = ${tx.json((x.repairs || []).map(r => (r === OLD ? T1 : r)))} where id = ${x.id}`;
        }
        await tx`insert into settings (key, value) values ('book_times_v', ${tx.json(5)}) on conflict (key) do update set value = excluded.value`;
      });
    }
  } catch (e) { console.error("book_times v5", e.message); }
  // 🖥️ PC Tester uploads already posted (only the run's key — no results are stored). See api.mjs → pcTestResults.
  try {
    await sql`create table if not exists pctest_uploads (
      key text primary key, ticket_id bigint not null, ref text not null, person_id text,
      state text not null default 'posting', created_at timestamptz not null default now(), updated_at timestamptz not null default now())`;
    await sql`alter table pctest_uploads enable row level security`;
  } catch (e) { console.error("pctest_uploads", e.message); }
  // 🔐 4-digit PINs are retired (everyone is on email + password and a 6-digit PIN): wipe any that are left.
  try { await sql`update people set pin_hash = null where pin_hash is not null`; } catch (e) { console.error("retire 4-digit PINs", e.message); }
  // 🎮 Controller Tester sends: just the app's send key and two yes/no flags. No PDF, results or calibration numbers here.
  try {
    await sql`create table if not exists controller_uploads (
      key text primary key, ticket_id bigint not null, ref text not null, person_id text,
      note_posted boolean not null default false, pdf_sent boolean not null default false,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now())`;
    await sql`alter table controller_uploads enable row level security`;
  } catch (e) { console.error("controller_uploads", e.message); }
  await setupVersioning(sql);
}

// 💸 One change counter for the whole database (lr_version.v). Page loads read just this number; if it hasn't
// moved, the server answers from its own memory instead of re-reading everything (saves Supabase egress).
// Every table bumps it when a row really changes — at COMMIT time (deferred), so a reader never sees the new
// number before the new data, and the lock on the counter row is only held for that instant.
// Columns listed per table are bookkeeping that doesn't change what anyone sees (e.g. "last synced at").
const VERSION_IGNORE = { ticket_state: ["rs_synced_at"], rs_timers: ["fetched_at"], card_txns: ["fetched_at"] };
const VERSION_SKIP = new Set(["lr_version", "rs_cache", "login_attempts"]);
const CACHE_KEYS_IN_STATE = ["tickets", "users", "money", "notes_today"];   // + inv4t:* (no-invoice checks)
async function setupVersioning(sql) {
  try {
    await sql`create table if not exists lr_version (id int primary key, v bigint not null default 0, at timestamptz not null default now())`;
    await sql`alter table lr_version enable row level security`;
    await sql`insert into lr_version (id, v) values (1, 0) on conflict do nothing`;
    await sql`alter table rs_cache add column if not exists vh text`;   // content hash: a re-save of identical data only touches fetched_at
    await sql.unsafe(`
      create or replace function lr_bump() returns trigger language plpgsql as $f$
      declare ign text[] := coalesce(TG_ARGV::text[], '{}');
      begin
        if TG_OP = 'UPDATE' and TG_TABLE_NAME = 'rs_timers' then
          -- a running timer's seconds/fetched_at pair moves on every sync; the screen ticks it live anyway
          if OLD.status = 'running' and NEW.status = 'running' then ign := ign || '{seconds}'::text[]; end if;
        end if;
        if TG_OP = 'UPDATE' and (to_jsonb(OLD) - ign) = (to_jsonb(NEW) - ign) then return null; end if;
        if current_setting('lr.bumped', true) = txid_current()::text then return null; end if;
        perform set_config('lr.bumped', txid_current()::text, true);
        update lr_version set v = v + 1, at = now() where id = 1;
        return null;
      end $f$`);
    await sql.unsafe(`
      create or replace function lr_bump_cache() returns trigger language plpgsql as $f$
      declare k text := coalesce(NEW.key, OLD.key);
      begin
        if not (k = any(array[${CACHE_KEYS_IN_STATE.map(k => `'${k}'`).join(",")}]) or k like 'inv4t:%') then return null; end if;
        if TG_OP = 'UPDATE' and OLD.value is not distinct from NEW.value then return null; end if;
        if current_setting('lr.bumped', true) = txid_current()::text then return null; end if;
        perform set_config('lr.bumped', txid_current()::text, true);
        update lr_version set v = v + 1, at = now() where id = 1;
        return null;
      end $f$`);
    const tables = (await sql`select tablename from pg_tables where schemaname = 'public'`).map(r => r.tablename);
    const have = new Set((await sql`select c.relname from pg_trigger t join pg_class c on c.oid = t.tgrelid
                                    where t.tgname = 'lr_version_bump' and not t.tgisinternal`).map(r => r.relname));
    for (const t of tables) {
      if (have.has(t) || (VERSION_SKIP.has(t) && t !== "rs_cache")) continue;
      const fn = t === "rs_cache" ? "lr_bump_cache()" : `lr_bump(${(VERSION_IGNORE[t] || []).map(c => `'${c}'`).join(",")})`;
      await sql.unsafe(`create constraint trigger lr_version_bump after insert or update or delete on "${t}"
                        deferrable initially deferred for each row execute function ${fn}`);
    }
  } catch (e) { console.error("versioning", e.message); }
}
