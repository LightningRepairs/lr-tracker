// 📋 RepairShopr ticket worksheets: read, add, fill, mark complete, remove — plus admin "rules"
// (e.g. No Power = YES → the fields you can't test without power get their "Untestable" option).
//
// RepairShopr API facts (tested 2026-12-14):
//   GET    /tickets/{id}/worksheet_results            → all worksheets on the ticket
//   PUT    /tickets/{id}/worksheet_results/{wsId}     FORM-encoded: answers[slug][user]=Name&answers[slug][value]=Exact option
//          (JSON bodies return 200 and change nothing; values aren't validated; also complete=true|false)
//   POST   /tickets/{id}/worksheet_results            FLAT JSON {worksheet_template_id, title}
//   DELETE /tickets/{id}/worksheet_results/{wsId}
//   No template-list endpoint: templates are learned from worksheets we see (settings "worksheet_templates").
import { db } from "./db.mjs";
import { rs } from "./rs.mjs";

const SEED_TEMPLATES = {   // known at Lightning Repairs (Dec 2026); field lists fill in the first time each is seen
  83542: "Phone/Tablet tests", 83544: "Handheld Post-Test", 83545: "Computer/Console/Misc Pre-Test", 86630: "Console Post-Test",
  86631: "Desktop Post-Test", 86672: "Misc Post-Test", 86982: "Laptop tests", 86984: "Handheld Pre-Test",
};
export const UNTESTABLE_RX = /^\u26A0\uFE0F?\s*untestable/i;   // "⚠️ UNTESTABLE" — "⚠️UN-TESTABLE" (dash) is deliberately not matched

const num = v => Number(v);
const normField = f => ({
  id: f.id ?? null, name: String(f.name ?? ""), slug: String(f.slug ?? ""), type: String(f.type || "select_box"),
  options: Array.isArray(f.options) ? f.options.map(String) : [],
  value: f.value ?? null, filledBy: f.filled_by ?? null,
});
const normWs = w => ({
  id: w.id, templateId: w.worksheet_template_id ?? null, name: w.name || w.title || "Worksheet",
  complete: w.complete === true, required: w.required === true,
  fields: (w.field_list || []).map(normField),
});

async function getSetting(key) { const [r] = await db()`select value from settings where key = ${key}`; return r?.value ?? null; }
async function setSetting(key, value) {
  await db()`insert into settings (key, value) values (${key}, ${db().json(value)}) on conflict (key) do update set value = excluded.value`;
}

/** Templates: {id: {name, fields:[{slug,name,type,options}], seenAt}} — seeded, then learned from real worksheets. */
export async function worksheetTemplates() {
  const saved = (await getSetting("worksheet_templates")) || {};
  const out = {};
  for (const [id, name] of Object.entries(SEED_TEMPLATES)) out[id] = { name, fields: [] };
  for (const [id, t] of Object.entries(saved)) out[id] = { ...out[id], ...t };
  return out;
}
async function learnTemplates(list) {
  const saved = (await getSetting("worksheet_templates")) || {};
  let changed = false;
  for (const w of list) {
    if (w.templateId == null || !w.fields.length) continue;
    const fields = w.fields.map(({ slug, name, type, options }) => ({ slug, name, type, options }));
    const prev = saved[w.templateId];
    if (prev && JSON.stringify(prev.fields) === JSON.stringify(fields)) continue;
    // RS names the attached copy ("1. Pre-Test"); keep a seeded/descriptive template name when we have one.
    saved[w.templateId] = { name: prev?.name || SEED_TEMPLATES[w.templateId] || w.name, fields, seenAt: new Date().toISOString() };
    changed = true;
  }
  if (changed) await setSetting("worksheet_templates", saved);
}

export async function worksheetRules() { return (await getSetting("worksheet_rules")) || []; }
export function cleanRules(list) {
  return (Array.isArray(list) ? list : []).slice(0, 100).map(r => ({
    when: String(r?.when || "").slice(0, 80), is: String(r?.is ?? "").slice(0, 200),
    set: (Array.isArray(r?.set) ? r.set : []).map(x => String(x).slice(0, 80)).filter(Boolean).slice(0, 200),
  })).filter(r => r.when && r.is);
}
export async function saveWorksheetRules(list) { const r = cleanRules(list); await setSetting("worksheet_rules", r); return r; }

/** Fields a rule set automatically (so changing the trigger back can clear them again). */
async function autoSlugs(wsIds) {
  if (!wsIds.length) return new Map();
  const rows = await db()`select ws_id, slug from worksheet_auto where ws_id = any(${wsIds}::bigint[])`;
  const m = new Map(); for (const r of rows) { const k = Number(r.ws_id); if (!m.has(k)) m.set(k, new Set()); m.get(k).add(r.slug); }
  return m;
}

