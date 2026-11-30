// ⏱ Consult Timer — server side. The clock runs in the browser; the server prices the consult from the
// RepairShopr products an admin picked, puts the line on the ticket's invoice (an open one, or a new one),
// and posts the ticket note (named after the tech, sent with the DEFAULT key).
import { db } from "./db.mjs";
import { rs, cached, postComment, invalidate } from "./rs.mjs";
import { SHOP_TZ, today } from "./time.mjs";

export class ConsultError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// Two consult types to start. `slot` = which admin-picked product is the flat minimum.
export const CONSULT_TYPES = {
  sameday:   { name: "Same-day 15-minute consult", min: 15, slot: "min15" },
  scheduled: { name: "Scheduled hourly consult",   min: 30, slot: "min30" },
};
export const CONSULT_SLOTS = { min15: "15-minute consult", min30: "30-minute consult", perMin: "By the minute" };

const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const round2 = n => Math.round(n * 100) / 100;
const prodShort = p => ({ id: Number(p.id), name: String(p.name || ""), description: String(p.description || ""), price: num(p.price_retail),
                          cost: num(p.price_cost), taxable: p.taxable !== false, sku: String(p.upc_code || "") });

async function product(id, { fresh = false } = {}) {
  const { value } = await cached(`product:${id}`, fresh ? 0 : 600, async () => {
    const r = await rs(`/products/${id}`);
    const p = r?.product || r;
    if (!p?.id) throw new ConsultError(404, `RepairShopr product ${id} not found`);
    return prodShort(p);
  });
  return value;
}

async function picked() {
  const [row] = await db()`select value from settings where key = 'consult_products'`;
  return row?.value || {};
}

/** Types + the three picked products with current RepairShopr prices. */
export async function consultConfig() {
  const ids = await picked(), products = {};
  await Promise.all(Object.keys(CONSULT_SLOTS).map(async s => {
    if (!ids[s]) return;
    try { products[s] = await product(ids[s]); } catch (e) { products[s] = { id: ids[s], error: e.message }; }
  }));
  const ready = Object.keys(CONSULT_SLOTS).every(s => products[s] && !products[s].error);
  return { types: CONSULT_TYPES, slots: CONSULT_SLOTS, products, ready };
}

/** Admin: search RepairShopr products by name / SKU. */
export async function searchProducts(q) {
  q = String(q || "").trim();
  if (q.length < 2) return { products: [] };
  const r = await rs(`/products?query=${encodeURIComponent(q)}`);
  return { products: (r?.products || []).slice(0, 25).map(prodShort) };
}

/** Admin: pick the product for one slot (min15 | min30 | perMin). */
export async function setConsultProduct({ slot, productId }) {
  if (!CONSULT_SLOTS[slot]) throw new ConsultError(400, "Unknown slot");
  const ids = await picked();
  if (productId == null) delete ids[slot];
  else ids[slot] = (await product(Number(productId), { fresh: true })).id;
  await db()`insert into settings (key, value) values ('consult_products', ${db().json(ids)}) on conflict (key) do update set value = excluded.value`;
  return consultConfig();
}

/** Whole minutes, rounded up. At/under the type's minimum → 1 × the minimum product; over → minutes × by-the-minute. */
export function consultBill(activeMs, typeKey, products) {
  const t = CONSULT_TYPES[typeKey];
  if (!t) throw new ConsultError(400, "Unknown consult type");
  const mins = Math.max(1, Math.ceil(Math.max(0, Number(activeMs) || 0) / 60000));
  const over = mins > t.min, p = over ? products.perMin : products[t.slot];
  if (!p || p.error) throw new ConsultError(400, "The consult products aren't set up — Admin Console → Consult Timer");
  const qty = over ? mins : 1;
  return { mins, qty, product: p, unit: p.price, total: round2(qty * p.price), over };
}

const isPaid = i => i.is_paid === true || i.verified_paid === true || (i.balance_due != null && num(i.balance_due) <= 0 && num(i.total) > 0);
const invShort = i => ({ id: Number(i.id), number: String(i.number || i.id), total: num(i.total) });

/** The ticket's newest unpaid invoice, or null. */
export async function openInvoice(ticketId) {
  const id = Number(ticketId);
  if (!id) throw new ConsultError(400, "No ticket");
  const r = await rs(`/invoices?ticket_id=${id}`);
  const open = (r?.invoices || []).filter(i => Number(i.ticket_id) === id && !isPaid(i)).sort((a, b) => Number(b.id) - Number(a.id));
  return { invoice: open.length ? invShort(open[0]) : null };
}

