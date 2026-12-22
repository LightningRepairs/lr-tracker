/* 🎮 Controller Tester — Lightning Repairs Toolkit LR App.
   Live test for any controller the browser recognizes (Gamepad API). No database, no libraries. Tickets and RepairShopr go through
   functions the toolkit hands in (ctx.tickets, ctx.findTicket, ctx.sendResults; see README.md). By itself it only goes online for Sony's list of latest controller firmware, when the Firmware screen is opened. Xbox calibration talks to a helper on this PC.
   PlayStation touchpads aren't part of the Gamepad API, so those are read over WebHID (Chrome / Edge). The same
   connection runs their rumble motors and the DualSense stick calibration, which is only stored in the controller when someone
   picks Save permanently.
   Contract: mount(root, ctx) / unmount(). Both are safe to call repeatedly, in any order.
   Only ever touches its own DOM inside `root`; loads its own stylesheet from the same folder. */

import { lookup } from "./gp-maps.js";
import { makePdf } from "./gp-report.js";
import { CAL_KEYS, dsCalibrator, ds4Calibrator, sameCal, validCal, calWait } from "./ds-calibrate.js";
import { openXbox } from "./gp-xbox.js";
import { helperList, helperTake, HELPER_BAT, HELPER_NAME } from "./gp-helper.js";

const BINS = 72;                 // circularity: one slot per 5 degrees
const REST_MS = 600;             // a stick has to sit still this long to count as "at rest"
const REST_WOBBLE = 0.03;        // how much it may move in that time
const SLIGHT = 0.07, DRIFT = 0.10; // resting further out than this = slight drift / fail. Games commonly ignore the first 10% or so
const FAR_MS = 3000;             // parked further out than that for this long = it's drifting, not being held
const SETTLE_MS = 700;           // zero test: ignore this long after a stick click
const REST_MAX = 0.5;            // further out than this = someone is holding it
const ZERO_MS = 3000;            // zero test: this long untouched and it's done
const FLASH_MS = 1800;           // finished stick tests light up the stick this long
const PULSE_MS = 1000;           // the "try it" rumble buttons
const FULL_PULL = 0.95;          // a trigger has to get this far to pass: games commonly call 90-92.5% full throttle

const REACH_OK = 0.95, REACH_BAD = 0.90, ROUND_OK = 0.15; // circularity: weakest direction under these = potential issue / fail; average error over 15% = potential issue
const NEAR_PULL = 0.98;          // passes, but stops short of this = worth a note in the report

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pct = v => (v * 100).toFixed(1) + "%";
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

let app = null;                  // everything about the current mount; null = not mounted

/* ---------- which controller is it ---------- */
function vidPid(id) {
  let m = /Vendor:\s*([0-9a-f]{4})\s+Product:\s*([0-9a-f]{4})/i.exec(id);        // Chrome / Edge
  if (!m) m = /^([0-9a-f]{1,4})-([0-9a-f]{1,4})-/i.exec(id);                      // Firefox
  return m ? { vid: m[1].toLowerCase().padStart(4, "0"), pid: m[2].toLowerCase().padStart(4, "0") } : null;
}
function niceName(id) {
  const n = id.replace(/^[0-9a-f]{1,4}-[0-9a-f]{1,4}-/i, "").replace(/\s*\((?:[^()]*(?:STANDARD GAMEPAD|Vendor:|XInput)[^()]*)\)\s*/i, " ").trim();
  return /^xbox 360 controller$/i.test(n) ? "Xbox Controller" : n || "Controller";   // Windows calls every XInput pad (One, Series…) "Xbox 360"
}

/* ---------- layouts: where things sit on the real controller ----------
   Buttons go by the browser's "standard" order: 0-3 face (bottom, right, left, top), 4/5 bumpers, 6/7 triggers, 8/9 the two middle
   buttons, 10/11 stick clicks, 12-15 d-pad (up, down, left, right), 16 home, 17 whatever the maker added.
   Drawing board is 1000 wide and h tall (680 unless the layout says otherwise). at[button] = [center x, center y, width, height, shape]; sticks = [[x, y] left, [x, y] right].
   Shapes: o round, p pill, s/S slim upright button with its label to the left/right, u/d/l/r d-pad arms that meet in the middle,
   U/D/L/R separate pointed d-pad arms (PlayStation), T trigger, B bumper,
   none = plain rounded box. body = left half of the outline, top middle to bottom middle; the right half is its mirror image. */
const four = (x, y, gap, size, ids, sh) => ({ [ids[0]]: [x, y - gap, size, size, sh[0]], [ids[1]]: [x, y + gap, size, size, sh[1]], [ids[2]]: [x - gap, y, size, size, sh[2]], [ids[3]]: [x + gap, y, size, size, sh[3]] });
const PAD = [12, 13, 14, 15], FACE = [3, 0, 2, 1];
// D-pad arms: thick x long, starting `gap` from the middle. The boxes overlap at the middle; the drawn shapes don't.
const arms = (x, y, thick, long, gap, sh) => { const m = gap + long / 2; return { 12: [x, y - m, thick, long, sh[0]], 13: [x, y + m, thick, long, sh[1]], 14: [x - m, y, long, thick, sh[2]], 15: [x + m, y, long, thick, sh[3]] }; };
const crossPad = (x, y, thick = 58, long = 88) => arms(x, y, thick, long, 0, "udlr"), splitPad = (x, y) => arms(x, y, 60, 76, 8, "UDLR"), boxPad = (x, y) => four(x, y, 60, 58, PAD, ["", "", "", ""]);
const roundFace = (x, y, gap = 60) => four(x, y, gap, 62, FACE, "oooo"), boxFace = (x, y) => four(x, y, 60, 58, FACE, ["", "", "", ""]);
const top = (t, b, x = 205) => ({ 6: [x, 29, 180, 54, t], 7: [1000 - x, 29, 180, 54, t], 4: [x, 86, 210, 42, b], 5: [1000 - x, 86, 210, 42, b] });
const clicks = (l, r, sh = "p") => ({ 10: [l[0], l[1] + 115, 84, 32, sh], 11: [r[0], r[1] + 115, 84, 32, sh] });
const LOW = [[345, 440], [655, 440]], SPLIT = [[228, 255], [640, 428]];         // both sticks at the bottom / left stick up top
const ARROWS = ["▲", "▼", "◀", "▶"];
const nm = (face4, rest, home, extra) => [...face4, ...rest, ...ARROWS, home, extra];
const ABXY = ["A", "B", "X", "Y"], BAYX = ["B", "A", "Y", "X"], SHAPES = ["✕", "○", "□", "△"];
const psNames = (a, b) => nm(SHAPES, ["L1", "R1", "L2", "R2", a, b, "L3", "R3"], "PS", "Touchpad click");
const xbNames = (a, b, home) => nm(ABXY, ["LB", "RB", "LT", "RT", a, b, "LS", "RS"], home, "Share");

const XB_BODY = [[500, 112], [424, 112, 347, 112, 295, 119], [242, 126, 203, 143, 182, 169], [151, 224, 122, 311, 98, 397], [74, 484, 53, 541, 53, 594], [53, 656, 83, 709, 144, 715], [176, 688, 213, 635, 261, 580], [290, 546, 309, 534, 347, 534], [395, 532, 443, 532, 500, 532]];
const PS5_BODY = [[500, 114], [431, 114, 344, 116, 300, 131], [269, 136, 206, 133, 156, 148], [119, 161, 106, 206, 91, 256], [66, 343, 44, 443, 44, 543], [44, 631, 64, 703, 119, 703], [139, 703, 154, 713, 171, 711], [189, 693, 209, 606, 241, 543], [261, 503, 281, 496, 312, 496], [369, 498, 419, 502, 500, 502]];
const PS5_SEAM = [[306, 133], [314, 181, 324, 243, 336, 293], [344, 331, 314, 338, 294, 368], [256, 431, 238, 493, 206, 562], [181, 618, 156, 668, 141, 702]];
const PS4_BODY = [[500, 120], [445, 120, 392, 120, 345, 121], [321, 123, 307, 125, 295, 123], [284, 121, 285, 116, 271, 114], [235, 109, 188, 111, 146, 119], [135, 138, 126, 157, 114, 176], [97, 210, 83, 276, 74, 314], [54, 386, 34, 457, 34, 533], [34, 605, 69, 674, 131, 674], [193, 674, 221, 605, 245, 548], [259, 514, 269, 486, 274, 474], [277, 469, 284, 468, 290, 471], [321, 500, 378, 500, 409, 476], [416, 467, 421, 463, 431, 463], [454, 463, 478, 463, 500, 463]];
const PS3_BODY = [[500, 150], [445, 150, 365, 150, 310, 152], [302, 122, 266, 114, 221, 116], [167, 114, 132, 126, 120, 152], [96, 191, 80, 280, 64, 360], [49, 429, 35, 488, 35, 548], [35, 601, 64, 631, 104, 631], [152, 631, 175, 597, 207, 538], [237, 478, 254, 447, 272, 443], [298, 527, 445, 527, 470, 443], [476, 429, 488, 427, 500, 427]];
const SW_BODY = [[500, 112], [439, 112, 402, 113, 364, 114], [299, 119, 219, 135, 146, 167], [128, 184, 119, 199, 116, 211], [107, 239, 102, 269, 96, 297], [79, 379, 55, 501, 47, 593], [41, 672, 73, 727, 133, 727], [189, 727, 226, 672, 241, 623], [253, 580, 259, 553, 280, 542], [348, 540, 421, 540, 500, 540]];
const SW_SEAM = [[96, 297], [152, 373, 219, 471, 279, 543]];
const PLAIN_BODY = [[500, 120], [400, 120, 300, 120, 215, 120], [120, 120, 78, 175, 62, 265], [45, 360, 30, 440, 15, 520], [0, 615, 40, 668, 95, 668], [135, 668, 155, 640, 185, 612], [290, 612, 400, 612, 500, 612]];

const XB_AT = { ...top("T", "B"), ...crossPad(368, 428), ...roundFace(785, 255), ...clicks(...SPLIT) };
const LAYOUTS = {
  xbox: { name: "Xbox", h: 720, names: xbNames("View", "Menu", "Xbox"), sticks: [[270, 263], [619, 399]], body: XB_BODY, pods: [[382, 412, 89]],
    at: { ...top("T", "B", 268), ...crossPad(382, 412, 54, 80), ...roundFace(731, 266, 63), 10: [222, 378, 80, 32, "p"], 11: [619, 509, 80, 32, "p"],
      16: [500, 173, 66, 66, "o"], 8: [435, 264, 52, 52, "o"], 9: [565, 264, 52, 52, "o"], 17: [500, 318, 72, 34, "p"] } },
  ps5: { name: "PS5 DualSense", h: 722, names: psNames("Create", "Options"), sticks: [[352, 406], [648, 406]], touch: [500, 220, 356, 180], body: PS5_BODY, seam: PS5_SEAM,
    at: { ...top("T", "B", 216), ...splitPad(212, 283), ...roundFace(788, 283, 66), 10: [352, 532, 84, 32, "p"], 11: [648, 532, 84, 32, "p"],
      8: [289, 172, 24, 58, "s"], 9: [711, 172, 24, 58, "S"], 17: [500, 336, 136, 32, "p"], 16: [500, 406, 58, 58, "o"], 18: [500, 462, 70, 28, "p"] } },
  ps4: { name: "PS4 DualShock 4", h: 682, names: psNames("Share", "Options"), sticks: [[349, 394], [651, 394]], touch: [500, 209, 310, 177], body: PS4_BODY, pods: [[208, 265, 108], [792, 265, 108]], wells: 98,
    at: { ...top("T", "B", 214), ...splitPad(208, 265), ...roundFace(792, 265, 68), 10: [349, 520, 84, 32, "p"], 11: [651, 520, 84, 32, "p"],
      8: [311, 162, 24, 56, "s"], 9: [689, 162, 24, 56, "S"], 17: [500, 322, 136, 32, "p"], 16: [500, 398, 60, 60, "o"] } },
  ps3: { name: "PS3 DualShock 3", h: 650, names: psNames("Select", "Start"), sticks: [[371, 407], [629, 407]], body: PS3_BODY, pods: [[221, 264, 108, 46], [779, 264, 108, 46]], wells: 98,
    at: { ...top("T", "B", 221), ...splitPad(221, 264), ...roundFace(779, 264, 70), 10: [371, 532, 84, 32, "p"], 11: [629, 532, 84, 32, "p"],
      8: [412, 226, 74, 34, "p"], 9: [588, 226, 74, 34, "p"], 16: [500, 292, 60, 60, "o"] } },
  switch: { name: "Switch Pro", h: 736, names: nm(BAYX, ["L", "R", "ZL", "ZR", "−", "+", "LS", "RS"], "Home", "Capture"), sticks: [[250, 285], [621, 408]], body: SW_BODY, seam: SW_SEAM,
    at: { ...top("T", "B", 256), ...crossPad(360, 412, 54, 80), ...roundFace(742, 285, 66), 10: [196, 404, 80, 32, "p"], 11: [621, 521, 80, 32, "p"],
      8: [388, 213, 48, 48, "o"], 9: [612, 213, 48, 48, "o"], 17: [436, 285, 64, 52, "q"], 16: [565, 285, 58, 58, "o"] } },
  generic: { name: "Generic", names: nm(ABXY, ["L1", "R1", "L2", "R2", "Select", "Start", "L3", "R3"], "Home", "Extra"), sticks: LOW, body: PLAIN_BODY,
    at: { ...top("", "", 195), ...boxPad(195, 270), ...boxFace(805, 270), ...clicks(...LOW, ""), 8: [430, 235, 84, 40, ""], 9: [570, 235, 84, 40, ""], 16: [500, 330, 84, 46, ""] } },
};
function bodyPath(half) {
  const mir = x => 1000 - x, segs = half.slice(1);
  let d = `M${half[0]}` + segs.map(c => `C${c}`).join("");
  for (let i = segs.length - 1; i >= 0; i--) {                     // walk the same curves backwards on the other side
    const c = segs[i], from = i ? segs[i - 1].slice(4) : half[0];
    d += `C${[mir(c[2]), c[3], mir(c[0]), c[1], mir(from[0]), from[1]]}`;
  }
  return d + "Z";
}

/* Not a handheld pad (wheel, dance mat, flight stick...)? Then a drawing would only mislead: show everything by number instead.
   "Joystick" isn't a clue: plenty of cheap handheld pads call themselves that. */
const ODD_NAME = /\b(wheel|racing|driving|pedals?|shifter|handbrake|dance|stepmania|ddr|mat|flight|hotas|throttle|rudder|yoke|arcade|fight ?stick|guitar|drums?|turntable|buzz|button ?box|fanatec|moza|simucube|simagic|warthog|extreme 3d|g2[579]|g92[03]|t\.?16000m?|t(80|128|150|248|300(rs)?|500(rs)?|818)|tmx|x5[256])\b/i;
const ODD_MAKER = ["0eb7", "346e", "068e", "231d", "3344"];          // Fanatec, MOZA, CH Products, VKB, Virpil: none of them make handheld pads
const ODD_ID = { "046d": "c294 c295 c298 c299 c29a c29b c24f c262 c266 c267 c268 c26d c26e c272 ca03 ca04 c215", "044f": "b65d b65e b66e b66d b668 b677 b67f b689 b692 b696 b10a b108 b687 0402 0404", "16d0": "0d5a 0d60 0d61", "06a3": "0255 075c 0762" };
function isOdd(g, found) {
  const v = vidPid(g.id);
  if (ODD_NAME.test(g.id) || (v && (ODD_MAKER.includes(v.vid) || (ODD_ID[v.vid] || "").split(" ").includes(v.pid)))) return true;
  if (g.mapping === "standard" || found) return false;
  return g.buttons.length > 20 || g.buttons.length < 6 || g.axes.length < 2;                  // no handheld pad looks like this
}
function autoLayout(g, code) {
  const v = vidPid(g.id), shape = code ? code[19] : "";
  if (v?.vid === "054c") return { "05c4": "ps4", "09cc": "ps4", "0ce6": "ps5", "0df2": "ps5", "0268": "ps3" }[v.pid] || "generic";
  if (v?.vid === "057e") return v.pid === "2009" ? "switch" : "generic";

  if (v?.vid === "045e" || shape === "x" || /xbox|xinput/i.test(g.id)) return "xbox";
  if (shape === "s" || /switch|pro controller/i.test(g.id)) return "switch";
  return "generic";
}
const layoutKey = rec => rec.pick || rec.auto;
// What counts toward "tested": every button, plus two touchpad checks once the touchpad is connected.
const isTrig = q => q.role === 6 || q.role === 7;
const passed = q => (isTrig(q) ? q.max >= FULL_PULL : q.count > 0);
const whole = v => Math.floor(v * 100 + 1e-6) + "%";                 // rounds down, so 94.9 never reads as 95
const touchDone = t => t.cells.every(Boolean);
function checks(rec) {
  const L = LAYOUTS[layoutKey(rec)] || LAYOUTS.generic, dirs = { 12: "D-pad up", 13: "D-pad down", 14: "D-pad left", 15: "D-pad right" };
  const list = rec.inputs.filter(q => !q.mic || rec.touch?.dev).map((q, k) => {
    const n = inputName(rec, q, L);
    const part = isTrig(q) && q.max > 0.05 ? ` (best ${whole(q.max)})` : "";
    return { done: passed(q), longest: isTrig(q) ? n + " (best 88%)" : "", name: dirs[q.role] && !/^B\d/.test(n) ? dirs[q.role] : (q.role === 10 || q.role === 11) && !/^B\d/.test(n) ? n + " click" : (SPOKEN[n] || n) + part };
  });
  rec.sticks.forEach((s, k) => { if (s) list.push({ done: !!s.zero, name: (k ? "Right" : "Left") + " stick zero" }, { done: !!s.round, name: (k ? "Right" : "Left") + " stick circularity" }); });
  if (rec.touch?.dev) list.push({ done: touchDone(rec.touch), name: "Touchpad swipe" }, { done: rec.touch.two, name: "Two fingers" });
  return list;
}
const NEAR = 6;                                                    // this few left = yellow

/* ---------- which numbered button is which ----------
   When the browser knows the controller it hands over the standard order. When it doesn't, gp-maps.js has the wiring for ~870 of
   them by USB ID. Anything else gets the most common wiring and is marked as a guess. */
const GUESS = "1203456789abHHHHc11g", FLAT = "------------HHHH-00g";             // FLAT = no roles at all, just numbers (and a hat if there is one)
const HAT = 9;                                                     // Chrome / Edge put the hat switch (d-pad) on axis 9
const DIR = { 12: [0, -1], 13: [0, 1], 14: [-1, 0], 15: [1, 0] };
function hatDir(v) {                                               // -1 = up, then clockwise in eight steps; out of range = let go
  const k = Math.round((v + 1) * 3.5);
  return k >= 0 && k <= 7 && Math.abs(v - (k / 3.5 - 1)) < 0.05 ? [[0, 1, 1, 1, 0, -1, -1, -1][k], [-1, -1, 0, 1, 1, 1, 0, -1][k]] : [0, 0];
}
const onOff = p => ({ pressed: p, value: p ? 1 : 0 });
function buildInputs(g, code) {
  const out = [], used = new Set(), n = g.buttons.length;
  const add = (role, src, read) => out.push({ role, src, read, down: false, count: 0, max: 0 });
  if (!code) { for (let i = 0; i < n; i++) add(i, i, p => p.buttons[i]); return out; }
  for (let role = 0; role <= 16; role++) {
    const c = code[role], d = DIR[role];
    if (c === "-") continue;
    if (c === "H") { if (g.axes.length > HAT) add(role, null, p => { const h = hatDir(p.axes[HAT]); return onOff(d[0] ? h[0] === d[0] : h[1] === d[1]); }); }
    else if (c === "X") add(role, null, p => onOff((d[0] ? p.axes[0] * d[0] : p.axes[1] * d[1]) > 0.5));
    else if (c >= "C" && c <= "F") {                               // trigger on an axis that rests at -1 (and reads 0 until first touched)
      const a = c.charCodeAt(0) - 65; let live = false;
      if (a < g.axes.length) add(role, null, p => { const v = p.axes[a]; live = live || v !== 0; const x = live ? clamp((v + 1) / 2, 0, 1) : 0; return { pressed: x > 0.12, value: x }; });
    } else { const i = parseInt(c, 36); if (i < n) { used.add(i); add(role, i, p => p.buttons[i]); } }
  }
  for (let i = 0; i < n; i++) if (!used.has(i)) add(100 + i, i, p => p.buttons[i]);     // leftovers: paddles, turbo, wheel buttons...
  return code === FLAT ? out.sort((a, b) => (b.role >= 100) - (a.role >= 100)) : out;
}
function inputName(rec, q, L) {
  if (q.mic) return "Mic";
  if (q.role >= 100 || (q.role > 17)) return "B" + q.src;
  if (rec.swap && L === LAYOUTS.generic && q.role < 4) return BAYX[q.role];                    // 8BitDo letters sit where Nintendo's do
  if (rec.guess && q.src != null) return "B" + q.src;
  if (q.role === 17 && L === LAYOUTS.generic) return "B17";
  return L.names[q.role];
}

