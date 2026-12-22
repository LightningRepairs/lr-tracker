/* Controller Tester: turns a finished report into a PDF. Self-contained (standard PDF fonts, no library).
   report = { shop, title, name, info: [text], result, resultText, tone, note, foot,
              art: { w, h, items } drawn in the controller's own coordinates, legend: [[tone, text]],
              lists: [{ title, tone, rows: [[item, detail]], names: [item] }],
              cal: { status, tone, zero: [text], head: [text], rows: [[text]] } | null }
   art items: { p: "M0 0L1 1Z", m: [a b c d e f] } path | { c: [x, y, r] } | { r: [x, y, w, h, corner] } | { t: text, x, y, size, fit, end }, each with f(ill), s(troke), w(idth) */
const INK = "0.07 0.12 0.24", GREY = "0.40 0.44 0.52", LINE = "0.84 0.87 0.91", NAVY = "0.043 0.118 0.239", GOLD = "1 0.8 0";
const ART = { good: "0.13 0.60 0.24", warn: "0.99 0.77 0.10", bad: "0.83 0.17 0.17", none: "0.86 0.88 0.91", body: "0.965 0.972 0.982", line: "0.62 0.67 0.74", ink: INK, white: "1 1 1", mute: GREY };
const TONE = { good: "0.05 0.45 0.10", warn: "0.70 0.42 0", bad: "0.78 0.13 0.13", none: GREY };
const W = 612, H = 792, M = 48;
// Helvetica widths (1/1000 em) for characters 32-126, for right-aligning and wrapping.
const WID = "278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 333 556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 556 556 333 500 278 556 500 722 500 500 500 334 260 334 584".split(" ").map(Number);
const clean = s => String(s ?? "").replace(/\u2212/g, "-").replace(/[^\x20-\x7e]/g, "?");
const width = (s, size, bold) => [...clean(s)].reduce((a, c) => a + WID[c.charCodeAt(0) - 32], 0) / 1000 * size * (bold ? 1.06 : 1);
function wrap(s, size, max) {
  const out = []; let line = "";
  for (const w of clean(s).split(" ")) { const t = line ? line + " " + w : w; if (line && width(t, size) > max) { out.push(line); line = w; } else line = t; }
  return out.concat(line);
}

