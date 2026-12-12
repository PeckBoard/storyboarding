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
      // Everything else is a plain attribute (data-*, aria-*, type, datetime,
      // role): without this fallback they are silently dropped.
      else n.setAttribute(k, v === true ? "" : String(v));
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
const SVG_NS = "http://www.w3.org/2000/svg";

/** SVG element builder: attributes by setAttribute (null / undefined / false
 * skipped), `text` as textContent, `on*` functions as listeners. Data only
 * ever reaches the DOM as an attribute value or a text node. */
export function svg(tag, attrs, ...kids) {
  const n = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const k of Object.keys(attrs)) {
      const v = attrs[k];
      if (v === null || v === undefined || v === false) continue;
      if (k === "text") n.textContent = String(v);
      else if (k === "testid") n.setAttribute("data-testid", String(v));
      else if (k.startsWith("on") && typeof v === "function") n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, String(v));
    }
  }
  append(n, kids);
  return n;
}
/** A role's avatar: its initials on a tint of its colour. The colour is a
 * custom property, so the stylesheet can darken the initials on light. */
export function avatar(info, cls) {
  const n = h("span", { class: "av" + (cls ? " " + cls : ""), text: info.initials });
  if (/^#[0-9a-fA-F]{3,8}$/.test(info.colour || "")) n.style.setProperty("--c", info.colour);
  return n;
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
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  chevDown: '<path d="m6 9 6 6 6-6"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  edit: '<path d="M12 20h9"/><path d="M16.38 3.62a1 1 0 0 1 3 3L7.37 18.64a2 2 0 0 1-.86.5l-2.87.84a.5.5 0 0 1-.62-.62l.84-2.87a2 2 0 0 1 .5-.86z"/>',
};

function iconSvg(paths, cls) {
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
  return iconSvg(ICONS[name] || "", cls);
}

export function spinner(cls) {
  return h("span", { class: "spin" + (cls ? " " + cls : ""), "aria-hidden": "true" });
}