/* ---------- reading pads ---------- */
function pads() {
  let list = []; try { list = [...navigator.getGamepads()].filter(g => g && g.connected); } catch (e) {}
  return app ? list.concat(app.usb.map(x => x.pad)) : list;
}
const sig = g => [g.index, g.id, g.mapping, g.buttons.length, g.axes.length].join("|");

function newStick(x, y) {
  return { x, y, samples: [], rest: null, bins: new Array(BINS).fill(0), last: null, far: 0, zs: [], zt: 0, zero: null, roll: 0, round: null };
}
// Right stick on controllers the browser doesn't know: which two axes varies by maker. Prefer a pair that is alive and rests near the middle.
const PAIRS = [[2, 5], [3, 4], [2, 3]];
const pairsFor = g => (g.axes.length > 4 ? PAIRS.filter(p => p[1] < g.axes.length) : [[2, 3]]);
function findRight(rec, g) {
  if (rec.pairSet || !rec.sticks[1] || !g.axes.some(v => v !== 0)) return;
  const near = v => v !== 0 && Math.abs(v) < 0.3;
  const p = pairsFor(g).find(p => near(g.axes[p[0]]) && near(g.axes[p[1]]));
  if (p) { rec.pairSet = true; if (rec.sticks[1].x !== p[0] || rec.sticks[1].y !== p[1]) rec.sticks[1] = newStick(...p); }
}
// Decide what the buttons and axes are. Runs again if an odd device is switched between the list and a drawing.
function wire(rec, g) {
  rec.flat = rec.odd && (rec.pick === "" || rec.pick === "list");
  const std = rec.std && !rec.flat, code = rec.flat ? FLAT : rec.std ? null : rec.found || GUESS;
  rec.sticks = [null, null];
  if (g.axes.length >= 2 && (std || code[17] === "1")) rec.sticks[0] = newStick(0, 1);
  if (g.axes.length >= 4 && (std || code[18] === "1")) rec.sticks[1] = newStick(...(std ? [2, 3] : pairsFor(g)[0]));
  rec.pairSet = std; rec.stick = "default";
  rec.inputs = buildInputs(g, code);
  if (rec.touch?.hasMic) rec.inputs.push({ role: 18, src: null, mic: true, read: () => { const t = rec.touch, hit = t.mic || t.tap; t.tap = false; return onOff(hit); }, down: false, count: 0, max: 0 });
  return rec;
}
function newRecord(g) {
  const std = g.mapping === "standard", v = vidPid(g.id);
  const found = std ? null : v && lookup(v.vid, v.pid), odd = isOdd(g, found);
  return wire({ sig: sig(g), usb: app.usb.find(x => x.pad === g) || null, x: null, std, found, odd, guess: !std && !found, touch: newTouch(g.id),
           auto: odd ? "list" : autoLayout(g, found), pick: "", strict: true, swap: v?.vid === "2dc8", quiet: 0, mode: "off", combo: false, holdAt: 0, zeroAt: 0, zFrom: 0, mute: false, asked: false, doneAt: 0, cal: null, anyClick: false, clickAt: 0, pulse: null, motor: { key: "", at: 0, busy: false } }, g);
}
// Results live per slot. A different (or re-plugged) controller in the same slot starts clean.
function record(g) {
  const r = app.recs.get(g.index);
  if (r && r.sig === sig(g)) return r;
  const n = newRecord(g);
  closeTouch(r?.touch);
  takeCarried(n);
  app.recs.set(g.index, n);
  if (n.touch?.st === "off") autoTouch(n.touch);
  return n;
}

function sampleStick(s, g, now, rec) {
  const x = g.axes[s.x] ?? 0, y = g.axes[s.y] ?? 0;
  // at rest?
  s.samples.push([now, x, y]);
  while (s.samples.length > 2 && now - s.samples[1][0] >= REST_MS) s.samples.shift();
  if (now - s.samples[0][0] >= REST_MS) {
    let x0 = 9, x1 = -9, y0 = 9, y1 = -9, sx = 0, sy = 0;
    for (const [, a, b] of s.samples) { x0 = Math.min(x0, a); x1 = Math.max(x1, a); y0 = Math.min(y0, b); y1 = Math.max(y1, b); sx += a; sy += b; }
    const move = Math.max(x1 - x0, y1 - y0), off = Math.hypot(sx / s.samples.length, sy / s.samples.length);
    if (off <= REST_MAX) { s.far = 0; if (move <= REST_WOBBLE) s.rest = off; }
    else {                                                         // way out: held by a thumb, or badly drifting?
      if (move > REST_WOBBLE * 4 || !s.far) s.far = now;
      s.rest = now - s.far >= FAR_MS ? off : null;
    }
  }
  // zero test: hands are off, so take whatever the stick says, however far out or jumpy
  if (rec.stick === "zero" && now >= rec.quiet && now - s.zt >= 50) { s.zt = now; s.zs.push([now, x, y]); if (s.zs.length > 1200) s.zs.shift(); }
  // circularity: furthest reach in each direction
  const r = Math.hypot(x, y);
  if (rec.stick !== "circ" || r < 0.3) { s.last = null; return; }
  const bin = Math.floor(((Math.atan2(y, x) / (2 * Math.PI)) + 1) % 1 * BINS) % BINS;
  s.bins[bin] = Math.max(s.bins[bin], r);
  if (s.last) {                                  // quick spin: fill the few slots skipped between two readings
    let d = bin - s.last.bin; if (d > BINS / 2) d -= BINS; if (d < -BINS / 2) d += BINS;
    const n = Math.abs(d);
    if (n > 1 && n <= 6) for (let k = 1; k < n; k++) {
      const b = (s.last.bin + Math.sign(d) * k + BINS) % BINS;
      s.bins[b] = Math.max(s.bins[b], s.last.r + (r - s.last.r) * k / n);
    }
  }
  const a = Math.atan2(y, x);
  if (s.last) { let d = a - s.last.a; if (d > Math.PI) d -= 2 * Math.PI; if (d < -Math.PI) d += 2 * Math.PI; s.roll += Math.abs(d) / (2 * Math.PI); }
  s.last = { bin, r, a };
  // two full turns that touched every direction, or five that couldn't (a dead direction). More rolling can only improve it.
  // The flash shows the verdict. Rolling on can still improve it, so when the verdict changes, flash again in the new color
  // (otherwise a first red/yellow flash could be followed by a Good result).
  if (s.roll >= 2 && (s.bins.every(Boolean) || s.roll >= 5)) {
    const was = s.round?.level;
    s.round = roundOf(s.bins);
    if (!s.rolled || s.round.level !== was) { s.rolled = true; s.flash = { at: now, level: s.round.level }; }
  }
}
// Zero test result. Middle value of all readings, minus the last half second (a thumb coming in to click the sticks).
function zeroOf(s, end) {
  const z = end ? s.zs.filter(q => q[0] <= end - 500) : s.zs;
  if (z.length < 5) return null;
  const axis = i => { const v = z.map(q => q[i]).sort((a, b) => a - b), at = f => v[Math.floor((v.length - 1) * f)]; return { v: at(0.5), wander: at(0.95) - at(0.05) }; };
  const x = axis(1), y = axis(2), bad = [];
  let level = 0;                                                   // 0 pass, 1 slight, 2 fail
  for (const [name, a, neg, pos] of [["X", x, "left", "right"], ["Y", y, "up", "down"]]) {
    const off = Math.abs(a.v), l = off > DRIFT ? 2 : off >= SLIGHT ? 1 : 0, w = a.wander > DRIFT ? 2 : a.wander >= SLIGHT ? 1 : 0;
    if (l) bad.push(`${name} drifting ${Math.round(off * 100)}% ${a.v < 0 ? neg : pos}`);
    if (w) bad.push(`${name} wandering by ${Math.round(a.wander * 100)}%`);
    level = Math.max(level, l, w);
  }
  return { x: x.v, y: y.v, level, bad };
}
const STICK_MODES = ["default", "circ", "zero"];
function setStick(rec, mode) {
  const now = performance.now();
  if (mode === rec.stick) return;
  const sticks = rec.sticks.filter(Boolean);
  if (rec.stick === "zero") {
    const got = sticks.map(s => zeroOf(s, Math.min(now, rec.clickAt || now)));
    if (got.every(Boolean)) sticks.forEach((s, i) => { s.zero = got[i]; s.flash = { at: now, level: got[i].level }; });   // clicked past too quickly = keep the last result
  }
  rec.stick = mode;
  for (const s of sticks) {
    if (mode === "circ") { s.bins.fill(0); s.last = null; s.roll = 0; s.rolled = false; }
    if (mode === "zero") { s.zs = []; rec.quiet = now + SETTLE_MS; rec.zeroAt = now; rec.zFrom = 0; }
  }
}
// Counts the hands-off time. Any button or a stick being moved starts it over; a stick too jumpy to ever sit still gets judged anyway.
function zeroTick(rec, now) {
  if (rec.stick !== "zero") return;
  const sticks = rec.sticks.filter(Boolean);
  if (now < rec.quiet || rec.inputs.some(q => q.down)) { rec.zFrom = 0; return; }
  const moving = sticks.some(s => [1, 2].some(i => { let a = 9, b = -9; for (const q of s.zs) { a = Math.min(a, q[i]); b = Math.max(b, q[i]); } return b - a > 0.35; }));
  if (!rec.zFrom || (moving && now - rec.zeroAt < 12000)) { rec.zFrom = now; for (const s of sticks) s.zs = []; return; }
  if (now - rec.zFrom >= ZERO_MS + 500) setStick(rec, "default");                               // the last half second never counts, see zeroOf
}
const zeroPart = (rec, now) => (rec.stick === "zero" && rec.zFrom ? clamp((now - rec.zFrom) / (ZERO_MS + 500), 0, 1) : 0);
// Full circle = that stick's circularity is done. It stops just short while a direction is still missing.
const circPart = s => (s.rolled ? 1 : Math.min(0.95, s.roll / 2));
function stickCombo(rec, now) {                                    // d-pad up + bottom face button: tap = next stick test, hold = menu (both thumbs are off the sticks)
  const at = role => rec.inputs.find(q => q.role === role)?.down, up = at(12), a = at(0), both = !!(up && a), any = !!(up || a);
  if (any && !rec.anyClick) rec.clickAt = now;                     // when the first of the two went down
  rec.anyClick = any;
  if (any || at(10) || at(11)) rec.quiet = now + SETTLE_MS;        // the controller is being handled: don't read a zero yet
  if (both) { rec.holdAt = rec.holdAt || now; if (now - rec.holdAt >= HOLD_MS) { rec.holdAt = 0; openMenu(rec); } }
  else if (rec.holdAt) {
    if (now - rec.holdAt < TAP_MS && rec.sticks.some(Boolean)) setStick(rec, STICK_MODES[(STICK_MODES.indexOf(rec.stick) + 1) % 3]);
    rec.holdAt = 0;
  }
  if (!any) rec.clickAt = 0;
}
// Circularity verdict. A direction counts as short only if a stretch of 15 degrees is, so one skipped reading can't fail a good stick.
const WAYS = ["right", "lower right", "bottom", "lower left", "left", "upper left", "top", "upper right"];
function roundOf(bins) {
  const n = bins.length, wide = bins.map((v, i) => Math.max(bins[(i + n - 1) % n], v, bins[(i + 1) % n]));
  const low = Math.min(...wide), all = wide.filter(v => v < REACH_OK).length / n >= 0.75, err = Math.sqrt(bins.reduce((a, v) => a + (v - 1) ** 2, 0) / n);
  const short = wide.map((v, i) => (v <= low + 0.01 ? i : -1)).filter(i => i >= 0), at = short.reduce((a, i) => [a[0] + Math.cos((i + .5) / n * 2 * Math.PI), a[1] + Math.sin((i + .5) / n * 2 * Math.PI)], [0, 0]);
  const way = WAYS[Math.round((Math.atan2(at[1], at[0]) / Math.PI * 4 + 8)) % 8], level = low < REACH_BAD ? 2 : low < REACH_OK || err > ROUND_OK ? 1 : 0;
  const say = low >= REACH_OK ? (err > ROUND_OK ? `Uneven edge, ${pct(err)} average error` : `Reaches the edge all around (${pct(err)} error)`)
    : all ? `Short all the way around (${whole(low)} at the weakest). Try Full calibration` : `Only reaches ${whole(low)} at the ${way}. Likely wear or dirt`;
  return { low, err, level, say };
}

/* ---------- PlayStation touchpad (WebHID, read-only) ---------- */
const TP_COLS = 8, TP_ROWS = 4;            // big enough that four quick swipes cover the pad
// Where the two touch points start in each input report (report id not counted), and the pad's height in touch units (all are 1920 wide).
const TP_MODELS = {
  "05c4": { h: 942, at: { 0x01: 34, 0x11: 36 } }, "09cc": { h: 942, at: { 0x01: 34, 0x11: 36 } },   // DualShock 4: USB, Bluetooth
  "0ce6": { h: 1080, at: { 0x01: 32, 0x31: 33 } }, "0df2": { h: 1080, at: { 0x01: 32, 0x31: 33 } },  // DualSense, DualSense Edge
};
function touchModel(id) { const v = vidPid(id); return v && v.vid === "054c" ? TP_MODELS[v.pid] || null : null; }
// st: "off" (needs the Connect click) | "opening" | "on" | "bt" (Bluetooth's short reports carry no touch data) | "none" (no WebHID here)
function newTouch(id) {
  const m = touchModel(id);
  return m && { m, pid: parseInt(vidPid(id).pid, 16), st: navigator.hid ? "off" : "none", dev: null, err: "", ver: 0, two: false, usb: false, mic: false, tap: false, hasMic: m.h === 1080,
                cells: new Uint8Array(TP_COLS * TP_ROWS), pts: [null, null] };
}
function clearTouch(t) { t.cells.fill(0); t.two = false; t.ver++; }
function touchReport(t, ev) {
  const at = t.m.at[ev.reportId], d = ev.data;
  if (at === undefined || d.byteLength < at + 8) { if (ev.reportId === 0x01 && t.st !== "on") t.st = "bt"; return; }
  t.st = "on"; t.usb = ev.reportId === 0x01;
  if (t.hasMic) { t.mic = !!(d.getUint8(at - 23) & 0x04); t.tap = t.tap || t.mic; }            // tap: remembers a press shorter than one screen frame
  for (let i = 0; i < 2; i++) {
    const o = at + i * 4, b0 = d.getUint8(o);
    if (b0 & 0x80) { t.pts[i] = null; continue; }                                            // top bit set = no finger
    const x = clamp((d.getUint8(o + 1) | (d.getUint8(o + 2) & 0x0f) << 8) / 1920, 0, 0.9999);
    const y = clamp((d.getUint8(o + 2) >> 4 | d.getUint8(o + 3) << 4) / t.m.h, 0, 0.9999);
    const was = t.pts[i], same = was && was.id === (b0 & 0x7f);
    const steps = same ? Math.min(40, Math.ceil(Math.max(Math.abs(x - was.x) * TP_COLS, Math.abs(y - was.y) * TP_ROWS) * 2)) : 0;
    for (let k = 0; k <= steps; k++) {                                                        // mark every box the finger slid across
      const f = steps ? k / steps : 1, px = steps ? was.x + (x - was.x) * f : x, py = steps ? was.y + (y - was.y) * f : y;
      const c = Math.floor(py * TP_ROWS) * TP_COLS + Math.floor(px * TP_COLS);
      if (!t.cells[c]) { t.cells[c] = 1; t.ver++; }
    }
    t.pts[i] = { id: b0 & 0x7f, x, y };
  }
  if (t.pts[0] && t.pts[1]) t.two = true;
}
function closeTouch(t) {
  if (!t) return;
  t.dead = true; t.pts = [null, null];
  const d = t.dev; t.dev = null;
  if (d) {
    d.oninputreport = null;
    const shut = () => { try { d.close().catch(() => {}); } catch (e) {} };
    const last = () => { if (t.buzz) hidMotors(d, t.pid, 0, 0).then(shut, shut); else shut(); };   // never leave a motor running...
    if (t.calPrev) t.cal.abort(t.calPrev).then(last, last); else last();                      // ...or a calibration half done
  }
}
async function openTouch(t, dev) {
  t.st = "opening"; t.err = "";
  try {
    if (!dev.opened) await dev.open();
    if (t.dead) { dev.close().catch(() => {}); return; }                                      // unplugged or left the app meanwhile
    t.dev = dev; dev.oninputreport = ev => touchReport(t, ev);
  } catch (e) { t.st = "off"; t.err = "Couldn't open the touchpad: " + e.message; }
}
const touchDevs = t => list => list.filter(d => d.vendorId === 0x054c && d.productId === t.pid);
const inUse = d => [...app.recs.values()].some(r => r.touch?.dev === d);
// Already allowed on this computer? Then no click needed. Skipped when two of the same model are plugged in (can't tell which is which).
async function autoTouch(t) {
  try {
    const devs = touchDevs(t)(await navigator.hid.getDevices());
    if (!app || t.dead || t.st !== "off") return;
    const twins = [...app.recs.values()].filter(r => r.touch?.pid === t.pid).length;
    if (devs.length === 1 && twins === 1) await openTouch(t, devs[0]);
  } catch (e) {}
}
async function askTouch(t) {
  try {
    const devs = touchDevs(t)(await navigator.hid.requestDevice({ filters: [{ vendorId: 0x054c, productId: t.pid }] }));
    if (!app || t.dead || !devs.length) return;
    if (inUse(devs[0])) { t.err = "That one is already in use on another tab above. Pick the other controller."; return; }
    await openTouch(t, devs[0]);
  } catch (e) { t.err = e.message; }
}
function touchPlot(t) {
  const W = 320, H = 180, w = W / TP_COLS, h = H / TP_ROWS;
  const cells = Array.from(t.cells, (_, i) => `<rect class="gp-tp-cell" x="${i % TP_COLS * w}" y="${Math.floor(i / TP_COLS) * h}" width="${w}" height="${h}"/>`).join("");
  return `<svg class="gp-tp" viewBox="-1 -1 ${W + 2} ${H + 2}" role="img" aria-label="Touchpad">
      ${cells}<rect class="gp-tp-edge" width="${W}" height="${H}" rx="8"/>
      <circle class="gp-tp-dot" r="9" cx="-99"/><circle class="gp-tp-dot gp-second" r="9" cx="-99"/></svg><div class="gp-tp-over"></div>`;
}
const touchOver = t => t.st === "none" || t.st === "bt" || t.dev ? "" : `<button type="button" class="btn small" data-act="touch" ${t.st === "opening" ? "disabled" : ""}>Connect touchpad &amp; rumble</button>`;
function touchSide(t) {
  const err = t.err ? `<div class="bad-text">${esc(t.err)}</div>` : "";
  if (t.st === "none") return `<b>Touchpad</b><div class="meter-note">Open this in Chrome or Edge to test the touchpad.</div>`;
  if (t.st === "bt") return `<b>Touchpad</b><div class="meter-note">Connect the controller with a USB cable to test the touchpad.</div>`;
  if (!t.dev) return `<b>Touchpad</b><div class="meter-note">Click Connect touchpad &amp; rumble. The browser asks once per controller: pick it in the list, then press Connect.</div>${err}`;
  const n = t.cells.reduce((a, b) => a + b, 0), full = touchDone(t);
  return `<b>Touchpad</b>
    <div class="gp-line"><span>Covered</span><span>${Math.floor(n / t.cells.length * 100)}%${full ? ` <span class="gp-chip gp-ok">No dead spots</span>` : ""}</span></div>
    <div class="gp-line"><span>Two fingers</span><span>${t.two ? `<span class="gp-chip gp-ok">Works</span>` : `<span class="gp-dim">Not yet</span>`}</span></div>
    <div class="meter-note">Swipe over the whole pad. A box that stays empty is a dead spot.</div>`;
}
function paintTouch(u, t) {
  setHtml(u.side, touchSide(t)); setHtml(u.over, touchOver(t));
  if (u.ver !== t.ver || u.t !== t) { u.ver = t.ver; u.t = t; u.cells.forEach((e, i) => e.classList.toggle("gp-hit", !!t.cells[i])); }
  u.dots.forEach((e, i) => {
    const p = t.pts[i], x = p ? (p.x * 320).toFixed(1) : "-99", y = p ? (p.y * 180).toFixed(1) : "0";
    if (e._x !== x || e._y !== y) { e._x = x; e._y = y; e.setAttribute("cx", x); e.setAttribute("cy", y); }
  });
}

