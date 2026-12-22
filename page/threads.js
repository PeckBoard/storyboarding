// The Threads tab (docs/WRITER.md, Issue Threads): the run's sessions debate a
// fix until it is decided. Per thread: the question, what it is linked to, the
// participants (dropped ones marked), each proposal as a readable diff, the
// posts with their stance, the status and — when the thread went to the owner
// — one button per proposal plus "No change". Driven by `GET run`'s
// `threads`. All agent text goes in with textContent.

import { avatar, h } from "./dom.js";

const STATUS = {
  open: ["Debating", "live"],
  decided: ["Decided", "ok"],
  ruled: ["Ruled", "ok"],
  owner: ["Needs your decision", "warn"],
  applied: ["Applied", "ok"],
  closed: ["Closed, no change", ""],
};
const STANCE = { propose: "Proposes", agree: "Agrees", object: "Objects" };
const KIND = { env: "Environment", placement: "Placement", object: "Object", camera: "Camera", look: "Look", art: "Art fix" };

/// One diff line (`items CT-1: x 1 → 3, y 1 → 2.5`): the target in bold, then
/// each `field old → new` with the old value struck through.
export function diffLine(line) {
  const at = line.indexOf(": ");
  if (at < 0) return h("div", { class: "thdl" }, h("span", { text: line }));
  const target = line.slice(0, at);
  const rest = line.slice(at + 2);
  const parts = rest.split(/, (?=[A-Za-z_][A-Za-z0-9_]* )/).map((p) => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*) (.*) → (.*)$/.exec(p);
    if (!m) return h("span", { class: "thnew", text: p });
    return h(
      "span",
      { class: "thf" },
      h("span", { class: "thk", text: m[1] }),
      " ",
      m[2] === "—" ? null : h("del", { class: "thold", text: m[2] }),
      m[2] === "—" ? null : " → ",
      h("ins", { class: "thnew", text: m[3] }),
    );
  });
  return h("div", { class: "thdl" }, h("b", { class: "tht", text: target }), " ", parts);
}

/// `threads` is `GET run`'s; `info(role)` gives a role's name, initials and
/// colour; `labelOf(index)` names a pane; `onDecide(threadId, proposalId)`
/// posts the owner's decision ("none" = no change).
export function threadsView(threads, { info, labelOf, onDecide, onPosts }) {
  const list = Array.isArray(threads) ? threads : [];
  if (!list.length) {
    return h(
      "div",
      { class: "vempty", testid: "sb-threads-empty" },
      h("b", { text: "No issue threads" }),
      h("p", { text: "When sessions disagree about the environment, a placement, an object, a camera, a look or a fix, they debate it here until it is decided." }),
    );
  }
  const order = (t) => (t.status === "owner" ? 0 : t.status === "open" ? 1 : 2);
  const sorted = list.slice().sort((a, b) => order(a) - order(b) || String(b.created_at).localeCompare(String(a.created_at)));
  return h("div", { class: "threads", "data-keep": "threads", testid: "sb-threads" }, sorted.map((t) => threadCard(t, { info, labelOf, onDecide, onPosts })));
}

