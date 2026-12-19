// The Looks tab (docs/WRITER.md, Look Timeline): per character a horizontal
// timeline of look states — from pane, a one-line summary, the manuscript
// cite that causes the change. Clicking a state jumps to its pane. Driven by
// `GET run`'s `looks`; the committed timeline is shown, else the draft (marked).
// All agent text goes in with textContent.

import { h } from "./dom.js";

const FIELDS = ["clothing", "hair", "face", "cosmetics", "damage", "accessories", "held_props", "build_notes"];
const LABEL = { held_props: "holds", build_notes: "build" };

export function stateSummary(s) {
  const parts = FIELDS.filter((f) => s && s[f]).map((f) => `${LABEL[f] || f}: ${s[f]}`);
  return parts.join(" · ") || "No details";
}

/// `looks` is `GET run`'s; `labelOf(index)` names a pane; `onPick(index)`
/// jumps to it; `names` maps a character id to its display name.
export function looksView(looks, { labelOf, onPick, names = {} }) {
  const committed = looks && looks.rev > 0 && looks.committed;
  const t = committed || (looks && looks.draft) || {};
  const ids = Object.keys(t);
  if (!ids.length) {
    return h(
      "div",
      { class: "vempty", testid: "sb-looks-empty" },
      h("b", { text: "No look timeline yet" }),
      h("p", { text: "The environment builder records each character's look per pane (with the manuscript cite for every change) after the shot plan or the intake." }),
    );
  }
  const head = h(
    "div",
    { class: "lkhead" },
    h("span", { class: "pill" + (committed ? " ok" : " live"), text: committed ? `Committed r${looks.rev}` : "Draft, not committed" }),
    looks.dirty && committed ? h("span", { class: "pill live", text: "Draft has changes" }) : null,
    looks.inherited_from ? h("span", { class: "pill", text: "Inherited from " + looks.inherited_from }) : null,
  );
  const rows = ids.map((id) => {
    const states = (t[id] || []).slice().sort((a, b) => a.from_pane - b.from_pane);
    const cards = states.map((s, i) =>
      h(
        "button",
        {
          type: "button",
          class: "lkstate" + (i === 0 ? " first" : ""),
          testid: "sb-look-state",
          "data-pane": String(s.from_pane),
          "aria-label": `${names[id] || id} from pane ${labelOf(s.from_pane)}`,
          onclick: () => onPick(s.from_pane),
        },
        h("span", { class: "lkfrom", text: "from " + labelOf(s.from_pane) }),
        h("span", { class: "lksum", text: stateSummary(s) }),
        s.cite ? h("span", { class: "lkcite", text: "“" + s.cite + "”" }) : h("span", { class: "lkcite dim", text: i === 0 ? "first look" : "no cite" }),
      ),
    );
    return h(
      "div",
      { class: "lkrow", testid: "sb-look-row", "data-character": id },
      h("div", { class: "lkname" }, h("b", { text: names[id] || id }), h("small", { text: `${states.length} state${states.length === 1 ? "" : "s"}` })),
      h("div", { class: "lktrack" }, cards),
    );
  });
  return h("div", { class: "looks", "data-keep": "looks", testid: "sb-looks" }, head, rows);
}

export const LOOKS_CSS = `
.looks{display:flex;flex-direction:column;gap:12px;padding:12px;overflow:auto;height:100%;width:100%;min-width:0;max-width:100%;align-self:stretch;box-sizing:border-box}
.lkhead{display:flex;gap:6px;flex-wrap:wrap}
.lkrow{display:flex;flex-direction:column;gap:6px;min-width:0}
.lkname{display:flex;align-items:baseline;gap:8px}
.lkname small{color:var(--t3)}
.lktrack{display:flex;gap:10px;overflow-x:auto;padding:2px 2px 6px;scroll-snap-type:x proximity}
.lkstate{flex:0 0 220px;max-width:80vw;display:flex;flex-direction:column;gap:4px;text-align:left;padding:8px 10px;border-radius:8px;border:1px solid var(--bd2);background:var(--s2);color:var(--tx);cursor:pointer;font:inherit;scroll-snap-align:start;position:relative}
.lkstate:hover,.lkstate:focus-visible{border-color:var(--ac);outline:none}
.lkfrom{font-size:11px;font-weight:600;color:var(--ac)}
.lksum{font-size:12px;line-height:1.35}
.lkcite{font-size:11px;font-style:italic;color:var(--t2)}
.lkcite.dim{font-style:normal;color:var(--t3)}
@media (max-width:480px){.lkstate{flex-basis:78vw}}
.expbox{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.expbox .inp{width:160px;max-width:100%}
.expmsg{font-size:12px;color:var(--t2);flex:1 1 220px;min-width:0}
`;