/* ---------- building the page ---------- */
let boardH = 680;                                                  // height of the drawing being built right now
const box = a => `left:${a[0] / 10}%;top:${(a[1] / boardH * 100).toFixed(2)}%;width:${a[2] / 10}%;height:${(a[3] / boardH * 100).toFixed(2)}%`;
// One arm drawn pointing down, then turned. Joined arms (udlr) end in a wedge that fills the middle; its sides carry no line, so four make a clean cross.
const ARM = {}, ARM_PATH = {};
for (const [sh, w, h, fill, line] of [
  ["udlr", 58, 88, "M0 58V9Q0 0 9 0H49Q58 0 58 9V58L29 88Z", "M0 58V9Q0 0 9 0H49Q58 0 58 9V58"],
  ["UDLR", 60, 76, "M0 40V11Q0 0 11 0H49Q60 0 60 11V40Q60 45 56 49L35 72Q30 77 25 72L4 49Q0 45 0 40Z", ""]])
  [["", w, h], [`rotate(180 ${w / 2} ${h / 2})`, w, h], [`translate(0 ${w}) rotate(-90)`, h, w], [`translate(${h} 0) rotate(90)`, h, w]].forEach(([t, bw, bh], i) => {
    ARM_PATH[sh[i]] = [fill, [[1, 0, 0, 1, 0, 0], [-1, 0, 0, -1, w, h], [0, -1, 1, 0, 0, w], [0, 1, -1, 0, h, 0]][i], bw, bh];
    ARM[sh[i]] = `<svg class="gp-arm" viewBox="0 0 ${bw} ${bh}" aria-hidden="true"><g transform="${t}"><path class="gp-arm-fill" d="${fill}"/><path class="gp-arm-line" d="${line || fill}"/></g></svg>`;
  });
// Drawn, not typed: fonts give these characters different sizes and baselines.
const SYMS = { "✕": '<path d="M-8 -8L8 8M8 -8L-8 8"/>', "○": '<circle r="9.2"/>', "□": '<path d="M-8.2 -8.2H8.2V8.2H-8.2Z"/>', "△": '<path d="M0 -9.6L10 7.4H-10Z"/>',
  "▲": '<path class="gp-solid" d="M0 -6L7 6H-7Z"/>', "▼": '<path class="gp-solid" d="M0 6L7 -6H-7Z"/>', "◀": '<path class="gp-solid" d="M-6 0L6 -7V7Z"/>', "▶": '<path class="gp-solid" d="M6 0L-6 -7V7Z"/>' };
const label = n => (SYMS[n] ? `<svg class="gp-sym" viewBox="-12 -12 24 24" aria-hidden="true">${SYMS[n]}</svg>` : esc(n));
const SPOKEN = { "✕": "Cross", "○": "Circle", "□": "Square", "△": "Triangle" };
function tile(rec, k, L, place) {
  const q = rec.inputs[k], trig = q.role === 6 || q.role === 7, sh = place?.[4] || "";
  const name = inputName(rec, q, L), num = !rec.std && q.src != null && name !== "B" + q.src ? `B${q.src}` : "";
  const cls = ["gp-btn", trig && "gp-trig", sh && "gp-sh", sh && !trig && !num && "gp-nov", place && place[3] < 45 && "gp-slim", name.length > 2 && "gp-long"].filter(Boolean).join(" ");
  return `<div class="${cls}" data-sh="${sh}" data-in="${k}" data-role="${q.role}" ${place ? `style="${box(place)}"` : ""} title="${esc(SPOKEN[name] || name)}${num ? " (" + num + ")" : ""}">
    ${ARM[sh] || ""}<span class="gp-btn-fill"></span><span class="gp-btn-count"></span><span class="gp-btn-name">${label(name)}</span><span class="gp-btn-val" data-num="${num}"></span></div>`;
}
const plot = (k, at) => `<svg class="gp-plot" data-plot="${k}" ${at ? `style="${box([at[0], at[1], 196, 196])}"` : ""} viewBox="-112 -112 224 224" role="img" aria-label="${k ? "Right" : "Left"} stick position">
    <circle class="gp-plot-well" r="100"/><polygon class="gp-plot-reach" points=""/><circle class="gp-plot-ring" r="100"/><circle class="gp-plot-prog" r="100" pathLength="100" transform="rotate(-90)"/><path class="gp-plot-cross" d="M-100 0H100M0 -100V100"/>
    <line class="gp-plot-arm" x1="0" y1="0" x2="0" y2="0"/><path class="gp-plot-mark" d="M-15 -15L15 15M15 -15L-15 15" transform="translate(-999 0)"/><circle class="gp-plot-dot" r="9"/></svg>`;

function stickCard(g, rec, k) {
  const s = rec.sticks[k];
  if (!s) return `<div class="gp-stick"></div>`;
  return `<div class="gp-stick" data-stick="${k}">
    <div class="gp-stick-head"><b>${k ? "Right stick" : "Left stick"}</b><span class="gp-dim">axes ${s.x} / ${s.y}</span></div>
    <div class="gp-verdict" data-zero></div>
    <div class="gp-xy"><span>X <b data-x>0.000</b></span><span>Y <b data-y>0.000</b></span></div>
    <div class="gp-line"><span>Center</span><span data-rest></span></div>
    <div class="gp-line"><span>Circularity</span><span data-circ></span></div>
    <div class="gp-round" data-round></div>
    ${!rec.std && k === 1 && pairsFor(g).length > 1 ? `<button type="button" class="btn small" data-act="pair" title="Right stick not moving? Click to try the next pair of axes">Try other axes</button>` : ""}
  </div>`;
}

function padHtml(rec, key) {
  const all = rec.inputs.map((_, k) => k);
  if (key === "list") return `<div class="gp-flat">${all.map(k => tile(rec, k, LAYOUTS.generic)).join("")}</div>
    <div class="gp-flat-sticks">${rec.sticks.map((s, k) => (s ? plot(k) : "")).join("")}</div>`;
  const L = LAYOUTS[key], on = all.filter(k => L.at[rec.inputs[k].role]), off = all.filter(k => !L.at[rec.inputs[k].role]);
  boardH = L.h || 680;
  return `<div class="gp-pad" style="aspect-ratio:1000/${boardH}"><svg class="gp-body-shape" viewBox="0 0 1000 ${boardH}" preserveAspectRatio="none" aria-hidden="true"><path class="gp-body-line" d="${bodyPath(L.body)}"/>${L.seam ? [1, -1].map(f => `<path class="gp-body-seam" transform="${f < 0 ? "translate(1000 0) scale(-1 1)" : ""}" d="M${L.seam[0]}${L.seam.slice(1).map(c => "C" + c).join("")}"/>`).join("") : ""}${(L.pods || []).map(([x, y, q, round]) => (round ? `<rect class="gp-body-part" x="${x - q}" y="${y - q}" width="${q * 2}" height="${q * 2}" rx="${round}"/>` : `<circle class="gp-body-part" cx="${x}" cy="${y}" r="${q}"/>`)).join("")}${L.wells ? L.sticks.map(([x, y]) => `<circle class="gp-body-part" cx="${x}" cy="${y}" r="${L.wells}"/>`).join("") : ""}</svg>
      ${L.touch && rec.touch ? `<div class="gp-touch" style="${box(L.touch)}">${touchPlot(rec.touch)}</div>` : ""}
      ${rec.sticks.map((s, k) => (s ? plot(k, L.sticks[k]) : "")).join("")}
      ${on.map(k => tile(rec, k, L, L.at[rec.inputs[k].role])).join("")}</div>
    ${off.length ? `<div class="gp-more"><span class="gp-lab">Other buttons</span><div class="gp-flat">${off.map(k => tile(rec, k, L)).join("")}</div></div>` : ""}`;
}

function canRumble(g, type) {
  const a = g.vibrationActuator;
  if (!a || typeof a.playEffect !== "function") return false;
  if (a.effects && typeof a.effects.includes === "function") return a.effects.includes(type);
  if (typeof a.canPlayEffectType === "function") return a.canPlayEffectType(type);
  return type === "dual-rumble";
}
// PlayStation motors over the USB connection (the browser itself doesn't always offer them). Same layout as the open-source
// calibration tool uses; only the two motor bytes are marked as changed, so lights, sound and triggers stay as they are.
function hidMotors(dev, pid, left, right) {
  const ds4 = pid === 0x05c4 || pid === 0x09cc, d = new Uint8Array(ds4 ? 31 : 47), l = Math.round(left * 255), r = Math.round(right * 255);
  if (ds4) { d[0] = 0x01; d[3] = r; d[4] = l; } else { d[0] = 0x03; d[2] = r; d[3] = l; }
  try { return dev.sendReport(ds4 ? 0x05 : 0x02, d); } catch (e) { return Promise.reject(e); }
}
const overHid = rec => !!(rec.touch?.dev && rec.touch.usb);
function rumbleModes(g, rec) {
  const m = ["off"];
  if (overHid(rec) || canRumble(g, "dual-rumble")) m.push("grips");
  if (!rec.touch && canRumble(g, "trigger-rumble")) m.push("triggers");
  return m;
}
const oops = me => e => { if (app === me && !me.oops) { me.oops = true; me.toast("Rumble didn't run: " + e.message, "error"); } };
// Send only when the strength changes, plus a top-up while running (browser effects are one-shots that expire).
function drive(g, rec, mode, left, right, now) {
  const m = rec.motor, on = left > 0.02 || right > 0.02, hid = overHid(rec), me = app;
  const key = on ? [mode, left.toFixed(2), right.toFixed(2)].join() : "";
  if (key === m.key && (!on || hid || now - m.at < 400)) return;
  if (on && now - m.at < 40) return;                               // at most ~25 updates a second
  if (hid && m.busy) return;                                       // last one still on its way; try again next frame
  m.key = key; m.at = now;
  if (hid) {
    m.busy = true; rec.touch.buzz = on;
    hidMotors(rec.touch.dev, rec.touch.pid, on ? left : 0, on ? right : 0).catch(oops(me)).finally(() => { m.busy = false; });
    return;
  }
  const a = g.vibrationActuator; if (!a) return;
  const p = !on ? a.reset?.() : mode === "triggers"
    ? a.playEffect("trigger-rumble", { startDelay: 0, duration: 900, strongMagnitude: 0, weakMagnitude: 0, leftTrigger: left, rightTrigger: right })
    : a.playEffect("dual-rumble", { startDelay: 0, duration: 900, strongMagnitude: left, weakMagnitude: right });
  p?.catch?.(oops(me));
}
function rumbleTick(g, rec, now) {
  const at = role => rec.inputs.find(q => q.role === role), modes = rumbleModes(g, rec);
  if (!modes.includes(rec.mode)) rec.mode = "off";
  const both = !!(at(8)?.down && at(9)?.down);                     // the two middle buttons together = next mode
  if (both && !rec.combo) {
    if (modes.length > 1) rec.mode = modes[(modes.indexOf(rec.mode) + 1) % modes.length];
    else app.toast(rec.touch && rec.touch.st !== "bt" ? "Click Connect touchpad & rumble first" : "Rumble isn't available for this controller here", "error");
  }
  rec.combo = both;
  if (rec.pulse && now < rec.pulse.until) return drive(g, rec, rec.pulse.mode, rec.pulse.left, rec.pulse.right, now);
  rec.pulse = null;
  const side = (bumper, trigger) => (rec.mode === "off" ? 0 : at(bumper)?.down ? 1 : at(trigger)?.now?.value || 0);
  drive(g, rec, rec.mode, side(4, 6), side(5, 7), now);
}
function stopAll() {                                               // leaving the app or hiding the tab: the loop stops, so the motors must too
  if (!app) return;
  const list = pads();
  for (const [i, rec] of app.recs) {
    rec.pulse = null;
    if (!rec.motor.key) continue;
    const g = list.find(p => p.index === i);
    rec.motor.busy = false;
    if (g) drive(g, rec, "off", 0, 0, performance.now());
  }
}
function rumblePanel(g, rec) {
  const L = LAYOUTS[layoutKey(rec)] || LAYOUTS.generic, n = role => { const q = rec.inputs.find(q => q.role === role); return q ? esc(inputName(rec, q, L)) : ""; };
  const modes = rumbleModes(g, rec);
  if (modes.length < 2) return `<b>Rumble</b><div class="meter-note">${rec.touch ? (rec.touch.st === "bt" ? "Plug in a USB cable to test rumble." : rec.touch.st === "none" ? "Open this in Chrome or Edge to test rumble." : "Click Connect touchpad &amp; rumble to turn this on.") : "This browser doesn't offer rumble for this controller."}</div>`;
  const two = modes.length === 2, MODE_NAMES = { off: "Off", grips: two ? "On" : "Grips", triggers: "Triggers" };
  const b = (k, l) => `<button type="button" class="btn small" data-act="pulse" data-kind="${k}">${l}</button>`;
  return `<b>Rumble</b>
    <div class="gp-modes" role="group" aria-label="Rumble mode">${modes.map(m => `<button type="button" class="${m === rec.mode ? "gp-on" : ""}" aria-pressed="${m === rec.mode}" data-act="mode" data-mode="${m}">${MODE_NAMES[m]}</button>`).join("")}</div>
    ${n(8) && n(9) ? `<div class="gp-how"><b>${n(8) === "−" ? "Minus + Plus" : `${n(8)} + ${n(9)}`}</b> together: toggle mode</div>` : ""}
    ${n(6) && n(7) ? `<div class="gp-how"><b>${n(6)} / ${n(7)}</b>: pull harder, shakes harder</div>` : ""}
    ${n(4) && n(5) ? `<div class="gp-how"><b>${n(4)} / ${n(5)}</b>: full power, that side</div>` : ""}
    <div class="gp-lab gp-mid-lab">Test it for a second:</div>
    <div class="gp-tries">${b("gl", two ? "Left" : "Left grip")}${b("gr", two ? "Right" : "Right grip")}${modes.includes("triggers") ? b("tl", "Left trigger") + b("tr", "Right trigger") : ""}</div>`;
}