function threadCard(t, { info, labelOf, onDecide, onPosts }) {
  const [label, tone] = STATUS[t.status] || [t.status, ""];
  const decided = t.decided_proposal_id;
  const head = h(
    "div",
    { class: "thhead" },
    h("b", { class: "thid", text: t.id }),
    h("span", { class: "pill", text: t.topic }),
    h("span", { class: "pill" + (tone ? " " + tone : ""), testid: "sb-thread-status", text: label }),
    t.status === "open" ? h("span", { class: "thround", text: `Round ${t.round}` + (t.ruling_requested ? " · findings reviewer rules" : "") }) : null,
  );
  const linked = [
    ...(t.ledger_ids || []).map((id) => h("span", { class: "thlink", text: id })),
    t.pane !== null && t.pane !== undefined ? h("span", { class: "thlink", text: "Pane " + labelOf(t.pane) }) : null,
  ];
  const people = h(
    "div",
    { class: "thpeople" },
    t.participants.map((p) =>
      h(
        "span",
        { class: "thwho" + (p.active ? "" : " out"), title: p.active ? "" : p.dropped || "dropped" },
        avatar(info(p.role), "sm"),
        h("span", { text: info(p.role).name + (p.active ? "" : " (dropped)") }),
      ),
    ),
  );
  const proposals = t.proposals.map((p) =>
    h(
      "div",
      { class: "thprop" + (p.id === decided ? " win" : ""), testid: "sb-thread-proposal", "data-proposal": p.id },
      h(
        "div",
        { class: "thph" },
        h("b", { text: p.id }),
        h("span", { class: "pill", text: KIND[p.kind] || p.kind }),
        h("small", { text: "by " + info(p.by_role).name }),
        p.id === decided ? h("span", { class: "pill ok", text: t.decided_by === "owner" ? "Your choice" : t.decided_by === "findings_reviewer" ? "Ruled" : "Agreed" }) : null,
      ),
      h("div", { class: "thdiff" }, p.lines.map(diffLine)),
    ),
  );
  const posts = t.posts.map((p) =>
    h(
      "div",
      { class: "thpost", testid: "sb-thread-post" },
      avatar(info(p.role), "sm"),
      h(
        "div",
        { class: "thpb" },
        h(
          "div",
          { class: "thpm" },
          h("b", { text: info(p.role).name }),
          h("span", { class: "thst " + p.stance, text: STANCE[p.stance] || p.stance }),
          p.proposal_id ? h("span", { class: "thpid", text: p.proposal_id }) : null,
          h("small", { text: "round " + p.round }),
        ),
        h("p", { class: "thtext", text: p.text }),
        p.evidence ? h("p", { class: "thev", text: "Evidence: " + p.evidence }) : null,
      ),
    ),
  );
  if (t.posts_cut && onPosts) posts.push(h("button", { class: "btn ghost more", type: "button", testid: "sb-thread-posts", onclick: () => onPosts(t.id) }, `Load ${t.posts_cut} posts`));
  const outcome = [];
  if (t.ruling && t.ruling.reason) outcome.push(h("p", { class: "thnote", text: "Findings reviewer: " + t.ruling.reason }));
  if (t.owner_reason && t.status === "owner") outcome.push(h("p", { class: "thnote warn", text: t.owner_reason }));
  if (t.apply && t.apply.note) outcome.push(h("p", { class: "thnote", text: "Applied: " + t.apply.note }));
  for (const n of (t.notes || []).filter((x) => /dropped/.test(x))) outcome.push(h("p", { class: "thnote", text: n }));
  let decide = null;
  if (t.status === "owner") {
    const msg = h("span", { class: "thmsg", role: "status" });
    const buttons = [];
    const pick = async (pid, btn) => {
      for (const b of buttons) b.disabled = true;
      msg.textContent = "Saving…";
      try {
        await onDecide(t.id, pid);
        msg.textContent = pid === "none" ? "No change." : `Chose ${pid}; the plugin applies it.`;
      } catch (e) {
        msg.textContent = String((e && e.message) || e);
        for (const b of buttons) b.disabled = false;
      }
      btn.blur();
    };
    for (const p of t.proposals) {
      const b = h("button", { class: "btn pri", type: "button", testid: "sb-thread-choose", "data-proposal": p.id, onclick: () => pick(p.id, b) }, "Choose " + p.id);
      buttons.push(b);
    }
    const none = h("button", { class: "btn ghost", type: "button", testid: "sb-thread-none", onclick: () => pick("none", none) }, "No change");
    buttons.push(none);
    decide = h("div", { class: "thdecide", testid: "sb-thread-decide" }, h("b", { text: "Your decision" }), buttons, msg);
  }
  return h(
    "article",
    { class: "thcard" + (t.status === "owner" ? " owner" : ""), testid: "sb-thread", "data-thread": t.id, "data-status": t.status },
    head,
    h("p", { class: "thq", text: t.question }),
    linked.some(Boolean) ? h("div", { class: "thlinks" }, linked) : null,
    people,
    proposals.length ? h("div", { class: "thprops" }, proposals) : null,
    posts.length ? h("div", { class: "thposts" }, posts) : h("p", { class: "thnote", text: "No posts yet." }),
    outcome,
    decide,
  );
}

