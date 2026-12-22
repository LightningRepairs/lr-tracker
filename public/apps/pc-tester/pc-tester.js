// LR PC Tester: hardware profile plus hands-on tests, run back to back.
// Contract: mount(root, ctx) / unmount(). Owns only its own DOM. Every class and id starts with "pt-".
//
// ctx.publicMode   true = no ticket upload
// ctx.user         { name, admin } or null
// ctx.profiler     true = also offer the hardware profile, which needs the helper program. Off = browser-only tests.
// ctx.toast        (msg, kind)
// ctx.sendResults  optional async ({ ticket, summary, results }) -> void. Called by itself when a run finishes and a
//                  ticket number was entered. Throw an Error to show its message and a Retry button.

export const VERSION = "0.5.0";
const HELPER = "http://127.0.0.1:8767";
const HELPER_FILE = "/downloads/LR-PC-Profiler.exe";
const HELPER_APP = "LR PC Profiler";
const MAC_COMMAND = "system_profiler -json SPHardwareDataType SPMemoryDataType SPStorageDataType SPNVMeDataType SPSerialATADataType SPDisplaysDataType SPPowerDataType SPBluetoothDataType SPCameraDataType SPAudioDataType SPSoftwareDataType | pbcopy";
const IS_MAC = /Mac/i.test(navigator.userAgentData?.platform || navigator.platform || "");
const HAS_TOUCH = navigator.maxTouchPoints > 0;

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const store = {
  get(k) { try { return localStorage.getItem("lr.pt." + k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem("lr.pt." + k, v); } catch (e) {} },
};

/* ---------------------------------------------------------------- state */
let root = null, ctx = {}, stopTest = null, pollGen = 0;
let passGate = null;   // a test can hold the Pass button to ask something first; returns true while it does
const fresh = () => ({ screen: "setup", ticket: "", steps: [], at: 0, results: {}, profile: null, profileState: "idle", profileError: "", startedAt: null, finishedAt: null, send: "idle", sendError: "", redo: false });
let S = fresh();   // kept when you leave the app, so coming back picks up where you were

const TESTS = [
  { key: "webcam", icon: "📷", name: "Webcam", hint: "Check for a clear, live picture.", faults: ["No picture", "Blurry", "Wrong colors", "Lines or spots", "Flickers"], run: runWebcam },
  { key: "speakers", icon: "🔊", name: "Speakers", hint: "Play each side, then the voice and the sweep. Turn the volume up first.", faults: ["Left dead", "Right dead", "Crackling", "Muffled voice", "Too quiet"], run: runSpeakers },
  { key: "mic", icon: "🎙️", name: "Microphone", hint: "Talk normally. The bar should move, then record and play it back.", faults: ["No sound", "Too quiet", "Static or buzzing", "Cuts out"], run: runMic },
  { key: "keyboard", icon: "⌨️", name: "Keyboard", hint: "Press every key. Just start typing, there's nothing to click first.", faults: ["Dead keys", "Sticking keys", "Double-types", "Missing keycaps", "Backlight out"], run: runKeyboard },
  { key: "trackpad", icon: "🖱️", name: "Trackpad / mouse", hint: "Paint every square with the pointer, then click and scroll inside the box.", faults: ["Left click", "Right click", "No scrolling", "Pointer jumps", "Dead area"], run: runTrackpad },
  { key: "display", icon: "🖥️", name: "Display", hint: "Solid colors fill the screen. Look for dead pixels, lines, bright spots and shadows.", faults: ["Dead pixels", "Lines", "Bright spots", "Pressure marks", "Dim backlight", "Cracked"], run: runDisplay },
  { key: "touch", icon: "👆", name: "Touchscreen", hint: "Drag a finger over every square.", faults: ["No touch", "Dead area", "Ghost touches", "Off target"], run: runTouch, off: () => !HAS_TOUCH },
];
const byKey = k => TESTS.find(t => t.key === k);
const LABEL = { pass: "Pass", fail: "Fail", skip: "Skipped", na: "N/A" };

function savedPicks() {
  try { const a = JSON.parse(store.get("picks")); if (Array.isArray(a)) return new Set(a); } catch (e) {}
  return new Set(["profile", ...TESTS.map(t => t.key)]);
}
let picks = savedPicks();
const forced = new Set();   // tests ticked even though the browser sees no such hardware (a dead touchscreen reports as none)
const missing = t => !!(t.off && t.off());
const isPicked = t => missing(t) ? forced.has(t.key) : picks.has(t.key);

/* ---------------------------------------------------------------- mount / unmount */
export async function mount(el, context) {
  if (root) await unmount();
  root = el; ctx = context || {};
  root.classList.add("pt-root");
  root.addEventListener("click", onClick);
  root.addEventListener("input", onInput);
  if (S.profileState === "waiting" || S.profileState === "reading") getProfile();
  draw();
}
/** Toolkit logout: forget the current run, so the next person starts clean. */
export function reset() { S = fresh(); }
export async function unmount() {
  pollGen++;
  endTest();
  if (!root) return;
  root.removeEventListener("click", onClick);
  root.removeEventListener("input", onInput);
  root.classList.remove("pt-root");
  root.innerHTML = "";
  root = null;
}
function endTest() { const f = stopTest; stopTest = null; passGate = null; if (f) { try { f(); } catch (e) {} } }
const toast = (m, k) => ctx.toast ? ctx.toast(m, k) : undefined;
const $ = s => root && root.querySelector(s);

function onClick(e) {
  const b = e.target.closest("[data-pt]");
  if (!b || !root.contains(b) || b.disabled) return;
  const fn = ACTIONS[b.dataset.pt];
  if (fn) fn(b.dataset.v, b);
}
function onInput(e) {
  if (e.target.id === "pt-ticket") { S.ticket = e.target.value.replace(/\D/g, "").slice(0, 10); e.target.value = S.ticket; }
  if (e.target.id === "pt-note") cur().note = e.target.value;
}

/* ---------------------------------------------------------------- screens */
function draw() {
  if (!root) return;
  endTest();
  root.innerHTML = S.screen === "setup" ? setupHtml() : S.screen === "run" ? runHtml() : resultsHtml();
  if (S.screen === "run") {
    const t = byKey(S.steps[S.at]);
    if (t) stopTest = t.run($("#pt-stage"), cur()) || null;
  }
}

function setupHtml() {
  const row = (key, icon, name, sub, on) => `
    <label class="pt-pick">
      <input type="checkbox" data-pt="pick" data-v="${key}" ${on ? "checked" : ""}>
      <span class="pt-pick-icon">${icon}</span><span><b>${name}</b><small>${sub}</small></span>
    </label>`;
  const n = chosen().length;
  return `
    <div class="panel">
      <h2>PC Tester</h2>
      ${ctx.publicMode ? "" : `
      <label class="pt-field" for="pt-ticket">Ticket number
        <input id="pt-ticket" inputmode="numeric" autocomplete="off" placeholder="e.g. 21226" value="${esc(S.ticket)}">
      </label>
      <div class="pt-small">Results upload to this ticket when the run finishes. Leave it blank to keep them on this screen.</div>`}
      <div class="pt-presets">
        <button type="button" class="btn small" data-pt="preset" data-v="all">Select all</button>
        ${ctx.profiler ? `<button type="button" class="btn small" data-pt="preset" data-v="profile">Profiler only</button>` : ""}
        <button type="button" class="btn small" data-pt="preset" data-v="none">Clear</button>
      </div>
      <div class="pt-picks">
        ${ctx.profiler ? row("profile", "🧾", "Hardware profile", "Serial, model, CPU, RAM, drives, battery", picks.has("profile")) : ""}
        ${TESTS.map(t => row(t.key, t.icon, t.name, missing(t) ? "None detected. Tick to test anyway." : esc(t.hint.split(".")[0]) + ".", isPicked(t))).join("")}
      </div>
      <button type="button" class="btn primary pt-big" data-pt="start" ${n ? "" : "disabled"}>${startLabel(n)}</button>
    </div>`;
}
const chosen = () => [...(ctx.profiler && picks.has("profile") ? ["profile"] : []), ...TESTS.filter(isPicked).map(t => t.key)];
const startLabel = n => !n ? "Pick at least one" : n === 1 && chosen()[0] === "profile" ? "Run profiler" : `Start ${n} test${n > 1 ? "s" : ""}`;

function runHtml() {
  const key = S.steps[S.at];
  const bar = `<ol class="pt-steps">${S.steps.map((k, i) => {
    const st = k === "profile" ? ({ ready: "pass", skipped: "skip" }[S.profileState] || "") : S.results[k]?.status || "";
    return `<li class="${i === S.at ? "pt-now" : ""} ${st ? "pt-s-" + st : ""}" title="${esc(k === "profile" ? "Hardware profile" : byKey(k).name)}">${k === "profile" ? "🧾" : byKey(k).icon}</li>`;
  }).join("")}</ol>`;
  const head = (name, hint) => `
    <div class="pt-head"><div><h2>${esc(name)}</h2><p>${esc(hint)}</p></div><span class="pt-count">${S.at + 1} of ${S.steps.length}</span></div>`;
  if (key === "profile") return `<div class="panel">${bar}${head("Hardware profile", "Reads what's inside this computer.")}<div id="pt-prof">${profileStepHtml()}</div></div>`;
  const t = byKey(key), r = cur();
  return `
    <div class="panel">
      ${bar}${head(t.name, t.hint)}
      <div id="pt-stage" class="pt-stage"></div>
      <div class="pt-verdict">
        <button type="button" class="btn pt-pass" data-pt="verdict" data-v="pass">✓ Pass</button>
        <button type="button" class="btn pt-fail" data-pt="failopen">✕ Fail</button>
        <button type="button" class="btn" data-pt="verdict" data-v="skip">Skip</button>
        <button type="button" class="btn ghost" data-pt="back">${S.redo || !S.at ? "Cancel" : "← Back"}</button>
      </div>
      <div id="pt-failbox" class="pt-failbox" ${r.status === "fail" ? "" : "hidden"}>
        <div class="pt-chips">${t.faults.map(f => `<button type="button" class="pt-chip ${r.faults.includes(f) ? "pt-on" : ""}" aria-pressed="${r.faults.includes(f)}" data-pt="fault" data-v="${esc(f)}">${esc(f)}</button>`).join("")}</div>
        <input id="pt-note" maxlength="300" placeholder="Note (optional)" aria-label="Note" value="${esc(r.note)}">
        <button type="button" class="btn danger-outline" data-pt="verdict" data-v="fail">Save as failed and continue</button>
      </div>
    </div>`;
}
function cur() {
  const k = S.steps[S.at];
  return S.results[k] || (S.results[k] = { status: "", faults: [], note: "", detail: {} });
}

/* ---------------------------------------------------------------- profile step */
function profileStepHtml() {
  const st = S.profileState, more = S.steps.length > 1;
  const skip = `<button type="button" class="btn ghost" data-pt="profskip">Skip the profile</button>`;
  if (st === "ready") return `${profileHtml(S.profile)}<div class="pt-verdict"><button type="button" class="btn primary" data-pt="next">${more ? "Next" : "Finish"}</button></div>`;
  if (st === "reading") return `<div class="pt-wait"><span class="pt-spin"></span> Reading the hardware. This takes 10 to 30 seconds.</div>
    <div class="pt-verdict">${more ? `<button type="button" class="btn primary" data-pt="next">Start the tests while it reads</button>` : ""}${skip}</div>`;
  const err = S.profileError ? `<div class="pt-alert">${esc(S.profileError)}</div>` : "";
  if (IS_MAC) return `${err}
    <ol class="pt-how">
      <li>Copy this command: <button type="button" class="btn small" data-pt="copymac">Copy command</button><code>${esc(MAC_COMMAND)}</code></li>
      <li>Open Terminal (⌘ Space, type Terminal), paste it and press Return. It copies the hardware info. Nothing is installed.</li>
      <li>Click in this box and paste (⌘ V).</li>
    </ol>
    <textarea id="pt-macbox" rows="4" placeholder="Paste here" aria-label="Pasted hardware info"></textarea>
    <div class="pt-verdict"><button type="button" class="btn primary" data-pt="macread">Read it</button>${skip}</div>`;
  if (st === "error") return `${err}<div class="pt-verdict"><button type="button" class="btn primary" data-pt="retry">Try again</button>${skip}</div>`;
  return `
    <div class="pt-wait"><span class="pt-spin"></span> Looking for the profiler on this computer…</div>
    <ol class="pt-how">
      <li><a class="btn small" href="${HELPER_FILE}" download>Download ${HELPER_APP}</a> or run it from a flash drive.</li>
      <li>Open it. If Windows warns about it, click More info, then Run anyway. For drive wear and temperature, right-click it and choose Run as administrator.</li>
      <li>If the browser asks to reach apps on this device, click Allow. This page continues by itself.</li>
    </ol>
    <div class="pt-verdict">${skip}</div>`;
}
function refreshProfile() {
  if (!root) return;
  if (S.screen === "run" && S.steps[S.at] === "profile") { const el = $("#pt-prof"); if (el) el.innerHTML = profileStepHtml(); }
  else if (S.screen === "results") { draw(); autoSend(); }
}
async function getProfile() {
  if (IS_MAC && !window.__PT_MOCK__) { S.profileState = "waiting"; return; }
  const gen = ++pollGen, run = S, stale = () => gen !== pollGen || run !== S;
  S.profileState = "waiting"; S.profileError = "";
  try {
    if (window.__PT_MOCK__) {
      S.profileState = "reading"; refreshProfile();
      const p = await window.__PT_MOCK__();
      if (stale()) return;
      S.profile = p;
    } else {
      for (;;) {   // keep looking until the helper answers
        let ok = false;
        try {
          const r = await fetch(HELPER + "/api/ping", { cache: "no-store", signal: AbortSignal.timeout(60000) });   // long: the browser may be asking permission
          ok = (await r.json()).app === HELPER_APP;
        } catch (e) {}
        if (stale()) return;
        if (ok) break;
        await new Promise(r => setTimeout(r, 1500));
        if (stale()) return;
      }
      S.profileState = "reading"; refreshProfile();
      const r = await fetch(HELPER + "/api/profile?fresh=1", { cache: "no-store", signal: AbortSignal.timeout(180000) });
      const j = await r.json();
      if (stale()) return;
      if (!r.ok) throw new Error(j.error || "The profiler couldn't read this computer.");
      S.profile = j;
    }
    S.profileState = "ready";
  } catch (e) {
    if (stale()) return;
    S.profileState = "error";
    S.profileError = e.name === "TimeoutError" ? "The profiler took too long." : e instanceof TypeError ? "Lost contact with the profiler. Make sure it's still open." : e.message;
  }
  refreshProfile();
}

/* ---- Mac: system_profiler JSON -> the same shape the Windows helper returns */
export function macProfile(text) {
  let d;
  try { d = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); } catch (e) { throw new Error("That isn't the hardware info. Run the command again, then paste."); }
  const hw = d.SPHardwareDataType?.[0];
  if (!hw) throw new Error("The pasted text has no hardware section. Run the command again, then paste.");
  const list = k => Array.isArray(d[k]) ? d[k] : [];
  const flat = a => (a || []).flatMap(x => [x, ...flat(x._items)]);
  const int = v => { const n = parseInt(String(v ?? "").replace(/[^\d]/g, ""), 10); return Number.isFinite(n) ? n : null; };
  const gb = v => { const m = /([\d.]+)\s*(TB|GB|MB)/i.exec(v || ""); return m ? +m[1] * ({ TB: 1024, GB: 1, MB: 1 / 1024 }[m[2].toUpperCase()]) : null; };
  const arm = !!hw.chip_type;
  const memTop = list("SPMemoryDataType"), slots = flat(memTop).filter(m => m.dimm_size);
  const used = slots.filter(m => gb(m.dimm_size));
  const total = gb(hw.physical_memory) || used.reduce((a, m) => a + gb(m.dimm_size), 0);
  const type = arm ? memTop[0]?.dimm_type || "" : used[0]?.dimm_type || "";
  const soldered = arm || /LPDDR/i.test(type) || memTop.some(m => m.is_memory_upgradeable === "No");
  const cores = /proc\s+(\d+)(?::(\d+):(\d+))?/.exec(hw.number_processors || "");
  const drives = {};
  for (const v of list("SPStorageDataType")) {
    const p = v.physical_drive;
    if (p?.device_name) drives[p.device_name] = { name: p.device_name, kind: p.medium_type === "rotational" ? "HDD" : "SSD", bus: p.protocol || "", sizeGB: null, health: p.smart_status || "", external: p.is_internal_disk === "no" };
  }
  for (const n of [...flat(list("SPNVMeDataType")), ...flat(list("SPSerialATADataType"))]) {
    if (!n.size_in_bytes || !(n.device_model || n.device_serial)) continue;
    const name = (n.device_model || n._name || "").trim(), hit = Object.keys(drives).find(k => k === name || k === n._name);
    drives[hit || name] = { ...(drives[hit] || { name, kind: "SSD", bus: "", external: false }), sizeGB: Math.round(n.size_in_bytes / 1e9), serial: (n.device_serial || "").trim(), health: n.smart_status || drives[hit]?.health || "" };
  }
  const bat = list("SPPowerDataType").find(p => p.sppower_battery_health_info);
  const bh = bat?.sppower_battery_health_info || {};
  const seen = new Set();
  const vols = list("SPStorageDataType").filter(v => ["/", "/System/Volumes/Data"].includes(v.mount_point) || (v.physical_drive?.is_internal_disk === "yes" && !/^\/System\//.test(v.mount_point || "")))
    .filter(v => { const k = `${v.size_in_bytes}/${v.free_space_in_bytes}`; if (seen.has(k)) return false; seen.add(k); return true; });
  const gpus = list("SPDisplaysDataType"), screens = gpus.flatMap(g => g.spdisplays_ndrvs || []);
  const soft = list("SPSoftwareDataType")[0] || {};
  const yes = v => v == null ? null : /enabled/i.test(v);
  return {
    platform: "mac", source: "system_profiler", admin: null,
    system: { manufacturer: "Apple", modelName: hw.machine_name || "Mac", modelNumber: [hw.machine_model, hw.model_number].filter(Boolean).join(" / "), family: "", serial: hw.serial_number || "", serialFrom: "system", formFactor: /book/i.test(hw.machine_name || "") ? "Laptop" : /imac/i.test(hw.machine_name || "") ? "All-in-one" : "Desktop", customBuild: false },
    motherboard: null, bios: { version: hw.boot_rom_version || "", date: "", secureBoot: null, tpm: "" },
    cpu: [{ name: hw.chip_type || [hw.cpu_type, hw.current_processor_speed].filter(Boolean).join(" "), cores: cores ? +cores[1] : int(hw.number_processors), threads: null, baseMHz: null, socket: "" }],
    memory: { totalGB: total, type, soldered, slotsTotal: soldered || !slots.length ? null : slots.length, slotsUsed: soldered ? null : used.length, maxGB: null,
      modules: soldered ? [] : used.map(m => ({ slot: m._name, bank: "", sizeGB: gb(m.dimm_size), type: m.dimm_type || "", speed: int(m.dimm_speed), ratedSpeed: null, formFactor: "", manufacturer: /^0x/i.test(m.dimm_manufacturer || "") ? "" : m.dimm_manufacturer || "", partNumber: /^0x/i.test(m.dimm_part_number || "") ? "" : (m.dimm_part_number || "").trim() })) },
    gpus: gpus.map(g => ({ name: [g.sppci_model || g._name, g.sppci_cores && `${g.sppci_cores} cores`].filter(Boolean).join(", "), integrated: arm, vramGB: gb(g.spdisplays_vram), driver: "" })),
    storage: Object.values(drives),
    volumes: vols.map(v => ({ letter: v._name, label: "", sizeGB: Math.round((v.size_in_bytes || 0) / 1e9), freeGB: Math.round((v.free_space_in_bytes || 0) / 1e9), bitlocker: "" })),
    battery: bat ? [{ name: "Battery", healthPct: int(bh.sppower_battery_health_maximum_capacity), cycles: int(bh.sppower_battery_cycle_count), condition: /^(good|normal)$/i.test(bh.sppower_battery_health || "") ? "Normal" : bh.sppower_battery_health || "" }] : [],
    displays: screens.map(x => ({ name: x._name || "Display", sizeIn: null })), resolution: (screens[0]?._spdisplays_pixels || "").replace(/\s*x\s*/, " x "),
    network: [], bluetooth: list("SPBluetoothDataType").map(b => b.controller_properties?.controller_chipset).filter(Boolean),
    cameras: list("SPCameraDataType").map(c => c._name).filter(Boolean), fingerprint: [], audio: flat(list("SPAudioDataType")).filter(a => a.coreaudio_device_transport === "coreaudio_device_type_builtin").map(a => a._name), optical: [],
    os: { name: soft.os_version || "macOS", release: "", build: "", arch: "", installed: "", activated: null, encryption: "", activationLock: yes(hw.activation_lock_status) },
    problems: [], errors: [],
  };
}

/* ---- showing a profile */
const size = g => g == null ? "" : g >= 1000 ? `${+(g / 1000).toFixed(g % 1000 ? 1 : 0)} TB` : `${+(+g).toFixed(1)} GB`;
const join = (...a) => a.filter(Boolean).join(", ");
export function profileRows(p) {
  const m = p.memory || {}, rows = [], add = (k, v, warn) => { if (v) rows.push([k, v, !!warn]); };
  const s = p.system || {}, mb = p.motherboard, o = p.os || {}, bios = p.bios || {};
  add("Model", [s.manufacturer, s.modelName].filter(Boolean).join(" "));
  add("Model number", s.modelNumber);
  add("Serial", s.serial ? s.serial + (s.serialFrom && s.serialFrom !== "system" ? ` (from the ${s.serialFrom})` : "") : "Not stored in the BIOS", !s.serial);
  add("Type", s.formFactor);
  for (const c of p.cpu || []) add("CPU", join(c.name, c.cores && `${c.cores} cores`, c.threads && `${c.threads} threads`, s.customBuild && c.socket && `socket ${c.socket}`));
  add("RAM", join([size(m.totalGB), m.type].filter(Boolean).join(" "), m.soldered ? "built in, no slots" : m.slotsTotal ? `${m.slotsUsed} of ${m.slotsTotal} slots used` : "", m.maxGB && `${m.maxGB} GB max`));
  if (!m.soldered) for (const x of m.modules || []) add(`RAM ${x.slot || "stick"}`, join([size(x.sizeGB), x.type, x.formFactor].filter(Boolean).join(" "), x.speed && `${x.speed} MT/s${x.ratedSpeed > x.speed ? ` (rated ${x.ratedSpeed})` : ""}`, [x.manufacturer, x.partNumber].filter(Boolean).join(" ")));
  else if (m.modules?.[0]?.speed) add("RAM speed", `${m.modules[0].speed} MT/s`);
  for (const g of p.gpus || []) add("GPU", g.noDriver ? "Graphics driver not installed" : join(g.name, g.vramGB && `${g.vramGB} GB`), g.noDriver);
  if (mb) add("Motherboard", join([mb.manufacturer, mb.model].filter(Boolean).join(" "), mb.version && !/^x\.x$/i.test(mb.version) && `rev ${mb.version}`));
  for (const d of p.storage || []) add(d.external ? "External drive" : "Drive", join([size(d.sizeGB), d.kind].filter(Boolean).join(" "), d.name, d.health, d.wearPct != null && `${d.wearPct}% worn`, d.tempC && `${d.tempC}°C`, d.powerOnHours && `${d.powerOnHours.toLocaleString("en-US")} hours on`), !!d.health && !/^(healthy|ok|verified)$/i.test(d.health) || d.wearPct >= 90);
  for (const v of p.volumes || []) add(`Space ${v.letter.replace(/:$/, "")}`, `${size(v.freeGB)} free of ${size(v.sizeGB)}`, v.sizeGB > 0 && v.freeGB / v.sizeGB < 0.1);
  for (const b of p.battery || []) add("Battery", join(b.healthPct != null && `${b.healthPct}% health`, b.cycles != null && `${b.cycles} cycles`, b.fullMWh && b.designMWh && `${(b.fullMWh / 1000).toFixed(1)} of ${(b.designMWh / 1000).toFixed(1)} Wh`, b.condition), (b.healthPct != null && b.healthPct < 80) || (b.condition && b.condition !== "Normal"));
  if (s.formFactor === "Laptop" && !(p.battery || []).length) add("Battery", "Not detected", true);
  (p.displays || []).forEach((d, i) => add("Display", join(d.name, d.sizeIn && `${d.sizeIn}"`, !i && p.resolution)));
  for (const n of p.network || []) add("Network", join(n.name, n.status === "Up" && `connected at ${n.speed}`));
  add("Bluetooth", join(...(p.bluetooth || [])));
  add("Camera", join(...(p.cameras || [])));
  add("Fingerprint", join(...(p.fingerprint || [])));
  add("Audio", join(...(p.audio || [])));
  add("Optical drive", join(...(p.optical || [])));
  add(p.platform === "mac" ? "macOS" : "Windows", join([o.name, o.release].filter(Boolean).join(" "), o.build && `build ${o.build}`, o.installed && `installed ${o.installed}`));
  if (o.activated != null) add("Activated", o.activated ? "Yes" : "No", !o.activated);
  if (o.encryption) add("BitLocker", o.encryption, /^On|ing$/.test(o.encryption));
  if (o.activationLock != null) add("Activation Lock", o.activationLock ? "On" : "Off", o.activationLock);
  add("BIOS", join(bios.version, bios.date, bios.secureBoot != null && `Secure Boot ${bios.secureBoot ? "on" : "off"}`, bios.tpm && `TPM ${bios.tpm}`));
  for (const x of p.problems || []) add("Device problem", `${x.name}: ${x.why}`, true);
  return rows;
}
function profileHtml(p) {
  const notes = [];
  if (p.demo) notes.push("Sample data, not this computer.");
  if (p.platform === "windows" && !p.admin && !p.demo) notes.push("Drive wear, temperature and hours need the profiler run as administrator.");
  if (p.errors?.length) notes.push("Couldn't read: " + p.errors.map(e => e.split(":")[0]).join(", ") + ".");
  return `<table class="pt-table"><tbody>${profileRows(p).map(([k, v, w]) => `<tr class="${w ? "pt-warn" : ""}"><th scope="row">${esc(k)}</th><td>${w ? "⚠ " : ""}${esc(v)}</td></tr>`).join("")}</tbody></table>${notes.map(n => `<div class="pt-small">${esc(n)}</div>`).join("")}`;
}

/* ---------------------------------------------------------------- results */
export function buildResults() {
  return { schema: "lr-pc-test/1", app: VERSION, ticket: S.ticket || null, tech: ctx.user?.name || null, startedAt: S.startedAt, finishedAt: S.finishedAt,
    profile: S.profileState === "ready" ? S.profile : null,
    tests: S.steps.filter(k => k !== "profile").map(k => { const r = S.results[k] || {}; return { key: k, name: byKey(k).name, status: r.status || "skip", faults: r.status === "fail" ? r.faults : [], note: r.status === "fail" ? r.note : "", detail: r.detail || {} }; }) };
}
function detailText(t) {
  const d = t.detail || {}, a = [...(t.faults || [])];
  if (d.badKeys?.length) a.push("bad keys: " + d.badKeys.join(" "));
  if (t.key === "keyboard" && t.status !== "skip" && d.untested?.length) a.push(d.untested.length > 12 ? `${d.untested.length} keys not pressed` : "not pressed: " + d.untested.join(" "));
  if (d.doubles?.length) a.push("possible double presses: " + d.doubles.map(([k, n]) => n > 1 ? `${k} (${n} times)` : k).join(", "));
  if (t.key === "webcam" && d.resolution) a.push(d.resolution);
  if (t.key === "touch" && d.coverage != null && t.status !== "skip") a.push(`${d.coverage}% covered`);
  if (t.note) a.push(t.note);
  return a.join(", ");
}
export function summaryText(r) {
  const out = ["PC TEST RESULTS"];
  if (r.tests.length) { out.push(""); for (const t of r.tests) { const d = detailText(t); out.push(`${{ pass: "PASS", fail: "FAIL", skip: "SKIPPED", na: "N/A" }[t.status]} - ${t.name}${d ? ": " + d : ""}`); } }
  if (r.profile) { out.push("", "HARDWARE"); for (const [k, v, w] of profileRows(r.profile)) out.push(`${w ? "(!) " : ""}${k}: ${v}`); }
  else if (S.steps.includes("profile")) out.push("", "Hardware profile not collected.");
  out.push("", `Tested ${new Date(r.finishedAt || Date.now()).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}${r.tech ? " by " + r.tech : ""}`);
  return out.join("\n");
}
function sendHtml() {
  if (ctx.publicMode) return "";
  const reading = S.steps.includes("profile") && ["waiting", "reading"].includes(S.profileState);
  if (!S.ticket) return `<div class="pt-sendrow"><label class="pt-field" for="pt-ticket">Ticket number<input id="pt-ticket" inputmode="numeric" autocomplete="off" value=""></label><button type="button" class="btn primary" data-pt="send">Upload to ticket</button></div>`;
  if (S.send === "sending") return `<div class="pt-wait"><span class="pt-spin"></span> Uploading to ticket #${esc(S.ticket)}…</div>`;
  if (S.send === "sent") return `<div class="pt-okbox">✓ Uploaded to ticket #${esc(S.ticket)}</div>`;
  if (S.send === "changed") return `<div class="pt-sendrow"><span>Results changed since the upload.</span><button type="button" class="btn primary" data-pt="send">Upload again to #${esc(S.ticket)}</button></div>`;
  if (S.send === "error") return `<div class="pt-alert">Not uploaded: ${esc(S.sendError)}</div><button type="button" class="btn primary" data-pt="send">Retry upload to #${esc(S.ticket)}</button>`;
  if (reading) return `<div class="pt-wait"><span class="pt-spin"></span> ${S.profileState === "reading" ? "Uploads when the hardware profile finishes." : "Waiting for the profiler. Open it on this computer, or upload without it."}</div><button type="button" class="btn small" data-pt="sendnow">Upload without the profile</button>`;
  return `<button type="button" class="btn primary" data-pt="send">Upload to #${esc(S.ticket)}</button>`;
}
function resultsHtml() {
  const r = buildResults(), fails = r.tests.filter(t => t.status === "fail").length;
  const wantsProfile = S.steps.includes("profile");
  return `
    <div class="panel">
      <div class="pt-head"><div><h2>Results</h2>${r.tests.length ? `<p>${fails ? `${fails} of ${r.tests.length} failed` : r.tests.every(t => t.status === "pass") ? "Everything passed" : "No failures"}</p>` : ""}</div></div>
      ${sendHtml()}
      ${r.tests.length ? `<table class="pt-table pt-res"><tbody>${r.tests.map(t => `<tr><th scope="row">${esc(t.name)}</th><td><span class="pt-tag pt-t-${t.status}">${LABEL[t.status]}</span> ${esc(detailText(t))}</td><td class="pt-r"><button type="button" class="btn small ghost" data-pt="redo" data-v="${t.key}">Redo</button></td></tr>`).join("")}</tbody></table>` : ""}
      <div class="pt-verdict">
        <button type="button" class="btn" data-pt="copy">Copy summary</button>
        <button type="button" class="btn" data-pt="json">Download data</button>
        <button type="button" class="btn ghost" data-pt="new">New test</button>
      </div>
    </div>
    ${wantsProfile ? `<div class="panel"><h2>Hardware profile</h2>${S.profileState === "ready" ? profileHtml(S.profile) : S.profileState === "skipped" ? `<div class="pt-small">Skipped.</div>` : profileStepHtml()}</div>` : ""}`;
}
async function send() {
  if (S.send === "sending") return;
  if (!S.ticket) { toast("Enter a ticket number first", "error"); return; }
  const run = S;
  S.send = "sending"; draw();
  try {
    if (!ctx.sendResults) throw new Error("the toolkit isn't connected to RepairShopr for this app yet.");
    const results = buildResults();
    await ctx.sendResults({ ticket: S.ticket, summary: summaryText(results), results });
    run.send = "sent";
  } catch (e) { run.send = "error"; run.sendError = e.message || String(e); }
  if (run === S && S.screen === "results") draw();
}
function autoSend() {
  if (ctx.publicMode || !S.ticket || S.send !== "idle" || S.screen !== "results") return;
  if (S.steps.includes("profile") && ["waiting", "reading", "error"].includes(S.profileState)) return;
  send();
}

/* ---------------------------------------------------------------- moving through a run */
function advance() {
  if (S.redo) { S.redo = false; S.screen = "results"; S.finishedAt = new Date().toISOString(); if (S.send === "sent") S.send = "changed"; draw(); return; }
  if (S.at < S.steps.length - 1) { S.at++; draw(); }
  else { S.screen = "results"; S.finishedAt = new Date().toISOString(); draw(); autoSend(); }
  root?.scrollIntoView?.({ block: "nearest" });
}
async function copy(text, done) {
  try { await navigator.clipboard.writeText(text); }
  catch (e) {
    const t = document.createElement("textarea"); t.className = "pt-offscreen"; t.value = text; document.body.append(t); t.select();
    const ok = document.execCommand("copy"); t.remove();
    if (!ok) { toast("Couldn't copy", "error"); return; }
  }
  toast(done);
}
const ACTIONS = {
  pick(v, el) { const set = byKey(v) && missing(byKey(v)) ? forced : picks; el.checked ? set.add(v) : set.delete(v); store.set("picks", JSON.stringify([...picks])); const b = $("[data-pt=start]"), n = chosen().length; b.disabled = !n; b.textContent = startLabel(n); },
  preset(v) { forced.clear(); picks = new Set(v === "all" ? ["profile", ...TESTS.map(t => t.key)] : v === "profile" ? ["profile"] : []); store.set("picks", JSON.stringify([...picks])); draw(); },
  start() {
    const ticket = S.ticket;
    S = fresh(); S.ticket = ticket; S.steps = chosen(); S.screen = "run"; S.startedAt = new Date().toISOString();
    if (S.steps[0] === "profile") getProfile();
    draw();
  },
  next: advance,
  retry() { getProfile(); refreshProfile(); },
  profskip() { pollGen++; S.profileState = "skipped"; S.screen === "results" ? (draw(), autoSend()) : advance(); },
  copymac() { copy(MAC_COMMAND, "Command copied"); },
  macread() {
    try { S.profile = macProfile($("#pt-macbox").value); S.profileState = "ready"; S.profileError = ""; refreshProfile(); }
    catch (e) { toast(e.message, "error"); }
  },
  failopen() { const f = $("#pt-failbox"); f.hidden = false; f.scrollIntoView({ block: "nearest" }); },
  fault(v, el) { const r = cur(), i = r.faults.indexOf(v); i < 0 ? r.faults.push(v) : r.faults.splice(i, 1); el.classList.toggle("pt-on", i < 0); el.setAttribute("aria-pressed", i < 0); },
  verdict(v) { if (v === "pass" && passGate && passGate()) return; cur().status = v; advance(); },
  back() {
    if (S.redo) { S.redo = false; S.screen = "results"; S.results[S.steps[S.at]] = S.before; draw(); return; }
    if (S.at) { S.at--; draw(); } else { pollGen++; const t = S.ticket; S = fresh(); S.ticket = t; draw(); }
  },
  redo(v) { S.before = structuredClone(S.results[v]); S.at = S.steps.indexOf(v); S.screen = "run"; S.redo = true; S.results[v] = undefined; draw(); },
  copy() { copy(summaryText(buildResults()), "Summary copied"); },
  json() {
    const a = document.createElement("a"), id = S.ticket || S.profile?.system?.serial || "results";
    a.href = URL.createObjectURL(new Blob([JSON.stringify(buildResults(), null, 2)], { type: "application/json" }));
    a.download = `pc-test-${String(id).replace(/[^\w-]/g, "_")}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  },
  send,
  sendnow() { if (S.profileState !== "ready") { pollGen++; S.profileState = "skipped"; } send(); },
  new() { pollGen++; S = fresh(); draw(); },
};

/* ================================================================ the tests
   Each gets (stage, result) and returns a function that stops everything it started. */
const mediaError = (e, what) => e.name === "NotAllowedError" ? `The browser blocked the ${what}. Allow it from the icon in the address bar, then try again.`
  : e.name === "NotFoundError" ? `No ${what} found.` : e.name === "NotReadableError" ? `Another program is using the ${what}, or its driver failed.` : e.message || String(e);

// Camera / mic share this: device menu, start, stop, retry.
function mediaTest(stage, kind, what, onStream) {
  let stream = null, dead = false, turn = 0, cleanup = null;
  const sel = stage.querySelector("select"), err = stage.querySelector(".pt-alert"), again = stage.querySelector(".pt-again");
  const stop = () => { if (cleanup) { cleanup(); cleanup = null; } stream?.getTracks().forEach(t => t.stop()); stream = null; };
  async function start(id) {
    const mine = ++turn;
    stop(); err.hidden = again.hidden = true;
    try {
      if (!navigator.mediaDevices) throw new Error("This page has to be on https to use the " + what + ".");
      const dev = id ? { deviceId: { exact: id } } : {};
      const s = await navigator.mediaDevices.getUserMedia(kind === "video" ? { video: { ...dev, width: { ideal: 3840 }, height: { ideal: 2160 } } }
        : { audio: { ...dev, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      if (dead || mine !== turn) { s.getTracks().forEach(t => t.stop()); return; }
      stream = s;
      const track = s.getTracks()[0], list = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === kind + "input");
      if (dead || mine !== turn) { s.getTracks().forEach(t => t.stop()); return; }
      sel.innerHTML = list.map((d, i) => `<option value="${esc(d.deviceId)}" ${d.deviceId === track.getSettings().deviceId ? "selected" : ""}>${esc(d.label || what + " " + (i + 1))}</option>`).join("");
      sel.hidden = list.length < 2;
      cleanup = onStream(s, track) || null;
    } catch (e) { if (!dead && mine === turn) { err.textContent = mediaError(e, what); err.hidden = again.hidden = false; } }
  }
  sel.onchange = () => start(sel.value);
  again.onclick = () => start();
  start();
  return () => { dead = true; stop(); };
}
const MEDIA_BITS = `<div class="pt-alert" hidden></div><button type="button" class="btn small pt-again" hidden>Try again</button><select hidden aria-label="Device"></select>`;

function runWebcam(stage, r) {
  stage.innerHTML = `<video class="pt-video" autoplay playsinline muted></video><div class="pt-small" id="pt-caminfo">Starting the camera…</div>${MEDIA_BITS}`;
  const v = stage.querySelector("video"), info = stage.querySelector("#pt-caminfo");
  return mediaTest(stage, "video", "camera", (s, track) => {
    v.srcObject = s;
    const replay = () => { if (v.srcObject && v.isConnected) v.play().catch(() => {}); };   // the toolkit re-inserts the page as it refreshes, which pauses video
    v.addEventListener("pause", replay);
    const c = document.createElement("canvas"); c.width = 32; c.height = 18;
    const g = c.getContext("2d", { willReadFrequently: true });
    const timer = setInterval(() => {
      if (!v.videoWidth) return;
      g.drawImage(v, 0, 0, 32, 18);
      const px = g.getImageData(0, 0, 32, 18).data; let sum = 0;
      for (let i = 0; i < px.length; i += 4) sum += px[i] + px[i + 1] + px[i + 2];
      const dark = sum / (px.length / 4 * 3) < 6;
      r.detail = { device: track.label, resolution: `${v.videoWidth} x ${v.videoHeight}` };
      info.textContent = `${track.label}, ${v.videoWidth} x ${v.videoHeight}${dark ? ". The picture is black: check the privacy shutter or camera key." : ""}`;
    }, 500);
    return () => { clearInterval(timer); v.removeEventListener("pause", replay); v.srcObject = null; };
  });
}

function runMic(stage, r) {
  stage.innerHTML = `<div class="pt-meter"><i></i></div><div class="pt-small" id="pt-micinfo">Starting the microphone…</div>
    <button type="button" class="btn" id="pt-rec" disabled>● Record 4 seconds</button> <audio controls hidden></audio>${MEDIA_BITS}`;
  const bar = stage.querySelector(".pt-meter i"), info = stage.querySelector("#pt-micinfo"), btn = stage.querySelector("#pt-rec"), player = stage.querySelector("audio");
  let url = null;
  const stop = mediaTest(stage, "audio", "microphone", (s, track) => {
    const ac = new AudioContext(), an = ac.createAnalyser(), buf = new Float32Array(an.fftSize = 2048);
    ac.createMediaStreamSource(s).connect(an);
    ac.resume();
    let heard = 0, rec = null, t1 = 0, t2 = 0;
    info.textContent = `${track.label}. Say something.`;
    const timer = setInterval(() => {
      an.getFloatTimeDomainData(buf);
      let sum = 0; for (const x of buf) sum += x * x;
      const db = 20 * Math.log10(Math.sqrt(sum / buf.length) || 1e-6);
      bar.style.width = Math.max(0, Math.min(100, (db + 70) * 1.6)) + "%";
      if (db > -45) heard++;
      if (heard === 3) { heard++; info.textContent = `${track.label}. Picking up sound ✓`; }
      r.detail = { device: track.label, heardSound: heard > 3 };
    }, 60);
    btn.disabled = !window.MediaRecorder;
    btn.onclick = () => {
      const parts = []; rec = new MediaRecorder(s);
      rec.ondataavailable = e => parts.push(e.data);
      rec.onstop = () => { if (!player.isConnected) return; if (url) URL.revokeObjectURL(url); url = URL.createObjectURL(new Blob(parts, { type: rec.mimeType })); player.src = url; player.hidden = false; player.play().catch(() => {}); };
      player.pause(); rec.start(); btn.disabled = true;
      let left = 4; btn.textContent = `Recording… ${left}`;
      t1 = setInterval(() => { if (--left > 0) btn.textContent = `Recording… ${left}`; }, 1000);
      t2 = setTimeout(() => { clearInterval(t1); if (rec.state !== "inactive") rec.stop(); btn.disabled = false; btn.textContent = "● Record again"; }, 4000);
    };
    return () => { clearInterval(timer); clearInterval(t1); clearTimeout(t2); if (rec && rec.state !== "inactive") { rec.onstop = null; rec.stop(); } ac.close(); btn.disabled = true; btn.textContent = "● Record 4 seconds"; };
  });
  return () => { stop(); player.pause(); if (url) URL.revokeObjectURL(url); };
}

function runSpeakers(stage, r) {
  stage.innerHTML = `<div class="pt-spk"><button type="button" class="btn" data-s="left">◀ Left</button><button type="button" class="btn" data-s="both">Both</button><button type="button" class="btn" data-s="right">Right ▶</button><button type="button" class="btn" data-s="speech">🗣 Voice</button><button type="button" class="btn" data-s="sweep">Low to high sweep</button></div><div class="pt-small" aria-live="polite">Nothing playing</div>`;
  let ac = null, osc = null, line = null, late = 0;
  const synth = window.speechSynthesis;
  synth?.getVoices();   // voices load in the background; ask early
  const hush = () => { clearTimeout(late); line = null; synth?.cancel(); };
  // The computer's own voice, so there's no sound file to load. Prefer one that works offline.
  function speak() {
    const none = () => { hush(); say.textContent = "This computer has no working voice for the browser, so nothing played. That isn't a speaker fault. Use the other buttons."; };
    if (!synth) return none();
    const vs = synth.getVoices().filter(v => /^en/i.test(v.lang)), v = vs.find(x => x.localService && x.default) || vs.find(x => x.localService) || vs[0];
    const u = line = new SpeechSynthesisUtterance("Testing. One, two, three. Testing. One, two, three.");
    u.lang = "en-US"; if (v) u.voice = v;
    u.rate = 0.95;
    u.onstart = () => { if (line !== u) return; clearTimeout(late); say.textContent = "Playing a voice: \u201cTesting, 1, 2, 3\u201d"; played.add("speech"); r.detail = { played: [...played] }; };
    u.onend = () => { if (line === u) { hush(); say.textContent = "Nothing playing"; } };
    u.onerror = () => { if (line === u) none(); };
    say.textContent = "Starting the voice…";
    late = setTimeout(() => { if (line === u) none(); }, 4000);
    synth.speak(u);
  }
  const say = stage.querySelector(".pt-small"), played = new Set();
  stage.querySelectorAll("[data-s]").forEach(b => b.onclick = () => {
    hush();
    if (osc) { osc.onended = null; osc.stop(); osc = null; }
    if (b.dataset.s === "speech") return speak();
    ac = ac || new AudioContext(); ac.resume();
    const how = b.dataset.s, t = ac.currentTime, len = how === "sweep" ? 6 : 1.6, vol = ac.createGain(), pan = ac.createStereoPanner(), o = osc = ac.createOscillator();
    pan.pan.value = how === "left" ? -1 : how === "right" ? 1 : 0;
    if (how === "sweep") { o.frequency.setValueAtTime(80, t); o.frequency.exponentialRampToValueAtTime(12000, t + len); }
    else { o.frequency.setValueAtTime(440, t); o.frequency.setValueAtTime(660, t + 0.5); o.frequency.setValueAtTime(880, t + 1); }
    vol.gain.setValueAtTime(0, t); vol.gain.linearRampToValueAtTime(0.35, t + 0.04); vol.gain.setValueAtTime(0.35, t + len - 0.08); vol.gain.linearRampToValueAtTime(0, t + len);
    o.connect(vol).connect(pan).connect(ac.destination); o.start(t); o.stop(t + len);
    say.textContent = { left: "Playing on the left only", right: "Playing on the right only", both: "Playing on both", sweep: "Sweeping. Listen for rattles and dropouts." }[how];
    o.onended = () => { if (osc === o) { osc = null; say.textContent = "Nothing playing"; } };
    played.add(how); r.detail = { played: [...played] };
  });
  return () => { hush(); if (ac) ac.close(); };
}

/* ---- keyboard */
const K = (code, label, w = 1) => ({ code, label, w }), gap = w => ({ gap: w });
const letters = s => s.split("").map(c => K("Key" + c, c));
function keyRows(layout) {
  const F = n => K("F" + n, "F" + n), M = IS_MAC, laptop = layout.startsWith("laptop");
  const digits = [K("Backquote", "`"), ..."1234567890".split("").map(c => K("Digit" + c, c)), K("Minus", "-"), K("Equal", "="), K("Backspace", M ? "delete" : "Backspace", 2)];
  const top = [K("Tab", "Tab", 1.5), ...letters("QWERTYUIOP"), K("BracketLeft", "["), K("BracketRight", "]"), K("Backslash", "\\", 1.5)];
  const home = [K("CapsLock", "Caps", 1.75), ...letters("ASDFGHJKL"), K("Semicolon", ";"), K("Quote", "'"), K("Enter", M ? "return" : "Enter", 2.25)];
  const low = [...letters("ZXCVBNM"), K("Comma", ","), K("Period", "."), K("Slash", "/")];
  const P = [
    [gap(4)], [K("NumLock", "Num"), K("NumpadDivide", "/"), K("NumpadMultiply", "*"), K("NumpadSubtract", "-")], [K("Numpad7", "7"), K("Numpad8", "8"), K("Numpad9", "9"), K("NumpadAdd", "+")],
    [K("Numpad4", "4"), K("Numpad5", "5"), K("Numpad6", "6"), gap(1)], [K("Numpad1", "1"), K("Numpad2", "2"), K("Numpad3", "3"), K("NumpadEnter", "Ent")], [K("Numpad0", "0", 2), K("NumpadDecimal", "."), gap(1)]];
  if (laptop) {
    const rows = [
      [K("Escape", "Esc"), ...Array.from({ length: 12 }, (_, i) => F(i + 1)), M ? gap(1) : K("Delete", "Del")], digits, top, home,
      [K("ShiftLeft", "Shift", 2), ...low, K("ShiftRight", "Shift", 1), K("ArrowUp", "↑"), gap(1)],
      [...(M ? [K("ControlLeft", "ctrl"), K("AltLeft", "opt"), K("MetaLeft", "⌘", 1.25), K("Space", "Space", 6.25), K("MetaRight", "⌘", 1.25), K("AltRight", "opt", 1.25)]
        : [K("ControlLeft", "Ctrl", 1.25), K("MetaLeft", "Win", 1.25), K("AltLeft", "Alt", 1.25), K("Space", "Space", 5.75), K("AltRight", "Alt", 1.25), K("ControlRight", "Ctrl", 1.25)]),
        K("ArrowLeft", "←"), K("ArrowDown", "↓"), K("ArrowRight", "→")]];
    return layout === "laptoppad" ? rows.map((r, i) => [...r, gap(.4), ...P[i]]) : rows;
  }
  const rows = [
    [K("Escape", "Esc"), gap(1), F(1), F(2), F(3), F(4), gap(.5), F(5), F(6), F(7), F(8), gap(.5), F(9), F(10), F(11), F(12)], digits, top, home,
    [K("ShiftLeft", "Shift", 2.25), ...low, K("ShiftRight", "Shift", 2.75)],
    M ? [K("ControlLeft", "control", 1.5), K("AltLeft", "option", 1.25), K("MetaLeft", "⌘", 1.5), K("Space", "Space", 6.5), K("MetaRight", "⌘", 1.5), K("AltRight", "option", 1.25), K("ControlRight", "control", 1.5)]
      : [K("ControlLeft", "Ctrl", 1.5), K("MetaLeft", "Win", 1.25), K("AltLeft", "Alt", 1.25), K("Space", "Space", 7), K("AltRight", "Alt", 1.25), K("ContextMenu", "Menu", 1.25), K("ControlRight", "Ctrl", 1.5)]];
  const N = [
    [K("PrintScreen", "PrtSc"), K("ScrollLock", "ScrLk"), K("Pause", "Pause")], [K("Insert", "Ins"), K("Home", "Home"), K("PageUp", "PgUp")], [K("Delete", "Del"), K("End", "End"), K("PageDown", "PgDn")],
    [gap(3)], [gap(1), K("ArrowUp", "↑"), gap(1)], [K("ArrowLeft", "←"), K("ArrowDown", "↓"), K("ArrowRight", "→")]];
  return rows.map((r, i) => [...r, gap(.4), ...N[i], ...(layout === "full" ? [gap(.4), ...P[i]] : [])]);
}
const LAYOUTS = [["full", "Desktop, full size"], ["tkl", "Desktop, no number pad"], ["laptoppad", "Laptop with number pad"], ["laptop", "Laptop"]];
// Short names for the "What you typed" box, one or two lines of up to 4 letters, so every key fits the same small square.
const SHORT = { ShiftLeft: "LFT SHFT", ShiftRight: "RT SHFT", ControlLeft: "LFT CTRL", ControlRight: "RT CTRL", AltLeft: IS_MAC ? "LFT OPT" : "LFT ALT", AltRight: IS_MAC ? "RT OPT" : "RT ALT",
  MetaLeft: IS_MAC ? "LFT ⌘" : "LFT WIN", MetaRight: IS_MAC ? "RT ⌘" : "RT WIN", CapsLock: "CAPS", Tab: "TAB", Enter: "ENT", NumpadEnter: "NUM ENT", Backspace: IS_MAC ? "DEL" : "BKSP", Delete: "DEL", Insert: "INS",
  Escape: "ESC", Home: "HOME", End: "END", PageUp: "PG UP", PageDown: "PG DN", PrintScreen: "PRT SC", ScrollLock: "SCR LK", Pause: "PAUS", NumLock: "NUM LK", ContextMenu: "MENU",
  ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", AudioVolumeUp: "VOL UP", AudioVolumeDown: "VOL DN", AudioVolumeMute: "MUTE", MediaPlayPause: "PLAY", MediaTrackNext: "NEXT", MediaTrackPrevious: "PREV" };
const shortName = (code, label) => SHORT[code] || (label.length <= 4 ? label : label.replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 8).replace(/^(.{4})(.)/, "$1 $2"));
const DOUBLE_MS = 50;   // pressed again this soon after letting go is faster than a finger can manage
function runKeyboard(stage, r) {
  const st = r.keys || (r.keys = {});          // code -> "ok" | "bad" | "none" (not on this keyboard)
  const log = r.typed || (r.typed = []);       // every press: { t: text, name: boxed key name?, n: auto-repeats while held, dbl }
  const dbl = r.dbl || (r.dbl = {});
  let layout = store.get("layout"), last = "", ask = null;
  if (!LAYOUTS.some(l => l[0] === layout)) layout = "full";
  const down = new Map(), upAt = {};
  stage.innerHTML = `
    <div class="pt-kctl"><label>Layout <select>${LAYOUTS.map(([k, n]) => `<option value="${k}">${n}</option>`).join("")}</select></label>
      <button type="button" class="btn small" data-k="full">Full screen (catches ${IS_MAC ? "more shortcuts" : "the Windows key"})</button><button type="button" class="btn small ghost" data-k="reset">Start over</button></div>
    <div class="pt-kb"></div><div class="pt-small" id="pt-kinfo" aria-live="off"></div>
    <div class="pt-typedhead"><b>What you typed</b><button type="button" class="btn small ghost" data-k="clear">Clear</button></div>
    <div class="pt-typed" id="pt-typed"></div>
    <div class="pt-small">Red means the same key fired twice within ${DOUBLE_MS} ms, a likely double press. ×5 means the key was held and repeated.</div>
    <div id="pt-ask"></div>`;
  const map = stage.querySelector(".pt-kb"), info = stage.querySelector("#pt-kinfo"), typed = stage.querySelector("#pt-typed"), sel = stage.querySelector("select"), askBox = stage.querySelector("#pt-ask");
  const all = () => keyRows(layout).flat().filter(k => k.code);
  const nm = k => /^Numpad/.test(k.code) ? "Num " + k.label : /Left$/.test(k.code) && !/^(Arrow|Bracket)/.test(k.code) ? "Left " + k.label : /Right$/.test(k.code) && !/^(Arrow|Bracket)/.test(k.code) ? "Right " + k.label : k.label;
  const untested = () => all().filter(k => !st[k.code]);
  const el = c => map.querySelector(`[data-code="${CSS.escape(c)}"]`);

  function tally() {
    const ks = all().filter(k => st[k.code] !== "none"), ok = ks.filter(k => st[k.code] === "ok").length;
    r.detail = { layout, pressed: ok, total: ks.length, badKeys: ks.filter(k => st[k.code] === "bad").map(nm), untested: untested().map(nm), notOnKeyboard: all().filter(k => st[k.code] === "none").map(nm), doubles: Object.entries(dbl) };
    const held = [...down].filter(([, d]) => Date.now() - d.at > 4000).map(([c]) => c);
    info.textContent = `${ok} of ${ks.length} keys${last ? `. Last: ${last}` : ""}${held.length ? `. Still held down: ${held.join(", ")}. It may be stuck.` : ""}`;
  }
  function paint() {
    sel.value = layout;
    map.innerHTML = keyRows(layout).map(row => `<div class="pt-krow">${row.map(k => k.code ? `<span class="pt-key pt-k-${st[k.code] || "new"}" style="flex-grow:${k.w}" data-code="${k.code}">${esc(k.label)}</span>` : `<span style="flex-grow:${k.gap}"></span>`).join("")}</div>`).join("");
    tally();
  }
  function setLayout(v) { layout = v; store.set("layout", v); paint(); }
  const logHtml = e => `<span class="${e.dbl ? "pt-tdbl" : ""}">${e.name ? `<b class="pt-tk" title="${esc(e.t)}">${esc(e.s).replace(" ", "<br>")}</b>` : esc(e.t)}${e.n ? `<sub>×${e.n + 1}</sub>` : ""}</span>`;
  function drawLog() { typed.innerHTML = log.map(logHtml).join(""); typed.scrollTop = typed.scrollHeight; }
  function addLog(e) {
    log.push(e); typed.insertAdjacentHTML("beforeend", logHtml(e));
    if (log.length > 2000) { log.shift(); typed.firstChild.remove(); }
    typed.scrollTop = typed.scrollHeight;
  }

  // Every key counts, wherever the focus is. Only the note box keeps its own typing.
  const inNote = e => !!(e.target.closest && e.target.closest("input:not([type=checkbox]), textarea"));
  const press = e => {
    if (inNote(e)) return;
    e.preventDefault(); e.stopPropagation();
    const c = e.code, held = down.get(c);
    if (held && e.repeat) {      // auto-repeat: count it on the same entry instead of filling the log
      held.entry.n++;
      const i = log.indexOf(held.entry); if (i >= 0) typed.children[i].outerHTML = logHtml(held.entry);
      return;
    }
    const known = all().find(k => k.code === c), text = e.key.length === 1;
    const quick = upAt[c] != null && e.timeStamp - upAt[c] < DOUBLE_MS;
    const label = known ? nm(known) : e.key === "Unidentified" ? c || "Unknown key" : e.key;
    if (quick) dbl[label] = (dbl[label] || 0) + 1;
    const entry = { t: e.key === " " ? "␣" : text ? e.key : label, s: text ? "" : shortName(c, label), name: !text, n: 0, dbl: quick };
    down.set(c, { at: Date.now(), entry }); addLog(entry);
    st[c] = "ok"; last = label;
    const k = el(c); if (k) k.className = "pt-key pt-k-ok pt-kdown";
    tally(); if (ask) drawAsk();
  };
  const lift = e => {
    if (inNote(e) && !down.has(e.code)) return;
    e.preventDefault(); e.stopPropagation();
    if (e.code === "PrintScreen" && !down.has(e.code)) { st[e.code] = "ok"; last = "PrtSc"; addLog({ t: "PrtSc", s: SHORT.PrintScreen, name: true, n: 0, dbl: false }); const k = el(e.code); if (k) k.className = "pt-key pt-k-ok"; }   // Windows only reports this one on the way up
    upAt[e.code] = e.timeStamp;
    if (e.key === "Meta") down.clear(); else down.delete(e.code);      // macOS drops key-ups while Command is held
    map.querySelectorAll(".pt-kdown").forEach(b => { if (!down.has(b.dataset.code)) b.classList.remove("pt-kdown"); });
    tally(); if (ask) drawAsk();
  };
  const blur = () => { down.clear(); map.querySelectorAll(".pt-kdown").forEach(b => b.classList.remove("pt-kdown")); };

  /* Pass with keys left over: ask what they are. Untick keys to answer for some of them at a time. */
  function drawAsk() {
    const left = untested();
    if (!left.length) { closeAsk(); return; }
    const n = left.filter(k => !ask.off.has(k.code)).length, these = left.length === 1 ? "this key" : n === left.length ? `all ${n}` : `${n} selected`;
    askBox.innerHTML = `<div class="sc-scrim pt-scrim"><div class="sc-modal" role="dialog" aria-modal="true" aria-label="Untested keys">
      <h3>${left.length} key${left.length > 1 ? "s haven't" : " hasn't"} been pressed</h3>
      <p class="pt-small">${left.length > 1 ? "Click a key to leave it out of your answer. You'll be asked about the rest next. " : ""}Pressing a key now still counts.</p>
      <div class="pt-chips pt-asklist">${left.map(k => `<button type="button" class="pt-chip ${ask.off.has(k.code) ? "" : "pt-on"}" aria-pressed="${!ask.off.has(k.code)}" data-a="key" data-v="${k.code}">${esc(nm(k))}</button>`).join("")}</div>
      <div class="pt-askbtns">
        <button type="button" class="btn pt-fail" data-a="bad" ${n ? "" : "disabled"}>Bad keys (${these})</button>
        <button type="button" class="btn" data-a="none" ${n ? "" : "disabled"}>Not on this keyboard (${these})</button>
        <button type="button" class="btn primary" data-a="more">Continue testing</button>
      </div>
      <div class="pt-asklay"><b>Switch to a different keyboard</b><div class="pt-chips">${LAYOUTS.filter(l => l[0] !== layout).map(([k, name]) => `<button type="button" class="btn small" data-a="layout" data-v="${k}">${name}</button>`).join("")}</div></div>
    </div></div>`;
  }
  function closeAsk() { ask = null; askBox.innerHTML = ""; }
  askBox.onclick = e => {
    const b = e.target.closest("[data-a]"); if (!b || b.disabled || !ask) return;
    const a = b.dataset.a, v = b.dataset.v;
    if (a === "key") { ask.off.has(v) ? ask.off.delete(v) : ask.off.add(v); drawAsk(); return; }
    if (a === "more") { closeAsk(); return; }
    if (a === "layout") { closeAsk(); setLayout(v); return; }
    for (const k of untested()) if (!ask.off.has(k.code)) st[k.code] = a;
    ask.off.clear(); paint();
    if (untested().length) drawAsk(); else finish();
  };
  function finish() {
    const bad = r.detail.badKeys.length;
    closeAsk(); r.status = bad ? "fail" : "pass";
    if (bad) toast(`Keyboard saved as failed: ${bad} bad key${bad > 1 ? "s" : ""}`);
    advance();
  }
  passGate = () => {
    if (!untested().length) { finish(); return true; }
    ask = { off: new Set() }; drawAsk(); return true;
  };

  sel.onchange = () => setLayout(sel.value);
  stage.querySelector("[data-k=clear]").onclick = () => { log.length = 0; drawLog(); };
  stage.querySelector("[data-k=reset]").onclick = () => { for (const o of [st, dbl]) for (const k in o) delete o[k]; log.length = 0; last = ""; drawLog(); paint(); };
  stage.querySelector("[data-k=full]").onclick = async () => {
    try { if (document.fullscreenElement) await document.exitFullscreen(); else { await document.documentElement.requestFullscreen(); await navigator.keyboard?.lock?.(); info.textContent = "Hold Esc to leave full screen."; } }
    catch (e) { toast("Full screen isn't available here", "error"); }
  };
  addEventListener("keydown", press, true); addEventListener("keyup", lift, true); addEventListener("blur", blur);
  const timer = setInterval(() => { if (down.size) tally(); }, 1000);
  document.activeElement?.blur?.();
  drawLog(); paint();
  return () => { removeEventListener("keydown", press, true); removeEventListener("keyup", lift, true); removeEventListener("blur", blur); clearInterval(timer); navigator.keyboard?.unlock?.(); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); };
}

/* ---- trackpad */
const cells = n => Array.from({ length: n }, () => "<i></i>").join("");
// A press reports an empty list here, so always include the event itself.
const points = e => [...(e.getCoalescedEvents?.() || []), e];
function hitCell(grid, x, y) {
  const b = grid.getBoundingClientRect(), cols = +grid.dataset.cols, rows = +grid.dataset.rows;
  const c = Math.floor((x - b.left) / b.width * cols), w = Math.floor((y - b.top) / b.height * rows);
  if (c >= 0 && w >= 0 && c < cols && w < rows) grid.children[w * cols + c].classList.add("pt-hit");
  return Math.floor(grid.querySelectorAll(".pt-hit").length / (cols * rows) * 100);
}
function runTrackpad(stage, r) {
  const need = [["left", "Left click"], ["right", "Right click"], ["double", "Double-click"], ["up", "Scroll up"], ["down", "Scroll down"], ["middle", "Middle click (optional)"]];
  stage.innerHTML = `<div class="pt-chips">${need.map(([k, n]) => `<span class="pt-chip" data-n="${k}">${n}</span>`).join("")}</div><div class="pt-grid pt-pad" data-cols="12" data-rows="6">${cells(72)}</div><div class="pt-small">0% covered</div>`;
  const pad = stage.querySelector(".pt-pad"), out = stage.querySelector(".pt-small"), d = r.detail = { coverage: 0, worked: [] };
  const got = k => { if (!d.worked.includes(k)) { d.worked.push(k); stage.querySelector(`[data-n=${k}]`).classList.add("pt-on"); } };
  pad.onpointermove = e => { for (const p of points(e)) d.coverage = hitCell(pad, p.clientX, p.clientY); out.textContent = `${d.coverage}% covered`; };
  pad.onmousedown = e => { got(["left", "middle", "right"][e.button] || "left"); if (e.button === 1) e.preventDefault(); };
  pad.ondblclick = () => got("double");
  pad.oncontextmenu = e => { e.preventDefault(); got("right"); };
  pad.addEventListener("wheel", e => { e.preventDefault(); if (e.deltaY) got(e.deltaY < 0 ? "up" : "down"); }, { passive: false });
  return null;
}

/* ---- full-screen layers hang off <body>, because the toolkit re-inserts our root as it refreshes and that would end full screen */
function layer(cls, html, onClose) {
  const el = document.createElement("div");
  el.className = "pt-layer " + cls; el.innerHTML = html;
  document.body.append(el);
  let was = false, open = true;
  const fs = () => { if (document.fullscreenElement === el) was = true; else if (was) close(); };
  const key = e => { if (e.key === "Escape") close(); };
  function close() {
    if (!open) return; open = false;
    document.removeEventListener("fullscreenchange", fs); removeEventListener("keydown", key);
    if (document.fullscreenElement === el) document.exitFullscreen().catch(() => {});
    el.remove(); onClose();
  }
  document.addEventListener("fullscreenchange", fs); addEventListener("keydown", key);
  el.requestFullscreen?.().catch(() => {});   // still covers the page if the browser says no
  return { el, close };
}
function runDisplay(stage, r) {
  const looks = [["White", "#fff"], ["Black", "#000"], ["Red", "#f00"], ["Green", "#0f0"], ["Blue", "#00f"], ["Grey", "#808080"], ["Gradient", "linear-gradient(90deg,#000,#fff)"], ["Fine grid", "repeating-conic-gradient(#000 0 25%,#fff 0 50%) 0 0/4px 4px"]];
  stage.innerHTML = `<button type="button" class="btn primary">Start full screen</button><div class="pt-small">Click, or press the right arrow or space, for the next color. Esc stops.</div>`;
  let L = null, off = null;
  stage.querySelector("button").onclick = () => {
    let i = 0;
    L = layer("pt-disp", "<span></span>", () => { removeEventListener("keydown", key); L = off = null; r.detail = { seen: looks.slice(0, i + 1).map(x => x[0]) }; const b = stage.querySelector("button"); b.textContent = "Run it again"; });
    const show = () => { L.el.style.background = looks[i][1]; L.el.firstChild.textContent = i ? "" : `Click for the next color (${looks.length} in all)`; };
    const go = n => { if (i + n < 0) return; if (i + n >= looks.length) { L.close(); return; } i += n; show(); };
    const key = e => { if ([" ", "ArrowRight", "Enter"].includes(e.key)) { e.preventDefault(); go(1); } if (e.key === "ArrowLeft") go(-1); };
    addEventListener("keydown", key); L.el.onclick = () => go(1); off = L.close; show();
  };
  return () => { if (off) off(); };
}
function runTouch(stage, r) {
  stage.innerHTML = `<button type="button" class="btn primary">Start full screen</button><div class="pt-small">Closes by itself when every square is covered. Esc or Done stops early.</div>`;
  const say = stage.querySelector(".pt-small"); let off = null;
  stage.querySelector("button").onclick = () => {
    const live = new Set(); let most = 0, cover = 0;
    const L = layer("pt-touch", `<div class="pt-grid" data-cols="16" data-rows="9">${cells(144)}</div><button type="button" class="btn pt-done">Done</button>`, () => { off = null; r.detail = { coverage: cover, fingers: most }; say.textContent = `${cover}% covered, ${most} finger${most === 1 ? "" : "s"} at once`; });
    off = L.close;
    const g = L.el.querySelector(".pt-grid");
    const move = e => { if (e.pointerType !== "touch") return; for (const p of points(e)) cover = hitCell(g, p.clientX, p.clientY); if (cover === 100 && !live.size) L.close(); };
    g.onpointerdown = e => { if (e.pointerType !== "touch") return; live.add(e.pointerId); most = Math.max(most, live.size); move(e); };
    g.onpointermove = move;
    g.onpointerup = g.onpointercancel = e => { live.delete(e.pointerId); if (cover === 100 && !live.size) L.close(); };
    L.el.querySelector(".pt-done").onclick = L.close;
  };
  return () => { if (off) off(); };
}
