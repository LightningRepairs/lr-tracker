// 🔐 Sign-in: username + password, and a 6-digit PIN for quick switching on shop computers.
//
//  • Password sign-in "trusts" this computer for that person until the end of the work week (Sunday night →
//    every Monday, everyone types their password once per computer). The computer is known by a random device
//    token the browser keeps; the server only stores its hash.
//  • The PIN screen only lists people who signed in with their password on THIS computer this work week, and a
//    PIN only works for them there.
//  • 3 wrong PINs lock that person's PIN everywhere until they sign in with their password.
//  • The old 4-digit PIN only works for people who haven't set up a password yet — it goes straight to setup.
import crypto from "node:crypto";
import { db } from "./db.mjs";
import { SHOP_TZ } from "./time.mjs";

export class SigninError extends Error { constructor(status, msg, extra) { super(msg); this.status = status; this.extra = extra; } }

export const PIN_TRIES = 3;
// Usernames are email addresses. Only admins set them (people can't change their own).
const USER_RE = /^[^\s@"<>()\[\],;:\\]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/;
const sha = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const devHash = token => (/^[a-f0-9]{48,128}$/.test(String(token || "")) ? sha("lr-device:" + token) : null);
export const cleanUsername = u => String(u || "").trim().toLowerCase();

// Monday 12:00 AM this week, shop time (as a timestamptz expression)
const weekStart = sql => sql`(date_trunc('week', now() at time zone ${SHOP_TZ}) at time zone ${SHOP_TZ})`;

export function checkPassword(pw) {
  pw = String(pw || "");
  if (pw.length < 10) throw new SigninError(400, "Password must be at least 10 characters");
  if (pw.length > 200) throw new SigninError(400, "Password is too long");
  return pw;
}
async function notPublic(pn) { if (await isPublicPin(db(), pn)) throw new SigninError(400, "Pick a different PIN"); return pn; }
export function checkPin6(pin) {
  pin = String(pin || "");
  if (!/^[0-9]{6}$/.test(pin)) throw new SigninError(400, "PIN must be exactly 6 digits");
  if (/^(\d)\1{5}$/.test(pin) || "0123456789".includes(pin) || "9876543210".includes(pin)) throw new SigninError(400, "Pick a PIN that's harder to guess (not 111111 or 123456)");
  return pin;
}
export async function checkUsername(u, personId) {
  u = cleanUsername(u);
  if (!USER_RE.test(u) || u.length > 254) throw new SigninError(400, "That isn't an email address");
  const [clash] = await db()`select id from people where lower(username) = ${u} and id <> ${personId || ""}`;
  if (clash) throw new SigninError(400, "Someone already has that email");
  return u;
}

async function ipLimit(sql, ip, what) {
  const [{ n }] = await sql`select count(*)::int as n from login_attempts where ip = ${ip} and attempted_at > now() - interval '10 minutes'`;
  if (n >= 8) throw new SigninError(429, `Too many wrong ${what} — wait 10 minutes`);
}
async function noteFail(sql, ip) {
  await sql`insert into login_attempts (ip) values (${ip})`;
  await sql`delete from login_attempts where attempted_at < now() - interval '1 day'`;
}
async function trustDevice(sql, deviceToken, personId, ua) {
  const h = devHash(deviceToken);
  if (!h) return;
  await sql`insert into trusted_devices (device_hash, person_id, last_password_at, user_agent) values (${h}, ${personId}, now(), ${String(ua || "").slice(0, 200)})
            on conflict (device_hash, person_id) do update set last_password_at = now(), user_agent = excluded.user_agent`;
}

/** People who can use the PIN screen on this computer right now. */
export async function pinPeople(deviceToken) {
  const sql = db(), h = devHash(deviceToken);
  if (!h) return { people: [] };
  const rows = await sql`select p.id, p.name, p.initials, p.color, p.username, p.pin_locked, (p.pin6_hash is not null) as has_pin, d.last_pin_at, d.last_password_at
                         from trusted_devices d join people p on p.id = d.person_id
                         where d.device_hash = ${h} and p.active and p.password_hash is not null and d.last_password_at >= ${weekStart(sql)}
                         order by greatest(d.last_pin_at, d.last_password_at) desc nulls last`;
  return { people: rows.filter(r => r.has_pin).map(r => ({ id: r.id, name: r.name, initials: r.initials, color: r.color, username: r.username, locked: r.pin_locked })) };
}

/** Username + password. Unlocks the PIN, trusts this computer for the week. */
export async function passwordLogin({ username, password, deviceToken }, { ip, ua }) {
  const sql = db();
  await ipLimit(sql, ip, "passwords");
  const u = cleanUsername(username);
  const [p] = u ? await sql`select id, password_hash, pin6_hash from people where lower(username) = ${u} and active and password_hash is not null
                            and password_hash = extensions.crypt(${String(password || "")}, password_hash)` : [];
  if (!p) { await noteFail(sql, ip); throw new SigninError(401, "Wrong email or password"); }
  await sql`update people set pin_locked = false, pin_fails = 0 where id = ${p.id}`;
  await trustDevice(sql, deviceToken, p.id, ua);
  return { personId: p.id, needPin: !p.pin6_hash };
}

/** 6-digit PIN, only for someone this computer trusts this week. */
export async function pinLogin({ personId, pin, deviceToken }, { ip }) {
  const sql = db(), h = devHash(deviceToken);
  await ipLimit(sql, ip, "PINs");
  const [d] = h ? await sql`select 1 from trusted_devices where device_hash = ${h} and person_id = ${String(personId || "")} and last_password_at >= ${weekStart(sql)}` : [];
  if (!d) throw new SigninError(403, "Sign in with your username and password on this computer first (once a week)", { needPassword: true });
  const [p] = await sql`select id, username, pin_locked, pin_fails, pin6_hash from people where id = ${String(personId)} and active`;
  if (!p || !p.pin6_hash) throw new SigninError(403, "Sign in with your username and password", { needPassword: true, username: p?.username });
  const [ok] = p.pin_locked ? [] : await sql`select 1 from people where id = ${p.id} and pin6_hash = extensions.crypt(${String(pin || "")}, pin6_hash)`;
  // The shared public PIN works on the same PIN pad (and doesn't count as a wrong try for whoever is picked).
  if (!ok && await isPublicPin(sql, pin)) return { public: true };
  if (p.pin_locked) throw new SigninError(423, "Your PIN is locked after 3 wrong tries — sign in with your username and password to unlock it", { locked: true, username: p.username });
  if (!ok) {
    await noteFail(sql, ip);
    const [r] = await sql`update people set pin_fails = pin_fails + 1, pin_locked = (pin_fails + 1 >= ${PIN_TRIES}) where id = ${p.id} returning pin_fails, pin_locked`;
    if (r.pin_locked) throw new SigninError(423, "That's 3 wrong tries — your PIN is locked. Sign in with your username and password to unlock it.", { locked: true, username: p.username });
    const left = PIN_TRIES - r.pin_fails;
    throw new SigninError(401, `Wrong PIN — ${left} ${left === 1 ? "try" : "tries"} left before it locks`, { triesLeft: left });
  }
  await sql`update people set pin_fails = 0 where id = ${p.id}`;
  await sql`update trusted_devices set last_pin_at = now() where device_hash = ${h} and person_id = ${p.id}`;
  return { personId: p.id };
}

/** The old 4-digit PIN: only for someone who hasn't set up a password. Returns who it is (setup comes next). */
export async function oldPinCheck({ pin }, { ip }) {
  const sql = db();
  await ipLimit(sql, ip, "PINs");
  const [row] = await sql`select verify_pin(${String(pin || "")}) as id`;
  if (!row?.id) { await noteFail(sql, ip); throw new SigninError(401, "PIN not recognized"); }
  const [p] = await sql`select id, name, password_hash, username, is_admin from people where id = ${row.id}`;
  if (p.password_hash) { await noteFail(sql, ip); throw new SigninError(401, "4-digit PINs are gone — sign in with your email and password"); }
  // Emails are set by an admin. Only an admin with none yet types their own (someone has to be first).
  if (!p.username && !p.is_admin) throw new SigninError(409, "Your email address hasn't been added yet — ask Samuel to add it in Admin Console → Users, then try again.");
  return { personId: p.id, name: p.name, username: p.username || "", canSetEmail: !p.username };
}
/** First-time setup after the old PIN: username + password + 6-digit PIN, all at once. */
export async function finishSetup(personId, { username, password, pin, deviceToken }, { ua }) {
  const sql = db();
  const [p] = await sql`select id, password_hash, username, is_admin from people where id = ${personId} and active`;
  if (!p) throw new SigninError(401, "Not found");
  if (p.password_hash) throw new SigninError(409, "Already set up — sign in with your email and password");
  if (!p.username && !p.is_admin) throw new SigninError(409, "Your email address hasn't been added yet — ask Samuel to add it");
  const u = p.username || await checkUsername(username, personId), pw = checkPassword(password), pn = await notPublic(checkPin6(pin));
  await sql`update people set username = ${u}, password_hash = extensions.crypt(${pw}, extensions.gen_salt('bf', 10)),
              pin6_hash = extensions.crypt(${pn}, extensions.gen_salt('bf', 10)), pin_hash = null, pin_locked = false, pin_fails = 0, password_set_at = now()
            where id = ${personId}`;
  await trustDevice(sql, deviceToken, personId, ua);
  return { ok: true };
}

/** Signed-in: change your own password / PIN (needs your current password). */
async function checkOwnPassword(personId, current) {
  const [ok] = await db()`select 1 from people where id = ${personId} and password_hash is not null and password_hash = extensions.crypt(${String(current || "")}, password_hash)`;
  if (!ok) throw new SigninError(400, "Current password is wrong");
}
export async function changeOwn(personId, { current, password, pin }) {
  const sql = db();
  await checkOwnPassword(personId, current);
  if (password) { const pw = checkPassword(password); await sql`update people set password_hash = extensions.crypt(${pw}, extensions.gen_salt('bf', 10)), password_set_at = now() where id = ${personId}`; }
  if (pin) { const pn = await notPublic(checkPin6(pin)); await sql`update people set pin6_hash = extensions.crypt(${pn}, extensions.gen_salt('bf', 10)), pin_locked = false, pin_fails = 0 where id = ${personId}`; }
  return { ok: true };
}

/** Right after a password sign-in, someone with no PIN yet (new, or an admin reset it) picks one. */
export async function setFirstPin(personId, { pin }) {
  const sql = db();
  const [p] = await sql`select pin6_hash from people where id = ${personId}`;
  if (!p) throw new SigninError(404, "Unknown person");
  if (p.pin6_hash) throw new SigninError(409, "You already have a PIN — change it in Settings");
  const pn = await notPublic(checkPin6(pin));
  await sql`update people set pin6_hash = extensions.crypt(${pn}, extensions.gen_salt('bf', 10)), pin_locked = false, pin_fails = 0 where id = ${personId}`;
  return { ok: true };
}

/* ---------- 🌐 Public access: one shared 6-digit PIN for other shops (Service Tools only, read-only) ---------- */
export async function publicAccessInfo() {
  const [r] = await db()`select value from settings where key = 'public_access'`;
  return { on: !!r?.value?.hash, since: r?.value?.since || null };
}
async function isPublicPin(sql, pin) {
  const [r] = await sql`select value from settings where key = 'public_access'`;
  const hash = r?.value?.hash;
  if (!hash || !/^[0-9]{6}$/.test(String(pin || ""))) return false;
  const [ok] = await sql`select 1 where ${hash} = extensions.crypt(${String(pin)}, ${hash})`;
  return !!ok;
}
export async function setPublicPin({ pin, off }) {
  const sql = db();
  if (off) { await sql`delete from settings where key = 'public_access'`; return publicAccessInfo(); }
  const pn = checkPin6(pin);
  // It's typed on the same PIN pad as everyone's own PIN, so it can't be anyone's personal PIN.
  const [clash] = await sql`select 1 from people where active and pin6_hash is not null and pin6_hash = extensions.crypt(${pn}, pin6_hash) limit 1`;
  if (clash) throw new SigninError(400, "That's someone's personal PIN — pick a different public PIN");
  const [{ h }] = await sql`select extensions.crypt(${pn}, extensions.gen_salt('bf', 10)) as h`;
  await sql`insert into settings (key, value) values ('public_access', ${sql.json({ hash: h, since: new Date().toISOString() })})
            on conflict (key) do update set value = excluded.value`;
  return publicAccessInfo();
}
export async function publicLogin({ pin }, { ip }) {
  const sql = db();
  await ipLimit(sql, ip, "PINs");
  const [r] = await sql`select value from settings where key = 'public_access'`;
  const hash = r?.value?.hash;
  if (!hash) throw new SigninError(403, "Public access is turned off");
  const [ok] = await sql`select 1 where ${hash} = extensions.crypt(${String(pin || "")}, ${hash})`;
  if (!ok) { await noteFail(sql, ip); throw new SigninError(401, "PIN not recognized"); }
  return { ok: true };
}
export async function publicStillOn() { return (await publicAccessInfo()).on; }

/** Admin: set someone's username / a new password; clear or unlock their PIN; forget all their computers. */
export async function adminCredentials({ personId, username, password, resetPin, unlock, forgetDevices }) {
  const sql = db();
  const [p] = await sql`select id from people where id = ${String(personId || "")}`;
  if (!p) throw new SigninError(404, "Unknown person");
  if (username != null) { const u = await checkUsername(username, p.id); await sql`update people set username = ${u} where id = ${p.id}`; }
  if (password) {
    const pw = checkPassword(password);
    await sql`update people set password_hash = extensions.crypt(${pw}, extensions.gen_salt('bf', 10)), password_set_at = now(), pin_hash = null where id = ${p.id}`;
    await sql`delete from trusted_devices where person_id = ${p.id}`;   // new password → every computer asks again
  }
  if (resetPin) await sql`update people set pin6_hash = null, pin_locked = false, pin_fails = 0 where id = ${p.id}`;
  if (unlock) await sql`update people set pin_locked = false, pin_fails = 0 where id = ${p.id}`;
  if (forgetDevices) await sql`delete from trusted_devices where person_id = ${p.id}`;
  return { ok: true };
}
