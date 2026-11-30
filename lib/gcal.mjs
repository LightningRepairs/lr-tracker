// Writing to Google Calendar (call-offs and approved PTO → the shared "Call off" calendar).
// Uses a Google Cloud "service account" (a robot account): its JSON key is pasted once in Admin Console →
// Schedule and stored encrypted; the Call off calendar is shared with the robot's email
// ("Make changes to events"). Without it everything still works — it just stays in the app.
import crypto from "node:crypto";
import { db } from "./db.mjs";
import { encryptSecret, decryptSecret } from "./secrets.mjs";

const TOKEN_URL = process.env.GOOGLE_TOKEN_URL || "https://oauth2.googleapis.com/token";
const CAL_BASE = process.env.GOOGLE_CAL_BASE || "https://www.googleapis.com/calendar/v3";
const SCOPE = "https://www.googleapis.com/auth/calendar.events";

export async function robotConfig() {
  const [r] = await db()`select value from settings where key = 'gcal_robot'`;
  const v = r?.value; if (!v?.enc) return null;
  const creds = JSON.parse(decryptSecret(v.enc) || "null");
  return creds && v.calendarId ? { email: creds.client_email, key: creds.private_key, calendarId: v.calendarId } : (creds ? { email: creds.client_email, key: creds.private_key, calendarId: null } : null);
}
/** Saves (or with json = null, removes) the robot key + Call off calendar ID. */
export async function setRobot(json, calendarId) {
  const sql = db();
  if (json === null) { await sql`delete from settings where key = 'gcal_robot'`; return null; }
  let creds = null;
  if (json) {
    try { creds = JSON.parse(json); } catch { throw new Error("That isn't the robot's JSON key file — paste the whole file"); }
    if (creds.type !== "service_account" || !creds.client_email || !creds.private_key) throw new Error("That JSON isn't a service-account key (it needs client_email and private_key)");
  }
  const [r] = await sql`select value from settings where key = 'gcal_robot'`;
  const enc = creds ? encryptSecret(JSON.stringify({ client_email: creds.client_email, private_key: creds.private_key })) : r?.value?.enc;
  if (!enc) throw new Error("Paste the robot's JSON key first");
  const cal = calendarId !== undefined ? String(calendarId || "").trim() : (r?.value?.calendarId || "");
  const email = creds ? creds.client_email : r?.value?.email;
  await sql`insert into settings (key, value) values ('gcal_robot', ${sql.json({ enc, calendarId: cal, email })})
            on conflict (key) do update set value = excluded.value`;
  return { email, calendarId: cal };
}

let tokenCache = { token: null, exp: 0, who: null };
async function accessToken(cfg) {
  if (tokenCache.token && tokenCache.who === cfg.email && Date.now() < tokenCache.exp - 60000) return tokenCache.token;
  const now = Math.floor(Date.now() / 1000);
  const b64 = o => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: cfg.email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 })}`;
  const sig = crypto.createSign("RSA-SHA256").update(unsigned).sign(cfg.key).toString("base64url");
  const r = await fetch(TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }), signal: AbortSignal.timeout(8000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Google sign-in for the robot failed: ${j.error_description || j.error || r.status}`);
  tokenCache = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000, who: cfg.email };
  return j.access_token;
}
async function call(cfg, method, path, body) {
  const r = await fetch(CAL_BASE + path, { method, headers: { Authorization: `Bearer ${await accessToken(cfg)}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(8000) });
  if (method === "DELETE" && (r.status === 404 || r.status === 410)) return null;   // already gone
  const j = r.status === 204 ? null : await r.json().catch(() => null);
  if (!r.ok) {
    const msg = j?.error?.message || `HTTP ${r.status}`;
    throw new Error(r.status === 404 || r.status === 403 ? `Google says the robot can't edit that calendar (${msg}) — share the Call off calendar with ${cfg.email} and pick "Make changes to events"` : msg);
  }
  return j;
}
const enc = encodeURIComponent;
/** Test: can the robot sign in and see the calendar? */
export async function robotCheck() {
  const cfg = await robotConfig();
  if (!cfg) throw new Error("No robot key saved yet");
  if (!cfg.calendarId) throw new Error("Add the Call off calendar's ID");
  await call(cfg, "GET", `/calendars/${enc(cfg.calendarId)}/events?maxResults=1`);
  return { ok: true, email: cfg.email };
}
/** Adds an event; returns its Google id, or null when no robot is set up. */
export async function gcalAdd(event) {
  const cfg = await robotConfig();
  if (!cfg || !cfg.calendarId) return null;
  const j = await call(cfg, "POST", `/calendars/${enc(cfg.calendarId)}/events`, event);
  return j?.id || null;
}
export async function gcalRemove(eventId) {
  const cfg = await robotConfig();
  if (!cfg || !cfg.calendarId || !eventId) return;
  await call(cfg, "DELETE", `/calendars/${enc(cfg.calendarId)}/events/${enc(eventId)}`);
}
