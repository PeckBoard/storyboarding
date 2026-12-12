// The 2D plan (design/f-reviewer-views.html `map2d`): rooms, walls (red when
// a finding names them), doors and hatches, items (red when a finding names
// them, blue when hovered in the inventory list), required items missing from
// the model (dashed), each character's route across the panes, the cameras
// with their view cones, the current pane's characters, finding pins and a
// scale bar. Colours that differ by theme come from CSS classes (style.js).
// Every string is set with textContent.

import { svg as s } from "./dom.js";
import { charsAt, envBounds, itemAt } from "./geo.js";

let gridSeq = 0;

/// Items the model lacks but a reviewer requires: the inventory report's
/// `missing` audit rows and `required` entries with no item, each with a pin
/// when a finding names it.
export function missingItems(env, report, findings) {
  if (!env) return [];
  const have = new Set(env.items.map((o) => o.id));
  const out = new Map();
  const req = [...env.required, ...((report && Array.isArray(report.required) && report.required) || [])];
  for (const r of req) if (r && r.id && !have.has(r.id) && !out.has(r.id)) out.set(r.id, { id: r.id, name: r.name || r.id, room: r.room || "", w: r.w || 0.4, d: r.d || 0.4, source: r.source || "" });
  const audit = (report && Array.isArray(report.audit) && report.audit) || [];
  for (const a of audit) if (a && a.status === "missing" && !have.has(a.id) && !out.has(a.id)) out.set(a.id, { id: a.id, name: a.id, room: "", w: 0.4, d: 0.4, source: a.note || "" });
  for (const m of out.values()) {
    const f = (findings || []).find((x) => x.object_id === m.id && x.map_pin);
    m.pin = f ? f.map_pin : null;
    if (!m.pin) {
      const room = env.rooms.find((r) => r.id === m.room);
      if (room) m.pin = [room.x + room.w - 0.8, room.y + 0.8];
    }
  }
  return [...out.values()];
}

