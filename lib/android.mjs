// 🧹 Android Cleaner — server side. The phone itself is driven from the browser over WebUSB; the server
// only (1) finds the ticket for a phone's serial number, (2) looks up app names + icons on Google Play
// (browsers can't read Play pages from another site), and (3) records each cleanup.
import { db } from "./db.mjs";
import { rs, serialKey, serialHash, normTicket } from "./rs.mjs";
import { SAFE_APPS_DEFAULT } from "./android-safe.mjs";

export class AndroidError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const PKG_RE = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/;
const PLAY_BASE = process.env.PLAY_BASE || "https://play.google.com";
const short = t => ({ id: t.id, num: t.num, subject: t.subject, customer: t.customer || "", status: t.status });

async function ticketList() {
  const [r] = await db()`select value from rs_cache where key = 'tickets'`;
  return r?.value?.list || [];
}
/** Open (not resolved) tickets whose serial / IMEI field — or subject — has the phone's IMEI; only if none do,
 *  its serial. Returns which one matched. */
export async function ticketsForPhone({ imei, serial }) {
  const list = await ticketList();
  const find = ids => {
    const keys = [...new Set(String(ids || "").split(",").map(serialKey).filter(k => k.length >= 5))].slice(0, 4);
    if (!keys.length) return [];
    const hashes = keys.map(serialHash);
    return list.filter(t => t.status !== "Resolved" && ((t.serialHashes || []).some(h => hashes.includes(h)) || keys.some(k => serialKey(t.subject).includes(k))))
      .slice(0, 5).map(short);
  };
  const byImei = find(imei);
  if (byImei.length) return { tickets: byImei, by: "imei" };
  const bySerial = find(serial);
  return { tickets: bySerial, by: bySerial.length ? "serial" : null };
}
/** A ticket by its number (the one on the ticket, not RepairShopr's internal id). */
export async function ticketByNumber(num) {
  const n = Number(String(num || "").replace(/[^0-9]/g, ""));
  if (!n) throw new AndroidError(400, "Type the ticket number");
  const hit = (await ticketList()).find(t => Number(t.num) === n);
  if (hit) return short(hit);
  const r = await rs(`/tickets?number=${n}`);
  const t = (r?.tickets || []).map(normTicket).find(x => Number(x.num) === n);
  if (!t) throw new AndroidError(404, `No ticket #${n} in RepairShopr`);
  return short(t);
}

/* ---------- Google Play names + icons (cached forever per package) ---------- */
const unescape = s => String(s).replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
async function fromPlay(pkg) {
  let r;
  try {
    r = await fetch(`${PLAY_BASE}/store/apps/details?id=${encodeURIComponent(pkg)}&hl=en_US&gl=US`, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36", "Accept-Language": "en-US,en;q=0.9" },
      signal: AbortSignal.timeout(6000),
    });
  } catch { return null; }                                   // network trouble: try again another time
  if (r.status === 404) return { name: null, icon: null };    // not on Play (system / sideloaded app): that's final
  if (!r.ok) return null;
  const html = await r.text();
  const tags = {};
  for (const tag of html.match(/<meta\b[^>]*>/g) || []) {
    const p = /(?:property|name)="([^"]+)"/.exec(tag), c = /content="([^"]*)"/.exec(tag);
    if (p && c && !(p[1] in tags)) tags[p[1]] = unescape(c[1]);
  }
  const name = tags["og:title"] ? tags["og:title"].replace(/\s+-\s+Apps on Google Play\s*$/, "").trim() : null;
  const img = tags["og:image"];
  const icon = img && /googleusercontent\.com\//.test(img) ? img.split("=")[0] + "=s128" : null;
  return { name: name || null, icon };
}
export async function appInfo(pkgs) {
  const list = [...new Set((Array.isArray(pkgs) ? pkgs : []).map(String).filter(p => PKG_RE.test(p)))].slice(0, 400);
  if (!list.length) return { info: {}, pending: [] };
  const sql = db();
  const known = await sql`select pkg, name, icon from android_app_meta where pkg = any(${list})`;
  const info = Object.fromEntries(known.map(k => [k.pkg, { name: k.name, icon: k.icon }]));
  const todo = list.filter(p => !(p in info));
  const batch = todo.slice(0, 12), started = Date.now();
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (batch.length && Date.now() - started < 7000) {
      const pkg = batch.shift();
      const r = await fromPlay(pkg);
      if (!r) continue;
      info[pkg] = r;
      await sql`insert into android_app_meta (pkg, name, icon) values (${pkg}, ${r.name}, ${r.icon})
                on conflict (pkg) do update set name = excluded.name, icon = excluded.icon, fetched_at = now()`;
    }
  }));
  return { info, pending: list.filter(p => !(p in info)) };
}

/** The note that goes on the ticket after a cleanup (under the tech's name). */
export function cleanupNoteText({ device, removed, keepData }) {
  const dev = [device?.name, device?.model && device.model !== device?.name ? `(${device.model})` : ""].filter(Boolean).join(" ") || "the phone";
  const lines = removed.map(a => `- ${a.name && a.name !== a.pkg ? `${a.name} (${a.pkg})` : a.pkg}${a.system ? " [system app, removed for the main user]" : ""}`);
  const ids = [device?.imei ? `IMEI ${device.imei}` : "", device?.serial ? `serial ${device.serial}` : ""].filter(Boolean).join(", ");
  return `Android Cleaner removed ${removed.length} app${removed.length === 1 ? "" : "s"} from ${dev}${ids ? `, ${ids}` : ""}${keepData ? " (app data kept)" : ""}:\n${lines.join("\n")}`;
}
export function cleanRemoved(list) {
  return (Array.isArray(list) ? list : []).slice(0, 300)
    .filter(a => a && PKG_RE.test(String(a.pkg)))
    .map(a => ({ pkg: String(a.pkg), name: String(a.name || "").replace(/[\r\n]+/g, " ").slice(0, 120), system: !!a.system }));
}

/* ---------- safe apps list (built-in, editable by admins) ---------- */
export async function safeApps() {
  const [r] = await db()`select value from settings where key = 'android_safe_apps'`;
  const list = Array.isArray(r?.value) ? r.value : SAFE_APPS_DEFAULT;
  return { apps: [...list].sort((a, b) => a.dev.localeCompare(b.dev) || a.name.localeCompare(b.name)), custom: Array.isArray(r?.value) };
}
export async function editSafeApps({ add, remove, reset }) {
  const sql = db();
  if (reset) { await sql`delete from settings where key = 'android_safe_apps'`; return safeApps(); }
  let { apps } = await safeApps();
  if (remove) apps = apps.filter(a => a.pkg !== String(remove));
  if (add) {
    const pkg = String(add.pkg || "").trim();
    if (!PKG_RE.test(pkg)) throw new AndroidError(400, "That isn't a package name (like com.example.app)");
    const name = String(add.name || "").trim().slice(0, 60) || pkg, dev = String(add.dev || "").trim().slice(0, 40) || "Other";
    apps = apps.filter(a => a.pkg !== pkg).concat({ pkg, name, dev });
  }
  await sql`insert into settings (key, value) values ('android_safe_apps', ${sql.json(apps)}) on conflict (key) do update set value = excluded.value`;
  return safeApps();
}
