// The fix desk's "Proposed fix" view of one pane (docs/WRITER.md, Fix Desk):
// before / after toggle, the ticket's padded boxes drawn over the image, the
// merged asks by role and the owner's Accept / Reject. `GET run` carries the
// rounds in `fix_desk.rounds`; all agent text goes in with textContent.

import { avatar, h, svg as s } from "./dom.js";

const W = 400;

/// The newest ticket for a pane label (a proposed one first), or null.
export function ticketFor(d, label) {
  const rounds = (d && d.fix_desk && Array.isArray(d.fix_desk.rounds) ? d.fix_desk.rounds : []).slice().reverse();
  let any = null;
  for (const r of rounds) {
    for (const t of r.tickets || []) {
      if (t.label !== label) continue;
      if (t.status === "proposed") return { round: r, ticket: t };
      if (!any) any = { round: r, ticket: t };
    }
  }
  return any;
}

const STATUS = {
  queued: "Queued for the fix desk",
  briefed: "The fix desk is painting it",
  proposed: "Proposed — waiting for you",
  accepted: "Accepted",
  rejected: "Rejected",
  conflict: "Sent to you as a decision",
};

/// o: { ticket, info, images, ui, onDecide(ticketId, accept), rerender }
export function fixView(o) {
  const t = o.ticket;
  const after = o.ui.fixSide !== "before" && !!t.proposal;
  const sha = after ? t.proposal.sha : t.orig_sha;
  const im = o.images && o.images.get(sha);
  const ar = t.width && t.height ? t.width / t.height : W / 240;
  const H = W / ar;
  const sv = s("svg", { viewBox: `0 0 ${W} ${H}`, class: "pimg", role: "img", "aria-label": `${after ? "Proposed fix" : "Original"} of pane ${t.label}`, testid: "sb-fix-img" });
  sv.append(s("rect", { x: 0, y: 0, width: W, height: H, class: "pbg" }));
  if (im) sv.append(s("image", { href: im.url, x: 0, y: 0, width: W, height: H, preserveAspectRatio: "none" }));
  else sv.append(s("text", { x: W / 2, y: H / 2, class: "pmsg", "text-anchor": "middle", text: o.images && o.images.failed(sha) ? "Image failed to load" : "Loading…" }));
  const kx = W / (t.width || W);
  const ky = H / (t.height || H);
  (t.rects || []).forEach((r, i) => {
    sv.append(s("rect", { x: r[0] * kx, y: r[1] * ky, width: (r[2] - r[0]) * kx, height: (r[3] - r[1]) * ky, class: "fxbox" }));
    sv.append(s("text", { x: r[0] * kx + 4, y: r[1] * ky + 12, class: "fxn", text: String(i + 1) }));
  });

  const side = (v, label) =>
    h("button", {
      type: "button",
      class: (after ? "after" : "before") === v ? "on" : null,
      "aria-pressed": (after ? "after" : "before") === v ? "true" : "false",
      testid: "sb-fix-" + v,
      disabled: v === "after" && !t.proposal,
      onclick: () => {
        o.ui.fixSide = v;
        o.rerender();
      },
    }, label);

  const asks = (t.asks || []).map((a, i) => {
    const info = o.info(a.role);
    return h(
      "li",
      { class: "fxask", testid: "sb-fix-ask" },
      h("div", { class: "fxah" }, h("span", { class: "fxi", text: String(i + 1) }), avatar(info), h("b", { text: info.name }), h("span", { class: "sev " + a.severity, text: a.severity }), h("code", { text: a.ledger_id })),
      h("p", { text: a.message }),
      a.fix ? h("p", { class: "dim" }, h("b", { text: "Fix: " }), a.fix) : null,
    );
  });
  const conflicts = (t.conflicts || []).map((c) => h("li", { class: "fxask conflict" }, h("b", { text: "Decision needed: " + c.ledger_ids.join(", ") }), h("p", { text: c.note })));

  const msg = h("span", { class: "fxmsg", role: "status", testid: "sb-fix-msg" });
  const decide = (accept) => async () => {
    acc.disabled = true;
    rej.disabled = true;
    msg.textContent = accept ? "Accepting…" : "Rejecting…";
    try {
      await o.onDecide(t.id, accept);
      msg.textContent = accept ? "Accepted: recorded as a change." : "Rejected: its findings stay open.";
    } catch (e) {
      msg.textContent = (e && e.message) || "Failed";
      acc.disabled = false;
      rej.disabled = false;
    }
  };
  const acc = h("button", { class: "btn pri", type: "button", testid: "sb-fix-accept", onclick: decide(true) }, "Accept fix");
  const rej = h("button", { class: "btn ghost", type: "button", testid: "sb-fix-reject", onclick: decide(false) }, "Reject");
  const proposed = t.status === "proposed";

  return h(
    "div",
    { class: "fixv", testid: "sb-fix", "data-keep": "fix" },
    h(
      "div",
      { class: "fxhead" },
      h("div", { class: "fxt" }, h("b", { text: "Proposed fix · " + t.label }), h("span", { class: "k " + (proposed ? "warn" : t.status === "accepted" ? "ok" : "pend"), text: STATUS[t.status] || t.status, testid: "sb-fix-status" })),
      h("div", { class: "seg", role: "group", "aria-label": "Before or after" }, side("before", "Before"), side("after", "After")),
    ),
    h("div", { class: "fxwrap" }, h("div", { class: "fxpw", style: { aspectRatio: String(ar) } }, sv)),
    h("p", { class: "hint", text: t.proposal ? (t.proposal.verified_outside ? "Pixels outside the boxes were checked unchanged." : "Only the boxed areas should differ: the plugin checked the size, not the pixels — compare Before and After.") : "No proposal yet." }),
    h("ol", { class: "fxasks" }, asks, conflicts),
    proposed ? h("div", { class: "fxacts" }, acc, rej, msg) : null,
  );
}