const pad = n => String(n).padStart(2, "0");
export function fmtDuration(ms) {
  const t = Math.max(0, Math.floor((Number(ms) || 0) / 1000)), h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = t % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
const money = n => "$" + num(n).toFixed(2);
const shopDay = d => new Intl.DateTimeFormat("en-US", { timeZone: SHOP_TZ, month: "2-digit", day: "2-digit", year: "numeric" }).format(d);
const shopClock = d => new Intl.DateTimeFormat("en-US", { timeZone: SHOP_TZ, hour: "numeric", minute: "2-digit" }).format(d);

export function consultNoteText({ typeKey, by, startedAt, stoppedAt, activeMs, pausedMs, bill, invoiceLine }) {
  const st = new Date(startedAt), en = new Date(stoppedAt);
  return [
    `⏱ Consult — ${CONSULT_TYPES[typeKey].name}`,
    `By ${by} · ${shopDay(st)} ${shopClock(st)} – ${shopClock(en)}`,
    `Consult time: ${fmtDuration(activeMs)}${pausedMs >= 1000 ? ` (paused ${fmtDuration(pausedMs)}, not billed)` : ""}`,
    `Billed: ${bill.mins} min → ${bill.qty} × ${bill.product.name} @ ${money(bill.unit)} = ${money(bill.total)}`,
    invoiceLine,
  ].join("\n");
}

/**
 * Bills a finished consult. `invoiceKey` = the tech's own key if they have one (so Reports credit the line to them);
 * the note always goes out with the default key, named after the tech.
 * Safe to retry: the same consultId is only ever billed once.
 */
export async function billConsult(me, body, { invoiceKey } = {}) {
  const sql = db();
  const consultId = String(body.consultId || "").replace(/[^A-Za-z0-9-]/g, "").slice(0, 40);
  if (consultId.length < 8) throw new ConsultError(400, "Missing consult id");
  const [done] = await sql`select * from consults where client_id = ${consultId}`;
  if (done) return { ok: true, already: true, total: num(done.total), invoice: { id: Number(done.invoice_id), number: done.invoice_number }, note: done.note, notePosted: done.note_posted };

  const ticketId = Number(body.ticketId);
  const typeKey = String(body.type || "");
  if (!ticketId) throw new ConsultError(400, "No ticket");
  if (!CONSULT_TYPES[typeKey]) throw new ConsultError(400, "Unknown consult type");
  const activeMs = Math.max(0, Math.min(24 * 3600e3, Math.round(Number(body.activeMs) || 0)));
  const pausedMs = Math.max(0, Math.min(24 * 3600e3, Math.round(Number(body.pausedMs) || 0)));
  const now = Date.now();
  const stoppedAt = Math.min(now, Number(body.stoppedAt) || now);
  const startedAt = Math.min(stoppedAt, Number(body.startedAt) || stoppedAt - activeMs - pausedMs);

  // Fresh prices for exactly what gets billed.
  const ids = await picked(), products = {};
  for (const s of Object.keys(CONSULT_SLOTS)) if (ids[s]) products[s] = await product(ids[s], { fresh: true }).catch(e => ({ error: e.message }));
  const bill = consultBill(activeMs, typeKey, products);

  const tr = await rs(`/tickets/${ticketId}`);
  const ticket = tr?.ticket || tr;
  if (!ticket?.id) throw new ConsultError(404, "Ticket not found in RepairShopr");
  const p = bill.product;
  const line = { product_id: p.id, item: p.name, name: p.description || p.name, quantity: bill.qty, price: p.price, cost: p.cost, taxable: p.taxable };

  let invoice, invoiceLine;
  if (body.invoiceId) {
    const ir = await rs(`/invoices/${Number(body.invoiceId)}`);
    const inv = ir?.invoice || ir;
    if (!inv?.id || Number(inv.ticket_id) !== ticketId) throw new ConsultError(400, "That invoice isn't on this ticket");
    if (isPaid(inv)) throw new ConsultError(409, `Invoice #${inv.number} is already paid — make a new invoice instead`);
    await rs(`/invoices/${inv.id}/line_items`, { method: "POST", body: line, key: invoiceKey });
    invoice = invShort(inv);
    invoiceLine = `Added to open invoice #${invoice.number}`;
  } else {
    const cr = await rs(`/invoices`, { method: "POST", key: invoiceKey,
      body: { customer_id: ticket.customer_id ?? ticket.customer?.id, ticket_id: ticketId, date: today(), line_items: [line] } });
    const inv = cr?.invoice || cr;
    if (!inv?.id) throw new ConsultError(502, "RepairShopr didn't return the new invoice");
    // Some accounts ignore line_items on create — add it separately if it isn't there.
    const check = await rs(`/invoices/${inv.id}`).then(x => x?.invoice || x).catch(() => inv);
    if (!(check?.line_items || []).some(l => Number(l.product_id) === p.id)) await rs(`/invoices/${inv.id}/line_items`, { method: "POST", body: line, key: invoiceKey });
    invoice = invShort(check?.id ? check : inv);
    invoiceLine = `New invoice #${invoice.number} attached to this ticket`;
  }

  const note = consultNoteText({ typeKey, by: me.name, startedAt, stoppedAt, activeMs, pausedMs, bill, invoiceLine });
  let notePosted = false, noteError = null;
  try {
    await postComment(ticketId, me.name, note);   // no key → the default key
    notePosted = true;
    await invalidate(`comments:${ticketId}`);
  } catch (e) { noteError = e.message; }

  await sql`insert into consults (client_id, ticket_id, ticket_number, person_id, consult_type, started_at, stopped_at, active_ms, paused_ms,
                                  billed_minutes, product_id, qty, unit_price, total, invoice_id, invoice_number, new_invoice, note, note_posted)
            values (${consultId}, ${ticketId}, ${String(ticket.number || "")}, ${me.id}, ${typeKey}, ${new Date(startedAt)}, ${new Date(stoppedAt)}, ${activeMs}, ${pausedMs},
                    ${bill.mins}, ${p.id}, ${bill.qty}, ${bill.unit}, ${bill.total}, ${invoice.id}, ${invoice.number}, ${!body.invoiceId}, ${note}, ${notePosted})
            on conflict (client_id) do nothing`;
  return { ok: true, total: bill.total, qty: bill.qty, item: p.name, invoice, newInvoice: !body.invoiceId, note, notePosted, noteError };
}
