/* DualSense and DualShock 4 stick calibration over WebHID.
   The controller commands in this file are ported from dualshock-tools (https://github.com/dualshock-tools/dualshock-tools.github.io),
   MIT License, Copyright (c) 2024 the_al. Full text: LICENSE-dualshock-tools.txt in this folder.
   Everything except save() only changes the controller's working memory: it's gone once the controller powers off. */

// The 12 numbers, in the order the controller sends them. First letter = stick, second = left / top / right / bottom edge or X / Y center.
const CAL_KEYS = ["LL", "LT", "RL", "RT", "LR", "LB", "RR", "RB", "LX", "LY", "RX", "RY"];
const calWait = ms => new Promise(r => setTimeout(r, ms));
const calLimit = (p, ms) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error("The controller stopped answering")), ms); })]).finally(() => clearTimeout(t)); };
const sameCal = (a, b, slack = 0) => !!a && !!b && a.length === 12 && b.length === 12 && a.every((v, i) => Math.abs(v - b[i]) <= slack);
const validCal = v => Array.isArray(v) && v.length === 12 && v.every(n => Number.isInteger(n) && n >= 0 && n <= 65535) && new Set(v).size > 1;

// One command at a time, padded to the length the controller expects.
function dsLink(dev) {
  let line = Promise.resolve();
  const turn = job => { const r = line.then(job); line = r.catch(() => {}); return r; };
  const send = (id, bytes) => {
    let len = bytes.length;
    for (const c of dev.collections || []) for (const f of c.featureReports || []) if (f.reportId === id) len = f.items?.[0]?.reportCount || len;
    const out = new Uint8Array(len); out.set(bytes.slice(0, len));
    return calLimit(dev.sendFeatureReport(id, out), 3000);
  };
  const get = (id, ms = 3000) => calLimit(dev.receiveFeatureReport(id), ms);
  return { turn, send, get };
}
function dsCalibrator(dev) {
  let phase = "";                                                  // "center" | "range" while one is running
  const { turn, send, get } = dsLink(dev);
  const ask = (a, b, len) => turn(async () => {                    // factory query; null = not supported by this controller
    await send(0x80, [a, b]);
    for (let i = 0; i < 5; i++) {
      const v = await get(0x81);
      if (v.getUint8(1) === a && v.getUint8(2) === b && v.getUint8(3) === 2) return new Uint8Array(v.buffer, v.byteOffset + 4, len).slice();
      await calWait(10);
    }
    return null;
  });
  const step = (bytes, want, what) => turn(async () => {
    await send(0x82, bytes);
    const got = (await get(0x83)).getUint32(0, false);
    if (got !== want) throw new Error(`${what} was refused (${got.toString(16)})`);
  });
  const read = () => turn(async () => {
    for (let i = 0; i < 3; i++) {
      await send(0x80, [12, 2]); await calWait(100);
      const v = await get(0x81);
      if (v.getUint8(0) === 0x81 && v.getUint8(1) === 12 && [2, 4].includes(v.getUint8(2)) && v.getUint8(3) === 2) return CAL_KEYS.map((_, k) => v.getUint16(4 + k * 2, true));
    }
    return null;
  });
  const write = async nums => {
    if (!validCal(nums)) throw new Error("Those calibration numbers aren't valid");
    await turn(() => send(0x80, [12, 1, ...nums.flatMap(n => [n & 255, n >> 8])]));
    await calWait(100);
    if (!sameCal(await read(), nums, 2)) throw new Error("The controller didn't keep the numbers it was sent");
  };
  return {
    read, write,
    get phase() { return phase; },
    async info() {
      const v = await turn(() => get(0x20)), txt = (a, n) => new TextDecoder().decode(new Uint8Array(v.buffer, v.byteOffset + a, n)).replace(/\0/g, "").trim();
      if (v.getUint8(0) !== 0x20 || v.byteLength !== 64) throw new Error("This doesn't answer like a DualSense");
      const built = txt(1, 11), year = parseInt(built.slice(-4), 10), version = v.getUint16(44, true).toString(16).padStart(4, "0").toUpperCase();
      const hw = v.getUint8(25), target = hw >= 3 && hw <= 6 ? "0004" : hw === 7 || hw === 8 ? "000B" : [0x09, 0x11, 0x13].includes(hw) ? "000E" : "";   // which firmware line this board takes
      let clone = year > new Date().getFullYear(), now = null;
      if (!clone) { try { now = await read(); } catch (e) {} clone = !now; }                  // every genuine one answers this
      if (clone) return { clone, built, version, old: false, id: "", serial: "", now: null };  // don't ask a clone anything more, it can hang
      const sn = await ask(1, 19, 17).catch(() => null), mac = await ask(9, 2, 6).catch(() => null);
      const serial = sn ? new TextDecoder().decode(sn).replace(/[^\x21-\x7e]/g, "") : "", addr = mac ? [...mac].reverse().map(b => b.toString(16).padStart(2, "0")).join("") : "";
      return { clone, built, version, old: year === 2020 || year === 2021, serial, id: serial || addr, target, now };
    },
    async centerBegin() { await step([1, 1, 1], 0x83010101, "Center calibration"); phase = "center"; },
    centerSample: () => step([3, 1, 1], 0x83010101, "A center reading"),
    async centerEnd() { await step([2, 1, 1], 0x83010102, "Finishing the center calibration"); phase = ""; },
    async rangeBegin() { await step([1, 1, 2], 0x83010201, "Range calibration"); phase = "range"; },
    async rangeEnd() { await step([2, 1, 2], 0x83010202, "Finishing the range calibration"); phase = ""; },
    // Stop halfway and put these numbers back.
    async abort(nums) {
      const p = phase; phase = "";
      if (p) await step(p === "center" ? [2, 1, 1] : [2, 1, 2], p === "center" ? 0x83010102 : 0x83010202, "Stopping").catch(() => {});
      if (nums) await write(nums);
    },
    // The only thing here that lasts: unlock the controller's storage, which stores the working numbers, then lock it again.
    async save() {
      const want = await read();
      await turn(async () => { await send(0x80, [3, 2, 101, 50, 64, 12]); await get(0x81); await send(0x80, [3, 1]); await get(0x81); });
      if (!sameCal(await read(), want, 2)) throw new Error("The numbers read back differently after saving");
      return want;
    },
  };
}

