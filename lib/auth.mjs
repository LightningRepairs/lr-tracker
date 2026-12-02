// Stateless signed session tokens: base64url(payload).base64url(HMAC-SHA256(payload)).
import crypto from "node:crypto";

const TTL_SEC = 14 * 3600; // a long shift

function secret() {
  const s = process.env.SESSION_SECRET;
  if (!s || s.length < 16) throw new Error("SESSION_SECRET is not set (needs 16+ random characters)");
  return s;
}
const b64u = buf => Buffer.from(buf).toString("base64url");

export function signToken(personId) {
  const payload = b64u(JSON.stringify({ pid: personId, exp: Math.floor(Date.now() / 1000) + TTL_SEC }));
  const sig = b64u(crypto.createHmac("sha256", secret()).update(payload).digest());
  return `${payload}.${sig}`;
}

// A 15-minute token that only allows finishing first-time setup (after the old 4-digit PIN) — never a session.
export function signSetupToken(personId) {
  const payload = b64u(JSON.stringify({ setup: personId, exp: Math.floor(Date.now() / 1000) + 900 }));
  const sig = b64u(crypto.createHmac("sha256", secret()).update("setup:" + payload).digest());
  return `${payload}.${sig}`;
}
export function verifySetupToken(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [payload, sig] = token.split(".");
  const expected = b64u(crypto.createHmac("sha256", secret()).update("setup:" + payload).digest());
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const d = JSON.parse(Buffer.from(payload, "base64url").toString()); return d.setup && d.exp >= Date.now() / 1000 ? d.setup : null; } catch { return null; }
}

// 🌐 Public access (other shops): a 12-hour token that only opens the read-only Service Tools routes.
export function signPublicToken() {
  const payload = b64u(JSON.stringify({ pub: 1, exp: Math.floor(Date.now() / 1000) + 12 * 3600 }));
  const sig = b64u(crypto.createHmac("sha256", secret()).update("public:" + payload).digest());
  return `${payload}.${sig}`;
}
export function verifyPublicToken(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return false;
  const [payload, sig] = token.split(".");
  const expected = b64u(crypto.createHmac("sha256", secret()).update("public:" + payload).digest());
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try { const d = JSON.parse(Buffer.from(payload, "base64url").toString()); return d.pub === 1 && d.exp >= Date.now() / 1000; } catch { return false; }
}

export function verifyToken(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [payload, sig] = token.split(".");
  const expected = b64u(crypto.createHmac("sha256", secret()).update(payload).digest());
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (!data.pid || data.exp < Date.now() / 1000) return null;
    return data.pid;
  } catch { return null; }
}