export function makePdf(rep) {
  const pages = []; let ops, y;
  const text = (s, x, yy, size = 10, bold = false, color = INK) => ops.push(`BT /F${bold ? 2 : 1} ${size} Tf ${color} rg ${x.toFixed(1)} ${yy.toFixed(1)} Td (${clean(s).replace(/[\\()]/g, "\\$&")}) Tj ET`);
  const rect = (x, yy, w, h, color) => ops.push(`${color} rg ${x} ${yy.toFixed(1)} ${w} ${h} re f`);
  const newPage = () => { ops = []; pages.push(ops); y = H - M; };
  const room = h => { if (y - h < M + 20) newPage(); };

  newPage();
  rect(0, H - 76, W, 76, NAVY); rect(0, H - 80, W, 4, GOLD);
  if (rep.shop) { text(rep.shop, M, H - 38, 20, true, "1 1 1"); text(rep.title, M, H - 60, 12, false, GOLD); } else text(rep.title, M, H - 47, 20, true, "1 1 1");
  y = H - 112;
  text(rep.name, M, y, 16, true);
  for (const line of rep.info) { y -= 15; text(line, M, y, 10, false, GREY); }
  const bw = Math.max(110, width(rep.result, 20, true) + 32);
  rect(W - M - bw, H - 138, bw, 38, TONE[rep.tone]);
  text(rep.result, W - M - bw / 2 - width(rep.result, 20, true) / 2, H - 126, 20, true, "1 1 1");
  text(rep.resultText, W - M - width(rep.resultText, 10), H - 153, 10, false, GREY);
  y = Math.min(y, H - 153) - 22;

  if (rep.note) { text(rep.note, M, y + 4, 10, true); y -= 14; }
  const n2 = v => (Math.round(v * 100) / 100).toString();
  // One picture: x/y are its top left corner on the page, k its scale. PDF counts upward, the drawing downward.
  const picture = (art, left, topY, k) => {
    const paint = o => { const c = []; if (o.f) c.push(ART[o.f] + " rg"); if (o.s) c.push(ART[o.s] + " RG " + n2((o.w || 1.5) * k) + " w 1 j 1 J"); return c.join(" "); }, end = o => (o.f && o.s ? "B" : o.f ? "f" : "S");
    const path = (d, m = [1, 0, 0, 1, 0, 0]) => {
      const out = []; let px = 0, py = 0, sx = 0, sy = 0;
      const at = (x, y0) => n2(left + (m[0] * x + m[2] * y0 + m[4]) * k) + " " + n2(topY - (m[1] * x + m[3] * y0 + m[5]) * k);
      for (const [, c, args] of d.matchAll(/([MLHVCQZ])([^MLHVCQZ]*)/g)) {
        const v = (args.match(/-?\d*\.?\d+/g) || []).map(Number);
        if (c === "Z") { out.push("h"); px = sx; py = sy; continue; }
        const size = { M: 2, L: 2, H: 1, V: 1, C: 6, Q: 4 }[c];
        for (let i = 0; i + size <= v.length; i += size) {
          const a = v.slice(i, i + size);
          if (c === "C") { out.push(`${at(a[0], a[1])} ${at(a[2], a[3])} ${at(a[4], a[5])} c`); px = a[4]; py = a[5]; continue; }
          if (c === "Q") { const f = (p, q) => p + (q - p) * 2 / 3; out.push(`${at(f(px, a[0]), f(py, a[1]))} ${at(f(a[2], a[0]), f(a[3], a[1]))} ${at(a[2], a[3])} c`); px = a[2]; py = a[3]; continue; }
          if (c === "H") px = a[0]; else if (c === "V") py = a[0]; else { px = a[0]; py = a[1]; }
          if (c === "M" && !i) { sx = px; sy = py; }
          out.push(at(px, py) + (c === "M" && !i ? " m" : " l"));
        }
      }
      return out.join(" ");
    };
    const round = (x, y0, w, h, r) => { const q = r * 0.4477; return `M${x + r} ${y0}H${x + w - r}C${x + w - q} ${y0} ${x + w} ${y0 + q} ${x + w} ${y0 + r}V${y0 + h - r}C${x + w} ${y0 + h - q} ${x + w - q} ${y0 + h} ${x + w - r} ${y0 + h}H${x + r}C${x + q} ${y0 + h} ${x} ${y0 + h - q} ${x} ${y0 + h - r}V${y0 + r}C${x} ${y0 + q} ${x + q} ${y0} ${x + r} ${y0}Z`; };
    for (const o of art.items) {
      if (o.t !== undefined) {
        let z = o.size || 24; const w1 = width(o.t, 1, true); if (o.fit) z = Math.min(z, o.fit / w1);
        text(o.t, left + (o.x - (o.end ? w1 * z * (o.end - 1) / 1 : w1 * z / 2)) * k, topY - (o.y + z * 0.36) * k, +(z * k).toFixed(2), true, ART[o.f || "ink"]);
        continue;
      }
      const d = o.p ? path(o.p, o.m) : o.c ? path(round(o.c[0] - o.c[2], o.c[1] - o.c[2], o.c[2] * 2, o.c[2] * 2, o.c[2])) : path(round(o.r[0], o.r[1], o.r[2], o.r[3], Math.min(o.r[4] || 0, o.r[2] / 2, o.r[3] / 2)));
      ops.push(`${paint(o)} ${d} ${end(o)}`);
    }
  };
  if (rep.art) {
    const k = Math.min(370 / rep.art.w, 330 / rep.art.h), aw = rep.art.w * k, ah = rep.art.h * k;
    room(ah + 26); picture(rep.art, (W - aw) / 2, y + 8, k); y -= ah + 8;
    const tw = rep.legend.reduce((a, [, t]) => a + width(t, 9) + 32, -16); let x = (W - tw) / 2;
    for (const [tone, t] of rep.legend) { ops.push(`${ART[tone]} rg ${ART.line} RG 0.5 w ${n2(x)} ${n2(y - 1)} 9 9 re B`); text(t, x + 14, y, 9, false, GREY); x += width(t, 9) + 32; }
    y -= 20;
  }

  const heading = (t, tone, more = 20) => { room(34 + more); y -= 6; if (tone) rect(M, y - 2, 5, 13, tone === "warn" ? ART.warn : TONE[tone]); text(t, tone ? M + 12 : M, y, 12.5, true); y -= 7; rect(M, y, W - 2 * M, 0.8, LINE); y -= 15; };
  for (const s of rep.lists) {
    const n = s.count ?? s.rows.length + s.names.length, cw = (W - 2 * M) / 4, per = Math.ceil(s.names.length / 4);
    heading(`${s.title} (${n})`, s.tone, Math.max(20, Math.min(per * 14, 560)));
    if (!n) { text("None", M, y, 10, false, GREY); y -= 16; }
    for (const [item, detail] of s.rows) {
      const lines = wrap(detail || "", 10, W - M - 190); room(15 + (lines.length - 1) * 13);
      text(item, M, y, 10, true); lines.forEach((l, i) => text(l, 190, y - i * 13)); y -= 15 + (lines.length - 1) * 13;
    }
    if (s.skipped) {
      const lines = wrap(s.skipped, 10, W - M - 190); room(15 + (lines.length - 1) * 13);
      text(s.skipName, M, y, 10, true); lines.forEach((l, i) => text(l, 190, y - i * 13)); y -= 15 + (lines.length - 1) * 13;
    }
    if (per) { room(Math.min(per * 14, 600)); s.names.forEach((name, i) => text(name, M + Math.floor(i / per) * cw, y - (i % per) * 14)); y -= per * 14; }
    y -= 6;
  }
  if (rep.cal) {
    const c = rep.cal, cx = i => (i < 2 ? M + i * 80 : M + 160 + (i - 2) * 59);
    room(60 + c.zero.length * 14 + (c.rows.length + 1) * 15);
    heading("STICK CALIBRATION");
    text(c.status, M, y, 10.5, true, TONE[c.tone]); y -= 16;
    for (const z of c.zero) { text(z, M, y); y -= 14; }
    y -= 4;
    c.head.forEach((h, i) => text(h, cx(i), y, 8.5, true, GREY)); y -= 14;
    for (const r of c.rows) { r.forEach((v, i) => text(v, cx(i), y, 9.5, i === 0)); y -= 14; }
  }
  pages.forEach((p, i) => { ops = p; rep.foot.forEach((l, k) => text(l, M, 30 + (rep.foot.length - 1 - k) * 10, 8, false, GREY)); const n = `Page ${i + 1} of ${pages.length}`; text(n, W - M - width(n, 8), 30, 8, false, GREY); });

  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${pages.map((_, i) => `${5 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>"];
  pages.forEach((p, i) => { const body = p.join("\n");
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + i * 2} 0 R >>`, `<< /Length ${body.length} >>\nstream\n${body}\nendstream`); });
  let out = "%PDF-1.4\n"; const at = [];
  objs.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map(a => String(a).padStart(10, "0") + " 00000 n \n").join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new Blob([out], { type: "application/pdf" });                                     // plain ASCII throughout, so offsets are bytes
}