const tid = v => { const n = num(v); if (!Number.isInteger(n) || n <= 0) throw Object.assign(new Error("Bad ticket id"), { status: 400 }); return n; };

export async function listWorksheets(ticketId, { key } = {}) {
  const id = tid(ticketId);
  const r = await rs(`/tickets/${id}/worksheet_results`, { key });
  const raw = Array.isArray(r) ? r : (r?.worksheet_results || r?.worksheets || []);
  const list = raw.map(normWs);
  try { await learnTemplates(list); } catch (e) { console.warn("worksheet templates", e.message); }
  const auto = await autoSlugs(list.map(w => w.id));
  for (const w of list) for (const f of w.fields) f.auto = !!auto.get(Number(w.id))?.has(f.slug);
  return list;
}

const enc = encodeURIComponent;
/**
 * Save answers on one or more worksheets of a ticket, as `userName` (RS shows them as filled by that tech).
 *   items = [{wsId, answers: {slug: value}, auto: [slugs a rule set], complete: true|false|undefined}]   ("" clears a field)
 * RS answers 200 even when nothing changed, so we read the ticket back once and report fields that didn't take.
 */
export async function saveWorksheets(ticketId, items, { userName, key } = {}) {
  const id = tid(ticketId), sql = db();
  for (const it of (Array.isArray(items) ? items : []).slice(0, 20)) {
    const w = num(it?.wsId);
    if (!Number.isInteger(w)) continue;
    const answers = it.answers && typeof it.answers === "object" ? it.answers : {};
    const parts = [];
    for (const [slug, value] of Object.entries(answers)) {
      if (!/^[\w-]{1,80}$/.test(slug)) continue;
      parts.push(`answers[${enc(slug)}][user]=${enc(userName || "")}`, `answers[${enc(slug)}][value]=${enc(String(value ?? "").slice(0, 2000))}`);
    }
    if (it.complete === true || it.complete === false) parts.push(`complete=${it.complete}`);
    if (!parts.length) continue;
    await rs(`/tickets/${id}/worksheet_results/${w}`, { method: "PUT", form: parts.join("&"), key });
    // Remember which fields a rule set (and forget the ones a person answered or cleared).
    const autoSet = new Set(it.auto || []);
    for (const [slug, value] of Object.entries(answers)) {
      if (autoSet.has(slug) && value !== "") await sql`insert into worksheet_auto (ws_id, ticket_id, slug) values (${w}, ${id}, ${slug}) on conflict do nothing`;
      else await sql`delete from worksheet_auto where ws_id = ${w} and slug = ${slug}`;
    }
  }
  let list = await listWorksheets(id, { key });
  // "Complete" follows the answers: every field (except section headers) answered → complete; any blank → not.
  let fixed = false;
  for (const it of items || []) {
    const ws = list.find(x => Number(x.id) === num(it?.wsId));
    if (!ws) continue;
    const all = ws.fields.filter(f => f.type !== "section").every(f => String(f.value ?? "").trim() !== "");
    if (ws.complete !== all) { await rs(`/tickets/${id}/worksheet_results/${ws.id}`, { method: "PUT", form: `complete=${all}`, key }); fixed = true; }
  }
  if (fixed) list = await listWorksheets(id, { key });
  const failed = [];
  for (const it of items || []) {
    const ws = list.find(x => Number(x.id) === num(it?.wsId));
    for (const [slug, v] of Object.entries(it?.answers || {})) {
      const f = ws?.fields.find(x => x.slug === slug);
      if (f && String(f.value ?? "") !== String(v ?? "")) failed.push(f.name);
    }
  }
  return { ok: !failed.length, failed, worksheets: list };
}

export async function addWorksheet(ticketId, { templateId, title, key }) {
  const id = tid(ticketId), t = num(templateId);
  if (!Number.isInteger(t) || t <= 0) throw Object.assign(new Error("Pick a worksheet"), { status: 400 });
  const tpl = (await worksheetTemplates())[t];
  await rs(`/tickets/${id}/worksheet_results`, { method: "POST", body: { worksheet_template_id: t, title: String(title || tpl?.name || "Worksheet").slice(0, 120) }, key });
  return { ok: true, worksheets: await listWorksheets(id, { key }) };
}

export async function removeWorksheet(ticketId, wsId, { key } = {}) {
  const id = tid(ticketId), w = num(wsId);
  await rs(`/tickets/${id}/worksheet_results/${w}`, { method: "DELETE", key });
  await db()`delete from worksheet_auto where ws_id = ${w}`;
  return { ok: true, worksheets: await listWorksheets(id, { key }) };
}