/// Build the plan SVG. o: { small, room, cur, hl, findings, fresh (finding
/// ids to pulse), panes (index order), label(i), onPick(i), missing }.
export function map2d(env, o = {}) {
  const b = envBounds(env);
  let vb = [b.x - 1, b.y - 1.4, b.w + 2, b.h + 2.8];
  const focus = !o.small && o.room && o.room !== "all" ? env.rooms.find((r) => r.id === o.room) : null;
  if (focus) vb = [focus.x - 1.5, focus.y - 1.5, focus.w + 3, focus.h + 3];
  const m = s("svg", { viewBox: vb.join(" "), class: "plan" + (o.small ? " small" : ""), role: "img", "aria-label": "2D plan of the environment" });
  const gid = "sbgp" + ++gridSeq;
  m.append(s("defs", {}, s("pattern", { id: gid, width: 1, height: 1, patternUnits: "userSpaceOnUse" }, s("path", { d: "M1 0H0V1", class: "m-grid" }))));
  m.append(s("rect", { x: vb[0] - 5, y: vb[1] - 5, width: vb[2] + 10, height: vb[3] + 10, fill: `url(#${gid})` }));
  const findings = o.findings || [];
  const fresh = o.fresh || new Set();
  for (const r of env.rooms) {
    m.append(s("rect", { x: r.x, y: r.y, width: r.w, height: r.h, class: "m-room" + (focus && focus.id === r.id ? " on" : "") }));
    m.append(s("text", { x: r.x + 0.35, y: r.y + 0.7, class: "m-rlabel", "font-size": o.small ? 0.55 : 0.42, text: r.name.toUpperCase() }));
  }
  const wallBad = new Set(findings.filter((f) => f.wall_id).map((f) => f.wall_id));
  for (const w of env.walls) {
    m.append(s("line", { x1: w.x1, y1: w.y1, x2: w.x2, y2: w.y2, class: "m-wall" + (wallBad.has(w.id) ? " bad" : "") }));
  }
  for (const d of env.doors) {
    m.append(s("line", { x1: d.x1, y1: d.y1, x2: d.x2, y2: d.y2, class: "m-door" + (d.kind === "window" ? " win" : "") }));
    if (!o.small) {
      const vert = Math.abs(d.x1 - d.x2) < 1e-6;
      m.append(s("text", { x: (d.x1 + d.x2) / 2 + (vert ? 0.25 : -0.3), y: (d.y1 + d.y2) / 2 + (vert ? 0.1 : -0.25), class: "m-dlabel", text: d.id }));
    }
  }
  const badObj = new Set(findings.filter((f) => f.object_id).map((f) => f.object_id));
  for (const base of env.items) {
    // Where the item stands in the current pane (an item moved during the
    // scene carries positionsByPane).
    const it = itemAt(base, o.cur);
    const on = o.hl === it.id;
    const bad = badObj.has(it.id);
    const g = s("g", { "data-item": it.id, transform: it.rotationDeg ? `rotate(${it.rotationDeg} ${it.x + it.w / 2} ${it.y + it.d / 2})` : null });
    g.append(s("rect", { x: it.x, y: it.y, width: Math.max(0.05, it.w), height: Math.max(0.05, it.d), rx: 0.06, class: "m-item" + (bad ? " bad" : on ? " on" : "") + (it.provisional ? " prov" : "") }));
    if (!o.small) {
      g.append(s("text", { x: it.x + it.w / 2, y: it.y + it.d / 2 + 0.1, class: "m-ilabel" + (on ? " on" : ""), "font-size": Math.min(0.3, Math.max(0.18, it.w * 0.3)), "text-anchor": "middle", text: it.id }));
    }
    m.append(g);
  }
  for (const mi of o.missing || []) {
    if (!mi.pin) continue;
    m.append(s("rect", { x: mi.pin[0] - mi.w / 2 - 0.1, y: mi.pin[1] - mi.d / 2 - 0.1, width: mi.w + 0.2, height: mi.d + 0.2, class: "m-miss" }));
    if (!o.small) m.append(s("text", { x: mi.pin[0] - mi.w / 2 - 0.2, y: mi.pin[1] + mi.d / 2 + 0.45, class: "m-mlabel", "text-anchor": "end", text: mi.id + " ?" }));
  }
  // Routes: each character's positions across the panes, in pane order.
  const panes = o.panes || [];
  for (const ch of env.characters) {
    const pts = panes.map((i) => env.positions[String(i)] && env.positions[String(i)][ch.id]).filter(Boolean);
    if (pts.length > 1) m.append(s("polyline", { points: pts.map((p) => p.x + "," + p.y).join(" "), class: "m-route", stroke: ch.colour }));
  }
  const label = o.label || ((i) => String(i + 1));
  for (const [key, c] of Object.entries(env.cameras)) {
    const i = Number(key);
    const on = i === o.cur;
    const L = on ? 3.2 : 1;
    const h = (c.fovDeg * Math.PI) / 360;
    const yaw = (c.yawDeg * Math.PI) / 180;
    const bad = findings.some((f) => f.pane === i);
    const g = s("g", { class: "m-cam" + (on ? " on" : "") + (bad ? " bad" : ""), "data-pane": i });
    if (o.onPick) {
      g.addEventListener("click", (e) => {
        e.stopPropagation();
        o.onPick(i);
      });
    }
    g.append(s("path", { d: `M${c.x} ${c.y}L${c.x + L * Math.cos(yaw - h)} ${c.y + L * Math.sin(yaw - h)}A${L} ${L} 0 0 1 ${c.x + L * Math.cos(yaw + h)} ${c.y + L * Math.sin(yaw + h)}Z`, class: "m-cone" }));
    g.append(s("circle", { cx: c.x, cy: c.y, r: on ? 0.34 : 0.26, class: "m-dot" }));
    if (!o.small || on) g.append(s("text", { x: c.x, y: c.y + 0.1, class: "m-clabel", "text-anchor": "middle", text: String(panes.indexOf(i) + 1 || i + 1) }));
    g.append(s("title", { text: "Camera of " + label(i) }));
    m.append(g);
  }
  if (o.cur !== undefined && o.cur !== null) {
    for (const ch of charsAt(env, o.cur)) {
      m.append(s("circle", { cx: ch.x, cy: ch.y, r: 0.28, class: "m-char", fill: ch.colour }));
      if (!o.small) m.append(s("text", { x: ch.x + 0.4, y: ch.y + 0.1, class: "m-chlabel", fill: ch.colour, text: ch.name }));
    }
  }
  for (const f of findings) {
    if (!f.map_pin) continue;
    m.append(s("rect", { x: f.map_pin[0] - 0.45, y: f.map_pin[1] - 0.45, width: 0.9, height: 0.9, rx: 0.15, class: "mpin" + (fresh.has(f.id) ? " new" : "") }));
  }
  if (!o.small) {
    const sx = focus ? focus.x - 1 : b.x;
    const sy = focus ? focus.y + focus.h + 1.1 : b.y + b.h + 1;
    const len = b.w > 40 ? 10 : 5;
    m.append(
      s("line", { x1: sx, y1: sy, x2: sx + len, y2: sy, class: "m-scale" }),
      s("line", { x1: sx, y1: sy - 0.15, x2: sx, y2: sy + 0.15, class: "m-scale" }),
      s("line", { x1: sx + len, y1: sy - 0.15, x2: sx + len, y2: sy + 0.15, class: "m-scale" }),
      s("text", { x: sx + len + 0.3, y: sy + 0.12, class: "m-slabel", text: len + " m" }),
    );
  }
  return m;
}