const chip = n => `<span class="gp-todo">${esc(n)}</span>`;
// An invisible copy of the full list holds its space open, so the page never moves as items drop off.
const ghost = rec => checks(rec).map(c => chip(c.longest || c.name)).join("") + (rec.touch && !rec.touch.dev ? (rec.touch.hasMic ? chip("Mic") : "") + chip("Touchpad swipe") + chip("Two fingers") : "");
function buildBody(g, rec) {
  const ids = vidPid(g.id), key = layoutKey(rec);
  const opt = (v, l) => `<option value="${v}" ${rec.pick === v ? "selected" : ""}>${esc(l)}</option>`;
  const touch = rec.touch && LAYOUTS[key]?.touch ? rec.touch : null;
  app.body.innerHTML = `
    <div class="gp-head">
      <div class="gp-title"><b class="gp-name">${esc(niceName(g.id))}</b>
        <span class="meter-note">${ids ? `USB ID ${ids.vid}:${ids.pid} · ` : ""}${g.buttons.length} buttons · ${g.axes.length} axes</span></div>
      <label class="gp-pick">Layout <select class="setting-select" data-layout>${opt("", `Auto (${LAYOUTS[rec.auto]?.name || "Numbered list"})`)}${Object.entries(LAYOUTS).map(([k, l]) => opt(k, l.name)).join("")}${opt("list", "Numbered list")}</select></label>
      <button type="button" class="btn small" data-act="menu">Menu${isSony(rec) || isXb(rec) ? " / Calibrate" : ""}</button>
      ${rec.usb ? `<button type="button" class="btn small" data-act="giveback">Give back to Windows</button>` : ""}
      <button type="button" class="btn small" data-act="reset">Reset results</button>
      <span class="gp-pdf">${canAdd(rec) ? `<button type="button" class="btn small" data-act="addticket">Connect to a ticket</button>` : ""}<button type="button" class="btn small ${sends(rec) ? "" : "primary"}" data-act="pdf">Download PDF</button><span class="gp-dl"></span>
        ${sends(rec) ? `<button type="button" class="btn small primary" data-act="send">Send results to RepairShopr</button>` : ""}
        <label><input type="checkbox" data-strict ${rec.strict ? "checked" : ""}> Untested = FAILED</label></span>
    </div>
    <div class="gp-trial"></div>
    <div class="gp-prog"><div class="gp-prog-track" role="progressbar" aria-label="Tested" aria-valuemin="0"><i></i></div><span class="gp-alert" role="status"></span><span class="gp-prog-text"></span></div>
    <div class="gp-last"><div class="gp-ghost" aria-hidden="true">${ghost(rec)}</div><div class="gp-todos" aria-label="Left to test"></div></div>
    ${rec.flat && rec.pick === "" ? `<div class="gp-note">This doesn't look like a handheld controller, so everything is shown by number. If it is one, pick a drawing under Layout.</div>` : ""}
    ${rec.guess && key !== "list" ? `<div class="gp-note">Controller not recognized, so button positions are a guess. Go by the B numbers, or switch Layout to Numbered list.</div>` : ""}
    <div class="gp-main"><div>${stickCard(g, rec, 0)}<div class="gp-side gp-rumble"></div></div><div class="gp-center">${padHtml(rec, key)}</div><div class="gp-right">${stickCard(g, rec, 1)}${rec.sticks.some(Boolean) ? `<div class="gp-side gp-sticktest"></div>` : ""}${touch ? `<div class="gp-tp-side"></div>` : ""}</div></div>
    <div class="gp-axes ${rec.flat ? "gp-axes-big" : ""}"><span class="gp-lab">Raw axes</span>${g.axes.map((_, i) => `<div class="gp-axis" data-axis="${i}"><span>${i}</span><span class="gp-axis-track"><i></i></span><b>0.0000</b></div>`).join("") || `<span class="meter-note">None</span>`}</div>`;
  const q = (s, r = app.body) => r.querySelector(s);
  app.ui = {
    btns: [...app.body.querySelectorAll("[data-in]")].map(e => ({ q: rec.inputs[+e.dataset.in], k: +e.dataset.in, e, trig: e.classList.contains("gp-trig"), num: q(".gp-btn-val", e).dataset.num,
      fill: q(".gp-btn-fill", e), val: q(".gp-btn-val", e), cnt: q(".gp-btn-count", e) })),
    sticks: [0, 1].filter(k => rec.sticks[k]).map(k => { const e = q(`[data-stick="${k}"]`), p = q(`[data-plot="${k}"]`); return { k, x: q("[data-x]", e), y: q("[data-y]", e), rest: q("[data-rest]", e),
      circ: q("[data-circ]", e), round: q("[data-round]", e), zero: q("[data-zero]", e), mark: q(".gp-plot-mark", p), dot: q(".gp-plot-dot", p), arm: q(".gp-plot-arm", p), reach: q(".gp-plot-reach", p), ring: q(".gp-plot-ring", p), prog: q(".gp-plot-prog", p), plot: p, card: e }; }),
    axes: [...app.body.querySelectorAll("[data-axis]")].map(e => ({ bar: q("i", e), val: q("b", e) })),
    touch: touch && { side: q(".gp-tp-side"), over: q(".gp-tp-over"), cells: [...app.body.querySelectorAll(".gp-tp-cell")], dots: [...app.body.querySelectorAll(".gp-tp-dot")] },
    prog: q(".gp-prog"), bar: q(".gp-prog-track i"), track: q(".gp-prog-track"), progText: q(".gp-prog-text"), last: q(".gp-todos"), rumble: q(".gp-rumble"), stickTest: q(".gp-sticktest"), alert: q(".gp-alert"), trial: q(".gp-trial"), dl: q(".gp-dl"),
  };
}

function buildEmpty() {
  const ok = typeof navigator.getGamepads === "function";
  app.ui = null;
  app.body.innerHTML = `<div class="gp-empty"><div class="gp-empty-icon">🎮</div>
    <b>${ok ? "Plug in a controller and press any button" : "This browser can't read controllers"}</b>
    <div class="meter-note">${ok ? "Browsers hide a controller until you press something on it. USB and Bluetooth both work." : "Open the toolkit in Chrome or Edge."}</div>
    ${app.lost ? `<div class="gp-note">${esc(app.lost)}</div>` : ""}
    ${ok ? `<div class="meter-note">Still nothing? Try another USB cable, and close Steam or DS4Windows if they're running.</div>` : ""}</div>`;
}

/* ---------- live updates (only writes what changed) ---------- */
const setText = (e, v) => { if (e.textContent !== v) e.textContent = v; };
const setHtml = (e, v) => { if (e._v !== v) { e._v = v; e.innerHTML = v; } };

function restHtml(s) {
  if (s.rest == null) return `<span class="gp-dim">Let go of the stick…</span>`;
  const [cls, txt] = grade(s.rest);
  return `${pct(s.rest)} off <span class="gp-chip ${cls}">${txt}</span>`;
}
const grade = off => (off < SLIGHT ? ["gp-ok", "Good"] : off <= DRIFT ? ["gp-warn", "Slightly off"] : ["gp-bad", "Off center"]);
function zeroHtml(s, rec) {
  if (rec.stick === "zero") {
    const left = Math.ceil((1 - zeroPart(rec, performance.now())) * (ZERO_MS + 500) / 1000);
    return rec.zFrom ? `<b>Hands off… ${left}</b><br><span class="gp-dim">Measuring the center</span>` : `<b>Let go of the controller</b><br><span class="gp-dim">Starts when nothing is touched</span>`;
  }
  const z = s.zero;
  if (!z) return `<span class="gp-dim">Zero: not tested</span>`;
  return `<span class="gp-tag gp-l${z.level}">${["PASS", "SLIGHT DRIFT", "FAIL"][z.level]}</span> ${z.bad.length ? `<b>${z.bad.join("<br>")}</b>` : "Rests at zero"}`;
}
const STICK_NAMES = { default: "Default", circ: "Circularity", zero: "Zero" };
const STICK_HELP = { default: "Live position only.", circ: "Push each stick to the edge and roll it slowly around, until the yellow ring closes.", zero: "Let go and wait about 4 seconds. The sticks flash when it's done." };
function stickPanel(rec) {
  const L = LAYOUTS[layoutKey(rec)] || LAYOUTS.generic, n = role => { const q = rec.inputs.find(q => q.role === role); return q ? esc(inputName(rec, q, L)) : ""; };
  return `<b>Stick test</b>
    <div class="gp-modes" role="group" aria-label="Stick test">${STICK_MODES.map(m => `<button type="button" class="${m === rec.stick ? "gp-on" : ""}" aria-pressed="${m === rec.stick}" data-act="stick" data-stickmode="${m}">${STICK_NAMES[m]}</button>`).join("")}</div>
    ${n(12) && n(0) ? `<div class="gp-how"><b>D-pad Up + ${n(0)}</b> together: toggle mode</div><div class="gp-how"><b>Hold both 2 seconds</b>: menu</div>` : ""}
    <div class="gp-how gp-help">${STICK_HELP[rec.stick]}</div>`;
}
function circHtml(s, on) {
  const r = s.round, tag = r ? `<span class="gp-tag gp-l${r.level}">${["PASS", "SLIGHT", "FAIL"][r.level]}</span> ${pct(r.err)}` : "";
  if (on && !(s.roll >= 2 && s.bins.every(Boolean)) && s.roll < 5) return s.roll < 0.05 ? tag || `<span class="gp-dim">Roll the stick…</span>` : `<span class="gp-dim">${Math.min(2, s.roll).toFixed(1)} of 2 turns</span>`;
  return tag || `<span class="gp-dim">Not tested</span>`;
}

function paint(g, rec) {
  const ui = app.ui;
  for (const u of ui.btns) {
    const r = rec.inputs[u.k], v = r.now; if (!v) continue;
    u.e.classList.toggle("gp-down", v.pressed);
    u.e.classList.toggle("gp-seen", passed(r));
    const w = clamp(v.value, 0, 1).toFixed(3);
    if (u.w !== w) { u.w = w; u.fill.style.transform = `scaleX(${w})`; }
    setText(u.val, u.trig ? `${u.num ? u.num + " · " : ""}${whole(v.value)} · best ${whole(r.max)}` : u.num || v.value.toFixed(2));
    setText(u.cnt, r.count ? "×" + r.count : "");
  }
  const list = checks(rec), total = list.length, left = list.filter(c => !c.done).length, done = total - left, todo = list.filter(c => !c.done).map(c => c.name);
  const pk = done + "/" + total + todo;
  if (ui.pk !== pk) {
    ui.pk = pk;
    ui.prog.dataset.step = !left ? "done" : left <= NEAR && done ? "near" : "start";                // red, yellow for the last 6, green when all done
    ui.bar.style.width = Math.max(1.5, done / total * 100) + "%";
    ui.track.setAttribute("aria-valuemax", total); ui.track.setAttribute("aria-valuenow", done);
    ui.progText.innerHTML = `<b>${done} / ${total}</b> tested · ${left ? left + " left" : "all done ✓"}`;
    ui.last.innerHTML = todo.map(chip).join("");
  }
  ui.sticks.forEach(u => {
    const k = u.k, s = rec.sticks[k], x = g.axes[s.x] ?? 0, y = g.axes[s.y] ?? 0;
    setText(u.x, x.toFixed(3)); setText(u.y, y.toFixed(3));
    const px = (clamp(x, -1, 1) * 100).toFixed(1), py = (clamp(y, -1, 1) * 100).toFixed(1);
    if (u.px !== px || u.py !== py) {
      u.px = px; u.py = py;
      u.dot.setAttribute("cx", px); u.dot.setAttribute("cy", py); u.arm.setAttribute("x2", px); u.arm.setAttribute("y2", py);
    }
    const click = rec.inputs.find(q => q.role === 10 + k);
    u.dot.classList.toggle("gp-down", !!click?.down); u.ring.classList.toggle("gp-seen", !!click?.count);
    setHtml(u.rest, restHtml(s));
    const circ = rec.stick === "circ", z = s.zero;
    setHtml(u.circ, circHtml(s, circ)); setText(u.round, s.round?.level ? s.round.say : "");
    setHtml(u.zero, zeroHtml(s, rec));
    const now = performance.now(), lit = s.flash && now - s.flash.at < FLASH_MS ? s.flash.level : -1, part = lit >= 0 ? 0 : Math.round((circ ? circPart(s) : zeroPart(rec, now)) * 100);
    if (u.lit !== lit) { u.lit = lit; [0, 1, 2].forEach(l => u.plot.classList.toggle("gp-lit" + l, l === lit)); }
    if (u.part !== part) { u.part = part; u.prog.style.strokeDasharray = `${part} 100`; u.prog.style.opacity = part ? 1 : 0; }
    u.ring.classList.toggle("gp-fail", z?.level === 2 || s.round?.level === 2);
    const mk = z?.level ? `${(clamp(z.x, -1, 1) * 100).toFixed(1)} ${(clamp(z.y, -1, 1) * 100).toFixed(1)}` : "";
    if (u.mk !== mk) { u.mk = mk; u.mark.setAttribute("transform", mk ? `translate(${mk})` : "translate(-999 0)"); u.mark.classList.toggle("gp-slight", z?.level === 1); }
    const pts = circ ? s.bins.map((r, i) => { const a = (i + .5) / BINS * 2 * Math.PI; return `${(Math.cos(a) * r * 100).toFixed(1)},${(Math.sin(a) * r * 100).toFixed(1)}`; }).join(" ") : "";
    if (u.pts !== pts) { u.pts = pts; u.reach.setAttribute("points", pts); }
  });
  ui.axes.forEach((u, i) => {
    const v = g.axes[i] ?? 0, c = clamp(v, -1, 1);
    setText(u.val, v.toFixed(4));
    const st = `left:${(c < 0 ? 50 + c * 50 : 50).toFixed(1)}%;width:${(Math.abs(c) * 50).toFixed(1)}%`;
    if (u.st !== st) { u.st = st; u.bar.style.cssText = st; }
  });
  setHtml(ui.rumble, rumblePanel(g, rec));
  if (ui.touch && rec.touch) paintTouch(ui.touch, rec.touch);
  const bad = rec.sticks.map((s, k) => (s?.zero?.level === 2 ? (k ? "Right" : "Left") : "")).filter(Boolean);
  setText(ui.alert, bad.length === 2 ? "Both sticks drifting" : bad.length ? bad[0] + " stick drifting" : rec.sticks.some(s => s?.round?.level === 2) ? "Stick not reaching the edge" : "");
  setHtml(ui.trial, trialHtml(rec));
  setHtml(ui.dl, app.pdf?.rec === rec ? `<a class="btn small" href="${app.pdf.url}" target="_blank" rel="noopener" title="${esc(app.pdf.name)}">Open report</a>` : "");
  if (ui.stickTest) setHtml(ui.stickTest, stickPanel(rec));
}

function paintTabs(list) {
  const key = list.map(sig).join("~") + "#" + app.sel;
  if (app.tabKey !== key) {
    app.tabKey = key;
    app.tabs.hidden = list.length < 2;
    app.tabs.innerHTML = list.map(g => `<button type="button" class="gp-tab ${g.index === app.sel ? "gp-on" : ""}" data-act="pick" data-pad="${g.index}"><i class="gp-live"></i>${g.index + 1}. ${esc(niceName(g.id))}</button>`).join("");
  }
  // light up the tab of whichever controller is being touched, so you can tell two identical ones apart
  for (const t of app.tabs.children) {
    const g = list.find(p => p.index === +t.dataset.pad);
    t.classList.toggle("gp-busy", !!g && g.buttons.some(b => b.pressed));
  }
}

function tick(now) {
  if (!app) return;
  app.raf = requestAnimationFrame(tick);
  const list = pads();
  for (const idx of [...app.recs.keys()]) if (!list.some(g => g.index === idx)) dropPad(idx);
  for (const g of list) {
    const rec = record(g), t = rec.touch;
    if (!rec.name) rec.name = niceName(g.id);
    if (isSony(rec) && t.dev && t.usb && !rec.cal && (app.menu?.rec === rec || CALS.size)) loadCal(rec);
    if (rec.usb && !rec.x && app.menu?.rec === rec) loadX(rec);
    if (app.resume === g.index && !app.menu && !rec.inputs.some(q => q.down)) { app.resume = null; openMenu(rec, "xwarn"); }
    const mine = app.menu && (app.menu.rec === rec || (app.menu.any && (g.index === app.sel || !app.recs.has(app.sel)))), away = rec.mute || app.menu?.any || mine;                // menu open, or its last button not let go yet: nothing counts
    for (const q of rec.inputs) {
      const v = q.now = q.read(g) || onOff(false);
      if (v.pressed && !q.down && !away) q.count++;
      q.down = v.pressed; if (!away) q.max = Math.max(q.max, v.value);
    }
    if (away) {
      const p = rec.pulse && now < rec.pulse.until ? rec.pulse : (rec.pulse = null);              // the menu's own "try" buttons
      if (p) drive(g, rec, p.mode, p.left, p.right, now); else drive(g, rec, "off", 0, 0, now);
      rec.holdAt = 0; rec.quiet = now + SETTLE_MS;
      if (mine) menuPad(app.menu, rec); else if (!app.menu?.any && !rec.inputs.some(q => q.down || (isTrig(q) && q.now.value > 0.05))) rec.mute = false;
      continue;
    }
    findRight(rec, g);
    stickCombo(rec, now);
    allDone(rec, now);
    rumbleTick(g, rec, now);
    for (const s of rec.sticks) if (s) sampleStick(s, g, now, rec);
    zeroTick(rec, now);
  }
  let g = list.find(p => p.index === app.sel);
  if (!g && list.length) { g = list[0]; app.sel = g.index; }
  if (!g) app.sel = null;
  paintTicket(); paintTabs(list);
  if (g) openTicket(app.recs.get(g.index));                       // first thing for each newly plugged-in controller: which ticket?
  const view = g ? sig(g) + "|" + app.recs.get(g.index).sticks.map(s => s && s.x + "/" + s.y) + "|" + app.recs.get(g.index).pick : "empty|" + app.lost;
  if (app.view !== view) {
    const was = app.view; app.view = view; g ? buildBody(g, app.recs.get(g.index)) : buildEmpty();
    // Size the drawing only when a controller first shows up (or the window is resized). Menus, calibration, an Xbox
    // controller changing hands, notes appearing… keep the same size, so nothing jumps around.
    if (g && (!was || was.startsWith("empty|"))) { fitScreen(); app.root.scrollIntoView({ block: "start" }); }
    else if (g) keepSize();
  }
  if (g) paint(g, app.recs.get(g.index));
  paintHold(app.recs.get(app.sel), now);
  paintMenu(now);
}

// Everything tested: ask what's next, once the last button is let go and the stick is done flashing.
function allDone(rec, now) {
  if (openItems(rec).length) { rec.asked = false; rec.doneAt = 0; return; }
  if (rec.asked || app.menu || app.resume !== null) return;
  if (!rec.doneAt || rec.inputs.some(q => q.down)) rec.doneAt = now;
  if (now - rec.doneAt > 1200 && rec.stick !== "zero") { rec.asked = true; openMenu(rec, "alldone"); }
}
function dropPad(idx) {
  const r = app.recs.get(idx); if (!r) return;
  if (app.menu?.rec === r) closeMenu();
  closeTouch(r.touch);
  app.recs.delete(idx);
  app.lost = `${r.name || "Controller"} disconnected at ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" })}.`;
  if (app.recs.size && !(app.swap && performance.now() - app.swap < SWAP_MS)) app.toast(app.lost, "error");
}

/* ---------- the menu: calibration, firmware, RepairShopr ----------
   Opened by holding D-pad Up + the bottom face button, or with the Menu button. While it's open nothing counts toward the test.
   Calibration changes stay a trial (controller's working memory only) until someone picks Save permanently. */
const HOLD_MS = 2000, TAP_MS = 1000;
const CALS = new Map();                                            // controller serial -> its calibration so far, kept while this page is open
const isDs5 = rec => rec.touch?.pid === 0x0ce6, isDs4 = rec => rec.touch?.pid === 0x05c4 || rec.touch?.pid === 0x09cc, isSony = rec => isDs5(rec) || isDs4(rec);
const calReady = rec => rec.cal?.st === "ok";
async function loadCal(rec) {
  const t = rec.touch, me = app;
  rec.cal = { st: "reading" };
  try {
    t.cal = t.cal || (isDs4(rec) ? ds4Calibrator : dsCalibrator)(t.dev);
    const i = await t.cal.info();
    if (t.dead) return;
    if (i.clone) { rec.cal = { st: "bad", why: "This looks like a copy, not a real Sony controller, so calibration is off." }; return; }
    let c = i.id && CALS.get(i.id);
    if (!c) c = { id: i.id, first: null, firstZero: null, now: i.now, base: i.now, trial: false, saved: false };
    else if (!i.now) {                                             // DualShock 4, plugged in again: no way to tell if a trial survived that
      if (c.trial && app === me) app.toast("The unsaved calibration may be gone. Run it again to be sure.", "error");
      c.trial = false; if (!c.saved) { c.did = false; c.firstZero = null; }
    } else if (!sameCal(c.now, i.now, 2)) {                          // it was powered off (or changed elsewhere) since we last saw it
      if (c.trial && app === me) app.toast("This controller went back to its last saved calibration", "error");
      c.trial = false; c.now = c.base = i.now;
      if (!c.saved) { c.first = null; c.did = false; c.firstZero = null; }
    }
    Object.assign(c, { st: "ok", serial: i.serial, version: i.version, built: i.built, old: i.old, target: i.target });
    if (i.id) CALS.set(i.id, c);
    rec.cal = c;
  } catch (e) { rec.cal = { st: "bad", why: "Couldn't read the calibration: " + e.message }; }
  finally { if (app && app === me && app.menu?.rec === rec) app.menu.v++; }
}
// Why the calibration items are greyed out ("" = they aren't)
function calWhy(rec) {
  const t = rec.touch;
  if (isXb(rec)) return !rec.usb ? "Xbox Series needs a small helper program on this PC. Pick Calibrate to start." : !rec.x || rec.x.st === "reading" ? "Reading the controller…" : xReady(rec) ? "" : rec.x.why;
  if (!isSony(rec)) return t?.pid === 0x0df2 ? "Not available for the DualSense Edge yet." : "Only for PS5, PS4 and Xbox Series controllers so far";
  if (t.st === "none") return "Needs Chrome or Edge.";
  if (t.st === "bt" || (t.dev && t.st === "on" && !t.usb)) return "Needs a USB cable.";
  if (!t.dev) return "Connect the controller first.";
  if (!rec.cal || rec.cal.st === "reading") return "Reading the controller…";
  return calReady(rec) ? "" : rec.cal.why;
}

/* latest firmware: Sony's own list, or the copy below if the browser may not read it */
const FW_KNOWN = { "0004": "0630", "000B": "0630", "000E": "0641" }, FW_ASOF = "Dec 21, 2026", FW_URL = "https://fwupdater.dl.playstation.net/fwupdater/info.json";
let fwLive = null;
async function loadLatest(m) {
  if (fwLive || !isDs5(m.rec)) return;
  const stop = new AbortController(), t = setTimeout(() => stop.abort(), 5000);
  try {
    const o = await (await fetch(FW_URL, { cache: "no-store", signal: stop.signal })).json(), got = {};
    for (const k of Object.keys(FW_KNOWN)) { const v = /^0x([0-9a-f]{4})$/i.exec(o[`FwUpdate${k}LatestVersion`] || ""); if (v) got[k] = v[1].toUpperCase(); }
    if (Object.keys(got).length) { fwLive = got; if (app?.menu === m && m.scr === "firmware") m.v++; }
  } catch (e) {} finally { clearTimeout(t); }
}
function fwHtml(rec) {
  const c = rec.cal, latest = (fwLive || FW_KNOWN)[c.target], from = fwLive ? "Checked with Sony just now." : `Sony's list as of ${FW_ASOF}.`, a = parseInt(c.version, 16), b = parseInt(latest, 16);
  const say = !latest ? `<span class="gp-dim">This board type isn't one we know, so we can't say what its latest version is.</span>`
    : a < b ? `<span class="gp-tag gp-l1">UPDATE AVAILABLE</span> <b>${esc(c.version)} → ${latest}</b>` : a === b ? `<span class="gp-tag gp-l0">UP TO DATE</span> Latest is <b>${latest}</b>.` : `Newer than our list (${latest}).`;
  return `<p>This controller is on <b>${esc(c.version)}</b>, built ${esc(c.built)}.</p><p>${say}${latest ? ` <span class="gp-dim">${from}</span>` : ""}</p>`;
}