// DualShock 4: it takes the same steps, but never tells its numbers. So there's nothing to back up or load, and the only way back is
// restarting it, which brings back whatever is saved in it.
function ds4Calibrator(dev) {
  let phase = "", dirty = false;                                   // dirty = its working memory was changed since it started
  const { turn, send, get } = dsLink(dev), REFUSED = "The controller stopped answering";
  const step = (bytes, a, b, what) => turn(async () => {
    await send(0x90, bytes); await calWait(200);
    const x = (await get(0x91)).getUint32(0, false), y = (await get(0x92)).getUint32(0, false);
    if (x !== a || y !== b) throw new Error(`${what} was refused (${x.toString(16)}, ${y.toString(16)})`);
  });
  const lock = () => send(0xa0, [10, 1, 0]), locked = async () => { await send(0x08, [0xff, 0, 12]); return (await get(0x11)).getUint8(1) === 1; };
  const endPhase = () => { const c = phase === "center"; phase = ""; return step([2, 1, c ? 1 : 2], c ? 0x91010102 : 0x91010202, c ? 0x92010101 : 0x92010201, "Finishing the calibration"); };
  return {
    get dirty() { return dirty; },
    async info() {
      const v = await turn(() => get(0xa3)), txt = (a, b) => new TextDecoder().decode(new Uint8Array(v.buffer, v.byteOffset + a, b - a)).replace(/\0/g, "").trim();
      if (v.byteLength !== 49 || v.getUint8(0) !== 0xa3) return { clone: true };
      try { await turn(() => get(0x81, 1000)); } catch (e) { return { clone: true }; }        // every genuine one answers this
      const mac = await turn(() => get(0x12)).catch(() => null), id = mac ? Array.from({ length: 6 }, (_, i) => mac.getUint8(6 - i).toString(16).padStart(2, "0").toUpperCase()).join(":") : "";
      return { clone: false, built: `${txt(1, 16)} ${txt(16, 32)}`, version: v.getUint32(0x25, true).toString(16).padStart(4, "0"), old: false, serial: id, id, target: "", now: null };
    },
    async centerBegin() {
      await turn(async () => { await lock(); if (!await locked()) throw new Error("The controller wouldn't switch to trial mode"); });     // unlocked, it would save by itself
      await step([1, 1, 1], 0x91010101, 0x920101ff, "Center calibration"); phase = "center"; dirty = true;
    },
    centerSample: () => step([3, 1, 1], 0x91010101, 0x920101ff, "A center reading"),
    centerEnd: endPhase,
    async rangeBegin() { await step([1, 1, 2], 0x91010201, 0x920102ff, "Range calibration"); phase = "range"; },
    rangeEnd: endPhase,
    async abort() { if (phase) await endPhase().catch(() => {}); if (dirty) await this.restart(); },
    async restart() { dirty = false; await turn(() => send(0xa0, [4, 1, 0])).catch(e => { if (e.message === REFUSED) throw e; }); },     // it drops off the cable, so an error here is normal
    // The only thing here that lasts.
    async save() { await turn(async () => { await send(0xa0, [10, 2, 0x3e, 0x71, 0x7f, 0x89]); await lock(); if (!await locked()) throw new Error("The controller didn't confirm it"); }); dirty = false; return null; },
  };
}

export { CAL_KEYS, dsCalibrator, ds4Calibrator, sameCal, validCal, calWait };
