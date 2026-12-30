// The Objects tab (docs/WRITER.md, Object Sheets): the one picture each object
// of the story has, what makes it that object, and the panes it is in. Reads
// only. The view keeps its own element across the run screen's redraws.
// All agent text goes in with textContent.

import { h, setChildren } from "./dom.js";

const STATUS = { approved: ["ok", "In use"], drawn: ["warn", "Being checked"], wanted: ["pend", "Being made"], failed: ["bad", "No sheet"] };
const STAGE = { list: "The objects are being named.", draw: "Sheets are being painted.", check: "New sheets are being checked." };
const RELOAD_MS = 15000;

/// o: { images, load() }
export function createObjectsView(o) {
  const el = h("div", { class: "ov", testid: "sb-objects", "data-keep": "ov" });
  let data = null;
  let error = "";
  let loading = false;
  let last = 0;
  const open = new Set(); // objects whose earlier sheets are shown

  async function read() {
    if (loading) return;
    loading = true;
    try {
      data = await o.load();
      error = "";
    } catch (e) {
      error = (e && e.message) || "The objects could not be loaded.";
    } finally {
      loading = false;
      last = Date.now();
    }
    draw();
  }

  function pic(sha, alt) {
    if (!sha) return h("div", { class: "ovp" }, h("span", { class: "ovn", text: "No picture yet" }));
    const im = o.images.get(sha);
    return h("div", { class: "ovp" }, im ? h("img", { src: im.url, alt }) : h("span", { class: "ovn", text: o.images.failed(sha) ? "Image failed to load" : "Loading…" }));
  }

  function card(x) {
    const [tone, label] = STATUS[x.status] || ["pend", x.status];
    const old = x.versions.filter((v) => v.why);
    const more = open.has(x.id);
    return h("section", { class: "ovc", testid: "sb-object" },
      pic(x.sha, x.name),
      h("h4", {}, x.name, " ", h("span", { class: `k ${tone}`, text: label })),
      h("p", { text: x.looks }),
      h("p", { class: "ovn", text: x.panes.length ? `In ${x.panes.length} pane${x.panes.length === 1 ? "" : "s"}: ${x.panes.slice(0, 12).join(", ")}${x.panes.length > 12 ? ", …" : ""}` : "In no pane yet." }),
      old.length
        ? h("button", { class: "btn ghost sm", type: "button", "aria-expanded": more ? "true" : "false", onclick: () => {
            if (more) open.delete(x.id);
            else open.add(x.id);
            draw();
          } }, more ? "Hide rejected sheets" : `Show ${old.length} rejected sheet${old.length === 1 ? "" : "s"}`)
        : null,
      more ? old.map((v) => h("div", { class: "ovold" }, pic(v.sha, `${x.name}, sheet ${v.v}`), h("p", { class: "ovn", text: v.why }))) : null);
  }

  function draw() {
    if (!data) {
      setChildren(el, h("p", { class: error ? "overr" : "ovn", role: error ? "alert" : null, text: error || "Loading…" }));
      return;
    }
    setChildren(el,
      h("div", { class: "ovtop" },
        h("p", { class: "ovn", text: "Every object that is seen again has one picture. Panes are painted from it, and a pane that shows the object differently gets a finding." }),
        data.working ? h("p", { class: "ovw", role: "status", text: STAGE[data.working.stage] || "" }) : null),
      error ? h("p", { class: "overr", role: "alert", text: error }) : null,
      data.objects.length ? h("div", { class: "ovgrid" }, data.objects.map(card)) : h("p", { class: "ovn", testid: "sb-objects-empty", text: "No object has a picture yet. They are made before the next fix round paints." }));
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

export const OBJECTS_CSS = `
.ov { width: 100%; height: 100%; overflow: auto; align-self: stretch; padding: 4px 4px 16px; color: var(--tx); font-size: 12.5px; line-height: 1.45; }
.ovtop { margin-bottom: 12px; }
.ovgrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 12px; align-items: start; }
.ovc { background: var(--s1); border: 1px solid var(--bd); border-radius: var(--r); padding: 12px; min-width: 0; overflow-wrap: anywhere; }
.ovc h4 { font-size: 13px; font-weight: 600; margin: 10px 0 4px; }
.ovc p { margin: 4px 0 0; }
.ovc .btn { margin-top: 8px; }
.ovp { aspect-ratio: 3 / 2; border-radius: 10px; overflow: hidden; border: 1px solid var(--bd2); background: var(--s2); display: grid; place-items: center; }
.ovp img { width: 100%; height: 100%; object-fit: contain; display: block; }
.ovold { margin-top: 10px; }
.ovn { color: var(--t3); font-size: 11.5px; margin: 0; }
.ovw { color: var(--ac); margin: 6px 0 0; }
.overr { color: var(--red); margin: 0 0 10px; }
`;