/* backups on this computer: the last 10 per controller */
const CAL_KEY = "lr.gp.cal";
function calBackups() { try { const o = JSON.parse(localStorage.getItem(CAL_KEY)); return o && typeof o === "object" ? o : {}; } catch (e) { return {}; } }
function addBackup(c, nums, note) {
  if (!c.id) return;
  const all = calBackups(), list = (all[c.id] || []).filter(b => !sameCal(b.nums, nums));
  all[c.id] = [{ at: new Date().toISOString(), note, nums: [...nums] }, ...list].slice(0, 10);
  try { localStorage.setItem(CAL_KEY, JSON.stringify(all)); } catch (e) { app?.toast("Couldn't store the backup on this computer. Use Save current calibration.", "error"); }
}
const stamp = () => { const d = new Date(), p = n => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())}`; };
function download(blob, name) {
  const a = document.createElement("a"), url = URL.createObjectURL(blob);
  a.href = url; a.download = name; a.hidden = true; (app?.el || document.body).append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
const named = nums => Object.fromEntries(CAL_KEYS.map((k, i) => [k, nums[i]]));
const jsonFile = (name, o) => ({ name, blob: new Blob([JSON.stringify(o, null, 2)], { type: "application/json" }) });
function dsFile(c) {
  const list = c.first ? [{ label: "Before", savedToController: true, values: named(c.first) }, { label: "After", savedToController: !c.trial, values: named(c.now) }] : [{ label: "Current", savedToController: true, values: named(c.now) }];
  return jsonFile(`DS5 calibration - ${c.serial || c.id || "unknown"} - ${stamp()}.json`, { type: "ds5-stick-calibration", version: 1, controller: "DualSense", serial: c.serial, id: c.id, firmware: c.version, date: new Date().toISOString(), calibrations: list });
}
function saveCalFile(c) { const f = dsFile(c); download(f.blob, f.name); return f.name; }
const calFile = rec => (calReady(rec) && rec.cal.now ? dsFile(rec.cal) : xReady(rec) ? xFile(rec) : null);
function readCalFile(text) {
  let o; try { o = JSON.parse(text); } catch (e) { throw new Error("That file isn't a calibration backup."); }
  if (o?.type !== "ds5-stick-calibration" || !Array.isArray(o.calibrations)) throw new Error("That file isn't a DualSense calibration backup.");
  const out = o.calibrations.map(x => ({ at: o.date, note: `${String(x?.label || "Calibration").slice(0, 30)}, from file`, nums: CAL_KEYS.map(k => x?.values?.[k]), id: String(o.id || o.serial || "") })).filter(x => validCal(x.nums));
  if (!out.length) throw new Error("The numbers in that file are damaged, so it can't be used.");
  return out;
}
const when = iso => { const d = new Date(iso); return isNaN(d) ? "Unknown date" : d.toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" }) + ", " + d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); };

/* open, close, move around */
function openMenu(rec, scr = "home") {
  const idx = [...app.recs].find(([, r]) => r === rec)?.[0]; if (idx === undefined || app.menu) return;
  app.sel = idx; rec.pulse = null;
  return addMenu(rec, scr);
}
// rec = null: the ticket picker, which works before any controller is plugged in. Whichever one is in use can drive it.
function addMenu(rec, scr) {
  const el = document.createElement("div");
  el.className = "gp-veil"; el.innerHTML = `<div class="gp-card" role="dialog" aria-modal="true" aria-label="Controller menu" tabindex="-1"></div>`;
  app.menu = { rec, any: !rec, scope: "all", num: "", next: "", rs: null, scr, el, card: el.firstChild, v: 1, seen: 0, at: null, busy: "", note: "", armed: false, was: {}, files: [] };
  app.el.append(el);
  if (rec && isSony(rec) && rec.cal?.st === "bad") rec.cal = null;         // try again
  if (rec?.x?.st === "bad") rec.x = null;
  paintMenu(performance.now()); app.menu.card.focus({ preventScroll: true });
  return app.menu;
}
function closeMenu() {
  const m = app?.menu; if (!m) return;
  app.menu = null; m.closed = true; for (const r of m.rec ? [m.rec] : app.recs.values()) r.mute = true;             // whatever is still held down doesn't count as a press
  m.el.remove();
  m.stop?.(); m.meas?.no(new Error("Stopped"));
}
const show = (m, scr, note = "") => { m.scr = scr; m.note = note; m.busy = ""; m.at = null; m.v++; };
const busy = (m, text) => { m.busy = text; m.v++; };
const live = m => { if (m.closed || m.rec.touch?.dead) throw Object.assign(new Error("Stopped"), { stopped: true }); };
const pressed = m => new Promise((ok, no) => { m.go = ok; m.stop = () => no(Object.assign(new Error("Stopped"), { stopped: true })); });
const measure = (m, ms) => new Promise((ok, no) => { m.meas = { from: performance.now() + 500, ms, got: m.rec.sticks.map(() => []), ok, no }; });
const zeroText = z => (!z ? "Not measured" : z.bad.length ? z.bad.join(", ") : `Centered (${pct(Math.hypot(z.x, z.y))} off)`);

// Wraps every calibration: measure, back up, do it, read back, measure again. Anything goes wrong = the old numbers go back in.
async function runCal(m, note, job) {
  const rec = m.rec, c = rec.cal, hid = rec.touch.cal, prev = c.now && [...c.now];
  try {
    busy(m, "Hands off the sticks. Measuring them first…");
    const before = await measure(m, 1200); live(m);
    if (prev) addBackup(c, prev, note);
    rec.touch.calPrev = prev || [];
    await job(hid); live(m);
    busy(m, "Checking the result. Keep your hands off the sticks…");
    const now = prev && await hid.read(); if (prev && !now) throw new Error("Couldn't read the new numbers back");
    if (!c.first && !c.did) { c.first = prev; c.firstZero = before; }
    c.now = now; c.did = true; c.trial = !prev || !sameCal(now, c.base); rec.touch.calPrev = null;
    rec.stick = "default";
    await calWait(300); live(m); newZero(rec, await measure(m, 1500));
    c.lastBefore = before; show(m, "result");
  } catch (e) {
    if (!prev) {                                                   // DualShock 4: only a restart brings the old one back
      const redo = hid.dirty; rec.touch.calPrev = null;
      if (redo && !rec.touch.dead) { c.trial = false; if (!c.saved) { c.did = false; c.firstZero = null; } const say = `${e.stopped ? "Stopped" : e.message}. The controller is restarting to get its saved calibration back.`; await hid.abort().catch(() => {}); if (m.closed) app?.toast(say, "error"); else show(m, "cal", say); }
      else if (!m.closed) show(m, "cal", `${e.stopped ? "Stopped" : e.message}. Nothing was changed.`);
      return;
    }
    let back = true;
    if (!rec.touch.dead && rec.touch.calPrev) { m.closed || busy(m, "Putting the old calibration back…"); try { await hid.abort(prev); c.now = prev; } catch (x) { back = false; } }
    rec.touch.calPrev = null;
    if (m.closed) return;
    show(m, "cal", back ? (e.stopped ? "Stopped. The old calibration is back." : `${e.message}. The old calibration is back.`) : `${e.message}. The old calibration couldn't be put back: turn the controller off and on, then check it.`);
  }
}
function newZero(rec, zeros) { rec.sticks.forEach((s, k) => { if (s) { s.zero = zeros[k]; s.samples = []; s.far = 0; s.rest = zeros[k] ? Math.hypot(zeros[k].x, zeros[k].y) : null; s.bins.fill(0); s.last = null; s.roll = 0; s.rolled = false; s.round = null; } }); }
const CORNERS = [["top left", -1, -1], ["top right", 1, -1], ["bottom left", -1, 1], ["bottom right", 1, 1]];
const TURNS = 4, TURN_SLOTS = 48;
async function quickJob(m, hid) {
  busy(m, "Calibrating. Hands off the sticks…");
  await hid.centerBegin();
  for (let i = 0; i < 5; i++) { await calWait(100); live(m); await hid.centerSample(); }
  await hid.centerEnd();
}
async function fullJob(m, hid) {
  await hid.centerBegin();
  for (let i = 0; i < 4; i++) {
    live(m); Object.assign(m, { step: i, hit: [false, false], still: [0, 0], t0: performance.now() }); show(m, "corner");
    await pressed(m); live(m); busy(m, "Reading…"); await calWait(150); await hid.centerSample();
  }
  await calWait(500); await hid.centerEnd(); live(m);
  await hid.rangeBegin();
  m.turns = m.rec.sticks.map(() => ({ n: 0, slots: new Uint8Array(TURN_SLOTS), last: -1 })); m.t0 = performance.now(); show(m, "range");
  await pressed(m); live(m); busy(m, "Finishing…"); await hid.rangeEnd();
}
async function doSave(m) {
  const { cal: c, touch: t } = m.rec;
  busy(m, "Saving to the controller. Don't unplug it…");
  c.now = await t.cal.save(); c.base = c.now; c.trial = false; c.saved = true;
  if (c.now) addBackup(c, c.now, "Saved to the controller");
}
async function savePermanently(m) {
  try { await doSave(m); } catch (e) { return show(m, "result", `Not saved: ${e.message}. You can try again.`); }
  show(m, "after", m.rec.cal.now ? `Backup downloaded: ${saveCalFile(m.rec.cal)}` : "");
}
async function undoCal(m) {
  const rec = m.rec, c = rec.cal;
  if (!c.now) {                                                    // DualShock 4
    try { busy(m, "Restarting the controller…"); await rec.touch.cal.restart(); } catch (e) { if (!m.closed) show(m, "result", `Couldn't undo: ${e.message}. Turn the controller off and on instead.`); return; }
    c.trial = false; if (!c.saved) { c.did = false; c.firstZero = null; }
    newZero(rec, []); if (m.closed) app?.toast("The saved calibration is back."); else show(m, "cal", "The controller restarted, so its saved calibration is back. If it doesn't reconnect, unplug it and plug it back in."); return;
  }
  try {
    busy(m, "Putting the old calibration back. Hands off the sticks…");
    await rec.touch.cal.write(c.base); c.now = c.base; c.trial = false;
    if (!c.saved) { c.first = null; c.did = false; c.firstZero = null; }
    newZero(rec, await measure(m, 1200)); show(m, "cal", "Undone. The old calibration is back.");
  } catch (e) { if (!m.closed) show(m, "result", `Couldn't undo: ${e.message}`); }
}
/* ---------- tickets and RepairShopr ----------
   The toolkit supplies the actual lookups and uploads through ctx. Without ctx.sendResults (public access) there are no tickets and
   everything that would be sent is downloaded instead. */
const SEND_MS = 90000;
const inTime = (p, ms, say) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(say)), ms); })]).finally(() => clearTimeout(t)); };
const cleanTicket = t => (t && /^\d{1,10}$/.test(String(t.number)) ? { id: t.id ?? null, number: String(t.number), customer: String(t.customer || ""), subject: String(t.subject || ""), status: String(t.status || "") } : null);
async function loadTickets(m) {
  const me = app; m.rs = { st: "loading", list: [] };
  try { const l = me.tickets ? await inTime(me.tickets(), 25000, "RepairShopr didn't answer") : []; m.rs = { st: "ok", list: (Array.isArray(l) ? l : []).map(cleanTicket).filter(Boolean) }; }
  catch (e) { m.rs = { st: "bad", list: [], why: e.message }; }
  if (!m.closed && !m.busy && m.scr === "ticket") m.v++;
}
function askTicket(m) { show(m, "ticket"); if (m.rs?.st !== "loading") loadTickets(m); }
function openTicket(rec = curRec()) {
  if (!app.send || app.menu || !rec || rec.ticket !== undefined) return;
  const m = addMenu(null, "ticket"); m.forRec = rec; rec.pulse = null; askTicket(m);
}
async function findNumber(m) {
  const num = m.num.trim().replace(/^#/, ""), me = app;
  if (!/^\d{1,10}$/.test(num)) return show(m, "ticket", "Type a ticket number first. Digits only.");
  if (!me.find) return gotTicket(m, { number: num });
  busy(m, `Looking up #${num}…`);
  try { const t = cleanTicket(await inTime(me.find(num), 25000, "RepairShopr didn't answer")); if (m.closed) return; if (!t) return show(m, "ticket", `Ticket #${num} wasn't found.`); m.found = t; show(m, "tcheck"); }
  catch (e) { if (!m.closed) show(m, "ticket", `Couldn't look up #${num}: ${e.message}`); }
}
function gotTicket(m, t) {
  const r = m.rec || m.forRec; if (r) r.ticket = cleanTicket(t); app.view = null;
  if (m.next && m.rec) { const n = m.next; m.next = ""; return n === "send" ? startSend(m) : show(m, n); }
  closeMenu();
}
const ticketName = t => `#${esc(t.number)}${t.customer ? " " + esc(t.customer) : ""}`;
// Each plugged-in controller has its own ticket: rec.ticket = undefined (not asked yet), null (skipped: everything downloads
// instead), or the ticket — locked until that controller is unplugged. Any unplug (even the same one back in) asks again.
// An Xbox controller changing hands with the helper is not an unplug: its ticket is carried over with its results.
const sends = rec => !!(app.send && rec?.ticket);
const canAdd = rec => !!(app.send && rec && rec.ticket === null);  // skipped: results download, but a ticket can still be added (once)
function addTicketFor(rec) {                                       // "Add a ticket" from the main screen
  if (!canAdd(rec) || app.menu) return;
  const m = addMenu(null, "ticket"); m.forRec = rec; rec.pulse = null; askTicket(m);
}
const addRow = () => (canAdd(menuRec()) ? mRow("addticket", "Upload results to a ticket instead", "Asks for the ticket number") : "");
const curRec = () => app.recs.get(app.sel) || null;
const menuRec = () => app.menu?.rec || app.menu?.forRec || curRec();
function paintTicket() {
  const rec = curRec();
  app.strip.hidden = !app.send || !rec; if (app.strip.hidden) return;
  const t = rec.ticket;
  setHtml(app.strip, t ? `🎫 <b>${ticketName(t)}</b><span>${esc(t.subject)}</span>`
    : t === null ? `🎫 <span>No ticket: results download.</span><button type="button" class="btn small" data-act="addticket">Add a ticket</button>` : `🎫 <span>Waiting for a ticket…</span>`);
}
// Send: a ticket first, then a second look at anything that isn't finished, then one last check.
function startSend(m) {
  if (app.send && m.rec && m.rec.ticket === undefined) { m.next = "send"; return askTicket(m); }
  m.key = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;                         // same key on Try again, so the toolkit can tell a repeat
  // Untested items count the way the "Untested = FAILED" box says, and Send/Download just goes. The only stop: a PlayStation
  // trial calibration that isn't saved yet (save it or not has to be decided before the report is made).
  if (calReady(m.rec) && m.rec.cal.trial) return show(m, "sum");
  return void sendAll(m, false);
}
const NO_INPUT = "NO INPUT", MAYBE = "Untested and/or No Input";
const verdict = (rec, scope) => { const l = results(rec, scope), none = l.some(r => r.st === "none"); return l.some(r => r.st === "fail") || (none && rec.strict) ? "FAILED" : none ? "POTENTIAL ISSUES" : "PASSED"; };
// The ticket note, as plain text.
function noteText(g, rec, scope) {
  const l = results(rec, scope), line = r => `- ${r.name}: ${r.st === "none" ? (rec.strict ? NO_INPUT : MAYBE) : r.detail || (r.st === "fail" ? "Failed" : "")}`, bad = l.filter(r => r.st === "fail" || (r.st === "none" && rec.strict)), warn = l.filter(r => r.st === "warn" || (r.st === "none" && !rec.strict));
  const serial = (calReady(rec) && rec.cal.serial) || rec.x?.serial || "", c = calReady(rec) && (rec.cal.first || rec.cal.did) ? rec.cal : null, x = rec.x?.first ? rec.x : null, was = c?.firstZero || x?.firstZero;
  return [`CONTROLLER TEST${scope === "sticks" ? " (STICKS ONLY)" : ""}: ${verdict(rec, scope)}`, niceName(g.id) + (serial ? `, serial ${serial}` : ""), ...(app.user?.name ? [`Tested by ${app.user.name}`] : []),
    "", `FAILED (${bad.length})`, ...(bad.length ? bad.map(line) : ["- None"]), ...(warn.length ? ["", `POTENTIAL ISSUES (${warn.length})`, ...warn.map(line)] : []), "", `PASSED (${l.filter(r => r.st === "pass").length} of ${l.length})`,
    ...(c || x ? ["", `STICK CALIBRATION: ${c?.trial ? "trial only, NOT saved to the controller" : x && (x.busy || !x.now[0] || !x.now[1]) ? "NOT finished, factory defaults in use" : "saved to the controller"}`, ...rec.sticks.map((s, k) => (s ? `- ${k ? "Right" : "Left"} before: ${zeroText(was?.[k])}. After: ${zeroText(s.zero)}` : "")).filter(Boolean)] : [])].join("\n");
}
// The same thing for software.
function resultData(g, rec, scope) {
  const ids = vidPid(g.id);
  return { schema: "lr-controller-test/1", controller: niceName(g.id), usbId: ids ? `${ids.vid}:${ids.pid}` : "", serial: (calReady(rec) && rec.cal.serial) || rec.x?.serial || "", firmware: (calReady(rec) && rec.cal.version) || rec.x?.version || "",
    finishedAt: new Date().toISOString(), scope, untestedCountsAs: rec.strict ? "fail" : "potential_issue", result: verdict(rec, scope),
    checks: results(rec, scope).map(r => ({ name: r.name, status: r.st === "none" ? "no_input" : r.st, counted: r.st === "none" ? (rec.strict ? "fail" : "warn") : r.st, detail: r.detail })),
    sticks: rec.sticks.map((s, k) => s && { stick: k ? "right" : "left", zero: s.zero && { x: +s.zero.x.toFixed(4), y: +s.zero.y.toFixed(4), level: s.zero.level, drift: s.zero.bad }, circularity: s.round && { weakest: +s.round.low.toFixed(4), averageError: +s.round.err.toFixed(4), level: s.round.level } }).filter(Boolean),
    calibration: calReady(rec) ? { savedToController: !rec.cal.trial, before: rec.cal.first && named(rec.cal.first), after: rec.cal.now && named(rec.cal.now) } : xReady(rec) ? { savedToController: !rec.x.busy, order: X_HEAD, before: rec.x.first, after: rec.x.now } : null };
}
async function sendAll(m, keep) {
  const rec = m.rec, me = app, g = pads().find(p => sig(p) === rec.sig); if (!g) return;
  if (keep && calReady(rec) && rec.cal.trial) { try { await doSave(m); } catch (e) { return show(m, "sum", `Stopped, nothing was sent. Saving to the controller failed: ${e.message}`); } if (m.closed) return; }
  try {
    const cal = calFile(rec), pdf = makeReport(g, rec, m.scope), files = [pdf, ...(cal ? [cal] : [])].map(f => ({ name: f.name, type: f.blob.type, blob: f.blob }));
    if (!sends(rec)) {
      download(pdf.blob, pdf.name); if (cal) { busy(m, "Downloading…"); await calWait(400); download(cal.blob, cal.name); }
      m.files = files.map(f => f.name); return show(m, "done");
    }
    m.key ||= `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;    // ticket added on this screen: no key yet
    const t = rec.ticket; busy(m, `Sending to ticket #${t.number}…`);
    const r = await inTime(Promise.resolve(me.send({ key: m.key, ticket: t.number, ticketId: t.id, subject: `Controller test: ${verdict(rec, m.scope)}`, note: noteText(g, rec, m.scope), files, results: resultData(g, rec, m.scope) })), SEND_MS, "The toolkit didn't answer. Check the ticket before sending again");
    m.warn = r?.warning ? String(r.warning) : "";
    if (app !== me) return; if (m.closed) return me.toast(`Results sent to ticket #${t.number}`); m.files = files.map(f => f.name); show(m, "sent");
  } catch (e) { const say = `Not sent: ${e.message}`; if (app !== me) return; if (m.closed) me.toast(say, "error"); else show(m, "sum", say); }
}

/* ---------- Xbox calibration (through the Xbox helper, see gp-helper.js) ----------
   Different from the DualSense: starting erases the old calibration, and the controller saves the new one by itself. No trial, no undo. */
const XB_PACE_S = 2.4, XB_FAST = 1 / 1.2;                          // the guide ring goes round once per 2.4 s; faster than one turn per 1.2 s = "Slower!"
const XB_TURNS = 6, isXb = rec => rec.auto === "xbox" && !rec.odd, xReady = rec => rec.x?.st === "ok";
const SWAP_MS = 125000;                                            // how long a controller may take to change hands
// While it's borrowed, Windows' version of the controller disappears and ours takes its place (and the other way around). Keep the results.
function carryResults(rec) {
  app.carry = { until: performance.now() + SWAP_MS, ticket: rec.ticket, x: xReady(rec) ? rec.x : null, strict: rec.strict, mode: rec.mode, inputs: Object.fromEntries(rec.inputs.map(q => [q.role, [q.count, q.max]])),
    sticks: rec.sticks.map(s => s && { zero: s.zero, round: s.round, bins: s.bins, roll: s.roll }) };
}
function takeCarried(rec) {
  const c = app.carry; if (!c || !isXb(rec)) return;
  app.carry = null; if (performance.now() > c.until) return;
  for (const q of rec.inputs) if (c.inputs[q.role]) [q.count, q.max] = c.inputs[q.role];
  rec.sticks.forEach((s, k) => { if (s && c.sticks[k]) Object.assign(s, c.sticks[k]); });
  rec.strict = c.strict; rec.mode = c.mode; rec.x = c.x; rec.ticket = c.ticket;
  rec.mute = true;                                                 // the button that started this may still be down
}
// Is the helper there, and is a controller on the cable? Then go straight on; otherwise show the setup steps.
async function findXbox(m) {
  const me = app; busy(m, "Looking for the Xbox helper…");
  let list = null, err = "";
  try { list = await helperList(); } catch (e) { err = e.message; }
  if (app !== me || m.closed) return;
  m.helper = list; m.polled = performance.now();
  if (Array.isArray(list) && list.length === 1) return borrowXbox(m, list[0].bus);
  show(m, "xsetup", err);
}
async function borrowXbox(m, bus) {
  const me = app, rec = m.rec;
  busy(m, "Borrowing the controller from Windows. It'll disconnect for a moment. This can take up to 30 seconds…");
  carryResults(rec); me.swap = performance.now();
  try {
    const dev = await helperTake(bus), x = await openXbox(dev);
    if (app !== me) { x.close(); return; }
    x.onlost = () => { me.usb = me.usb.filter(o => o !== x); };
    if (app.menu) closeMenu();
    me.usb.push(x); me.sel = x.pad.index; me.resume = x.pad.index;                              // the menu opens again on the borrowed one
  } catch (e) { me.swap = 0; if (app === me) { const s = "Couldn't borrow the controller: " + e.message; if (m.closed) app.toast(s, "error"); else show(m, "xsetup", s); } }
}
function returnXbox(rec) {
  carryResults(rec); app.swap = performance.now(); const u = rec.usb;
  closeMenu(); u.close(); app.toast("Giving the controller back to Windows. Press a button on it in a few seconds.");
}
// The setup screen notices by itself when the helper shows up.
function pollHelper(m, now) {
  if (m.scr !== "xsetup" || m.busy || m.polling || now - (m.polled || 0) < 2500) return;
  m.polling = true;
  helperList().catch(() => []).then(list => {
    m.polling = false; m.polled = performance.now();
    if (m.closed || m.scr !== "xsetup" || m.busy) return;
    if (JSON.stringify(list) !== JSON.stringify(m.helper)) { m.helper = list; m.note = ""; m.v++; }
  });
}
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; } catch { /* no permission: the old way */ }
  const e = document.createElement("textarea"), had = document.activeElement; e.value = t; e.style.cssText = "position:fixed;opacity:0"; document.body.append(e); e.select();
  let ok = false; try { ok = document.execCommand("copy"); } catch { /* says so on screen */ }
  e.remove(); had?.focus?.(); return ok;
}
function xSetupHtml(m, note) {
  const old = m.helper === "old", h = old ? null : m.helper, one = h?.length === 1;
  const state = old ? `<div class="gp-note"><b>The helper on this PC needs an update.</b> Do the steps below once more.</div>` : !h ? "" : one ? `<div class="gp-note"><b>Helper is running and it sees the controller ✓</b></div>` : `<div class="gp-note"><b>Helper is running ✓</b> ${h.length ? "More than one Series controller is plugged in. Leave only one." : "No Xbox Series controller on a USB cable yet. Older Xbox controllers can't calibrate their sticks."}</div>`;
  return `<h3>Xbox calibration setup</h3><p>Windows keeps web pages away from Xbox controllers. A small helper program gets around that. You only set it up once on each PC.</p>${note}${state}`
    + (h ? "" : `<ol class="gp-list">${m.own ? `<li>Click <b>Copy file contents</b>.</li>
      <li>Open <b>Notepad</b> with an empty page and press <b>Ctrl + V</b>.</li>
      <li>Press <b>Ctrl + Shift + S</b>. Pick <b>Desktop</b>, type this name with the quotes, and click <b>Save</b>:<br><code>"Xbox Helper Setup.bat"</code></li>
      <li>Open the file from your desktop and click <b>Yes</b> when Windows asks for permission.</li>` : `<li>Click <b>Download helper</b>. If the browser warns about the file, choose <b>Keep</b>.</li>
      <li>In your Downloads folder, right-click the file and choose <b>Properties</b>. If there's an <b>Unblock</b> box at the bottom, tick it and click <b>OK</b>.</li>
      <li>Open the file and click <b>Yes</b> when Windows asks for permission. If a blue box blocks it, click <b>More info</b>, then <b>Run anyway</b>.</li>`}
      <li>Press <b>Enter</b> and wait for it to say <b>Done</b>. If it says to restart the PC, restart.</li>
      <li>Come back here with the controller on a USB cable. This page notices the helper by itself. If the browser asks to reach other apps on this device, click <b>Allow</b>.</li></ol>
      <p class="gp-dim">It installs usbipd-win, a free program that lends USB devices to other programs, and keeps the helper running in the background with no window. While it borrows the controller it pauses two Windows Xbox services for a few seconds. The controller works normally in games when you aren't calibrating. To remove it all, run the same file again and type R.</p><p class="gp-dim">Already set it up on this PC? If it's a laptop, plug it in and turn off Energy Saver, which can keep the helper from starting. Otherwise restart the PC. If this screen still doesn't notice it, run the file again.</p>`)
    + `<div class="gp-acts">${one ? mBtn("xtake", "Continue", { main: true }) : ""}${h ? "" : m.own ? mBtn("hcopy", "Copy file contents", { main: true }) + mBtn("hown", "Download it instead") : mBtn("hdownload", "Download helper", { main: true }) + mBtn("hown", "Make the file myself")}${mBtn("home", "Back")}</div>`;
}

