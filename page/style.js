// Storyboards stylesheet, injected by main.js.
//
// Tokens, components, spacing and animations are the approved design's
// (design/f-reviewer-views.html), kept verbatim for dark;
// `html[data-theme="light"]` overrides the tokens with light counterparts.
// main.js always stamps `data-theme` (from `?theme=`, falling back to
// prefers-color-scheme). Plan and timeline colours that differ by theme are
// classes here, so the SVG builders never hard-code a theme colour.

export const CSS = `
:root {
  --bg: #0a0b0f;
  --s1: rgba(255, 255, 255, 0.028);
  --s2: rgba(255, 255, 255, 0.05);
  --bd: rgba(255, 255, 255, 0.07);
  --bd2: rgba(255, 255, 255, 0.12);
  --tx: #eceef4;
  --t2: #a3a9b8;
  --t3: #6b7282;
  --ac: #8b9cff;
  --ac2: rgba(139, 156, 255, 0.14);
  --ac3: rgba(139, 156, 255, 0.3);
  --red: #ff5a5f;
  --red2: rgba(255, 90, 95, 0.14);
  --amb: #f5b84b;
  --amb2: rgba(245, 184, 75, 0.14);
  --grn: #37d39a;
  --grn2: rgba(55, 211, 154, 0.14);
  --glass: rgba(14, 15, 20, 0.92);
  --glass2: rgba(14, 15, 20, 0.85);
  --ring: #121318;
  --ink: rgba(255, 255, 255, 0.55);
  --ink2: rgba(255, 255, 255, 0.3);
  --fill: rgba(255, 255, 255, 0.03);
  --fill2: rgba(255, 255, 255, 0.09);
  --grid: rgba(255, 255, 255, 0.04);
  --paper: #efece4;
  --glow: radial-gradient(1200px 600px at 20% -10%, rgba(139, 156, 255, 0.08), transparent 60%);
  --shadow: 0 10px 30px rgba(0, 0, 0, 0.4);
  --r: 14px;
  --font: "Inter", "SF Pro Text", system-ui, -apple-system, "Segoe UI", sans-serif;
  --mono: "SF Mono", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace;
}
html[data-theme="dark"] { color-scheme: dark; }
html[data-theme="light"] {
  color-scheme: light;
  --bg: #f7f8fb;
  --s1: #ffffff;
  --s2: rgba(10, 11, 15, 0.05);
  --bd: rgba(10, 11, 15, 0.09);
  --bd2: rgba(10, 11, 15, 0.17);
  --tx: #15171d;
  --t2: #4b5160;
  --t3: #6b7282;
  --ac: #4255d0;
  --ac2: rgba(66, 85, 208, 0.1);
  --ac3: rgba(66, 85, 208, 0.3);
  --red: #c62a2f;
  --red2: rgba(198, 42, 47, 0.1);
  --amb: #9a6400;
  --amb2: rgba(154, 100, 0, 0.12);
  --grn: #0a7d58;
  --grn2: rgba(10, 125, 88, 0.12);
  --glass: rgba(255, 255, 255, 0.95);
  --glass2: rgba(255, 255, 255, 0.92);
  --ring: #ffffff;
  --ink: rgba(20, 22, 28, 0.62);
  --ink2: rgba(20, 22, 28, 0.32);
  --fill: rgba(10, 11, 15, 0.025);
  --fill2: rgba(10, 11, 15, 0.08);
  --grid: rgba(10, 11, 15, 0.05);
  --glow: radial-gradient(1200px 600px at 20% -10%, rgba(66, 85, 208, 0.07), transparent 60%);
  --shadow: 0 10px 30px rgba(20, 22, 30, 0.14);
}

* { box-sizing: border-box; margin: 0; }
html, body { height: 100%; }
body {
  background: var(--glow), var(--bg);
  color: var(--tx);
  font: 13px/1.45 var(--font);
  -webkit-font-smoothing: antialiased;
}
button { font: inherit; color: inherit; background: none; border: 0; cursor: pointer; text-align: inherit; }
button:disabled { cursor: default; }
:focus-visible { outline: 2px solid var(--ac); outline-offset: 2px; }
code { font: 600 10.5px var(--mono); color: var(--ac); }
.app { display: flex; flex-direction: column; min-height: 100%; }
.app.run { height: 100vh; overflow: hidden; }
.dim { color: var(--t3); }
.red { color: var(--red); }
.grn { color: var(--grn); }
.block { display: block; }
.mt { margin-top: 12px; }

/* ── header ─────────────────────────────────────────────────────────────── */
.top { display: flex; align-items: center; gap: 14px; padding: 14px 20px; border-bottom: 1px solid var(--bd); flex-wrap: wrap; }
.logo {
  width: 28px; height: 28px; border-radius: 8px; flex: none;
  background: linear-gradient(135deg, #8b9cff, #c38bff);
  display: grid; place-items: center; font-weight: 700; font-size: 13px; color: #0a0b0f;
}
.title { display: flex; flex-direction: column; min-width: 0; white-space: nowrap; }
.title b { font-size: 14px; font-weight: 600; letter-spacing: -0.01em; overflow: hidden; text-overflow: ellipsis; }
.title span { font-size: 11.5px; color: var(--t3); overflow: hidden; text-overflow: ellipsis; }
.pill {
  font-size: 11.5px; color: var(--t2); padding: 4px 10px; border-radius: 999px;
  background: var(--s2); border: 1px solid var(--bd); white-space: nowrap;
}
.pill.live { color: var(--amb); background: var(--amb2); border-color: transparent; }
.pill.bad { color: var(--red); background: var(--red2); border-color: transparent; }
.pill.ok { color: var(--grn); background: var(--grn2); border-color: transparent; }
.pills { display: flex; gap: 6px; flex-wrap: wrap; }
.spacer { margin-left: auto; }
.tacts { display: flex; gap: 8px; flex-wrap: wrap; }
.btn {
  display: inline-flex; align-items: center; gap: 6px; padding: 7px 14px; border-radius: 10px;
  font-weight: 550; font-size: 12.5px; transition: 0.15s; white-space: nowrap;
}
.btn.pri { background: var(--tx); color: var(--bg); }
.btn.pri:hover { filter: brightness(1.08); }
.btn.ghost { border: 1px solid var(--bd2); color: var(--t2); }
.btn.ghost:hover { color: var(--tx); background: var(--s2); }
.btn.danger, .mini.danger { color: var(--red); border-color: var(--red); background: var(--red2); }
.btn:disabled { opacity: 0.45; }
.btn .ic { width: 15px; height: 15px; }
.linkbtn { display: inline-flex; align-items: center; gap: 6px; color: var(--t2); font-size: 12.5px; }
.linkbtn:hover { color: var(--tx); }
.linkbtn .ic { width: 14px; height: 14px; }
.banner { margin: 10px 14px 0; padding: 9px 12px; border-radius: 10px; background: var(--amb2); color: var(--amb); font-size: 12.5px; border: 1px solid transparent; }
.banner.bad { background: var(--red2); color: var(--red); }

/* ── phase bar ──────────────────────────────────────────────────────────── */
.phases { display: flex; gap: 3px; align-items: center; margin-left: auto; }
.ph { display: flex; flex-direction: column; gap: 6px; min-width: 56px; padding: 0 2px; }
.ph i { height: 3px; border-radius: 2px; background: var(--s2); overflow: hidden; position: relative; display: block; }
.ph i b { display: block; height: 100%; width: 0; background: var(--ac); border-radius: 2px; transition: width 0.5s; }
.ph span { font-size: 10.5px; color: var(--t3); text-align: center; white-space: nowrap; }
.ph.on span { color: var(--tx); }
.ph.done i b { background: var(--grn); }

/* ── layout ─────────────────────────────────────────────────────────────── */
.body { padding: 14px; }
.wrap { flex: 1; display: grid; grid-template-columns: 290px minmax(0, 1fr) 330px; gap: 14px; padding: 14px; min-height: 0; }
.card { background: var(--s1); border: 1px solid var(--bd); border-radius: var(--r); display: flex; flex-direction: column; min-height: 0; min-width: 0; }
.ch { display: flex; align-items: center; gap: 8px; padding: 14px 16px 10px; }
.ch.tight { padding-top: 2px; }
.ch h2 { font-size: 12px; font-weight: 600; color: var(--t2); letter-spacing: 0.02em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ch .n { font-size: 11px; color: var(--t3); margin-left: auto; white-space: nowrap; }
.pad { padding: 0 16px 14px; }
.scroll { overflow: auto; padding: 0 8px 8px; min-height: 0; }
.scroll::-webkit-scrollbar, .lens::-webkit-scrollbar, .film::-webkit-scrollbar { width: 6px; height: 6px; }
.scroll::-webkit-scrollbar-thumb, .lens::-webkit-scrollbar-thumb, .film::-webkit-scrollbar-thumb { background: var(--bd2); border-radius: 3px; }
.empty { color: var(--t3); font-size: 12px; padding: 12px; }
.hint { color: var(--t3); font-size: 11.5px; margin-top: 6px; }
.view .hint { position: absolute; left: 22px; bottom: 16px; margin: 0; }

/* ── run list ───────────────────────────────────────────────────────────── */
.app.list .body { max-width: 980px; width: 100%; margin: 0 auto; }
.list-head { display: flex; align-items: center; gap: 12px; margin-bottom: 12px; }
.list-head h2 { font-size: 15px; font-weight: 600; }
.runs { display: flex; flex-direction: column; gap: 8px; }
.run {
  display: flex; align-items: center; gap: 12px; width: 100%; text-align: left;
  padding: 12px 14px; border-radius: var(--r); border: 1px solid var(--bd); background: var(--s1);
  transition: background 0.15s, border-color 0.15s;
}
.run:hover { background: var(--s2); border-color: var(--bd2); }
.run .who { flex: 1; min-width: 0; }
.run .who b { display: block; font-weight: 600; font-size: 13.5px; }
.run .who small { color: var(--t3); font-size: 11.5px; display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.run .when { color: var(--t3); font-size: 11.5px; white-space: nowrap; }

/* ── reviews and sessions ───────────────────────────────────────────────── */
.revs { padding: 0 8px 8px; display: flex; flex-direction: column; gap: 4px; max-height: 38%; overflow: auto; flex: none; }
.rv { display: block; width: 100%; padding: 9px 10px; border-radius: 11px; border: 1px solid var(--bd); transition: background 0.15s; }
.rv:hover { background: var(--s2); }
.rv.on { background: var(--ac2); border-color: var(--ac3); }
.rv .rt { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
.rv b { font-weight: 600; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rv small { color: var(--t3); font-size: 11px; display: block; }
.rv .chg { display: flex; flex-direction: column; gap: 2px; margin-top: 5px; }
.rv .chg span { font-size: 11px; color: var(--t2); }
.rv .chg span::before { content: "✎ "; color: var(--ac); }
.ss { padding: 9px 10px; border-radius: 11px; margin-bottom: 3px; border: 1px solid transparent; cursor: pointer; transition: background 0.15s, border-color 0.15s; }
.ss:hover { background: var(--s2); }
.ss.sel { background: var(--ac2); border-color: var(--ac3); }
.ss .row { display: flex; align-items: center; gap: 10px; }
.av { width: 28px; height: 28px; border-radius: 8px; display: grid; place-items: center; font-size: 10.5px; font-weight: 700; flex: none; position: relative; }
.av.live::after, .av.ok::after, .av.bad::after { content: ""; position: absolute; right: -2px; bottom: -2px; width: 9px; height: 9px; border-radius: 50%; border: 2px solid var(--ring); }
.av.live::after { background: var(--amb); animation: pulse 1.4s infinite; }
.av.ok::after { background: var(--grn); }
.av.bad::after { background: var(--red); }
@keyframes pulse { 50% { opacity: 0.35; } }
.who { flex: 1; min-width: 0; }
.who b { font-weight: 550; font-size: 13px; display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.who small { color: var(--t3); font-size: 11px; display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.badge { font-size: 10.5px; font-weight: 600; padding: 2px 7px; border-radius: 999px; white-space: nowrap; }
.badge.r { background: var(--red2); color: var(--red); }
.badge.g { background: var(--grn2); color: var(--grn); }
.badge.q { background: var(--s2); color: var(--t3); }
.open { opacity: 0; color: var(--t3); padding: 4px; border-radius: 6px; transition: 0.15s; display: inline-grid; place-items: center; }
.ss:hover .open, .ss:focus-within .open, .open:focus-visible, .open.on { opacity: 1; }
.open:hover { color: var(--tx); background: var(--s2); }
.open:disabled { opacity: 0 !important; }
.open .ic { width: 14px; height: 14px; }
.act { font-size: 11.5px; color: var(--t2); margin: 5px 0 0 38px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-height: 17px; }
.act em { font-style: normal; color: var(--ac); }
.dots { display: flex; gap: 3px; margin: 6px 0 0 38px; }
.dots i { flex: 1; height: 4px; border-radius: 2px; background: var(--s2); transition: background 0.3s; }
.dots i.w { background: var(--amb); }
.dots i.o { background: rgba(55, 211, 154, 0.55); }
.dots i.x { background: var(--red); }
.dots i.na { background: transparent; box-shadow: inset 0 0 0 1px var(--bd); }

/* ── stage ──────────────────────────────────────────────────────────────── */
.stage { position: relative; overflow: hidden; }
.seg { display: flex; gap: 2px; padding: 3px; background: var(--s2); border-radius: 10px; margin-left: auto; }
.seg button { padding: 5px 11px; border-radius: 8px; font-size: 12px; color: var(--t3); font-weight: 550; white-space: nowrap; }
.seg button.on { background: var(--fill2); color: var(--tx); }
.follow { display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--t3); margin-left: 8px; white-space: nowrap; }
.tg { width: 26px; height: 15px; border-radius: 8px; background: var(--s2); position: relative; transition: 0.2s; flex: none; box-shadow: inset 0 0 0 1px var(--bd); }
.tg::after { content: ""; position: absolute; top: 2px; left: 2px; width: 11px; height: 11px; border-radius: 50%; background: var(--t3); transition: 0.2s; }
.tg.on { background: var(--ac); box-shadow: none; }
.tg.on::after { left: 13px; background: #fff; }
.view { flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; padding: 6px 16px 10px; position: relative; container-type: size; }
.pw { position: relative; width: 100%; }
.pw > svg, .pw > canvas { position: absolute; inset: 0; width: 100%; height: 100%; border-radius: 8px; display: block; }
.pw > canvas.ghost { opacity: 0.42; pointer-events: none; mix-blend-mode: multiply; }
.pimg { display: block; width: 100%; height: auto; }
.pbg { fill: var(--paper); }
.pmsg { fill: #6b7282; font: 500 13px var(--font); }
.inset { position: absolute; right: 22px; bottom: 16px; width: 300px; background: var(--glass); backdrop-filter: blur(8px); border: 1px solid var(--bd2); border-radius: 12px; padding: 8px; box-shadow: var(--shadow); }
.inset .h { display: flex; justify-content: space-between; gap: 8px; font-size: 11px; color: var(--t2); margin: 0 2px 6px; }
.inset .h b { color: var(--tx); font-weight: 600; }
.inset canvas { display: block; width: 100%; aspect-ratio: 400 / 240; border-radius: 7px; }
.inset.muted p { font-size: 11.5px; color: var(--t3); margin: 0 2px 2px; }
.ovl { position: absolute; left: 22px; top: 12px; display: flex; gap: 6px; flex-wrap: wrap; z-index: 2; right: 22px; pointer-events: none; }
.ovl > * { pointer-events: auto; }
.v-2d .ovl { right: 280px; }
.chip { font-size: 11.5px; padding: 5px 10px; border-radius: 999px; background: var(--glass2); border: 1px solid var(--bd2); color: var(--t2); white-space: nowrap; backdrop-filter: blur(6px); }
.chip.on { background: var(--ac); border-color: var(--ac); color: #fff; font-weight: 600; }
html[data-theme="dark"] .chip.on { color: #0a0b0f; }
.chip.bad { color: var(--red); border-color: var(--red); white-space: normal; }
.chip:disabled { opacity: 0.5; }
.inv { position: absolute; right: 16px; top: 12px; bottom: 14px; width: 250px; background: var(--glass); border: 1px solid var(--bd2); border-radius: 12px; overflow: auto; padding: 10px; }
.inv h4 { font-size: 11px; font-weight: 600; color: var(--t2); display: flex; justify-content: space-between; gap: 6px; margin: 8px 4px 4px; cursor: pointer; }
.inv h4:first-child { margin-top: 0; }
.it { display: flex; gap: 8px; font-size: 11.5px; padding: 4px 6px; border-radius: 6px; cursor: default; }
.it:hover, .it.hl { background: var(--s2); }
.it code { width: 44px; flex: none; overflow: hidden; text-overflow: ellipsis; }
.it span { flex: 1; color: var(--tx); min-width: 0; }
.it small { color: var(--t3); white-space: nowrap; }
.it.bad code { color: var(--red); }
.it.miss { background: var(--red2); }
.it.miss code, .it.miss span { color: var(--red); }
.mapwrap { position: absolute; left: 16px; right: 280px; top: 52px; bottom: 10px; }
.mapwrap svg { width: 100%; height: 100%; display: block; }
.cv3 { width: 100%; height: 100%; display: block; border-radius: 10px; cursor: grab; touch-action: none; position: absolute; inset: 6px 16px 10px; width: calc(100% - 32px); height: calc(100% - 16px); }
.cv3:active { cursor: grabbing; }
.vempty { text-align: center; color: var(--t3); max-width: 360px; }
.vempty b { display: block; color: var(--t2); font-size: 13px; margin-bottom: 4px; }
.cap { display: flex; align-items: center; gap: 10px; padding: 0 16px 12px; font-size: 12px; color: var(--t2); min-height: 30px; flex-wrap: wrap; }
.cap b { color: var(--tx); font-weight: 600; }
.cap b.red { color: var(--red); }
.capbad { margin-left: auto; color: var(--red); }
.who-chips { display: flex; gap: 4px; }
.who-chips .av { width: 20px; height: 20px; font-size: 8.5px; border-radius: 6px; }
.film { display: flex; gap: 8px; padding: 0 16px 14px; overflow-x: auto; flex: none; }
.th { flex: 0 0 88px; aspect-ratio: 400 / 240; border-radius: 9px; overflow: hidden; border: 1.5px solid var(--bd); position: relative; transition: border-color 0.2s, transform 0.2s, opacity 0.2s; background: var(--paper); padding: 0; }
.th:hover { transform: translateY(-2px); }
.th.cur { border-color: var(--ac); }
.th.bad { border-color: rgba(255, 90, 95, 0.6); }
.th.oos { opacity: 0.28; }
.th img, .th .thph { display: block; width: 100%; height: 100%; object-fit: cover; }
.th .tl { position: absolute; left: 6px; bottom: 4px; font-size: 10px; font-weight: 600; color: #3a3d45; background: rgba(255, 255, 255, 0.7); padding: 0 4px; border-radius: 4px; }
.th em { position: absolute; right: 5px; top: 5px; font-style: normal; font-size: 9.5px; font-weight: 700; color: #fff; background: var(--red); border-radius: 999px; padding: 0 5px; }
.th.scan::after { content: ""; position: absolute; left: 0; right: 0; height: 30%; background: linear-gradient(transparent, rgba(139, 156, 255, 0.35), transparent); animation: scan 1.3s linear infinite; }
@keyframes scan { from { top: -30%; } to { top: 100%; } }
.vbox { fill: rgba(255, 90, 95, 0.07); stroke: var(--red); stroke-width: 2.5; rx: 6; }
.vbox.new { animation: pop 0.9s ease-out 2; }
@keyframes pop { 0% { stroke-width: 8; stroke-opacity: 0.2; } 100% { stroke-width: 2.5; stroke-opacity: 1; } }
.vbox.dim { opacity: 0.18; }
.vlbl rect { fill: var(--red); }
.vlbl text { fill: #fff; font: 600 11px var(--font); }

/* ── page view ──────────────────────────────────────────────────────────── */
.pagewrap { position: relative; width: 100%; }
.pagesvg { display: block; width: 100%; height: 100%; }
.pbox rect { fill: transparent; stroke: #2c2f36; stroke-width: 2; cursor: pointer; }
.pbox.cur rect { stroke: #8b9cff; stroke-width: 5; }
.pbox.bad rect { stroke: #ff5a5f; }
.pbox text { fill: #5b606b; font: 700 13px var(--font); pointer-events: none; }
.pbox.adj rect { fill: rgba(139, 156, 255, 0.08); stroke-dasharray: 8 5; cursor: move; }
.pbox .hdl { fill: #8b9cff; stroke: #fff; stroke-width: 2; stroke-dasharray: none; cursor: nwse-resize; }
.pagegrid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; width: 100%; max-height: 100%; overflow: auto; padding-top: 40px; }
.pg { border-radius: 8px; overflow: hidden; border: 1.5px solid var(--bd); position: relative; padding: 0; }
.pg.cur { border-color: var(--ac); }
.pg span { position: absolute; left: 6px; bottom: 4px; font-size: 10px; font-weight: 600; color: #3a3d45; background: rgba(255, 255, 255, 0.75); padding: 0 4px; border-radius: 4px; }

/* ── 2D plan ────────────────────────────────────────────────────────────── */
.map { padding: 0 14px 10px; cursor: pointer; }
.map svg { width: 100%; height: auto; display: block; }
.map .empty { padding: 4px 2px 8px; }
.m-grid { fill: none; stroke: var(--grid); stroke-width: 0.03; }
.m-room { fill: var(--fill); }
.m-room.on { fill: var(--ac2); }
.m-rlabel { fill: var(--t3); font-weight: 700; letter-spacing: 0.06px; font-family: var(--font); }
.m-wall { stroke: var(--ink); stroke-width: 0.16; stroke-linecap: square; }
.m-wall.bad { stroke: #ff5a5f; stroke-width: 0.22; }
.m-door { stroke: #f5b84b; stroke-width: 0.12; stroke-dasharray: 0.25 0.15; }
.m-door.win { stroke: #5ec8ff; }
.m-dlabel { fill: #f5b84b; font-size: 0.3px; font-weight: 600; font-family: var(--font); }
.m-item { fill: var(--fill2); stroke: var(--ink2); stroke-width: 0.03; }
.m-item.on { fill: rgba(139, 156, 255, 0.35); stroke: #8b9cff; stroke-width: 0.08; }
.m-item.bad { stroke: #ff5a5f; stroke-width: 0.08; }
.m-item.prov { stroke-dasharray: 0.12 0.08; }
.m-ilabel { fill: var(--t2); font-weight: 600; font-family: var(--font); }
.m-ilabel.on { fill: var(--tx); }
.m-miss { fill: none; stroke: #ff5a5f; stroke-width: 0.07; stroke-dasharray: 0.15 0.1; }
.m-mlabel { fill: #ff5a5f; font-size: 0.28px; font-weight: 700; font-family: var(--font); }
.m-route { fill: none; stroke-width: 0.07; stroke-dasharray: 0.05 0.25; stroke-linecap: round; }
.m-cam { opacity: 0.5; cursor: pointer; }
.m-cam.on { opacity: 1; }
.m-cone { fill: none; stroke: var(--ink2); stroke-width: 0.04; }
.m-cam.on .m-cone { fill: rgba(139, 156, 255, 0.18); stroke: #8b9cff; }
.m-cam.bad .m-cone { stroke: #ff5a5f; }
.m-dot { fill: #2a2d36; stroke: var(--bg); stroke-width: 0.06; }
.m-cam.on .m-dot { fill: #8b9cff; }
.m-cam.bad .m-dot { fill: #ff5a5f; }
.m-clabel { fill: #fff; font-size: 0.3px; font-weight: 700; font-family: var(--font); pointer-events: none; }
.m-char { stroke: var(--bg); stroke-width: 0.06; }
.m-chlabel { font-size: 0.3px; font-weight: 600; font-family: var(--font); }
.m-scale { stroke: var(--t2); stroke-width: 0.06; }
.m-slabel { fill: var(--t2); font-size: 0.32px; font-family: var(--font); }
.mpin { fill: rgba(255, 90, 95, 0.15); stroke: #ff5a5f; stroke-width: 0.09; }
.mpin.new { animation: pop2 0.9s ease-out 2; }
@keyframes pop2 { 0% { stroke-width: 0.4; } 100% { stroke-width: 0.09; } }

/* ── right column ───────────────────────────────────────────────────────── */
.stats { display: flex; gap: 8px; padding: 0 16px 12px; }
.stats div { flex: 1; padding: 8px 10px; border-radius: 10px; background: var(--s2); min-width: 0; }
.stats b { display: block; font-size: 17px; font-weight: 600; letter-spacing: -0.02em; }
.stats b.red { color: var(--red); }
.stats b small { font-size: 12px; color: var(--t3); font-weight: 500; }
.stats span { font-size: 10.5px; color: var(--t3); }
.feed .f { display: flex; gap: 10px; padding: 10px; border-radius: 11px; transition: background 0.15s; width: 100%; }
.feed .f.new { animation: in 0.35s ease-out; }
.feed .f:hover { background: var(--s2); }
@keyframes in { from { opacity: 0; transform: translateY(-6px); } }
.f .av { width: 24px; height: 24px; font-size: 9px; border-radius: 7px; }
.f .body { flex: 1; min-width: 0; padding: 0; }
.f .l1 { display: flex; gap: 6px; align-items: center; font-size: 12px; flex-wrap: wrap; }
.f .l1 b { font-weight: 550; }
.f .l1 time { margin-left: auto; font-size: 10.5px; color: var(--t3); white-space: nowrap; }
.f p { font-size: 12px; color: var(--t2); margin-top: 2px; overflow-wrap: anywhere; }
.f .lid { font: 600 10px var(--mono); color: var(--t3); }
.sev { font-size: 9.5px; font-weight: 700; letter-spacing: 0.04em; padding: 1px 6px; border-radius: 5px; }
.sev.BLOCKER { background: var(--red); color: #fff; }
.sev.MAJOR { background: var(--red2); color: var(--red); }
.sev.MINOR { background: var(--amb2); color: var(--amb); }

/* ── reviewer views ─────────────────────────────────────────────────────── */
.lensv { align-items: stretch; justify-content: stretch; padding: 0; }
.lens { position: absolute; inset: 4px 16px 10px; overflow: auto; display: flex; flex-direction: column; gap: 12px; padding-bottom: 6px; }
.lc { background: var(--fill); border: 1px solid var(--bd); border-radius: 12px; padding: 12px 14px; min-width: 0; }
.lc h3 { font-size: 12px; font-weight: 600; color: var(--t2); margin-bottom: 10px; display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
.lc h3 b { font-weight: 600; }
.lc h3 span { margin-left: auto; font-weight: 500; color: var(--t3); }
.lhead { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.lhead .lt { min-width: 0; flex: 1; }
.lhead .lt b { font-size: 14px; }
.lhead p { font-size: 12px; color: var(--t3); }
.lhead p.hl { color: var(--t2); }
.lhead .lr { margin-left: auto; display: flex; gap: 6px; align-items: center; }
.back { font-size: 12px; color: var(--t2); padding: 5px 10px; border-radius: 8px; border: 1px solid var(--bd2); white-space: nowrap; display: inline-flex; align-items: center; gap: 4px; }
.back:hover { color: var(--tx); background: var(--s2); }
.back:disabled { opacity: 0.45; }
.back .ic { width: 12px; height: 12px; }
.muted { color: var(--t3); font-size: 12px; }
.muted.center { padding: 40px 0; text-align: center; }
.muted.sm { font-size: 11px; padding: 20px 4px; text-align: center; }
.note { font-size: 11.5px; color: var(--t3); margin-top: 8px; }
.g2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.g2.wide { grid-template-columns: 1.4fr 1fr; }
.g4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
.g6 { display: grid; grid-template-columns: repeat(auto-fill, minmax(96px, 1fr)); gap: 8px; }
.g12 { display: grid; grid-template-columns: repeat(auto-fill, minmax(52px, 1fr)); gap: 5px; }
.g12 .crop b { font-size: 8.5px; padding: 0 3px; }
.g12 .crop i { right: 2px; top: 2px; transform: scale(0.8); transform-origin: top right; }
.tbw { overflow-x: auto; }
.tb { width: 100%; border-collapse: collapse; font-size: 12px; }
.tb th { color: var(--t3); font-weight: 500; text-align: left; padding: 4px 6px; border-bottom: 1px solid var(--bd); white-space: nowrap; }
.tb td { padding: 6px; border-bottom: 1px solid var(--bd); vertical-align: middle; overflow-wrap: anywhere; }
.tb td:first-child { white-space: nowrap; }
.tb tr.on td { background: var(--ac2); }
.tb td:last-child { text-align: right; }
.tb.ledger td:last-child { white-space: nowrap; }
.k { font-size: 10.5px; font-weight: 600; padding: 2px 7px; border-radius: 999px; white-space: nowrap; display: inline-block; }
.k.ok { background: var(--grn2); color: var(--grn); }
.k.bad { background: var(--red2); color: var(--red); }
.k.pend { background: var(--s2); color: var(--t3); }
.k.warn { background: var(--amb2); color: var(--amb); }
.mini { font-size: 11px; padding: 3px 8px; border-radius: 7px; border: 1px solid var(--bd2); color: var(--t2); white-space: nowrap; }
.mini:hover { color: var(--tx); background: var(--s2); }
.waive { display: inline-flex; gap: 6px; align-items: center; flex-wrap: wrap; justify-content: flex-end; }
.crop { border-radius: 8px; overflow: hidden; border: 1.5px solid var(--bd); position: relative; background: var(--paper); }
.crop.pick { cursor: pointer; }
.crop.bad { border-color: var(--red); box-shadow: 0 0 0 3px var(--red2); }
.crop.on { border-color: var(--ac); }
.crop.none { aspect-ratio: 72 / 150; background: var(--s2); }
.crop svg { display: block; width: 100%; height: auto; }
.crop b { position: absolute; left: 5px; bottom: 4px; font-size: 10px; color: #3a3d45; background: rgba(255, 255, 255, 0.8); padding: 0 5px; border-radius: 4px; }
.crop.none b { color: var(--t3); background: transparent; }
.crop i { position: absolute; right: 5px; top: 5px; font-style: normal; }
.joint { stroke: #14b8a6; stroke-width: 2; opacity: 0.85; }
.jdot { fill: #14b8a6; }
.dbox { fill: rgba(245, 184, 75, 0.12); stroke: #f5b84b; stroke-width: 2; stroke-dasharray: 6 4; }
.kline { margin-top: 6px; }
.dl { margin: 0 0 0 16px; padding: 0; color: var(--t2); font-size: 12px; line-height: 1.7; }
.refc { display: flex; gap: 12px; }
.refc ul { margin: 2px 0 0 16px; padding: 0; color: var(--t2); font-size: 11.5px; line-height: 1.7; }
.lanesw { overflow-x: auto; }
.lanes { display: grid; gap: 3px; font-size: 11.5px; align-items: center; }
.lanes .c { height: 20px; border-radius: 4px; background: var(--s2); font-size: 9.5px; display: grid; place-items: center; color: var(--t2); white-space: nowrap; overflow: hidden; }
.lanes .hd { font-size: 10px; color: var(--t3); text-align: center; }
.lanes .hd.on { color: var(--ac); font-weight: 700; }
.lanes .lb { color: var(--t2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cut { border: 1px solid var(--bd); border-radius: 10px; padding: 8px; background: var(--fill); }
.cut.bad { border-color: rgba(255, 90, 95, 0.6); background: rgba(255, 90, 95, 0.05); }
.cut svg { display: block; width: 100%; height: auto; }
.cut .t { display: flex; justify-content: space-between; align-items: center; gap: 4px; font-size: 11px; color: var(--t2); margin-bottom: 4px; }
.cut .t.foot { margin: 4px 0 0; }
.cutbg { fill: var(--fill); }
.axis { stroke: var(--ink2); stroke-dasharray: 3 3; }
.axis.bad { stroke: #ff5a5f; }
.cprev { stroke: #6b7282; stroke-width: 2; }
.cprev.f { fill: #6b7282; stroke: none; }
.ccur { stroke: #8b9cff; stroke-width: 2; }
.ccur.f { fill: #8b9cff; stroke: none; }
.kv { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
.kv div { background: var(--s2); border-radius: 10px; padding: 8px 10px; min-width: 0; }
.kv b { display: block; font-size: 16px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kv b.red { color: var(--red); }
.kv b.grn { color: var(--grn); }
.kv span { font-size: 10.5px; color: var(--t3); }
.lc .kv { margin-top: 10px; }
.l3d { width: 100%; aspect-ratio: 400 / 240; display: block; border-radius: 8px; }
.geomap svg { width: 100%; height: auto; display: block; }
.chgl { display: flex; gap: 6px; margin: 3px 0; }
.chgl .pen { color: var(--ac); }
.crow { display: flex; gap: 10px; align-items: center; margin: 5px 0; }
.crow b { font-weight: 550; width: 150px; flex: none; }
.crow .dim { flex: 1; }
.acts { display: flex; flex-direction: column; gap: 6px; }
.lc .act { display: flex; gap: 8px; margin: 0; white-space: normal; }
.lc .act time { color: var(--t3); font-variant-numeric: tabular-nums; flex: none; }
.lc .act.finding, .lc .act.failed { color: var(--red); }
.lc .act.done { color: var(--grn); }
.tlw { overflow-x: auto; }
.tl { display: block; }
.tlh { fill: var(--t3); font-size: 10px; font-weight: 600; }
.tlt { fill: var(--tx); font-size: 10px; font-weight: 600; }
.tls { fill: var(--t2); font-size: 9.5px; }
.tshot { fill: var(--fill2); }
.tshot.on { fill: rgba(139, 156, 255, 0.35); }
.tdia { fill: rgba(94, 200, 255, 0.35); }
.tdia.bad { fill: rgba(255, 90, 95, 0.55); stroke: #ff5a5f; }
.tsfx { fill: #f5b84b; }
.tmus { fill: rgba(55, 211, 154, 0.2); }
.tmust { fill: var(--grn); font-size: 9.5px; font-weight: 600; }
.tph { stroke: var(--ac); stroke-width: 2; }

/* ── forms ──────────────────────────────────────────────────────────────── */
.form { max-width: 820px; margin: 0 auto; }
.fgrid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px 16px; }
.fgrid.one { grid-template-columns: 1fr; }
.fgrid > .err, .fgrid > .hint, .fgrid > .wide, .fgrid > .frow, .fgrid > .factions { grid-column: 1 / -1; }
.mnote { display: flex; flex-wrap: wrap; gap: 5px 9px; align-items: flex-start; font-size: 12px; line-height: 1.45; color: var(--t2); margin-top: 3px; }
.mnote[hidden] { display: none; }
.mnote .k { flex: none; margin-top: 1px; }
.mnote .k + span { flex: 1 1 240px; }
.fld { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.fl { font-size: 11.5px; font-weight: 600; color: var(--t2); }
.fh { font-size: 11px; color: var(--t3); }
.inp { font: inherit; color: var(--tx); background: var(--s2); border: 1px solid var(--bd2); border-radius: 9px; padding: 7px 10px; width: 100%; min-width: 0; }
.inp.num { max-width: 140px; }
.inp.sm { padding: 3px 7px; font-size: 11.5px; width: 150px; }
textarea.inp { resize: vertical; }
.frow { display: flex; gap: 16px; flex-wrap: wrap; }
.factions { display: flex; gap: 8px; justify-content: flex-end; }
.err.inline { margin: 0; }
.chk { display: flex; gap: 8px; align-items: center; font-size: 12.5px; color: var(--t2); }
.rlist { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 14px; margin-top: 4px; }
.rrow { display: flex; flex-direction: column; gap: 4px; padding: 8px; border: 1px solid var(--bd); border-radius: 10px; min-width: 0; }
.rname { display: flex; align-items: center; gap: 7px; font-size: 12.5px; }
.rdot { width: 8px; height: 8px; border-radius: 50%; display: block; flex: none; }
.rname .vis { margin-left: auto; font-size: 10px; color: var(--t3); border: 1px solid var(--bd); padding: 0 5px; border-radius: 999px; }
.cb { position: relative; min-width: 0; }
.cb-btn { display: flex; align-items: center; gap: 6px; width: 100%; background: var(--s2); border: 1px solid var(--bd2); border-radius: 9px; padding: 7px 10px; text-align: left; }
.cb-btn:disabled { opacity: 0.5; }
.cb-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cb-text.ph { color: var(--t3); }
.cb-btn .ic { width: 14px; height: 14px; color: var(--t3); }
.cb-pop { position: absolute; left: 0; right: 0; top: calc(100% + 4px); z-index: 30; background: var(--bg); border: 1px solid var(--bd2); border-radius: 10px; box-shadow: var(--shadow); padding: 6px; min-width: 220px; }
.cb-sr { display: flex; align-items: center; gap: 6px; padding: 2px 6px 6px; border-bottom: 1px solid var(--bd); margin-bottom: 4px; color: var(--t3); }
.cb-sr .ic { width: 14px; height: 14px; }
.cb-search { flex: 1; font: inherit; color: var(--tx); background: transparent; border: 0; outline: none; padding: 4px 0; min-width: 0; }
.cb-list { max-height: 240px; overflow: auto; }
.cb-opt { display: flex; gap: 8px; align-items: flex-start; padding: 6px 8px; border-radius: 7px; cursor: pointer; }
.cb-opt.hot, .cb-opt:hover { background: var(--s2); }
.cb-opt.on .cb-l b { color: var(--ac); }
.cb-l { display: flex; flex-direction: column; min-width: 0; }
.cb-l b { font-weight: 550; overflow-wrap: anywhere; }
.cb-l small { color: var(--t3); font-size: 11px; overflow-wrap: anywhere; }
.cb-box { width: 15px; height: 15px; border-radius: 4px; border: 1px solid var(--bd2); display: grid; place-items: center; flex: none; margin-top: 1px; }
.cb-opt.on .cb-box { background: var(--ac); border-color: var(--ac); color: #fff; }
.cb-box .ic { width: 11px; height: 11px; }
.cb-empty { color: var(--t3); padding: 8px; font-size: 12px; }
.scrim { position: fixed; inset: 0; background: rgba(5, 6, 10, 0.55); display: grid; place-items: center; padding: 16px; z-index: 40; }
.dlg { width: min(560px, 100%); max-height: calc(100vh - 32px); overflow: auto; background: var(--bg); border: 1px solid var(--bd2); border-radius: var(--r); box-shadow: var(--shadow); }
.dlg .ch .open { margin-left: auto; }

/* ── writer mode (docs/WRITER.md) ──────────────────────────────────────── */
[hidden] { display: none !important; }
.pill.wr { color: var(--ac); background: var(--ac2); border-color: transparent; font-weight: 600; }
.seg.mode { margin-left: 0; align-self: flex-start; }
.seg.mode button { padding: 5px 16px; }
.radios { display: flex; gap: 6px 18px; flex-wrap: wrap; margin: 2px 0 4px; }
.radios input { accent-color: var(--ac); margin: 0; }
.srcin { min-width: 0; }
.v-plan { align-items: stretch; justify-content: stretch; padding: 0; }
.shotplan { position: absolute; inset: 4px 16px 10px; overflow: auto; }
.view .shotplan .hint { position: static; margin: 10px 0 0; }
.tb.shots tr:focus { outline: none; }
.tb.shots tr.go { cursor: pointer; }
.tb.shots tr.go:hover td, .tb.shots tr:focus-visible td, .tb.shots tr.hl td { background: var(--s2); }
.tb.shots tr.on td { background: var(--amb2); }
.tb.shots code { font: 600 11px var(--mono); }
.tb.shots .shot { font: 600 10.5px var(--mono); color: var(--t2); }
.tb.shots td { white-space: nowrap; }
.tb.shots td.beat { color: var(--t2); min-width: 160px; white-space: normal; }
.tb .num { text-align: right; font-variant-numeric: tabular-nums; }
.tb.shots th:nth-child(6) { text-align: right; }
.tb.shots th:last-child { text-align: right; }
.sptip {
  position: absolute; left: 14px; right: 14px; max-width: 560px; z-index: 5; pointer-events: none;
  background: var(--glass); backdrop-filter: blur(8px); border: 1px solid var(--bd2); border-radius: 12px;
  padding: 10px 12px; box-shadow: var(--shadow); font-size: 12px; color: var(--t2);
}
.sptip .sph { display: flex; justify-content: space-between; gap: 8px; font-size: 11px; color: var(--t3); margin-bottom: 4px; }
.sptip .sph b { color: var(--tx); font: 600 11px var(--mono); }
.sptip p { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.45; }
.th.ph { background: var(--s2); border-style: dashed; border-color: var(--bd2); }
.th.ph .thph { display: grid; place-items: center; }
.th.ph .thph small { font-size: 9.5px; font-weight: 600; color: var(--t3); margin-bottom: 12px; }
.th.ph.scan { border-color: var(--amb); border-style: solid; }
.strip { display: flex; flex-wrap: wrap; gap: 5px; }
.tb.kvt { min-width: 0; }
.tb.kvt td:first-child { color: var(--t3); width: 84px; vertical-align: top; }
.tb.kvt td:last-child { text-align: left; }
.tb.kvt td { overflow-wrap: anywhere; }
.crop img { display: block; width: 100%; height: auto; }
.crop-wait { aspect-ratio: 400 / 240; display: grid; place-items: center; color: #6b7282; font-size: 12px; }
/* Fix desk: the pane's Proposed fix view (page/fixes.js). */
.fixv { position: absolute; inset: 44px 16px 10px; overflow: auto; display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.fxhead { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.fxt { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.fxt b { color: var(--tx); font-weight: 600; }
.fxwrap { display: flex; justify-content: center; }
.fxpw { width: min(100%, 560px); flex: none; border-radius: 8px; overflow: hidden; border: 1.5px solid var(--bd); background: var(--paper); }
.view .fixv .hint { position: static; margin: 0; }
.fxbox { fill: none; stroke: var(--ac); stroke-width: 2; stroke-dasharray: 6 4; }
.fxn { fill: var(--ac); font: 700 11px var(--font); paint-order: stroke; stroke: var(--paper); stroke-width: 3px; }
.fxasks { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.fxask { border: 1px solid var(--bd); border-radius: 10px; padding: 8px 10px; background: var(--fill); min-width: 0; }
.fxask.conflict { border-color: var(--amb); }
.fxask p { margin: 4px 0 0; font-size: 12.5px; overflow-wrap: anywhere; }
.fxask p.dim { color: var(--t2); }
.fxah { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; }
.fxah b { color: var(--tx); }
.fxah code { margin-left: auto; color: var(--t3); font-size: 11px; }
.fxi { width: 18px; height: 18px; border-radius: 50%; background: var(--ac); color: #fff; font-size: 10.5px; font-weight: 700; display: inline-grid; place-items: center; }
html[data-theme="dark"] .fxi { color: #0a0b0f; }
.fxacts { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding-bottom: 4px; }
.fxmsg { font-size: 12px; color: var(--t2); }
.fixv > * { flex: none; }
@media (max-width: 900px) {
  .fixv { position: relative; inset: auto; width: 100%; margin-top: 40px; overflow: visible; }
}
@media (max-width: 900px) {
  .v-plan { min-height: 0; }
  .shotplan { position: relative; inset: auto; width: 100%; overflow: visible; }
  .seg.mode { width: auto; order: 0; }
}
/* ── misc ───────────────────────────────────────────────────────────────── */
.err {
  margin: 10px 14px 0; padding: 9px 12px; border-radius: 10px;
  background: var(--red2); border: 1px solid var(--red); color: var(--red); font-size: 12.5px;
}
.loading { color: var(--t3); padding: 20px 14px; }
.spin {
  width: 12px; height: 12px; border-radius: 50%; display: inline-block;
  border: 2px solid var(--bd2); border-top-color: var(--ac); animation: sp 0.8s linear infinite;
}
@keyframes sp { to { transform: rotate(360deg); } }
.ic { width: 16px; height: 16px; flex: none; }

/* One header row on a wide screen, as in the design: the pills give way first. */
.linkbtn { white-space: nowrap; }
.th { cursor: pointer; }
/* Role avatars take their colour from --c (dom.js avatar): the design's 13 %
   tint on dark; on light the initials are darkened to stay readable. */
.av { --c: #6b7282; background: color-mix(in srgb, var(--c) 13%, transparent); color: var(--c); }
html[data-theme="light"] .av { background: color-mix(in srgb, var(--c) 18%, #fff); color: color-mix(in srgb, var(--c) 50%, #000); }
@media (min-width: 1700px) {
  .run .top { flex-wrap: nowrap; gap: 12px; }
  .run .title { flex: 0 1 auto; min-width: 120px; }
  .run .pills { flex-wrap: nowrap; overflow: hidden; min-width: 0; flex: 0 1 auto; }
  .run .phases { flex: none; }
  .run .ph { min-width: 46px; }
  .run .tacts { flex: none; flex-wrap: nowrap; }
}
/* Narrower: the actions wrap to a second row, right-aligned, rather than
   pushing the header wider than the frame. */
@media (max-width: 1699px) {
  .run .top { row-gap: 10px; }
  .run .phases { margin-left: auto; }
  .run .tacts { margin-left: auto; }
}
.run .top, .run .wrap { max-width: 100vw; }
html, body { overflow-x: hidden; }
/* ── narrow screens ─────────────────────────────────────────────────────── */
@media (max-width: 1180px) {
  .wrap { grid-template-columns: 260px minmax(0, 1fr); }
  .col-right { grid-column: 1 / -1; }
  .app.run { height: auto; min-height: 100vh; overflow: visible; }
  .stage { min-height: 560px; }
}
@media (max-width: 900px) {
  .wrap { grid-template-columns: minmax(0, 1fr); padding: 10px; gap: 10px; }
  .col-right { grid-column: auto; }
  .top { padding: 12px 14px; gap: 10px; }
  .body { padding: 10px; }
  .run .phases, .phases { width: 100%; margin-left: 0; overflow-x: auto; padding-bottom: 2px; }
  .ph, .run .ph { flex: none; min-width: 52px; }
  .pills { max-width: 100%; }
  .tacts { width: 100%; }
  .tacts .btn { flex: 1; justify-content: center; padding: 7px 8px; }
  .hide-sm { display: none; }
  .revs { max-height: none; }
  .col-left .scroll { max-height: 420px; }
  .stage { min-height: 0; }
  .stage > .ch { flex-wrap: wrap; }
  .seg { margin-left: 0; order: 3; width: 100%; min-width: 0; box-sizing: border-box; overflow-x: auto; scrollbar-width: none; }
  .seg button { flex: 1 0 auto; padding: 5px 6px; text-align: center; }
  .view { min-height: 320px; padding: 6px 10px 10px; flex-direction: column; justify-content: flex-start; }
  .view.v-pane, .view.v-page { min-height: 0; }
  .view { container-type: normal; }
  .pw, .pagewrap { width: 100% !important; }
  .inset { position: static; width: 100%; margin-top: 10px; }
  .ovl { position: static; margin: 0 0 8px; right: auto; }
  .v-2d .ovl { right: auto; }
  .view .hint { position: static; margin-top: 6px; }
  .v-2d { min-height: 0; }
  .mapwrap { position: static; width: 100%; height: 300px; }
  .inv { position: static; width: 100%; max-height: 260px; margin-top: 10px; }
  .v-3d { min-height: 380px; }
  .cv3 { position: static; width: 100%; height: 320px; }
  .lensv { min-height: 70vh; }
  .lens { inset: 4px 10px 10px; }
  .g2, .g2.wide { grid-template-columns: minmax(0, 1fr); }
  .g4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .kv { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .stats { flex-wrap: wrap; }
  .stats div { flex: 1 1 40%; }
  .feed { max-height: 420px; }
  .fgrid, .rlist { grid-template-columns: minmax(0, 1fr); }
  .crow { flex-wrap: wrap; }
  .crow b { width: auto; }
  .pagegrid { grid-template-columns: repeat(2, minmax(0, 1fr)); padding-top: 0; }
  .lhead .lr { margin-left: 0; width: 100%; justify-content: space-between; }
  /* Tables keep their words whole and scroll sideways instead. */
  .tb { min-width: 560px; }
  .tb td { overflow-wrap: normal; }
  .chgl { flex-wrap: wrap; }
}
`;
