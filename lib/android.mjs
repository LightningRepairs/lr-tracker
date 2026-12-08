// 🧹 Android Cleaner — server side. The phone itself is driven from the browser over WebUSB; the server
// only (1) finds the ticket for a phone's serial number, (2) looks up app names + icons on Google Play
// (browsers can't read Play pages from another site), and (3) records each cleanup.
import { db } from "./db.mjs";
import { rs, serialKey, serialHash, normTicket } from "./rs.mjs";
import { SAFE_APPS_DEFAULT, SAFE_ADDED_LATER, IOS_SAFE_APPS_DEFAULT } from "./android-safe.mjs";

export class AndroidError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const PKG_RE = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/;
const BUNDLE_RE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9_-]+)*$/;          // iOS bundle IDs (a few, like "pinterest", have no dots)
export const platformOf = p => (p === "ios" ? "ios" : "android");
const idOk = (id, platform) => (platformOf(platform) === "ios" ? BUNDLE_RE.test(id) && id.length <= 155 : PKG_RE.test(id));
const SAFE_KEY = { android: "android_safe_apps", ios: "ios_safe_apps" };
const SAFE_DEFAULT = { android: SAFE_APPS_DEFAULT, ios: IOS_SAFE_APPS_DEFAULT };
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

/** iPhone apps: we only know the bundle ID. Apple's lookup turns it into the App Store page; if it can't
 *  (app pulled from the store, enterprise app…) fall back to a Google search of the App Store. */
