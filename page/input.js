// The Your input tab (docs/WRITER.md, Story Decisions): what the run decided
// where the story gave no answer, each with the pane, the panes before and
// after, the set around it, the scene, the shot and its dialogue; the owner
// keeps a decision or puts their own answer in its place, and can add a note of
// their own on any pane. Nothing here holds the run up. The view keeps its own
// element across the run screen's redraws, so what is being typed survives.
// All agent text goes in with textContent.

import { h, setChildren } from "./dom.js";
import { day } from "./history.js";

const STATUS = { open: ["warn", "Decided without you"], kept: ["ok", "You kept it"], overruled: ["ok", "You answered"], yours: ["ok", "Your note"] };
const RELOAD_MS = 15000;
const ADD = "+";

/// o: { images, load(), context(pane), guide({ mock: pane }), answer(body), add(body) }
export function createInputView(o) {
  const el = h("div", { class: "iv", testid: "sb-input", "data-keep": "iv" });
  let data = null;
  let error = "";
  let sel = null; // a decision's id, or ADD
  let at = null; // the pane of it that is shown
  let loading = false;
  let last = 0;
  let busy = false;
  let msg = "";
  let bad = false;
  let choice = null; // the option picked, or "other"
  const ctx = new Map(); // pane → context | { error }
  const sets = new Map(); // pane → { url } | { error }

  const text = h("textarea", { class: "inp", rows: "3", maxlength: "400", testid: "sb-input-text" });
  const note = h("textarea", { class: "inp", rows: "3", maxlength: "400", testid: "sb-input-note", placeholder: "What is wrong, or how it should be…" });
  const paneSel = h("select", { class: "inp", testid: "sb-input-pane", "aria-label": "Pane" });
  const roleSel = h("select", { class: "inp", testid: "sb-input-about", "aria-label": "What it is about" });

  async function read() {
    if (loading) return;
    loading = true;
    try {
      data = await o.load();
      error = "";
    } catch (e) {
      error = (e && e.message) || "Your input could not be loaded.";
    } finally {
      loading = false;
      last = Date.now();
    }
    draw();
  }

  function context(pane) {
    if (ctx.has(pane)) return ctx.get(pane);
    ctx.set(pane, { busy: true });
    o.context(pane)
      .then((r) => ctx.set(pane, r))
      .catch((e) => ctx.set(pane, { error: (e && e.message) || "Not available" }))
      .finally(draw);
    return ctx.get(pane);
  }
  function setOf(pane) {
    if (sets.has(pane)) return sets.get(pane);
    sets.set(pane, { busy: true });
    o.guide({ mock: pane })
      .then((r) => sets.set(pane, { url: `data:${r.mime};base64,${r.base64}` }))
      .catch((e) => sets.set(pane, { error: (e && e.message) || "Not available" }))
      .finally(draw);
    return sets.get(pane);
  }

  function pic(url, alt, tag, failed) {
    return h("div", { class: "ivp" }, url ? h("img", { src: url, alt }) : h("span", { class: "ivw", text: failed || "Loading…" }), tag ? h("span", { class: "ivt", text: tag }) : null);
  }
  const stored = (p, tag) => {
    if (!p.sha) return pic(null, "", tag, "No image");
    const im = o.images.get(p.sha);
    return pic(im && im.url, `Pane ${p.label}`, tag, o.images.failed(p.sha) ? "Image failed to load" : "");
  };

  async function send(fn, body, after) {
    busy = true;
    msg = "";
    draw();
    try {
      const r = await fn(body);
      bad = false;
      msg = r.next || (r.kept ? "Kept as the run decided it." : "Saved.");
      after();
    } catch (e) {
      bad = true;
      msg = (e && e.message) || "That could not be saved.";
    } finally {
      busy = false;
    }
    await read();
  }

  function around(pane) {
    const c = context(pane);
    if (c.error) return h("p", { class: "iverr", role: "alert", text: c.error });
    if (c.busy) return h("p", { class: "ivn", text: "Loading…" });
    const s = c.has_set ? setOf(pane) : null;
    const row = c.row;
    const line = (k, v) => (v ? [h("dt", { text: k }), h("dd", { text: v })] : []);
    return h("div", { class: "ivgrid" },
      h("div", {},
        stored(c, `${c.label} · now`),
        c.before.length || c.after.length ? h("div", { class: "ivstrip" }, [...c.before, ...c.after].map((p) => stored(p, p.pane > c.pane ? `${p.label} · next` : p.label))) : null,
        h("p", { class: "ivn", text: "The pane as it is drawn now, with the panes before and after it." })),
      h("div", {},
        s ? pic(s.url, "The set plan as this pane's camera sees it", "The set around this pane", s.error) : h("p", { class: "ivn", text: "The set plan has no camera for this pane." }),
        row
          ? h("dl", { class: "ivrow" },
              ...line("Scene", [row.room, row.beat].filter(Boolean).join(" · ")),
              ...line("Shot", [row.shot, row.action].filter(Boolean).join(" · ")),
              ...(row.dialogue.length ? [h("dt", { text: "Dialogue" }), h("dd", {}, row.dialogue.map((l) => h("span", { class: "block" }, h("b", { text: `${l.speaker}: ` }), l.line)))] : line("Dialogue", "None in this shot.")))
          : h("p", { class: "ivn", text: "This run has no shot plan." })));
  }

  function detail(d) {
    const p = d.panes.find((x) => x.pane === at) || d.panes[0];
    const [tone, label] = STATUS[d.status] || ["pend", d.status];
    const opts = [d.answer, ...d.options.filter((x) => x !== d.answer)];
    const pick = (v) => () => {
      choice = v;
      draw();
    };
    const cur = choice === null ? (d.yours && !opts.includes(d.yours) ? "other" : d.yours || d.answer) : choice;
    const radio = (v, labelText) => h("label", { class: "ivopt" }, h("input", { type: "radio", name: "iv-opt", checked: cur === v ? "checked" : null, onchange: pick(v) }), " ", labelText);
    return h("section", { class: "ivc" },
      h("h4", {}, d.question, " ", h("span", { class: `k ${tone}`, text: label })),
      h("p", { class: "ivn", text: [`${d.by}, ${day(d.at)}`, d.why].filter(Boolean).join(" · ") }),
      d.panes.length > 1 ? h("div", { class: "ivpanes" }, d.panes.map((x) => h("button", { class: `btn ghost sm${x.pane === p.pane ? " on" : ""}`, type: "button", onclick: () => {
        at = x.pane;
        draw();
      } }, x.label))) : null,
      around(p.pane),
      d.status === "yours"
        ? h("div", { class: "ivans" }, h("b", { text: "Your note: " }), h("span", { text: d.answer }), d.findings.length ? h("p", { class: "ivn", text: `Recorded as your finding ${d.findings.join(", ")}.` }) : null)
        : h("div", { class: "ivans" },
            h("b", { text: "The run decided: " }), h("span", { text: d.answer }),
            d.yours ? h("p", { class: "ivok", text: `Your answer holds: ${d.yours}` }) : null,
            h("div", { class: "ivopts", role: "radiogroup", "aria-label": "Your answer" },
              opts.map((x, i) => radio(x, i === 0 ? `Keep it: ${x}` : x)),
              radio("other", "Something else (write below)")),
            cur === "other" ? text : null,
            h("div", { class: "ivbar" },
              h("button", { class: "btn pri", type: "button", testid: "sb-input-save", disabled: busy, onclick: () => {
                const mine = cur === "other" ? text.value.trim() : cur;
                if (!mine) {
                  bad = true;
                  msg = "Write your answer first.";
                  draw();
                  return;
                }
                send(o.answer, mine === d.answer ? { item: d.id, keep: true } : { item: d.id, answer: mine }, () => {
                  choice = null;
                  text.value = "";
                });
              } }, busy ? "Saving…" : "Save my answer"),
              h("span", { class: "ivn", text: "Nothing is repainted now. The next fix round works by your answer." }))),
      msg ? h("p", { class: bad ? "iverr" : "ivok", role: bad ? "alert" : "status", testid: "sb-input-msg", text: msg }) : null);
  }

  function addForm() {
    if (!paneSel.options.length) setChildren(paneSel, data.panes.map((p) => h("option", { value: String(p.pane), text: p.label })));
    if (!roleSel.options.length) {
      setChildren(roleSel, data.roles.map((r) => h("option", { value: r.id, text: r.name })));
      if (data.roles.some((r) => r.id === "environment")) roleSel.value = "environment";
    }
    const pane = Number(paneSel.value) || 0;
    paneSel.onchange = draw;
    return h("section", { class: "ivc" },
      h("h4", { text: "Add your own" }),
      h("p", { class: "ivn", text: "Something you see in a pane that nobody decided or reported. It becomes your finding, and the next fix round works on it." }),
      h("div", { class: "ivform" }, h("label", {}, "Pane ", paneSel), h("label", {}, "About ", roleSel)),
      around(pane),
      h("div", { class: "ivans" },
        note,
        h("div", { class: "ivbar" },
          h("button", { class: "btn pri", type: "button", testid: "sb-input-add", disabled: busy, onclick: () => {
            const t = note.value.trim();
            if (!t) {
              bad = true;
              msg = "Write what you see first.";
              draw();
              return;
            }
            send(o.add, { pane, about: roleSel.value, text: t }, () => {
              note.value = "";
            });
          } }, busy ? "Saving…" : "Save my note"))),
      msg ? h("p", { class: bad ? "iverr" : "ivok", role: bad ? "alert" : "status", testid: "sb-input-msg", text: msg }) : null);
  }

  function draw() {
    if (!data) {
      setChildren(el, h("p", { class: error ? "iverr" : "ivn", role: error ? "alert" : null, text: error || "Loading…" }));
      return;
    }
    const items = data.items;
    if (sel === null) sel = items.length ? items[0].id : ADD;
    const d = items.find((x) => x.id === sel);
    if (!d && sel !== ADD) sel = ADD;
    const focus = document.activeElement;
    const choose = (id) => () => {
      sel = id;
      at = null;
      choice = null;
      msg = "";
      draw();
    };
    const list = [
      ...items.map((x) => {
        const [tone, label] = STATUS[x.status] || ["pend", x.status];
        return h("button", { class: `ivq${x.id === sel ? " sel" : ""}`, type: "button", "aria-pressed": x.id === sel ? "true" : "false", testid: "sb-input-item", onclick: choose(x.id) },
          h("span", { class: `k ${tone}`, text: label }),
          h("b", { text: x.panes.length > 1 ? `${x.panes[0].label} to ${x.panes[x.panes.length - 1].label}` : (x.panes[0] || {}).label || "" }),
          h("span", { text: x.question }),
          h("small", { text: x.yours ? `You: ${x.yours}` : `${x.by}: ${x.answer}` }));
      }),
      h("button", { class: `ivq${sel === ADD ? " sel" : ""}`, type: "button", testid: "sb-input-new", onclick: choose(ADD) }, h("span", { class: "k pend", text: "Add your own" }), h("small", { text: "Pick any pane and say what is wrong." })),
    ];
    setChildren(el,
      h("div", { class: "ivtop" }, h("h3", {}, "Your input ", data.open ? h("span", { class: "k warn", text: `${data.open} decided without you` }) : null),
        h("p", { class: "ivn", text: "The run never waits for you. Where the story gives no answer it decides itself and goes on; here you can overrule it." })),
      error ? h("p", { class: "iverr", role: "alert", text: error }) : null,
      h("div", { class: "ivmain" }, h("div", { class: "ivlist" }, list), d ? detail(d) : addForm()));
    if (focus === text || focus === note) focus.focus();
  }

  return {
    el,
    show(isLive) {
      if (!data || (isLive && Date.now() - last > RELOAD_MS)) read();
      else if (!el.firstChild) draw();
    },
    imagesChanged: draw,
  };
}