export const THREADS_CSS = `
.threads{display:flex;flex-direction:column;gap:12px;padding:12px;overflow:auto;height:100%;width:100%;min-width:0;max-width:100%;align-self:stretch;box-sizing:border-box}
.thcard{display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:10px;border:1px solid var(--bd2);background:var(--s1);min-width:0}
.thcard.owner{border-color:var(--amb)}
.thhead{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.thid{font-family:var(--mono);font-size:12px}
.thround{font-size:11px;color:var(--t2)}
.pill.warn{background:var(--amb2);color:var(--amb);border-color:transparent}
.thq{margin:0;font-size:13px;line-height:1.4;font-weight:600;overflow-wrap:anywhere}
.thlinks{display:flex;gap:6px;flex-wrap:wrap}
.thlink{font-family:var(--mono);font-size:11px;padding:2px 6px;border-radius:6px;background:var(--s2);color:var(--t2)}
.thpeople{display:flex;gap:10px;flex-wrap:wrap;font-size:12px}
.thwho{display:inline-flex;gap:5px;align-items:center}
.thwho.out{opacity:.55;text-decoration:line-through}
.thprops{display:flex;flex-direction:column;gap:6px}
.thprop{border:1px solid var(--bd);border-radius:8px;padding:8px;background:var(--s2);min-width:0}
.thprop.win{border-color:var(--grn);background:var(--grn2)}
.thph{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:4px}
.thph small{color:var(--t3)}
.thdiff{display:flex;flex-direction:column;gap:2px;font-family:var(--mono);font-size:11.5px;line-height:1.5;overflow-wrap:anywhere}
.thdl{min-width:0}
.tht{font-weight:600}
.thf{margin-right:8px;white-space:nowrap}
.thk{color:var(--t2)}
.thold{color:var(--red);text-decoration:line-through}
.thcard .av.sm{width:22px;height:22px;font-size:9px;border-radius:6px}
.thnew{color:var(--grn);text-decoration:none;white-space:normal}
.thposts{display:flex;flex-direction:column;gap:8px}
.thpost{display:flex;gap:8px;align-items:flex-start;min-width:0}
.thpb{flex:1 1 auto;min-width:0}
.thpm{display:flex;gap:6px;align-items:baseline;flex-wrap:wrap;font-size:12px}
.thpm small{color:var(--t3)}
.thst{font-size:11px;font-weight:600;padding:1px 6px;border-radius:6px}
.thst.propose{background:var(--ac2);color:var(--ac)}
.thst.agree{background:var(--grn2);color:var(--grn)}
.thst.object{background:var(--red2);color:var(--red)}
.thpid{font-family:var(--mono);font-size:11px;color:var(--t2)}
.thtext{margin:2px 0 0;font-size:12.5px;line-height:1.4;overflow-wrap:anywhere}
.thev{margin:2px 0 0;font-size:11.5px;color:var(--t2);overflow-wrap:anywhere}
.thnote{margin:0;font-size:12px;color:var(--t2);overflow-wrap:anywhere}
.thnote.warn{color:var(--amb)}
.thdecide{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding-top:6px;border-top:1px solid var(--bd)}
.thmsg{font-size:12px;color:var(--t2);flex:1 1 160px;min-width:0}
@media (max-width:480px){.thcard{padding:10px}.thf{white-space:normal}.thdecide .btn{flex:1 1 auto}}
`;
