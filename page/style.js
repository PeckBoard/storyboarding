// Storyboards stylesheet, injected by main.js.
//
// Tokens are the approved design's (design/f-reviewer-views.html `:root`),
// kept verbatim for dark; `html[data-theme="light"]` overrides them with the
// light counterparts. main.js always stamps `data-theme` (from `?theme=`,
// falling back to prefers-color-scheme), so both themes are explicit.
//
// Card 1 styles the run list, the New run form and the run shell (header,
// phase bar, three columns, activity). Card 4 adds the reviewer views.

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
  --red: #ff5a5f;
  --red2: rgba(255, 90, 95, 0.14);
  --amb: #f5b84b;
  --amb2: rgba(245, 184, 75, 0.14);
  --grn: #37d39a;
  --grn2: rgba(55, 211, 154, 0.14);
  --glow: radial-gradient(1200px 600px at 20% -10%, rgba(139, 156, 255, 0.08), transparent 60%);
  --r: 14px;
  --font: "Inter", "SF Pro Text", system-ui, -apple-system, "Segoe UI", sans-serif;
  --mono: "SF Mono", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace;
}
html[data-theme="dark"] { color-scheme: dark; }
html[data-theme="light"] {
  color-scheme: light;
  --bg: #f7f8fb;
  --s1: #ffffff;
  --s2: rgba(10, 11, 15, 0.045);
  --bd: rgba(10, 11, 15, 0.09);
  --bd2: rgba(10, 11, 15, 0.17);
  --tx: #15171d;
  --t2: #4b5160;
  --t3: #6b7282;
  --ac: #4255d0;
  --ac2: rgba(66, 85, 208, 0.1);
  --red: #c62a2f;
  --red2: rgba(198, 42, 47, 0.1);
  --amb: #9a6400;
  --amb2: rgba(154, 100, 0, 0.12);
  --grn: #0a7d58;
  --grn2: rgba(10, 125, 88, 0.12);
  --glow: radial-gradient(1200px 600px at 20% -10%, rgba(66, 85, 208, 0.07), transparent 60%);
}

* { box-sizing: border-box; margin: 0; }
html, body { height: 100%; }
body {
  background: var(--glow), var(--bg);
  color: var(--tx);
  font: 13px/1.45 var(--font);
  -webkit-font-smoothing: antialiased;
}
button { font: inherit; color: inherit; background: none; border: 0; cursor: pointer; }
code { font-family: var(--mono); font-size: 11.5px; }
.app { display: flex; flex-direction: column; min-height: 100%; }

