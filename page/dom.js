// DOM helpers shared by the views: element builder and the static icon set.
// All user and agent strings go through textContent; innerHTML only ever
// receives the static icon markup below.

export function h(tag, props, ...kids) {
  const n = document.createElement(tag);
  if (props) {
    for (const k of Object.keys(props)) {
      const v = props[k];
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") n.className = v;
      else if (k === "text") n.textContent = v;
      else if (k === "testid") n.setAttribute("data-testid", v);
      else if (k === "value") n.value = v;
      else if (k === "style" && typeof v === "object") Object.assign(n.style, v);
      else if (k.startsWith("on") && typeof v === "function") n.addEventListener(k.slice(2), v);
      // An object style sets ordinary properties; a custom property (`--w`)
      // goes through as a style STRING, because assigning one on the style
      // object only makes an expando.
      else if (k === "style" && typeof v === "object") Object.assign(n.style, v);
    }
  }
  append(n, kids);
  return n;
}

export function append(n, kids) {
  for (const c of kids.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    n.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
  return n;
}
/** Replace an element's children, skipping null / undefined / false.
 * `replaceChildren` itself would turn a null into the text "null". */
export function setChildren(n, ...kids) {
  n.replaceChildren();
  return append(n, kids);
}

// Static, trusted markup only; data never goes here. Lucide paths (24 px grid).
const ICONS = {
  film:
    '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M7 3v18"/><path d="M3 7.5h4"/>' +
    '<path d="M3 12h18"/><path d="M3 16.5h4"/><path d="M17 3v18"/><path d="M17 7.5h4"/><path d="M17 16.5h4"/>',
  back: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
  chevRight: '<path d="m9 18 6-6-6-6"/>',
  open: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  stop: '<rect width="12" height="12" x="6" y="6" rx="2"/>',
  alert:
    '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
};

function svg(paths, cls) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("fill", "none");
  s.setAttribute("stroke", "currentColor");
  s.setAttribute("stroke-width", "2");
  s.setAttribute("stroke-linecap", "round");
  s.setAttribute("stroke-linejoin", "round");
  s.setAttribute("class", cls || "ic");
  s.setAttribute("aria-hidden", "true");
  s.innerHTML = paths;
  return s;
}

export function icon(name, cls) {
  return svg(ICONS[name] || "", cls);
}

export function spinner(cls) {
  return h("span", { class: "spin" + (cls ? " " + cls : ""), "aria-hidden": "true" });
}