async function loadX(rec) {
  const me = app; rec.x = { st: "reading" };
  try {
    const r = await rec.usb.read(3);
    rec.x = { st: "ok", serial: rec.usb.serial, version: rec.usb.version, now: r.sticks, busy: r.status !== 0, first: null, firstZero: null };
  } catch (e) {
    rec.x = { st: "bad", why: e.refused ? "This model can't calibrate its sticks. Only Series controllers (Share button in the middle) can." : e.silent ? "This controller didn't answer. Its firmware is probably too old: update it in the Xbox Accessories app." : "Couldn't read the calibration: " + e.message };
  } finally { if (app && app === me && app.menu?.rec === rec) app.menu.v++; }
}
async function runX(m) {
  const rec = m.rec, x = rec.x, usb = rec.usb; let k = 0, started = false;
  const alive = () => { if (m.closed || usb.dead) throw Object.assign(new Error("The controller was disconnected"), { stopped: true }); };
  try {
    busy(m, "Hands off the sticks. Measuring them first…");
    const before = await measure(m, 1200), old = x.now;
    if ((await usb.read(3)).status) { x.busy = true; return show(m, "home", "An earlier calibration never finished. Unplug the controller, take the batteries out for a few seconds, then try again."); }
    for (k = 0; k < 2; k++) {
      alive(); busy(m, "Starting…"); started = true;
      await usb.start(k + 1);
      if (!x.first) { x.first = old; x.firstZero = before; }
      Object.assign(m, { step: k, cw: 0, ccw: 0, lastA: null, t0: performance.now(), moved: performance.now(), wrong: 0, saving: false, stopped: false }); show(m, "xroll");
      m.stop = () => { m.stopped = true; };
      for (let seen = false, end = 0; ;) {
        const { status } = await usb.read(k + 1), now = performance.now(); alive();
        if (m.stopped) throw Object.assign(new Error("Stopped"), { stopped: true });
        seen = seen || !!status; m.saving = status === 0x10;
        if (seen && !status) break;
        if (!seen && now - m.t0 > 5000) throw new Error("The controller didn't start calibrating");
        if (m.cw >= XB_TURNS && m.ccw >= XB_TURNS) { end = end || now; if (now - end > 20000) throw new Error("The controller didn't finish after all the turns"); }
        if (now - m.moved > 180000) throw new Error("Nothing moved for three minutes");
        await calWait(250);
      }
      busy(m, "Saved. Let go of the stick…"); await calWait(1200);
    }
    busy(m, "Checking the result. Keep your hands off the sticks…");
    const now = (await usb.read(3)).sticks; alive();
    if (!now[0] || !now[1]) throw new Error("The controller finished without storing a calibration");
    x.now = now; x.busy = false; rec.stick = "default"; newZero(rec, await measure(m, 1500));
    m.before = before; show(m, "xresult");
  } catch (e) {
    const say = `${e.stopped ? "Calibration stopped" : e.message}.${started ? ` The ${k ? "right" : "left"} stick is on factory defaults until a calibration finishes. Unplug the controller, take the batteries out for a few seconds, then run it again.` : ""}`;
    if (started && !usb.dead) x.busy = true;
    if (!m.closed) show(m, "home", say); else app?.toast(say, "error");
  }
}
function countTurns(m, p, now) {
  if (!p || Math.hypot(...p) < 0.85) { m.lastA = null; return; }
  const a = Math.atan2(p[1], p[0]);
  if (m.lastA !== null) {
    let d = a - m.lastA; if (d > Math.PI) d -= 2 * Math.PI; if (d < -Math.PI) d += 2 * Math.PI;
    if (Math.abs(d) < 0.02) return;                                // jitter; keep the old angle so a slow roll still adds up
    m.moved = now;
    const first = m.cw < XB_TURNS, part = Math.abs(d) / (2 * Math.PI);
    // speed over the last 0.6 s, in turns per second
    (m.spd ||= []).push([now, part]); while (m.spd.length && now - m.spd[0][0] > 600) m.spd.shift();
    if (m.spd.reduce((a, q) => a + q[1], 0) / 0.6 > XB_FAST) m.fastAt = now;
    if (d > 0 === first) { m.wrong = 0; if (first) m.cw += part; else m.ccw += part; } else m.wrong += part;
  }
  m.lastA = a;
}
// Which stick, which way, how far: all of it drawn, so nobody has to read it.
function rollHtml(m) {
  const L = LAYOUTS.xbox, k = m.step, side = k ? "Right" : "Left";
  return `<ol class="gp-steps">${[["Left", "↻"], ["Left", "↺"], ["Right", "↻"], ["Right", "↺"]].map(([n, a]) => `<li>${n} <b>${a}</b></li>`).join("")}</ol>
    <div class="gp-roll" data-way="cw">
      <figure><svg viewBox="30 95 940 640" role="img" aria-label="${side} stick highlighted"><path class="gp-body-line" d="${bodyPath(L.body)}"/>
        ${L.sticks.map(([x, y], i) => `<g transform="translate(${x} ${y})" class="${i === k ? "gp-pick-me" : "gp-not-me"}"><circle r="104" class="gp-halo"/><circle r="82" class="gp-knob"/><text y="26" text-anchor="middle">${i ? "R" : "L"}</text></g>`).join("")}</svg><figcaption>${side.toUpperCase()} stick</figcaption></figure>
      <figure><svg viewBox="-130 -130 260 260" role="img" aria-label="Direction to roll"><g class="gp-dial"><circle class="gp-dial-track" r="116" pathLength="${XB_TURNS}" stroke-dasharray=".94 .06" transform="rotate(-90)"/><circle class="gp-dial-fill" r="116" pathLength="${XB_TURNS}" transform="rotate(-90)" stroke-dasharray="0 ${XB_TURNS}"/>
        </g><circle class="gp-plot-well gp-dial-well" r="58"/><g class="gp-dial"><g class="gp-pace" style="animation-duration:${XB_PACE_S}s"><circle class="gp-pace-dot" cx="0" cy="-58" r="17"/></g></g><circle class="gp-dial-dot" r="15"/></svg><figcaption data-way-text></figcaption></figure>
    </div>
    <div class="gp-roll-say" role="status"></div><p class="gp-roll-tip">Push the stick to the edge and keep up with the moving ring, no faster. Don't unplug the controller.</p><div class="gp-acts">${mBtn("stop", "Stop")}</div>`;
}
function paintRoll(m, p) {
  const c = m.card, q = x => c.querySelector(x), first = m.cw < XB_TURNS, at = first ? m.cw : Math.min(XB_TURNS, m.ccw), done = !first && at >= XB_TURNS, off = m.wrong > 0.2 && !done && !m.saving;
  const box = q(".gp-roll"), way = m.saving ? "save" : first ? "cw" : "ccw";
  if (box.dataset.way !== way) box.dataset.way = way;
  box.classList.toggle("gp-off", off);
  const fast = !off && !done && !m.saving && performance.now() - (m.fastAt || -1e9) < 1500;
  box.classList.toggle("gp-fast", fast);
  q(".gp-dial-fill").setAttribute("stroke-dasharray", `${at.toFixed(2)} ${XB_TURNS}`);
  const dot = q(".gp-dial-dot"); dot.setAttribute("cx", (clamp(p[0], -1, 1) * 58).toFixed(1)); dot.setAttribute("cy", (clamp(p[1], -1, 1) * 58).toFixed(1));
  setText(q("[data-way-text]"), m.saving ? "Saving" : first ? "Clockwise ↻" : "Counter-clockwise ↺");
  setText(q(".gp-roll-say"), m.saving ? "Saving…" : off ? "Other way!" : fast ? "Slower!" : done ? "Almost done, keep rolling" : `${Math.min(XB_TURNS, Math.floor(at + 0.02))} of ${XB_TURNS} turns`);
  const now = m.step * 2 + (first ? 0 : 1);
  c.querySelectorAll(".gp-steps li").forEach((li, i) => { li.className = i < now ? "gp-did" : i === now ? "gp-doing" : ""; });
}
const xNums = v => v || ["-", "-", "-", "-"], X_HEAD = ["Left", "Right", "Bottom", "Top"];
function xFile(rec) {
  const x = rec.x, set = v => ({ left: v[0], right: v[1] });
  return jsonFile(`Xbox calibration - ${x.serial || "unknown"} - ${stamp()}.json`, { type: "xbox-stick-calibration", version: 1, controller: "Xbox Series X|S Controller", serial: x.serial, firmware: x.version, date: new Date().toISOString(), order: X_HEAD,
    calibrations: [...(x.first ? [{ label: "Before", values: set(x.first) }] : []), { label: x.first ? "After" : "Current", values: set(x.now) }] });
}

/* what each screen says */
const mBtn = (act, text, o = {}) => `<button type="button" class="btn ${o.main ? "primary" : ""}" data-m="${act}" ${o.main ? "data-main" : ""} ${o.off ? "disabled" : ""} ${o.val !== undefined ? `data-val="${o.val}"` : ""}>${text}</button>`;
const mRow = (act, title, sub, o = {}) => `<button type="button" class="gp-row" data-m="${act}" ${o.off ? "disabled" : ""} ${o.val !== undefined ? `data-val="${o.val}"` : ""}><b>${title}</b>${sub ? `<span>${sub}</span>` : ""}</button>`;
const CAL_HEAD = ["Left", "Top", "Right", "Bottom", "Center X", "Center Y"], CAL_PICK = [["LL", "LT", "LR", "LB", "LX", "LY"], ["RL", "RT", "RR", "RB", "RX", "RY"]];
const calNums = (nums, k) => CAL_PICK[k].map(key => nums[CAL_KEYS.indexOf(key)]);
const calTable = (a, b, la, lb) => `<table class="gp-table"><tr><th></th><th></th>${CAL_HEAD.map(h => `<th>${h}</th>`).join("")}</tr>${[0, 1].map(k => `<tr><td rowspan="2"><b>${k ? "Right" : "Left"}</b></td><td>${la}</td>${calNums(a, k).map(n => `<td>${n}</td>`).join("")}</tr><tr><td>${lb}</td>${calNums(b, k).map((n, i) => `<td class="${n !== calNums(a, k)[i] ? "gp-diff" : ""}">${n}</td>`).join("")}</tr>`).join("")}</table>`;
const openItems = rec => results(rec).filter(r => r.open).map(r => r.name);
const backups = rec => (calReady(rec) ? (calBackups()[rec.cal.id] || []).filter(b => validCal(b?.nums)) : []);
const wornText = rec => rec.sticks.map((s, k) => (s?.zero?.level ? `${k ? "Right" : "Left"} stick: ${s.zero.bad.join(", ")}` : "")).filter(Boolean).map(esc).join("<br>");
function menuHtml(m) {
  if (!m.busy && (m.scr === "ticket" || m.scr === "tcheck")) return ticketHtml(m);
  if (!m.rec) return `<div class="gp-wait" role="status"><i class="gp-spin"></i><b>${esc(m.busy)}</b></div>`;
  const rec = m.rec, c = rec.cal, why = calWhy(rec), xb = isXb(rec);
  const head = (t, sub = "") => `<h3>${t}</h3>${sub ? `<p>${sub}</p>` : ""}`, note = m.note ? `<div class="gp-note" role="status">${esc(m.note)}</div>` : "";
  if (m.busy) return `<div class="gp-wait" role="status"><i class="gp-spin"></i><b>${esc(m.busy)}</b></div>`;
  switch (m.scr) {
    case "home": return head("Controller menu", esc(niceName(rec.sig.split("|")[1])) + (calReady(rec) && c.serial ? ` · ${esc(c.serial)}` : "")) + note
        + (c?.trial ? `<div class="gp-note">There's a trial calibration on this controller. It isn't saved yet. ${mBtn("result", "Save or undo it")}</div>` : "")
        + `<div class="gp-rows">` + mRow("calibrate", "1. Calibrate", xb ? "Erases the old one, learns a new one, saves it" : isDs5(rec) ? "Save the current one, quick, full or go back to an old one" : isDs4(rec) ? "Quick, full or undo" : esc(why), { off: !xb && !isSony(rec) })
        + mRow("firmware", "2. Firmware update", xb ? "Opens Microsoft's app page" : rec.touch ? "Opens Sony's app page" : "Where to get it") + sendRow("3") + addRow()
        + `</div><div class="gp-acts">${mBtn("close", "Close")}</div>`;
    case "cal": {
      const off = !!why, stale = !off && c.old, no = off || stale, ps4 = isDs4(rec), connect = !rec.touch.dev && !["none", "bt"].includes(rec.touch.st);
      return head("Calibrate", c?.serial ? `Serial ${esc(c.serial)}` : "") + note
        + (connect ? `<div class="gp-note">Calibration needs the controller connected. ${mBtn("connect", "Connect controller")}<br><span class="gp-dim">Your browser opens its own list for this, and that list needs the mouse. ${esc(rec.touch.err)}</span></div>` : off ? `<div class="gp-note">${esc(why)}</div>` : stale ? `<div class="gp-note">This controller's firmware is from ${esc(c.built)}. Update it before calibrating.</div>` : c.trial ? `<div class="gp-note">There's a trial calibration on this controller. It isn't saved yet. ${mBtn("result", "Save or undo it")}</div>` : "")
        + `<div class="gp-rows">` + mRow("savefile", "1. Save current calibration", ps4 ? "PS4 controllers don't share their numbers" : "Downloads a backup file", { off: off || ps4 }) + mRow("quick", "2. Quick calibration", "Re-centers both sticks in a few seconds", { off: no })
        + mRow("full", "3. Full calibration", "Re-centers, then sets the full range", { off: no }) + (ps4 ? mRow("undo", "4. Undo the new calibration", c?.trial ? "Restarts the controller" : "Only possible until you save the new one", { off: no || !c.trial }) : mRow("restore", "4. Go back to an old calibration", "Pick a saved one or import a file", { off: no }))
        + `</div><div class="gp-acts">${mBtn("home", "Back")}</div>`;
    }
    case "alldone": { const v = verdict(rec, "all"); return head("All tests done", `Result: <span class="gp-tag gp-l${v === "FAILED" ? 2 : results(rec).some(r => r.st === "warn") ? 1 : 0}">${v}</span>`)
        + `<div class="gp-rows">` + mRow("close", "1. Continue testing") + sendRow("2") + mRow("calibrate", "3. Calibrate", !xb && !isSony(rec) ? esc(why) : "", { off: !xb && !isSony(rec) }) + addRow() + `</div>`; }
    case "after": return head("Calibration saved ✓", "Circularity was cleared, so run it again to check the edges.") + note + nextRows();
    case "xsetup": return xSetupHtml(m, note);
    case "xwarn": return head("Calibrate", "<b>This can't be undone.</b>") + note + `<ul class="gp-list"><li>The old calibration is <b>erased as soon as you start</b>.</li><li>The new one saves by itself. There's no trial and no going back.</li><li>If you stop halfway, that stick runs on factory defaults until you finish.</li></ul><p>Each stick gets ${XB_TURNS} slow turns clockwise, then ${XB_TURNS} the other way. Start with your hands off the sticks.</p>${xReady(rec) ? "" : `<div class="gp-note">${esc(why)}</div>`}${rec.x?.busy ? `<div class="gp-note">An earlier calibration never finished. Unplug the controller and take the batteries out for a few seconds first.</div>` : ""}
      <div class="gp-acts">${mBtn("xstart", "Erase and calibrate", { main: xReady(rec), off: !xReady(rec) })}${mBtn("home", "Back")}</div>`;
    case "xroll": return rollHtml(m);
    case "xresult": { const b = m.before, worn = wornText(rec);
      return head("Calibration saved ✓", "Circularity was cleared, so run it again to check the edges.") + `<table class="gp-table gp-words"><tr><th></th><th>Before</th><th>After</th></tr>${rec.sticks.map((s, k) => `<tr><td><b>${k ? "Right" : "Left"}</b></td><td>${esc(zeroText(b[k]))}</td><td>${s.zero ? `<span class="gp-tag gp-l${s.zero.level}">${["PASS", "SLIGHT", "FAIL"][s.zero.level]}</span> ` : ""}${esc(zeroText(s.zero))}</td></tr>`).join("")}</table>`
        + (worn ? `<div class="gp-note"><b>Still off after calibrating.</b> The stick is probably worn.</div>` : "") + nextRows(); }
    case "hands": return head(m.kind === "quick" ? "Quick calibration" : "Full calibration", m.kind === "quick" ? "Let go of both sticks and leave the controller alone until it's done." : "First you'll flick both sticks into each corner, then roll them around the edge. Start with your hands off the sticks.")
      + `<p class="gp-dim">Nothing is saved to the controller until you say so.</p><div class="gp-acts">${mBtn("start", "Start", { main: true })}${mBtn("cal", "Back")}</div>`;
    case "corner": return head(`Corner ${m.step + 1} of 4`, `Push both sticks to the <b>${CORNERS[m.step][0]}</b>, then let go.`)
      + `<div class="gp-minis">${rec.sticks.map((s, k) => (s ? miniStick(k, CORNERS[m.step]) : "")).join("")}</div><div class="gp-acts">${mBtn("next", "Continue", { main: true, off: true })}${mBtn("stop", "Cancel")}</div>`;
    case "range": return head("Roll the edge", "Roll both sticks slowly around the edge: two full turns one way, then two the other way. Keep going even if a count seems stuck.")
      + `<div class="gp-minis">${rec.sticks.map((s, k) => (s ? miniStick(k) : "")).join("")}</div><div class="gp-acts">${mBtn("next", "Done", { main: true, off: true })}${mBtn("stop", "Cancel")}</div>`;
    case "result": {
      const worn = wornText(rec), b = c.lastBefore || [];
      return head(c.trial ? "Try it before you save it" : "Nothing changed", c.trial ? "This is only a trial. It's lost when the controller powers off unless you save it. Circularity needs a new test." : "The numbers are the same as what's saved on the controller.") + note
        + `<table class="gp-table gp-words"><tr><th></th><th>Before</th><th>After</th></tr>${rec.sticks.map((s, k) => (s ? `<tr><td><b>${k ? "Right" : "Left"}</b></td><td>${esc(zeroText(b[k]))}</td><td>${s.zero ? `<span class="gp-tag gp-l${s.zero.level}">${["PASS", "SLIGHT", "FAIL"][s.zero.level]}</span> ` : ""}${esc(zeroText(s.zero))}</td></tr>` : "")).join("")}</table>`
        + (worn ? `<div class="gp-note"><b>Still off after calibrating.</b> The stick is probably worn, so saving this won't fix it for long.</div>` : "")
        + `<div class="gp-acts">${c.trial ? mBtn("keep", "Keep testing", { main: true }) + mBtn("save", "Save permanently") + mBtn("undo", "Undo") : mBtn("cal", "Back", { main: true })}</div>`;
    }
    case "restore": {
      const list = [...m.files, ...backups(rec)]; m.list = list;
      return head("Go back to an old calibration", list.length ? "Pick one. You'll see the numbers before anything changes." : "No backups of this controller on this computer yet.") + note
        + `<div class="gp-rows">${list.map((b, i) => mRow("pick", esc(when(b.at)), esc(b.note) + (sameCal(b.nums, c.now) ? " · on the controller now" : ""), { val: i })).join("")}</div>
        <div class="gp-acts">${mBtn("import", "Import a file")}${mBtn("cal", "Back")}</div>`;
    }
    case "confirm": {
      const b = m.pickd;
      return head("Load this calibration?", `${esc(when(b.at))}, ${esc(b.note)}`) + (b.id && b.id !== c.id && b.id !== c.serial ? `<div class="gp-note"><b>This came from a different controller</b> (${esc(b.id)}). Its numbers won't fit this one.</div>` : "")
        + calTable(c.now, b.nums, "Now", "New") + `<p class="gp-dim">Loads as a trial first. Keep your hands off the sticks.</p><div class="gp-acts">${mBtn("load", "Load it", { main: true })}${mBtn("restore", "Back")}</div>`;
    }
    case "firmware": {
      const link = (u, t) => `<a class="btn primary" data-main href="${u}" target="_blank" rel="noopener">${t}</a>`;
      return head("Firmware update") + note + (calReady(rec) && isDs5(rec) ? fwHtml(rec) : rec.usb ? `<p>This controller is on <b>${esc(rec.usb.version)}</b>. Calibration needs a recent version, 5.23 is known to work.</p>` : "")
        + (rec.touch?.pid === 0x05c4 || rec.touch?.pid === 0x09cc ? `<p>Sony doesn't offer firmware updates for the DualShock 4.</p><div class="gp-acts">`
          : rec.touch ? `<p>Sony's free Windows app, PlayStation Accessories, updates it over USB. Close this page while it runs.</p><div class="gp-acts">${link("https://controller.dl.playstation.net/controller/lang/gb/2100004.html", "Open Sony's page")}`
          : xb ? `<p>Microsoft's free Xbox Accessories app updates it over USB. It can also calibrate the sticks on many Xbox controllers.${rec.usb ? " Click Give back to Windows on the main screen first." : ""}</p><div class="gp-acts">${link("https://www.xbox.com/accessories-app", "Open Xbox's page")}`
          : `<p>Updates for this controller come from its maker's own app, or from the console it belongs to.</p><div class="gp-acts">`) + mBtn("home", "Back") + `</div>`;
    }
    case "left": {
      const all = results(rec, m.scope).filter(r => r.open), none = all.filter(r => r.st === "none"), to = sends(rec) ? "Send" : "Download";
      return head(`${all.length} not finished`, "Do you want to keep testing first?") + `<div class="gp-chips">${all.map(r => chip(r.name)).join("")}</div><div class="gp-rows">` + mRow("close", "1. Continue testing")
        + (none.length ? mRow("untested", `2. ${to} it. Untested = FAIL`, `Shows as "${NO_INPUT}" on the report`, { val: 1 }) + mRow("untested", `3. ${to} it. Untested = POTENTIAL ISSUE`, `Shows as "${MAYBE}" on the report`, { val: 0 }) : mRow("untested", `2. ${to} it anyway`, "", { val: +rec.strict })) + (to === "Download" ? addRow() : "") + `</div>`;
    }
    case "sum": {
      const v = verdict(rec, m.scope), file = !!calFile(rec), snd = sends(rec), go = snd ? "Send" : "Download";
      return head(snd ? "Send to RepairShopr?" : "Download the results?", snd ? `Ticket <b>${ticketName(rec.ticket)}</b>${rec.ticket.subject ? `<br>${esc(rec.ticket.subject)}` : ""}` : "") + (note && note + (app.pdf?.rec === rec ? `<div class="gp-acts gp-tight"><a class="btn" href="${app.pdf.url}" target="_blank" rel="noopener">Open the PDF</a></div>` : ""))
        + `<ul class="gp-list"><li>${m.scope === "sticks" ? "Sticks only" : "All results"}: <span class="gp-tag gp-l${v === "FAILED" ? 2 : v === "PASSED" ? 0 : 1}">${v}</span></li><li>${snd ? "Adds a note to the ticket · PDF report sent for filing" : "Test report (PDF)"}</li>${file && !snd ? `<li>Calibration file</li>` : ""}</ul>`
        + (c?.trial ? `<div class="gp-note"><b>The calibration on this controller isn't saved yet.</b>${wornText(rec) ? `<br>Still off after calibrating:<br>${wornText(rec)}` : ""}</div>` : "")
        + `<div class="gp-acts">${c?.trial ? mBtn("sendsave", `Save calibration and ${go.toLowerCase()}`, { main: true }) + mBtn("sendgo", `${go} without saving it`) : mBtn("sendgo", go, { main: true })}${canAdd(rec) ? mBtn("addticket", "Upload to a ticket instead") : ""}${mBtn("home", "Back")}</div>`;
    }
    case "sent": return head("Sent ✓", `The results are on ticket <b>${ticketName(rec.ticket)}</b>.`) + (m.warn ? `<div class="gp-note">${esc(m.warn)}</div>` : "") + `<div class="gp-acts">${mBtn("close", "Close", { main: true })}${app.pdf ? `<a class="btn" href="${app.pdf.url}" target="_blank" rel="noopener">Open the PDF</a>` : ""}</div>`;
    case "done": return head("Done ✓") + `<ul class="gp-list">${m.files.map(f => `<li>${esc(f)}</li>`).join("")}</ul><p class="gp-dim">Files missing? Chrome may be asking to allow more than one download, near the address bar.</p><div class="gp-acts">${mBtn("close", "Close", { main: true })}${app.pdf ? `<a class="btn" href="${app.pdf.url}" target="_blank" rel="noopener">Open the PDF</a>` : ""}</div>`;
  }
  return "";
}
const sendRow = (n, scope = "all") => (sends(menuRec()) ? mRow("send", `${n}. Send ${scope === "sticks" ? "joystick results only" : "results"} to RepairShopr`, `Ticket ${ticketName(menuRec().ticket)}`, { val: scope }) : mRow("send", `${n}. Download ${scope === "sticks" ? "joystick results only" : "results"}`, "PDF", { val: scope }));
const nextRows = () => `<div class="gp-rows gp-next">${mRow("close", "1. Continue testing")}${sendRow("2").replace("Send results", "Send all results").replace("Download results", "Download all results")}${sendRow("3", "sticks")}${addRow()}</div>`;
function ticketHtml(m) {
  const note = m.note ? `<div class="gp-note" role="status">${esc(m.note)}</div>` : "", t = m.found, r = m.rs || { st: "loading", list: [] };
  if (m.scr === "tcheck") return `<h3>Is this the right ticket?</h3><div class="gp-found"><b>${ticketName(t)}</b><span>${esc([t.subject, t.status].filter(Boolean).join(" · "))}</span></div><div class="gp-acts">${mBtn("tyes", "Yes, use it", { main: true })}${mBtn("ticket", "No, go back")}</div>`;
  return `<h3>Which ticket is this for?</h3>${note}` + (r.st === "loading" ? `<div class="gp-wait gp-tight" role="status"><i class="gp-spin"></i><b>Getting the open Game Controller tickets…</b></div>`
      : r.st === "bad" ? `<div class="gp-note">Couldn't get the ticket list: ${esc(r.why)} ${mBtn("treload", "Try again")}</div>`
      : r.list.length ? `<div class="gp-rows gp-pickme">${r.list.map((x, i) => mRow("tpick", ticketName(x) + (menuRec()?.ticket?.number === x.number ? " ✓" : ""), esc([x.subject, x.status].filter(Boolean).join(" · ")), { val: i })).join("")}</div>` : `<p class="gp-dim">No open Game Controller tickets right now.</p>`)
    + `<div class="gp-num"><label>Or type a ticket number<input data-num id="gp-num" data-draft="1" inputmode="numeric" autocomplete="off" maxlength="11" value="${esc(m.num)}"></label>
      <div class="gp-keypad" role="group" aria-label="Number pad">${[..."789456123"].map(d => mBtn("tkey", d, { val: d })).join("")}${mBtn("tkey", "⌫", { val: "back" })}${mBtn("tkey", "0", { val: 0 })}${mBtn("tfind", "OK")}</div></div>
      <div class="gp-acts">${mBtn("tskip", "Skip: download results instead", { main: true })}</div>`;
}
const miniStick = (k, corner) => `<div class="gp-mini" data-mini="${k}"><svg viewBox="-112 -112 224 224" aria-hidden="true"><circle class="gp-plot-well" r="100"/><circle class="gp-plot-ring" r="100"/>${corner ? `<circle class="gp-aim" cx="${corner[1] * 66}" cy="${corner[2] * 66}" r="20"/>` : ""}<circle class="gp-plot-dot" r="10"/></svg><b>${k ? "Right" : "Left"}</b><span></span></div>`;