export async function iosStoreUrl(bundle, name) {
  const b = String(bundle || "").slice(0, 200);
  const fallback = `https://www.google.com/search?q=${encodeURIComponent(`${String(name || b).slice(0, 120)} site:apps.apple.com`)}`;
  if (!/^[A-Za-z0-9._-]{3,200}$/.test(b)) return fallback;
  try {
    const r = await fetch(`${process.env.ITUNES_LOOKUP_URL || "https://itunes.apple.com/lookup"}?bundleId=${encodeURIComponent(b)}&country=us`, { signal: AbortSignal.timeout(5000) });
    const u = (await r.json())?.results?.[0]?.trackViewUrl;
    if (typeof u === "string" && /^https:\/\/apps\.apple\.com\//.test(u)) return u.split("?")[0];
  } catch {}
  return fallback;
}

/** The note that goes on the ticket after a cleanup (under the tech's name). */
export function cleanupNoteText({ device, removed, keepData, platform }) {
  const ios = platformOf(platform) === "ios";
  const dev = [device?.name, device?.model && device.model !== device?.name ? `(${device.model})` : "", ios && device?.ios ? `iOS ${device.ios}` : ""].filter(Boolean).join(" ") || (ios ? "the iPhone" : "the phone");
  const lines = removed.map(a => `- ${a.name && a.name !== a.pkg ? `${a.name} (${a.pkg})` : a.pkg}${a.system ? " [system app, removed for the main user]" : ""}`);
  const ids = [device?.imei ? `IMEI ${device.imei}` : "", device?.serial ? `serial ${device.serial}` : ""].filter(Boolean).join(", ");
  return `Mobile Scanner (${ios ? "iPhone" : "Android"}) removed ${removed.length} app${removed.length === 1 ? "" : "s"} from ${dev}${ids ? `, ${ids}` : ""}${keepData ? " (app data kept)" : ""}:\n${lines.join("\n")}`;
}
export function cleanRemoved(list, platform) {
  return (Array.isArray(list) ? list : []).slice(0, 300)
    .filter(a => a && idOk(String(a.pkg), platform))
    .map(a => ({ pkg: String(a.pkg), name: String(a.name || "").replace(/[\r\n]+/g, " ").slice(0, 120), system: !!a.system }));
}

/* ---------- safe apps list (built-in, editable by admins) ----------
   Saved as CHANGES to the built-in list ({ add, remove }), so apps added to the built-in list later still show up.
   (An older saved copy of the whole list is turned into changes the first time it's read.) */
async function safeChanges(platform) {
  const P = platformOf(platform);
  const [r] = await db()`select value from settings where key = ${SAFE_KEY[P]}`;
  const v = r?.value;
  if (Array.isArray(v) && P === "android") {   // old format: the whole list
    const def = new Map(SAFE_APPS_DEFAULT.map(a => [a.pkg, a])), mine = new Set(v.map(a => a.pkg));
    return { add: v.filter(a => { const d = def.get(a.pkg); return !d || d.name !== a.name || d.dev !== a.dev; }), remove: SAFE_APPS_DEFAULT.filter(a => !mine.has(a.pkg) && !SAFE_ADDED_LATER.has(a.pkg)).map(a => a.pkg) };
  }
  return { add: Array.isArray(v?.add) ? v.add : [], remove: Array.isArray(v?.remove) ? v.remove : [] };
}
export async function safeApps(platform) {
  const P = platformOf(platform), DEF = SAFE_DEFAULT[P];
  const ch = await safeChanges(P), gone = new Set(ch.remove), mine = new Map(ch.add.map(a => [a.pkg, a]));
  const list = DEF.filter(a => !gone.has(a.pkg) && !mine.has(a.pkg)).concat(ch.add.filter(a => !gone.has(a.pkg)));
  const sorted = list.sort((a, b) => a.dev.localeCompare(b.dev) || a.name.localeCompare(b.name));
  return { apps: sorted, custom: ch.add.length + ch.remove.length > 0, defaults: await defaultApps(P) };
}

/* ---------- "default apps" list: apps a tech marked as came-with-the-phone (on top of the automatic guess) ----------
   An app is on ONE list at most: safe OR default. Putting it on one takes it off the other. */
const DEFAULTS_KEY = { android: "android_default_apps", ios: "ios_default_apps" };
export async function defaultApps(platform) {
  const [r] = await db()`select value from settings where key = ${DEFAULTS_KEY[platformOf(platform)]}`;
  return Array.isArray(r?.value) ? r.value : [];
}
async function saveDefaults(P, list) {
  await db()`insert into settings (key, value) values (${DEFAULTS_KEY[P]}, ${db().json(list)}) on conflict (key) do update set value = excluded.value`;
}
/** Right-click in the scanner: put an app on the safe list, the default list, or neither. */
// Anyone can ADD an app that's on neither list; only admins can take one off a list (remove, or move it to the other).
export async function classifyApp({ platform, pkg, name, list }, { admin = true } = {}) {
  const P = platformOf(platform);
  pkg = String(pkg || "").trim();
  if (!idOk(pkg, P)) throw new AndroidError(400, "Bad package name");
  name = String(name || "").replace(/[\r\n]+/g, " ").trim().slice(0, 60) || pkg;
  const safe = (await safeApps(P)).apps.some(a => a.pkg === pkg);
  const allDefs = await defaultApps(P), onDef = allDefs.some(a => a.pkg === pkg);
  if (!admin) {
    if (list !== "safe" && list !== "default") throw new AndroidError(403, "Only admins can take apps off the lists");
    if ((list === "safe" && safe && !onDef) || (list === "default" && onDef && !safe)) return safeApps(P);   // already there
    if (safe || onDef) throw new AndroidError(403, "Only admins can move an app from one list to the other");
  }
  let defs = allDefs.filter(a => a.pkg !== pkg);
  if (list === "safe") {
    if (!safe) await editSafeApps({ add: { pkg, name, dev: "Added from a phone" }, platform: P });
  } else {
    if (safe) await editSafeApps({ remove: pkg, platform: P });
    if (list === "default") defs = [...defs, { pkg, name }];
    else if (list !== "none") throw new AndroidError(400, "list must be safe, default or none");
  }
  await saveDefaults(P, defs);
  return safeApps(P);
}
export async function editSafeApps({ add, remove, reset, platform }) {
  const sql = db(), P = platformOf(platform), DEF = SAFE_DEFAULT[P];
  if (reset) { await sql`delete from settings where key = ${SAFE_KEY[P]}`; return safeApps(P); }
  const ch = await safeChanges(P);
  if (remove) { const p = String(remove); ch.add = ch.add.filter(a => a.pkg !== p); if (DEF.some(a => a.pkg === p) && !ch.remove.includes(p)) ch.remove.push(p); }
  if (add) {
    const pkg = String(add.pkg || "").trim();
    if (!idOk(pkg, P)) throw new AndroidError(400, P === "ios" ? "That isn't a bundle ID (like com.example.app)" : "That isn't a package name (like com.example.app)");
    const name = String(add.name || "").trim().slice(0, 60) || pkg, dev = String(add.dev || "").trim().slice(0, 40) || "Other";
    ch.remove = ch.remove.filter(p => p !== pkg);
    ch.add = ch.add.filter(a => a.pkg !== pkg);
    const d = DEF.find(a => a.pkg === pkg);
    if (!d || d.name !== name || d.dev !== dev) ch.add.push({ pkg, name, dev });
  }
  if (add) { const pkg = String(add.pkg || "").trim(); const defs = await defaultApps(P); if (defs.some(a => a.pkg === pkg)) await saveDefaults(P, defs.filter(a => a.pkg !== pkg)); }   // safe OR default, never both
  await sql`insert into settings (key, value) values (${SAFE_KEY[P]}, ${sql.json(ch)}) on conflict (key) do update set value = excluded.value`;
  return safeApps(P);
}

/* ---------- auto-select: apps removed before + "known bad" keywords ---------- */
export const BAD_KEYWORDS_DEFAULT = ["Clean", "Scan", "Virus", "ware", "Security", "Launcher", "#", "Smart", "Lite", "PDF", "QR", "flash", "light",
  "battery", "boost", "memory", "storage", "file", "RAM", "junk", "manage", "clutter"];
export async function badKeywords() {
  const [r] = await db()`select value from settings where key = 'android_bad_keywords'`;
  return { keywords: Array.isArray(r?.value) ? r.value : BAD_KEYWORDS_DEFAULT, custom: Array.isArray(r?.value) };
}
export async function editKeywords({ add, remove, reset, platform }) {
  const sql = db();
  if (reset) { await sql`delete from settings where key = 'android_bad_keywords'`; return autoRules(platform); }
  let { keywords } = await badKeywords();
  if (remove != null) keywords = keywords.filter(k => k.toLowerCase() !== String(remove).toLowerCase());
  if (add != null) {
    const k = String(add).replace(/[\r\n\t]+/g, " ").trim().slice(0, 40);
    if (!k) throw new AndroidError(400, "Type a keyword");
    if (!keywords.some(x => x.toLowerCase() === k.toLowerCase())) keywords = [...keywords, k];
  }
  await sql`insert into settings (key, value) values ('android_bad_keywords', ${sql.json(keywords)}) on conflict (key) do update set value = excluded.value`;
  return autoRules(platform);
}
/** Everything the cleaner needs to pre-select apps: the keywords + every app ever removed with it. */
export async function autoRules(platform) {
  const { keywords, custom } = await badKeywords();
  const removed = await db()`select pkg, name, times, last_at from android_removed where platform = ${platformOf(platform)} order by last_at desc limit 3000`;
  return { keywords, custom, removed: removed.map(r => ({ pkg: r.pkg, name: r.name || "", times: r.times, last: r.last_at })) };
}
export async function rememberRemoved(list, platform) {
  const sql = db(), P = platformOf(platform);
  for (const a of list) {
    await sql`insert into android_removed (platform, pkg, name, times, last_at) values (${P}, ${a.pkg}, ${a.name || null}, 1, now())
              on conflict (platform, pkg) do update set name = coalesce(excluded.name, android_removed.name), times = android_removed.times + 1, last_at = now()`;
  }
}
export async function forgetRemoved(pkg, platform) {
  await db()`delete from android_removed where pkg = ${String(pkg || "")} and platform = ${platformOf(platform)}`;
  return autoRules(platform);
}

/* ---------- the "before you hand it back" checklist → ticket note of just what was ticked ---------- */
export const AC_CHECKLIST = [
  "Booted back out of safe mode, and confirmed all default apps are good",
  "Deleted all browser tabs",
  "Confirmed default search engine is Google",
  "Turned off browser notification settings",
  'Checked for malicious "Routines" in the routines app (Samsung only)',
  "Checked for malicious subscriptions in Google Play store",
];
// iPhone version of the same checklist (same order on the page as here).
export const IC_CHECKLIST = [
  "Closed all Safari tabs",
  "Cleared Safari history and website data",
  'Checked for malicious "Automations" in the Shortcuts app',
  "Checked for malicious calendar subscriptions",
  "Checked for unknown profiles / VPNs (VPN & Device Management)",
  "Checked for malicious subscriptions in the App Store",
];
export function checklistNoteText(checked, platform) {
  const LIST = platformOf(platform) === "ios" ? IC_CHECKLIST : AC_CHECKLIST;
  const done = LIST.filter((_, i) => (checked || []).map(Number).includes(i));
  return done.length ? `Also tuned up some settings, including:\n${done.map(x => "-" + x).join("\n")}` : "";
}