export const INPUT_CSS = `
.iv { width: 100%; height: 100%; overflow: auto; align-self: stretch; padding: 4px 4px 16px; color: var(--tx); font-size: 12.5px; line-height: 1.45; }
.ivtop h3 { font-size: 15px; font-weight: 600; margin: 0; }
.ivtop h3 .k, .ivc h4 .k { margin-left: 6px; font-weight: 500; }
.ivtop { margin-bottom: 12px; }
.ivmain { display: grid; grid-template-columns: minmax(220px, 300px) minmax(0, 1fr); gap: 14px; align-items: start; }
.ivlist { display: grid; gap: 8px; }
.ivq { text-align: left; display: grid; gap: 3px; justify-items: start; padding: 10px; border: 1px solid var(--bd); border-radius: 10px; background: var(--s1); color: var(--tx); overflow-wrap: anywhere; }
.ivq.sel { border-color: var(--ac); background: var(--ac2); }
.ivq small { color: var(--t3); font-size: 11.5px; }
.ivc { background: var(--s1); border: 1px solid var(--bd); border-radius: var(--r); padding: 14px; min-width: 0; }
.ivc h4 { font-size: 13px; font-weight: 600; margin: 0 0 4px; }
.ivgrid { display: grid; grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr); gap: 14px; margin-top: 12px; }
.ivp { position: relative; aspect-ratio: 16 / 9; border-radius: 10px; overflow: hidden; border: 1px solid var(--bd2); background: var(--s2); display: grid; place-items: center; }
.ivp img { width: 100%; height: 100%; object-fit: contain; display: block; grid-area: 1 / 1; }
.ivw { color: var(--t3); font-size: 11.5px; padding: 6px; text-align: center; }
.ivt { position: absolute; left: 8px; top: 8px; background: rgba(10, 11, 15, 0.8); color: #eceef4; padding: 2px 7px; border-radius: 6px; font-size: 10.5px; }
.ivstrip { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-top: 8px; }
.ivstrip .ivt { font-size: 9.5px; left: 4px; top: 4px; padding: 1px 5px; }
.ivrow { display: grid; grid-template-columns: 76px minmax(0, 1fr); gap: 6px 10px; margin: 10px 0 0; }
.ivrow dt { color: var(--t3); }
.ivrow dd { margin: 0; overflow-wrap: anywhere; }
.ivrow .block { display: block; }
.ivpanes { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 10px; }
.ivans { margin-top: 14px; padding: 12px 14px; border: 1px solid var(--ac3); background: var(--ac2); border-radius: 11px; }
.ivans textarea { width: 100%; margin-top: 8px; resize: vertical; }
.ivopts { display: grid; gap: 6px; margin-top: 10px; }
.ivopt { display: block; padding: 7px 9px; border: 1px solid var(--bd2); border-radius: 8px; background: var(--s1); overflow-wrap: anywhere; }
.ivbar { display: flex; align-items: center; gap: 10px; margin-top: 10px; flex-wrap: wrap; }
.ivform { display: flex; gap: 12px; flex-wrap: wrap; margin-top: 10px; align-items: center; }
.ivform label { display: flex; align-items: center; gap: 6px; color: var(--t2); }
.ivn { color: var(--t3); font-size: 11.5px; margin: 6px 0 0; }
.ivok { color: var(--grn); margin: 10px 0 0; }
.iverr { color: var(--red); margin: 10px 0 0; }
@media (max-width: 900px) {
  .ivmain, .ivgrid { grid-template-columns: minmax(0, 1fr); }
}
`;