// Chrome and Edge count a controller button as a click. A browser that doesn't would silently block new windows, so say so.
function blocked(m) {
  if (!navigator.userActivation || navigator.userActivation.isActive) return false;
  show(m, m.scr, "This browser didn't accept that from the controller. Click it with the mouse, or use Chrome or Edge."); return true;
}
function menuAct(act, val) {
  const m = app?.menu; if (!m || m.busy) return;
  const rec = m.rec, needsMouse = () => blocked(m);
  switch (act) {
    case "close": case "keep": return closeMenu();
    case "home": case "restore": case "cal": return show(m, act);
    case "result": return show(m, act);
    case "calibrate": if (!isXb(rec)) return show(m, "cal"); if (rec.usb) return show(m, "xwarn"); return void findXbox(m);
    case "send": m.scope = val || "all"; return startSend(m);
    case "untested": rec.strict = val === "1"; { const b = app.body.querySelector("[data-strict]"); if (b) b.checked = rec.strict; } return show(m, "sum");
    case "sendgo": return void sendAll(m, false);
    case "sendsave": return void sendAll(m, true);
    case "ticket": if (m.scr === "sum") m.next = "sum"; return askTicket(m);
    case "treload": loadTickets(m); m.v++; return;
    case "addticket": if (!canAdd(rec)) return; m.next = m.scr; return askTicket(m);   // back to this screen afterwards, now with Send
    case "tpick": return gotTicket(m, m.rs.list[val]);
    case "tyes": return gotTicket(m, m.found);
    case "tfind": return void findNumber(m);
    case "tkey": { m.num = val === "back" ? m.num.slice(0, -1) : (m.num + val).slice(0, 10); const e = m.card.querySelector("[data-num]"); if (e) e.value = m.num; return; }
    case "tskip": {                                                // skipped: this controller downloads its results instead, until it's replugged
      const r = m.rec || m.forRec; if (r && r.ticket === undefined) r.ticket = null; app.view = null;
      if (!m.rec) return closeMenu();
      const n = m.next; m.next = ""; return n === "send" ? startSend(m) : show(m, n || "home");
    }
    case "firmware": loadLatest(m); return show(m, act);
    case "connect": if (!needsMouse()) askTouch(rec.touch).then(() => m.v++); return;
    case "savefile": return show(m, "cal", `Downloaded: ${saveCalFile(rec.cal)}`);
    case "xtake": return void borrowXbox(m, m.helper[0].bus);
    case "hown": m.own = !m.own; return show(m, "xsetup");
    case "hcopy": return copyText(HELPER_BAT).then(ok => { if (!m.closed) show(m, "xsetup", ok ? "Copied ✓ Now paste it into Notepad." : "The browser didn't allow copying. Use Download it instead."); });
    case "hdownload": download(new Blob([HELPER_BAT], { type: "application/octet-stream" }), HELPER_NAME); return show(m, "xsetup", `Downloaded: ${HELPER_NAME}. Open it to install.`);
    case "xstart": return void runX(m);
    case "quick": case "full": m.kind = act; return show(m, "hands");
    case "start": return void runCal(m, m.kind === "quick" ? "Before quick calibration" : "Before full calibration", hid => (m.kind === "quick" ? quickJob : fullJob)(m, hid));
    case "next": return m.go?.();
    case "stop": return m.stop?.();
    case "save": return void savePermanently(m);
    case "undo": return void undoCal(m);
    case "pick": m.pickd = m.list[val]; return show(m, "confirm");
    case "load": return void runCal(m, "Before restore", hid => { busy(m, "Loading…"); return hid.write(m.pickd.nums); });
    case "import": {
      if (needsMouse()) return;
      const f = document.createElement("input"); f.type = "file"; f.accept = ".json,application/json";
      f.onchange = async () => { try { m.files = readCalFile(await f.files[0].text()); show(m, "restore", "File loaded. Pick from the top of the list."); } catch (e) { show(m, "restore", e.message); } };
      m.picker = f; return f.click();
    }
  }
}
function menuBack(m) {
  if (m.busy) return;
  if (m.scr === "corner" || m.scr === "range") return m.stop?.();
  if (m.scr === "xroll") return;                                   // too easy to hit by accident, and stopping costs the calibration
  if (m.scr === "tcheck") return askTicket(m);
  if (m.scr === "ticket") return menuAct("tskip");
  if (["home", "result", "done", "xresult", "after", "alldone", "sent"].includes(m.scr)) return closeMenu();
  show(m, m.scr === "confirm" ? "restore" : m.scr === "restore" || m.scr === "hands" ? "cal" : "home");
}
// The nearest button in the row above or below. Coming from a full-width one = the first in that row. Past the last row = back to the other end.
function nextRow(list, at, dir) {
  if (!list.includes(at)) return null;
  const box = e => { const r = e.getBoundingClientRect(); return { e, x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2, w: r.width }; }, all = list.map(box), me = all[list.indexOf(at)];
  const rows = [...new Set(all.map(b => Math.round(b.y / 8)))]; if (rows.length < 2) return null;
  let far = all.filter(b => (b.y - me.y) * dir > 6); if (!far.length) far = all;
  const y = far.reduce((a, b) => ((b.y - a) * dir < 0 ? b.y : a), far[0].y), row = far.filter(b => Math.abs(b.y - y) < 12), wide = me.w > 300;
  return (wide ? row[0].e : row.reduce((a, b) => (Math.abs(b.x - me.x) < Math.abs(a.x - me.x) ? b : a), row[0]).e);
}
// The controller drives the menu: d-pad moves, bottom face button picks, right face button goes back.
function menuPad(m, rec) {
  const now = {}; for (const role of [0, 1, 12, 13, 14, 15]) now[role] = !!rec.inputs.find(q => q.role === role)?.down;
  const hit = role => now[role] && !m.was[role];
  if (!m.armed) { if (!rec.inputs.some(q => q.down)) m.armed = true; m.was = now; return; }
  const move = (hit(13) || hit(15) ? 1 : 0) - (hit(12) || hit(14) ? 1 : 0), ok = hit(0), back = hit(1), hit2 = hit(12) || hit(13) ? () => true : () => false;
  m.was = now;
  if (move) { const list = [...m.card.querySelectorAll("button:not(:disabled), a.btn")], up = !!(hit2()) && nextRow(list, m.at, move); if (up) { m.at = up; m.at.scrollIntoView({ block: "nearest" }); } else if (list.length) { m.at = list[(list.indexOf(m.at) + move + list.length * (list.includes(m.at) ? 1 : 2)) % list.length]; if (move > 0 && !list.includes(m.at)) m.at = list[0]; m.at.scrollIntoView({ block: "nearest" }); } }
  if (ok && m.at?.isConnected && !m.at.disabled) { if (m.at.tagName !== "A" || !blocked(m)) m.at.click(); } else if (back) menuBack(m);
}
function paintMenu(now) {
  const m = app?.menu; if (!m) return;
  const rec = m.rec || app.recs.get(app.sel) || null, g = rec && pads().find(p => sig(p) === rec.sig); if (!g && m.rec) return;
  pollHelper(m, now);
  if (m.seen !== m.v) {
    m.seen = m.v; m.card.innerHTML = menuHtml(m);
    if (!m.busy && rec) { const L = LAYOUTS[layoutKey(rec)] || LAYOUTS.generic, n = role => { const q = rec.inputs.find(q => q.role === role); return q ? label(inputName(rec, q, L)) : ""; };
      if (n(0) && n(1) && n(12) && m.scr !== "xroll") m.card.insertAdjacentHTML("beforeend", `<div class="gp-keys"><span><b>D-pad</b> move</span><span><b>${n(0)}</b> select</span><span><b>${n(1)}</b> ${m.scr === "corner" || m.scr === "range" ? "cancel" : "back"}</span></div>`); }
    m.at = (m.keep && m.card.querySelector(m.keep)) || (m.scr === "xroll" ? null : m.card.querySelector("[data-main]") || m.card.querySelector(".gp-row:not(:disabled)") || m.card.querySelector("button:not(:disabled)")); m.keep = "";
  }
  for (const b of m.card.querySelectorAll("button, a.btn")) b.classList.toggle("gp-at", b === m.at && !b.disabled);
  if (!m.rec) return;
  const xy = rec.sticks.map(s => (s ? [g.axes[s.x] ?? 0, g.axes[s.y] ?? 0] : null));
  if (m.meas && now >= m.meas.from) {                              // same math as the zero test, on a short recording
    const q = m.meas; xy.forEach((p, k) => p && q.got[k].push([now, ...p]));
    if (now >= q.from + q.ms) { m.meas = null; q.ok(q.got.map((zs, k) => (xy[k] ? zeroOf({ zs }) : null))); }
  }
  if (m.scr === "xroll" && !m.busy) {
    countTurns(m, xy[m.step], now); paintRoll(m, xy[m.step]);
  }
  if (m.busy || (m.scr !== "corner" && m.scr !== "range")) return;
  let ready = true;
  xy.forEach((p, k) => {
    if (!p) return;
    const e = m.card.querySelector(`[data-mini="${k}"]`), dot = e.querySelector(".gp-plot-dot"), say = e.querySelector("span"), r = Math.hypot(...p);
    dot.setAttribute("cx", (clamp(p[0], -1, 1) * 100).toFixed(1)); dot.setAttribute("cy", (clamp(p[1], -1, 1) * 100).toFixed(1));
    if (m.scr === "corner") {
      const [, cx, cy] = CORNERS[m.step];
      if (p[0] * cx > 0.45 && p[1] * cy > 0.45) m.hit[k] = true;
      const o = m.last?.[k] || p, moved = Math.hypot(p[0] - o[0], p[1] - o[1]);
      if (moved > 0.03 || (p[0] * cx > 0.45 && p[1] * cy > 0.45)) m.still[k] = now;               // moving, or still being held in the corner
      const quiet = now - m.still[k] > 400;
      ready = ready && quiet && (m.hit[k] || now - m.t0 > 10000);
      setText(say, !m.hit[k] ? "Push to the corner" : quiet ? "Good ✓" : "Let go");
    } else {
      const t = m.turns[k], slot = Math.floor(((Math.atan2(p[1], p[0]) / (2 * Math.PI)) + 1) % 1 * TURN_SLOTS) % TURN_SLOTS;
      if (r > 0.8) {
        t.slots[slot] = 1;
        if (t.last >= 0) { let d = slot - t.last; if (d > TURN_SLOTS / 2) d -= TURN_SLOTS; if (d < -TURN_SLOTS / 2) d += TURN_SLOTS; if (Math.abs(d) <= 5) for (let i = 1; i < Math.abs(d); i++) t.slots[(t.last + Math.sign(d) * i + TURN_SLOTS) % TURN_SLOTS] = 1; }
        t.last = slot;
      } else t.last = -1;
      if (t.slots.reduce((a, b) => a + b, 0) >= TURN_SLOTS * 0.95) { t.n++; t.slots.fill(0); }
      ready = ready && t.n >= TURNS;
      setText(say, t.n >= TURNS ? "Good ✓" : `${t.n} of ${TURNS} turns`);
    }
  });
  m.last = xy;
  if (m.scr === "range" && now - m.t0 > 30000) ready = true;       // a tired stick may never reach the edge everywhere
  const b = m.card.querySelector("[data-main]");
  if (b.disabled === ready) { b.disabled = !ready; m.at = ready ? b : null; }
}
// Trial still on the controller: keep saying so on the main page.
function trialHtml(rec) {
  return calReady(rec) && rec.cal.trial ? `<b>Trial calibration, not saved.</b> It's lost when the controller powers off. <button type="button" class="btn small primary" data-act="trialsave">Save permanently</button> <button type="button" class="btn small" data-act="trialundo">Undo</button>` : "";
}
function paintHold(rec, now) {
  const f = rec?.holdAt ? (now - rec.holdAt - 500) / (HOLD_MS - 500) : 0;
  app.hold.hidden = !(f > 0) || !!app.menu;
  if (f > 0) app.hold.querySelector("i").style.width = Math.min(100, f * 100).toFixed(1) + "%";
}