/* ── header ─────────────────────────────────────────────────────────────── */
.top { display: flex; align-items: center; gap: 14px; padding: 14px 20px; border-bottom: 1px solid var(--bd); flex-wrap: wrap; }
.logo {
  width: 28px; height: 28px; border-radius: 8px; flex: none;
  background: linear-gradient(135deg, #8b9cff, #c38bff);
  display: grid; place-items: center; font-weight: 700; font-size: 12px; color: #0a0b0f;
}
.title { display: flex; flex-direction: column; min-width: 0; }
.title b { font-size: 14px; font-weight: 600; letter-spacing: -0.01em; }
.title span { font-size: 11.5px; color: var(--t3); }
.pill {
  font-size: 11.5px; color: var(--t2); padding: 4px 10px; border-radius: 999px;
  background: var(--s2); border: 1px solid var(--bd); white-space: nowrap;
}
.pill.live { color: var(--amb); background: var(--amb2); border-color: transparent; }
.pill.bad { color: var(--red); background: var(--red2); border-color: transparent; }
.pills { display: flex; gap: 6px; flex-wrap: wrap; }
.pill.bad { color: var(--red); background: var(--red2); border-color: transparent; }
.spacer { margin-left: auto; }
.btn {
  display: inline-flex; align-items: center; gap: 6px; padding: 7px 14px; border-radius: 10px;
  font-weight: 550; font-size: 12.5px; transition: 0.15s; white-space: nowrap;
}
.btn.pri { background: var(--tx); color: var(--bg); }
.btn.pri:hover { filter: brightness(1.08); }
.btn.ghost { border: 1px solid var(--bd2); color: var(--t2); }
.btn.ghost:hover { color: var(--tx); background: var(--s2); }
.btn:disabled { opacity: 0.45; cursor: default; }
.btn .ic { width: 15px; height: 15px; }
.linkbtn { display: inline-flex; align-items: center; gap: 6px; color: var(--t2); font-size: 12.5px; }
.linkbtn:hover { color: var(--tx); }
.linkbtn .ic { width: 14px; height: 14px; }

/* ── phase bar ──────────────────────────────────────────────────────────── */
.phases { display: flex; gap: 3px; align-items: center; flex-wrap: wrap; }
/* The cell is at least the design's 56 px and grows with a long label, so
   "Environment" never runs into "Freeze". */
.ph { display: flex; flex-direction: column; gap: 6px; min-width: 56px; padding: 0 4px; }
.ph i { height: 3px; border-radius: 2px; background: var(--s2); overflow: hidden; position: relative; display: block; }
.ph i b { display: block; height: 100%; width: 0; background: var(--ac); border-radius: 2px; transition: width 0.5s; }
.ph span { font-size: 10.5px; color: var(--t3); text-align: center; white-space: nowrap; }
.ph.on span { color: var(--tx); }
.ph.done i b { background: var(--grn); }

/* ── layout ─────────────────────────────────────────────────────────────── */
.body { padding: 14px; }
.wrap { display: grid; grid-template-columns: 290px minmax(0, 1fr) 330px; gap: 14px; align-items: start; }
.card { background: var(--s1); border: 1px solid var(--bd); border-radius: var(--r); display: flex; flex-direction: column; min-width: 0; }
.ch { display: flex; align-items: center; gap: 8px; padding: 14px 16px 10px; }
.ch.tight { padding-top: 2px; }
.ch h2 { font-size: 12px; font-weight: 600; color: var(--t2); letter-spacing: 0.02em; }
.ch .n { font-size: 11px; color: var(--t3); margin-left: auto; white-space: nowrap; }
.pad { padding: 0 16px 14px; }
.empty { color: var(--t3); font-size: 12.5px; padding: 10px 0 2px; }
.hint { color: var(--t3); font-size: 11.5px; margin-top: 6px; }

/* ── run list ───────────────────────────────────────────────────────────── */
.list-head { display: flex; align-items: center; gap: 12px; margin-bottom: 12px; }
.list-head h2 { font-size: 15px; font-weight: 600; }
.list-head .btn { margin-left: auto; }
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

/* ── activity ───────────────────────────────────────────────────────────── */
.acts { display: flex; flex-direction: column; gap: 6px; }
.act { display: flex; gap: 8px; font-size: 11.5px; color: var(--t2); }
.act time { color: var(--t3); font-variant-numeric: tabular-nums; flex: none; }
.act.finding { color: var(--red); }
.act.done { color: var(--grn); }
.act.failed { color: var(--red); }

/* ── role chips ─────────────────────────────────────────────────────────── */
.roles { display: flex; flex-wrap: wrap; gap: 6px; }
.role { display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px; border-radius: 999px; border: 1px solid var(--bd); color: var(--t2); font-size: 11.5px; }
.role i { width: 8px; height: 8px; border-radius: 50%; display: block; }
.role small { color: var(--t3); font-size: 10.5px; }

/* ── sessions ───────────────────────────────────────────────────────────── */
.ss { padding: 9px 10px; border-radius: 11px; display: flex; align-items: center; gap: 10px; }
.av { width: 28px; height: 28px; border-radius: 8px; display: grid; place-items: center; font-size: 10.5px; font-weight: 700; flex: none; color: #0a0b0f; }
.ss .who { flex: 1; min-width: 0; }
.ss .who b { font-weight: 550; font-size: 13px; display: block; }
.ss .who small { color: var(--t3); font-size: 11px; }
.open { color: var(--t3); padding: 4px; border-radius: 6px; }
.open:hover { color: var(--tx); background: var(--s2); }

/* ── misc ───────────────────────────────────────────────────────────────── */
.err {
  margin: 0 14px 10px; padding: 9px 12px; border-radius: 10px;
  background: var(--red2); border: 1px solid var(--red); color: var(--red); font-size: 12.5px;
}
.loading { color: var(--t3); padding: 20px 14px; }
.spin {
  width: 12px; height: 12px; border-radius: 50%; display: inline-block;
  border: 2px solid var(--bd2); border-top-color: var(--ac); animation: sp 0.8s linear infinite;
}
@keyframes sp { to { transform: rotate(360deg); } }
.ic { width: 16px; height: 16px; flex: none; }

@media (max-width: 900px) {
  .wrap { grid-template-columns: minmax(0, 1fr); }
  .top { padding: 12px 14px; gap: 10px; }
  .body { padding: 10px; }
  .phases { width: 100%; }
  .ph { min-width: 44px; padding: 0 6px; }
  .spacer { margin-left: 0; }
}
`;
