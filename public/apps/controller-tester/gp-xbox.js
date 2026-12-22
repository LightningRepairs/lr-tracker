/* Xbox controllers straight over USB, for stick calibration. The messages travel through the Xbox helper (gp-helper.js).
   While it's borrowed the browser doesn't see a gamepad, so this also reads the buttons and sticks and hands them over looking like one.
   Message formats follow the notes and code of xboxctl (https://github.com/bb441db/xboxctl, 0BSD license). */

const XB_NAMES = { 0x02dd: "Xbox One Controller", 0x02e3: "Xbox One Elite Controller", 0x02ea: "Xbox One S Controller", 0x0b00: "Xbox Elite Controller Series 2", 0x0b0a: "Xbox Adaptive Controller", 0x0b12: "Xbox Series X|S Controller" };
const XB_BITS = [4, 5, 6, 7, 12, 13, -1, -1, 3, 2, 14, 15, 8, 9, 10, 11];                       // report bit of each button, in the browser's standard order
const xbWait = ms => new Promise(r => setTimeout(r, ms));
let xbCount = 0;

function xbParse(b) {                                              // command, flags, number, length (7 bits a byte), then the payload
  if (b.length < 4) return null;
  let at = 3, len = 0, shift = 0, c;
  do { c = b[at++]; len |= (c & 127) << shift; shift += 7; } while (c & 128 && at < b.length && shift < 28);
  if (b[1] & 0x80) while (at < b.length && b[at++] & 128);         // piece of a longer message: nothing we use, but it still wants its receipt
  return at + len > b.length ? null : { cmd: b[0], flags: b[1], seq: b[2], data: b.slice(at, at + len) };
}