/* ---------- clicks ---------- */
// Every single check with its outcome. st: pass | warn | fail | none (not tested). open = still something left to do on it.
function results(rec, scope = "all") {
  const L = LAYOUTS[layoutKey(rec)] || LAYOUTS.generic, out = [], dirs = { 12: "D-pad up", 13: "D-pad down", 14: "D-pad left", 15: "D-pad right" };
  const nice = q => { const n = inputName(rec, q, L); return /^B\d/.test(n) ? n : dirs[q.role] || SPOKEN[n] || (n === "−" ? "Minus" : n === "+" ? "Plus" : (q.role === 10 || q.role === 11) ? n + " click" : n); };
  rec.sticks.forEach((s, k) => {
    if (!s) return;
    const z = s.zero, r = s.round, n = k ? "Right stick" : "Left stick", st = v => (v ? ["pass", "warn", "fail"][v.level] : "none");
    out.push({ at: "s" + k, stick: true, name: n + " zero", st: st(z), open: !z, detail: z ? zeroText(z) : "" }, { at: "c" + k, stick: true, name: n + " circularity", st: st(r), open: !r, detail: r ? r.say : "" });
  });
  rec.inputs.forEach((q, i) => {
    const click = q.role === 10 || q.role === 11, at = "b" + i, name = nice(q);
    if (scope === "sticks" && !(click && q.count)) return;
    if (!isTrig(q)) return void out.push({ at, name, st: q.count ? "pass" : "none", open: !q.count, detail: "" });
    const st = q.max <= 0.05 ? "none" : q.max < FULL_PULL ? "fail" : q.max < NEAR_PULL ? "warn" : "pass";
    out.push({ at, name, st, open: st === "none" || st === "fail", detail: st === "fail" ? `Only reached ${whole(q.max)}` : st === "warn" ? `Tops out at ${whole(q.max)}` : "" });
  });
  if (rec.touch && scope === "all") {
    const t = rec.touch, n = t.cells.reduce((a, b) => a + b, 0), ok = touchDone(t);
    out.push({ at: "touch", name: "Touchpad swipe", st: !n ? "none" : ok ? "pass" : "fail", open: !ok, detail: n && !ok ? `Only ${Math.floor(n / t.cells.length * 100)}% responded` : "" },
             { at: "two", name: "Two fingers", st: t.two ? "pass" : "none", open: !t.two, detail: "" });
  }
  return out;
}
// The controller as shapes for the PDF, colored by result. Same outlines and positions as on screen.
function reportArt(rec, tone) {
  const key = layoutKey(rec), L = LAYOUTS[key] || LAYOUTS.generic, items = [], ink = t => (t === "warn" || t === "none" ? "ink" : "white");
  const stick = (k, x, y, r) => {
    const s = rec.sticks[k], t = ["bad", "none", "warn", "good"].find(v => tone("s" + k) === v || tone("c" + k) === v), z = s.zero, d = r * 0.86;
    items.push({ c: [x, y, r], f: t, s: "line", w: 2 }, { c: [x, y, r * 0.62], s: ink(t), w: 2 }, { p: `M${x - 7} ${y}H${x + 7}M${x} ${y - 7}V${y + 7}`, s: ink(t), w: 2 });
    if (z?.level) { const X = x + clamp(z.x, -1, 1) * d, Y = y + clamp(z.y, -1, 1) * d, p = `M${X - 13} ${Y - 13}L${X + 13} ${Y + 13}M${X + 13} ${Y - 13}L${X - 13} ${Y + 13}`; items.push({ p, s: "white", w: 13 }, { p, s: "ink", w: 7 }); }
  };
  const words = (n, x, y, w, h, t) => {
    const p = SYMS[n], f = ink(t);
    if (!p) return items.push({ t: n, x, y, size: Math.min(26, h * 0.72), fit: w - 10, f });
    if (n === "○") return items.push({ c: [x, y, 11], s: f, w: 3 });
    const solid = p.includes("gp-solid"), z = solid ? 0.9 : 1.2;
    items.push({ p: /d="([^"]+)"/.exec(p)[1], m: [z, 0, 0, z, x, y], ...(solid ? { f } : { s: f, w: 3 }) });
  };
  if (key === "list") {
    rec.inputs.forEach((q, i) => { const x = 50 + i % 10 * 100, y = 34 + Math.floor(i / 10) * 68, t = tone("b" + i); items.push({ r: [x - 44, y - 28, 88, 56, 10], f: t, s: "line" }); words(inputName(rec, q, L), x, y, 88, 56, t); });
    const rows = Math.ceil(rec.inputs.length / 10), has = rec.sticks.some(Boolean);
    rec.sticks.forEach((s, k) => s && stick(k, k ? 620 : 380, rows * 68 + 110, 96));
    return { w: 1000, h: rows * 68 + (has ? 215 : 6), items };
  }
  items.push({ p: bodyPath(L.body), f: "body", s: "line", w: 3 });
  if (L.seam) for (const m of [[1, 0, 0, 1, 0, 0], [-1, 0, 0, 1, 1000, 0]]) items.push({ p: `M${L.seam[0]}${L.seam.slice(1).map(c => "C" + c).join("")}`, m, s: "line", w: 2 });
  for (const [x, y, q, r] of L.pods || []) items.push({ r: [x - q, y - q, q * 2, q * 2, r || q], f: "white", s: "line", w: 2 });
  if (L.wells) for (const [x, y] of L.sticks) items.push({ c: [x, y, L.wells + 10], f: "white", s: "line", w: 2 });
  if (L.touch && rec.touch) {
    const [cx, cy, w, h] = L.touch, base = tone("touch"), t = rec.touch, any = t.cells.some(Boolean);
    t.cells.forEach((hit, i) => items.push({ r: [cx - w / 2 + i % TP_COLS * w / TP_COLS, cy - h / 2 + Math.floor(i / TP_COLS) * h / TP_ROWS, w / TP_COLS, h / TP_ROWS], f: any && base !== "none" ? (hit ? "good" : "bad") : base, s: "white", w: 1 }));
    items.push({ r: [cx - w / 2, cy - h / 2, w, h], s: "line", w: 2.5 });
  }
  rec.sticks.forEach((s, k) => s && stick(k, ...L.sticks[k], 90));
  rec.inputs.forEach((q, i) => {
    const a = L.at[q.role]; if (!a) return;
    const [x, y, w, h, sh] = a, t = tone("b" + i), n = inputName(rec, q, L), arm = ARM_PATH[sh];
    if (arm) {
      const [d, m, bw, bh] = arm, kx = w / bw, ky = h / bh;
      items.push({ p: d, m: [m[0] * kx, m[1] * ky, m[2] * kx, m[3] * ky, m[4] * kx + x - w / 2, m[5] * ky + y - h / 2], f: t, s: "white", w: 3 });
      const out = { u: [0, -1], d: [0, 1], l: [-1, 0], r: [1, 0] }[sh.toLowerCase()]; return void words(n, x + out[0] * 14, y + out[1] * 14, 50, 50, t);
    }
    items.push({ r: [x - w / 2, y - h / 2, w, h, sh === "o" || sh === "p" || sh === "s" || sh === "S" ? 99 : sh === "T" ? 20 : sh === "B" ? 15 : 10], f: t, s: "line", w: 2 });
    if (sh === "s" || sh === "S") items.push({ t: n, x: x + (sh === "s" ? -20 : 20), y: y - 14, size: 20, f: "ink", end: sh === "s" ? 2 : 1 });
    else words(n, x, y, w, h, t);
  });
  return { w: 1000, h: L.h || 680, items };
}
function buildReport(g, rec, scope = "all") {
  const list = results(rec, scope), strict = rec.strict, st = r => (r.st !== "none" ? r.st : strict ? "fail" : "warn"), of = s => list.filter(r => st(r) === s);
  const by = new Map(list.map(r => [r.at, { pass: "good", warn: "warn", fail: "bad", none: "none" }[st(r)]]));
  const group = (title, tone, rs, d = r => r.detail) => ({ title, tone, rows: rs.filter(d).map(r => [r.name, d(r)]), names: rs.filter(r => !d(r)).map(r => r.name) });
  const fail = of("fail").length, warn = of("warn").length, none = list.some(r => r.st === "none"), skipped = none ? list.filter(r => r.st === "none").map(r => r.name).join(", ") : "", did = list.filter(r => r.st !== "none").length;
  const ids = vidPid(g.id), d = new Date(), who = app.user?.name, c = calReady(rec) && (rec.cal.first || rec.cal.did) ? rec.cal : null;
    return { shop: app.publicMode ? "" : "Lightning Repairs", title: scope === "sticks" ? "Controller Stick Test Report" : "Controller Test Report", name: niceName(g.id),
    info: [d.toLocaleDateString([], { year: "numeric", month: "long", day: "numeric" }) + ", " + d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }).replace(/\s/g, " "),
           ...(who ? ["Tested by " + who] : []), [calReady(rec) && rec.cal.serial ? "Serial " + rec.cal.serial : rec.x?.serial ? "Serial " + rec.x.serial : "", ids ? `USB ID ${ids.vid}:${ids.pid}` : ""].filter(Boolean).join("  |  ")].filter(Boolean),
    result: verdict(rec, scope), tone: fail ? "bad" : none ? "warn" : "good", resultText: `${did} of ${list.length} checks done`,
    note: scope === "sticks" ? "Sticks only. Nothing else was part of this test." : "",
    art: reportArt(rec, at => by.get(at) || "none"),
    legend: [["good", "Passed"], ["warn", "Potential issue"], ["bad", "Failed"], ...(scope === "sticks" ? [["none", "Not part of this test"]] : [])],
    lists: [group("PASSED", "good", of("pass"), r => (r.stick ? r.detail : "")), ...(warn ? [{ ...group("POTENTIAL ISSUES", "warn", of("warn").filter(r => r.st === "warn")), count: warn, skipped: strict ? "" : skipped, skipName: MAYBE }] : []),
            { ...group("FAILED", "bad", of("fail").filter(r => r.st === "fail")), count: fail, skipped: strict ? skipped : "", skipName: NO_INPUT }],
    cal: rec.x?.first ? { status: rec.x.now[0] && rec.x.now[1] && !rec.x.busy ? "Saved to the controller" : "NOT finished: factory defaults in use", tone: rec.x.now[0] && rec.x.now[1] && !rec.x.busy ? "good" : "bad",
      zero: rec.sticks.map((s, k) => (s ? `${k ? "Right" : "Left"} stick before: ${zeroText(rec.x.firstZero?.[k])}.  After: ${zeroText(s.zero)}.` : "")).filter(Boolean),
      head: ["Stick", "", ...X_HEAD], rows: [0, 1].flatMap(k => [[k ? "Right" : "Left", "Old", ...xNums(rec.x.first[k])], ["", "New", ...xNums(rec.x.now[k])]]) } : c && { status: c.trial ? "Trial only: NOT saved to the controller" : "Saved to the controller", tone: c.trial ? "warn" : "good",
      zero: rec.sticks.map((s, k) => (s ? `${k ? "Right" : "Left"} stick before: ${zeroText(c.firstZero?.[k])}.  After: ${zeroText(s.zero)}.` : "")).filter(Boolean),
      head: c.first ? ["Stick", "", ...CAL_HEAD] : [], rows: !c.first ? [] : [0, 1].flatMap(k => [[k ? "Right" : "Left", "Old", ...calNums(c.first, k)], ["", "New", ...calNums(c.now, k)]]) },
    foot: [`Zero passes under ${Math.round(SLIGHT * 100)}% off center and fails over ${Math.round(DRIFT * 100)}%. Circularity passes at ${REACH_OK * 100}% reach in every direction and fails under ${REACH_BAD * 100}%.`, `Triggers fail under ${Math.round(FULL_PULL * 100)}% and are a potential issue under ${Math.round(NEAR_PULL * 100)}%.`] };
}
function makeReport(g, rec, scope) {
  const name = `Controller test - ${niceName(g.id).replace(/[^\w -]+/g, "").replace(/\s+/g, " ").trim().slice(0, 40)} - ${stamp()}.pdf`, blob = makePdf(buildReport(g, rec, scope));
  if (app.pdf) URL.revokeObjectURL(app.pdf.url);
  app.pdf = { name, rec, url: URL.createObjectURL(blob) };
  return { name, blob };
}
function savePdf(g, rec, scope) { const f = makeReport(g, rec, scope); download(f.blob, f.name); return f.name; }
const pulseOf = k => ({ mode: k[0] === "t" ? "triggers" : "grips", left: k[1] === "l" ? 1 : 0, right: k[1] === "r" ? 1 : 0, until: performance.now() + PULSE_MS });
function resetResults(rec) {
  for (const r of rec.inputs) { r.count = 0; r.max = 0; }
  for (const s of rec.sticks) if (s) { s.samples = []; s.rest = null; s.bins.fill(0); s.last = null; s.roll = 0; s.rolled = false; s.round = null; s.zs = []; s.zero = null; }
  if (rec.touch) clearTouch(rec.touch);
}
function setLayout(rec, pick) {
  rec.pick = pick;
  const g = pads().find(p => sig(p) === rec.sig);
  if (g && rec.odd && rec.flat !== (pick === "" || pick === "list")) wire(rec, g);
}
function onClick(ev) {
  const mb = ev.target.closest("[data-m]"); if (mb && app) return menuAct(mb.dataset.m, mb.dataset.val);
  const b = ev.target.closest("[data-act]"); if (!b || !app) return;
  const rec = app.recs.get(app.sel);
  switch (b.dataset.act) {
    case "pick": app.sel = +b.dataset.pad; break;
    case "addticket": addTicketFor(rec); break;
    case "mode": if (rec) rec.mode = b.dataset.mode; break;
    case "pulse": {
      if (rec) rec.pulse = pulseOf(b.dataset.kind);
      break;
    }
    case "pdf": {
      const g = pads().find(p => p.index === app.sel);
      if (g && rec) try { savePdf(g, rec); } catch (e) { app.toast("Couldn't make the PDF: " + e.message, "error"); }
      break;
    }
    case "touch": if (rec?.touch) askTouch(rec.touch); break;
    case "stick": if (rec) setStick(rec, b.dataset.stickmode); break;
    case "menu": if (rec) openMenu(rec); break;
    case "send": if (rec) { const m = openMenu(rec); if (m) startSend(m); } break;
    case "ticket": openTicket(); break;
    case "giveback": if (rec?.usb) returnXbox(rec); break;
    case "trialsave": if (rec && calReady(rec)) { const m = openMenu(rec); if (m) savePermanently(m); } break;
    case "trialundo": if (rec && calReady(rec)) { const m = openMenu(rec); if (m) undoCal(m); } break;
    case "reset":
      if (rec) resetResults(rec);
      break;
    case "pair": {
      const g = pads().find(p => p.index === app.sel); if (!g || !rec?.sticks[1]) break;
      const opts = pairsFor(g), s = rec.sticks[1];
      const at = opts.findIndex(p => p[0] === s.x && p[1] === s.y);
      rec.pairSet = true;
      rec.sticks[1] = newStick(...opts[(at + 1) % opts.length]);
      break;
    }
  }
}
function onChange(ev) {
  if (ev.target.matches("[data-strict]")) { const x = app?.recs.get(app.sel); if (x) x.strict = ev.target.checked; return; }
  const e = ev.target.closest("[data-layout]"), rec = app?.recs.get(app.sel); if (!e || !rec) return;
  setLayout(rec, e.value);
  e.blur();                                    // a focused dropdown would hold up the toolkit's own refresh
}
// Catches a quick unplug/replug even while the tab is in the background and the loop is asleep.
function onGone(ev) { if (app) dropPad(ev.gamepad.index); }

function onInput(ev) { if (ev.target.matches("[data-num]") && app?.menu) app.menu.num = ev.target.value; }
function onKey(ev) {
  if (ev.key === "Enter" && app?.menu && ev.target.matches?.("[data-num]")) { ev.preventDefault(); return void menuAct("tfind"); }
  if (ev.key === "Escape" && app?.menu && app.el.isConnected) { ev.preventDefault(); menuBack(app.menu); }
}
function onHide() { if (document.hidden) stopAll(); }
// Fit on one screen. First the controller drawing gives up height (keeping its shape, down to 320 px tall) so the side
// panels keep their normal size; only if it still doesn't fit (small screens) does everything shrink (zoom, never below 55%).
function fitScreen() {
  const el = app?.el; if (!el || !el.isConnected) return;
  const was = el.style.zoom, pad = el.querySelector(".gp-center .gp-pad");
  el.style.zoom = ""; if (pad) pad.style.maxWidth = "";           // measure at natural size (nothing is painted in between)
  const axes = el.querySelector(".gp-axes");                       // the raw axes row may sit below the fold (it's for odd controllers)
  const room = window.innerHeight - 12 + (axes ? axes.getBoundingClientRect().height + 18 : 0);
  let h = el.getBoundingClientRect().height;
  if (pad && h > room) {
    // The drawing may be as tall as the window leaves for the middle row (everything above and below it stays as is).
    const r = pad.getBoundingClientRect(), row = el.querySelector(".gp-main")?.getBoundingClientRect().height || r.height;
    const want = Math.max(320, Math.floor(room - (h - row) - 2));
    if (want < r.height - 1) { pad.style.maxWidth = `${Math.floor(r.width * want / r.height)}px`; h = el.getBoundingClientRect().height; }
  }
  app.padMax = pad ? pad.style.maxWidth : "";
  let z = h > 0 ? Math.max(0.55, Math.min(1, room / h)) : 1;
  el.style.zoom = z < 0.995 ? z.toFixed(3) : "";
  for (let i = 0; i < 2 && el.style.zoom; i++) {                    // some parts don't shrink exactly in step: measure again and correct
    const got = el.getBoundingClientRect().height; if (got <= room + 0.5) break;
    z = Math.max(0.55, z * room / got - 0.002); el.style.zoom = z.toFixed(3);
  }
  if (el.style.zoom !== was && app.view && !app.view.startsWith("empty|") && el.getBoundingClientRect().top < 0) app.root.scrollIntoView({ block: "start" });
}
function onResize() { if (app && app.view && !app.view.startsWith("empty|")) fitScreen(); }
function keepSize() { const pad = app.el.querySelector(".gp-center .gp-pad"); if (pad) pad.style.maxWidth = app.padMax || ""; }

/* ---------- contract ---------- */
export async function mount(root, ctx = {}) {
  if (!root) return;
  if (app) { if (app.root === root && root.contains(app.el)) return; await unmount(); }
  const el = document.createElement("div");
  el.className = "panel gp-app";
  el.innerHTML = `<h2>🎮 Controller Tester</h2><div class="gp-ticket" hidden></div><div class="gp-tabs" hidden></div><div class="gp-body"></div><div class="gp-hold" role="status" hidden><b>Keep holding for the menu</b><span><i></i></span></div>`;
  root.replaceChildren(el);
  app = { root, el, tabs: el.querySelector(".gp-tabs"), body: el.querySelector(".gp-body"), hold: el.querySelector(".gp-hold"), strip: el.querySelector(".gp-ticket"), ticket: null, ...rsFrom(ctx), menu: null, usb: [], carry: null, swap: 0, resume: null, recs: new Map(),
          sel: null, lost: "", view: null, tabKey: null, ui: null, raf: 0, user: ctx.user || null, publicMode: !!ctx.publicMode, toast: typeof ctx.toast === "function" ? ctx.toast : () => {} };
  loadCss(el);
  el.addEventListener("click", onClick);
  el.addEventListener("change", onChange); el.addEventListener("input", onInput);
  document.addEventListener("keydown", onKey);
  window.addEventListener("gamepaddisconnected", onGone);
  document.addEventListener("visibilitychange", onHide);
  app.raf = requestAnimationFrame(tick);                            // a controller that's plugged in gets asked for its ticket (see tick)
  window.addEventListener("resize", onResize);
}
const rsFrom = ctx => { const f = k => (!ctx.publicMode && typeof ctx.sendResults === "function" && typeof ctx[k] === "function" ? ctx[k] : null); return { send: f("sendResults"), tickets: f("tickets"), find: f("findTicket") }; };
export async function unmount() {
  const a = app; if (!a) return;
  stopAll(); closeMenu(); if (a.pdf) URL.revokeObjectURL(a.pdf.url);
  if ([...a.recs.values()].some(r => calReady(r) && r.cal.trial)) a.toast("A trial calibration is still on the controller. It isn't saved.", "error");
  app = null;
  cancelAnimationFrame(a.raf);
  window.removeEventListener("gamepaddisconnected", onGone);
  document.removeEventListener("visibilitychange", onHide); document.removeEventListener("keydown", onKey);
  window.removeEventListener("resize", onResize);
  for (const rec of a.recs.values()) closeTouch(rec.touch);
  for (const x of [...a.usb]) { x.onlost = null; x.close(); }
  a.el.remove();
}
function loadCss(el) {
  if (document.querySelector("[data-gp-css]")) return;
  const l = document.createElement("link");
  l.rel = "stylesheet"; l.href = new URL("./controller-tester.css", import.meta.url).href; l.dataset.gpCss = "1";
  el.style.visibility = "hidden";                                  // no flash of unstyled page
  l.onload = () => { el.style.visibility = ""; };
  l.onerror = () => { el.style.visibility = ""; l.remove(); };
  document.head.appendChild(l);
}