async function openXbox(dev) {
  const series = dev.productId === 0x0b12, hex = n => n.toString(16).padStart(4, "0");
  const waiting = new Set(); let seq = 0, woken = 0, hello = null, rumbleOff = 0, dead = false, line = Promise.resolve();
  const next = () => (seq = seq % 255 + 1);
  const put = bytes => { const r = line.then(() => dev.write(bytes)); line = r.catch(() => {}); return r; };
  const send = (cmd, flags, data) => put([cmd, flags, next(), data.length, ...data]);
  const pad = { index: 100 + xbCount++, id: `${XB_NAMES[dev.productId] || "Xbox Controller"} (STANDARD GAMEPAD Vendor: ${hex(dev.vendorId)} Product: ${hex(dev.productId)})`,
    mapping: "standard", connected: true, axes: [0, 0, 0, 0], buttons: Array.from({ length: series ? 18 : 17 }, () => ({ pressed: false, touched: false, value: 0 })) };
  const set = (i, v) => { pad.buttons[i] = { pressed: v > 0.1, touched: v > 0, value: v }; };
  const motors = (lt, rt, l, r) => send(0x09, 0, [0, 15, ...[lt, rt, l, r].map(v => Math.round(Math.min(1, Math.max(0, v)) * 100)), 255, 0, 255]);
  // It ignores vibration numbered lower than the last one it saw, even from another program, and says nothing about it. Stops spread
  // over the whole range get us back in step. Done again after every quiet spell, in case the earlier ones were lost.
  const inStep = async () => { for (let i = 0; i < 8; i++) { seq = (seq + 31) % 255; await motors(0, 0, 0, 0); await xbWait(10); } };
  let want = [0, 0, 0, 0], stepping = null, lastBuzz = 0;
  const buzz = v => {
    want = v; const on = v.some(Boolean);
    if (!stepping && on && Date.now() - lastBuzz > 1500) stepping = inStep().then(() => { stepping = null; return motors(...want); }, e => { stepping = null; throw e; });
    if (on) lastBuzz = Date.now();
    return stepping || motors(...want);
  };
  pad.vibrationActuator = { effects: ["dual-rumble", "trigger-rumble"],
    playEffect(type, o) {
      clearTimeout(rumbleOff); rumbleOff = setTimeout(() => { if (!dead) buzz([0, 0, 0, 0]).catch(() => {}); }, o.duration || 500);
      return (type === "trigger-rumble" ? buzz([o.leftTrigger, o.rightTrigger, 0, 0]) : buzz([0, 0, o.strongMagnitude, o.weakMagnitude])).then(() => "complete");
    },
    reset() { clearTimeout(rumbleOff); return dead ? Promise.resolve() : buzz([0, 0, 0, 0]); } };

  function take(b) {
    const p = xbParse(b); if (!p) return;
    const d = p.data, w = i => d[i] | d[i + 1] << 8, s = i => (w(i) << 16 >> 16) / 32767;
    if (p.flags & 0x10 && p.cmd !== 1) put([1, 0x20, p.seq, 9, 0, p.cmd, 0x20 | p.flags & 15, d.length & 255, d.length >> 8, 0, 0, 0, 0]).catch(() => {});       // receipt, or it keeps repeating itself
    if (p.cmd === 0x20 && d.length >= 14) {
      XB_BITS.forEach((bit, i) => { if (bit >= 0) set(i, w(0) >> bit & 1); });
      set(6, Math.min(1, w(2) / 1023)); set(7, Math.min(1, w(4) / 1023));
      if (series && d.length > 18) set(17, d[18] & 1);
      const lim = v => Math.max(-1, Math.min(1, v));
      pad.axes = [lim(s(6)), lim(-s(8)), lim(s(10)), lim(-s(12))];                              // it counts up as positive, browsers count down
    } else if (p.cmd === 0x07 && d[1] === 0x5b) set(16, d[0] ? 1 : 0);
    else if (p.cmd === 0x02 && hello) hello();
    else if (p.cmd === 0x02 && Date.now() - woken > 3000) { woken = Date.now(); send(5, 0x20, [0]).catch(() => {}); }   // it restarted: wake it again (some say hello when woken, so not every time)
    else if (p.cmd === 0x1e) for (const f of [...waiting]) f(d);
  }
  const link = {
    dev, pad, get dead() { return dead; }, onlost: null,
    serial: (dev.serialNumber || "").replace(/[^\x21-\x7e]/g, ""), version: dev.version,
    async close() { if (dead) return; clearTimeout(rumbleOff); await motors(0, 0, 0, 0).catch(() => {}); link.lost(); dev.close(); },
    lost() { if (dead) return; dead = true; pad.connected = false; link.onlost?.(); },
    // What's stored: { status, sticks: [left, right] }, each stick [left edge, right edge, bottom, top] or null when it's on factory defaults.
    async read(mask = 3) {
      const d = await ask(0x0f, mask), sticks = [null, null];
      for (let i = 3; i + 9 <= d.length && (d[i] === 1 || d[i] === 2); i += 9) { const v = [1, 3, 5, 7].map(k => d[i + k] | d[i + k + 1] << 8); if (v.some(Boolean)) sticks[d[i] - 1] = v; }
      return { status: d[2] || 0, sticks };
    },
    // Erases that stick's stored calibration right away and starts learning a new one. The controller finishes and saves by itself.
    start: mask => ask(0x10, mask),
  };
  async function ask(sub, mask) {
    for (let i = 0; i < 2; i++) {
      let mine, t;
      const got = new Promise((ok, no) => { mine = d => { if (d[0] !== sub) return; if (d.length === 2 && d[1]) no(Object.assign(new Error("This controller refuses calibration"), { refused: true })); else if (d.length > 2) ok(d); }; waiting.add(mine); t = setTimeout(() => ok(null), 2000); });
      try { await send(0x1e, 0x10, [sub, mask]); const d = await got; if (d) return d; } finally { waiting.delete(mine); clearTimeout(t); got.catch(() => {}); }
      if (sub === 0x10) break;                                     // never start twice: a second start while one is pending gets stuck
    }
    throw Object.assign(new Error("The controller didn't answer"), { silent: true });
  }
  dev.onlost = () => link.lost();
  (async () => {
    while (!dead) {
      try { take(await dev.read()); }
      catch (e) { link.lost(); }
    }
  })();
  // Wake it, then let it introduce itself before sending anything else: what arrives while it's starting up gets lost.
  const ready = new Promise(ok => { hello = ok; setTimeout(ok, 600); });
  await put([5, 0x20, 1, 1, 0]); await ready; hello = null; woken = Date.now(); await xbWait(50);
  await inStep();
  return link;
}

export { openXbox };
