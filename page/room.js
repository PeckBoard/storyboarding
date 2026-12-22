// The Room tab (docs/WRITER.md, Run Chat Room): the run's chat room. Left,
// the channels — `general` and one per finding — with the owner's unread
// badges; right, the selected channel: for a finding its header (id, role,
// pane, severity, status, originator, pending resolution, settled rationale),
// the history, and the OWNER's actions (the page user is the owner): decide
// as the pending resolution proposes, decide a status directly, post a note. There
// are no session controls here: a session agrees or disagrees through its own
// sbr_room_post. All agent text goes in with textContent.

import { avatar, h } from "./dom.js";

const KIND = {
  note: "Note",
  proposal: "Proposes",
  counter: "Counter",
  evidence: "Evidence",
  agree: "Agrees",
  disagree: "Disagrees",
  decision: "Owner decision",
  system: "Plugin",
};
const STATUS = {
  open: ["Open", "live"],
  fixed: ["Fixed", "ok"],
  "resolved-by-evidence": ["Resolved by evidence", "ok"],
  "needs-decision": ["Needs your decision", "warn"],
  waived: ["Waived", ""],
};
/// What the owner may set directly (the waiver stays on the finding's own
/// Waive control: MINOR only).
const DECIDE = [
  ["fixed", "Fixed"],
  ["resolved-by-evidence", "Resolved by evidence"],
  ["open", "Open"],
  ["needs-decision", "Needs decision"],
];
const OWNER = { name: "You (owner)", initials: "YO", colour: "#8b9cff" };
const PLUGIN = { name: "Storyboards", initials: "SB", colour: "#9aa3b2" };

function who(info, role) {
  if (role === "owner") return OWNER;
  if (role === "plugin" || role === "change_review" || role === "thread") return PLUGIN;
  return info(role);
}

function fp(f) {
  if (!f) return "";
  return `storyboard r${f.sb_rev} · environment r${f.env_rev} · looks r${f.looks_rev}` + (f.pane_sha ? ` · image ${String(f.pane_sha).slice(0, 10)}` : "");
}

function when(at) {
  const d = new Date(at);
  return isNaN(d.getTime()) ? "" : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/// `room` is `GET run`'s; `posts` the selected channel's (null while loading);
/// `sel` the selected channel id; callbacks post to the owner's routes.
/// `current` is the selected channel with its whole header (null while that
/// loads); without it the list's own row is used. `more` channels are not
/// loaded yet: `onMore` asks for the next page.
export function roomView(room, { info, labelOf, sel, posts, current, more, onMore, onSelect, onPost, onDecide, drafts }) {
  const chans = (room && room.channels) || [];
  const list = h(
    "nav",
    { class: "rmlist", "aria-label": "Channels", testid: "sb-room-channels" },
    chans.map((c) => {
      const hd = c.header;
      const pend = hd && hd.pending_resolution;
      const b = h(
        "button",
        {
          type: "button",
          class: "rmch" + (c.id === sel ? " on" : "") + (pend ? " pend" : ""),
          testid: "sb-room-channel",
          "data-channel": c.id,
          "aria-current": c.id === sel ? "true" : null,
          onclick: () => onSelect(c.id),
        },
        h("span", { class: "rmchn", text: c.id === "general" ? "# general" : c.id }),
        hd ? h("small", { class: "rmchs", text: `${info(hd.role).name} · ${labelOf(hd.pane)} · ${(STATUS[hd.status] || [hd.status])[0]}` }) : h("small", { class: "rmchs", text: "Run-wide" }),
        c.unread ? h("span", { class: "rmbadge", testid: "sb-room-unread", text: String(c.unread), "aria-label": `${c.unread} unread` }) : null,
        pend ? h("span", { class: "rmdot", title: pend.disputed ? (pend.escalated ? "Disputed — escalated to you" : "Disputed") : pend.escalated ? "Escalated to you" : "Pending agreement", "aria-hidden": "true" }) : null,
      );
      return b;
    }),
  );
  if (more) list.append(h("button", { class: "btn ghost more", type: "button", testid: "sb-room-more", onclick: () => onMore() }, `Load more (${more} left)`));
  const cur = current || chans.find((c) => c.id === sel) || null;
  const pane = h("section", { class: "rmpane", testid: "sb-room-pane", "data-channel": sel || "" });
  if (!cur) {
    pane.append(h("p", { class: "rmnote", text: "No channel." }));
  } else {
    if (cur.header) pane.append(header(cur.header, { info, labelOf, posts }));
    else if (cur.loading) pane.append(h("div", { class: "rmhead" }, h("b", { class: "rmid", text: cur.id })));
    else pane.append(h("div", { class: "rmhead" }, h("b", { class: "rmid", text: "# general" }), h("span", { class: "rmsub", text: "Run-wide notes, questions and summaries. The orchestrator mediates here; it never decides." })));
    pane.append(history(posts, { info }));
    pane.append(ownerActions(cur, { onPost, onDecide, drafts: drafts || {} }));
  }
  return h("div", { class: "room", "data-keep": "room", testid: "sb-room" }, list, pane);
}

function pendingPill(p) {
  if (p.disputed) {
    return p.escalated
      ? h("span", { class: "pill warn", testid: "sb-room-disputed", text: "Disputed — escalated to you" })
      : h("span", { class: "pill bad", testid: "sb-room-disputed", text: "Disputed — waiting for the proposer" });
  }
  return p.escalated ? h("span", { class: "pill warn", text: "Escalated to you" }) : h("span", { class: "pill live", text: "Waiting for the originator" });
}

/// A disputed proposal: the last post from each side, proposer and originator.
function disputeSides(p, o, posts, info) {
  const list = posts || [];
  const last = (pred) => list.filter(pred).pop() || null;
  const ps = p.proposer.session_id;
  const mine = last((x) => (ps ? x.author_session === ps : x.kind === "proposal" && x.proposal_id === p.id));
  const theirs = last((x) => !!o.session_id && x.author_session === o.session_id);
  const side = (label, post, fallback) =>
    h(
      "div",
      { class: "rmside", testid: "sb-room-side" },
      h("small", { text: label }),
      h("p", { class: "rmtext", text: post ? post.text : fallback }),
    );
  return h(
    "div",
    { class: "rmsides", testid: "sb-room-dispute" },
    side(`Proposer · ${p.proposer.via}`, mine, p.rationale),
    side(o.role ? `Originator · ${info(o.role).name}` : "Originator", theirs, p.counter || ""),
  );
}

function header(hd, { info, labelOf, posts }) {
  const [st, tone] = STATUS[hd.status] || [hd.status, ""];
  const o = hd.originator || {};
  const p = hd.pending_resolution;
  const s = hd.settled;
  return h(
    "div",
    { class: "rmhead", testid: "sb-room-header" },
    h(
      "div",
      { class: "rmrow" },
      h("b", { class: "rmid", text: hd.ledger_id }),
      h("span", { class: "pill", text: info(hd.role).name }),
      h("span", { class: "pill", text: "Pane " + labelOf(hd.pane) }),
      h("span", { class: "pill sev " + String(hd.severity).toLowerCase(), text: hd.severity }),
      h("span", { class: "pill" + (tone ? " " + tone : ""), testid: "sb-room-status", text: st }),
    ),
    h("p", { class: "rmmsg", text: hd.message }),
    h(
      "p",
      { class: "rmorig", testid: "sb-room-originator" },
      h("span", { text: "Originator: " }),
      h("b", { text: info(o.role || hd.role).name }),
      h("span", { class: "rmsid", text: o.session_id ? ` · session ${o.session_id}` : " · session unknown" }),
      h("span", { class: "rmsid", text: o.review_id ? ` · review ${o.review_id}` : "" }),
    ),
    p
      ? h(
          "div",
          { class: "rmpend" + (p.escalated ? " esc" : p.disputed ? " disp" : ""), testid: "sb-room-pending", "data-proposal": p.id },
          h(
            "div",
            { class: "rmrow" },
            h("b", { text: `Pending ${p.id}` }),
            h("span", { class: "pill", text: "→ " + ((STATUS[p.status] || [p.status])[0]) }),
            h("small", { text: "by " + p.proposer.via }),
            pendingPill(p),
          ),
          h("p", { class: "rmtext", text: p.rationale }),
          h("p", { class: "rmfp", text: "Evidence: " + fp(p.evidence) }),
          p.disputed ? disputeSides(p, o, posts, info) : null,
          p.escalated ? h("p", { class: "rmnote warn", text: p.escalated }) : null,
          h("p", { class: "rmnote", text: "Only the originator's explicit agreement, or your decision, applies it. Silence never does." }),
        )
      : null,
    s
      ? h(
          "div",
          { class: "rmsettled", testid: "sb-room-settled" },
          h("b", { text: s.kind === "owner" ? "You decided: " : "Originator agreed: " }),
          h("span", { text: `${(STATUS[s.status] || [s.status])[0]} — ${s.rationale}` }),
          h("p", { class: "rmfp", text: "On: " + fp(s.evidence) }),
        )
      : null,
  );
}

function history(posts, { info }) {
  if (posts === null) return h("p", { class: "rmnote", testid: "sb-room-loading", text: "Loading…" });
  if (!posts.length) return h("p", { class: "rmnote", testid: "sb-room-empty", text: "No posts yet." });
  return h(
    "div",
    { class: "rmposts", testid: "sb-room-history" },
    posts.map((p) => {
      const w = who(info, p.author_role);
      return h(
        "div",
        { class: "rmpost k-" + p.kind, testid: "sb-room-post", "data-kind": p.kind, "data-n": String(p.n) },
        avatar(w, "sm"),
        h(
          "div",
          { class: "rmpb" },
          h(
            "div",
            { class: "rmpm" },
            h("b", { text: w.name }),
            h("span", { class: "rmk " + p.kind, text: KIND[p.kind] || p.kind }),
            p.proposal_id ? h("span", { class: "rmpid", text: p.proposal_id }) : null,
            h("small", { text: `#${p.n} · ${when(p.at)}` }),
          ),
          h("p", { class: "rmtext", text: p.text }),
          p.evidence ? h("p", { class: "rmev", text: "Evidence: " + p.evidence }) : null,
          p.mentions && p.mentions.length ? h("p", { class: "rmfp", text: "Mentions: " + p.mentions.join(", ") }) : null,
          h("p", { class: "rmfp", text: fp(p.fingerprint) }),
        ),
      );
    }),
  );
}

/// The owner's controls: a note on any channel; on a finding, agree with the
/// pending resolution or decide a status directly (with a rationale).
/// Typed text survives the poll's repaint through `drafts` (per channel).
function ownerActions(cur, { onPost, onDecide, drafts }) {
  const d = drafts[cur.id] || (drafts[cur.id] = {});
  const msg = h("span", { class: "rmmsgline", role: "status", testid: "sb-room-msg" });
  const busy = (els, on) => els.forEach((e) => (e.disabled = on));
  const note = h("textarea", { class: "rmta", rows: "2", placeholder: cur.header ? "A note or a question on this finding…" : "A note for every session…", "aria-label": "Note", testid: "sb-room-note", oninput: (e) => (d.note = e.target.value) });
  note.value = d.note || "";
  const postBtn = h("button", { class: "btn", type: "button", testid: "sb-room-post-note" }, "Post note");
  postBtn.addEventListener("click", async () => {
    const text = note.value.trim();
    if (!text) {
      msg.textContent = "Write the note first.";
      return;
    }
    busy([postBtn], true);
    msg.textContent = "Posting…";
    try {
      await onPost(cur.id, text);
      note.value = "";
      d.note = "";
      msg.textContent = "Posted.";
    } catch (e) {
      msg.textContent = String((e && e.message) || e);
    }
    busy([postBtn], false);
  });
  const parts = [h("div", { class: "rmform" }, note, h("div", { class: "rmbtns" }, postBtn))];
  const hd = cur.header;
  if (hd && hd.status !== "waived") {
    const p = hd.pending_resolution;
    const why = h("textarea", { class: "rmta", rows: "2", placeholder: "Your rationale (recorded on the channel)", "aria-label": "Rationale", testid: "sb-room-rationale", oninput: (e) => (d.why = e.target.value) });
    why.value = d.why || "";
    const pick = h("select", { class: "rmsel", "aria-label": "Status", testid: "sb-room-status-select", onchange: (e) => (d.status = e.target.value) }, DECIDE.map(([v, l]) => h("option", { value: v, text: l })));
    pick.value = d.status || (p ? p.status : hd.status === "open" ? "fixed" : "open");
    const agreeBtn = p ? h("button", { class: "btn ok", type: "button", testid: "sb-room-agree", "data-proposal": p.id }, `Decide as ${p.id} proposes`) : null;
    const decideBtn = h("button", { class: "btn pri", type: "button", testid: "sb-room-decide" }, "Decide");
    const all = [decideBtn, ...(agreeBtn ? [agreeBtn] : [])];
    const decide = async (status, rationale) => {
      busy(all, true);
      msg.textContent = "Saving…";
      try {
        await onDecide(hd.ledger_id, status, rationale);
        why.value = "";
        d.why = "";
        d.status = "";
        msg.textContent = `${hd.ledger_id} is ${status}; recorded on the channel.`;
      } catch (e) {
        msg.textContent = String((e && e.message) || e);
      }
      busy(all, false);
    };
    decideBtn.addEventListener("click", () => {
      const r = why.value.trim();
      if (!r) {
        msg.textContent = "Give your rationale: it is stored with the decision.";
        why.focus();
        return;
      }
      decide(pick.value, r);
    });
    if (agreeBtn) agreeBtn.addEventListener("click", () => decide(p.status, why.value.trim() || `The owner agrees with ${p.id}: ${p.rationale}`));
    parts.push(
      h(
        "div",
        { class: "rmform rmdecide", testid: "sb-room-owner" },
        h("b", { text: "Your decision" }),
        h("p", { class: "rmnote", text: "You may settle this finding with or without its originator's agreement." }),
        why,
        h("div", { class: "rmbtns" }, agreeBtn, h("label", { class: "rmlab" }, h("span", { text: "Set" }), pick), decideBtn),
      ),
    );
  }
  parts.push(msg);
  return h("div", { class: "rmacts" }, parts);
}

export const ROOM_CSS = `
.rmbadge.tab{position:static;margin-left:5px;min-width:16px;height:16px;font-size:10px;vertical-align:1px}
.btn.more{align-self:center;margin:8px auto;flex:0 0 auto}
.room{display:grid;grid-template-columns:minmax(150px,210px) minmax(0,1fr);gap:0;height:100%;width:100%;min-width:0;min-height:0;align-self:stretch;box-sizing:border-box}
.rmlist{display:flex;flex-direction:column;gap:2px;padding:8px;overflow:auto;border-right:1px solid var(--bd);min-height:0}
.rmch{position:relative;display:flex;flex-direction:column;align-items:flex-start;gap:1px;text-align:left;padding:7px 28px 7px 9px;border-radius:8px;border:1px solid transparent;background:none;color:var(--t1);cursor:pointer;font:inherit;min-width:0}
.rmch:hover{background:var(--s2)}
.rmch.on{background:var(--s2);border-color:var(--bd2)}
.rmch:focus-visible{outline:2px solid var(--ac);outline-offset:1px}
.rmchn{font-family:var(--mono);font-size:12px;font-weight:600}
.rmchs{font-size:11px;color:var(--t2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
.rmbadge{position:absolute;right:7px;top:7px;min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:var(--ac);color:#fff;font-size:11px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box}
.rmdot{position:absolute;right:11px;bottom:9px;width:7px;height:7px;border-radius:50%;background:var(--amb)}
.rmpane{display:flex;flex-direction:column;gap:10px;padding:12px;overflow:auto;min-width:0;min-height:0}
.rmhead{display:flex;flex-direction:column;gap:6px;padding:10px;border:1px solid var(--bd2);border-radius:10px;background:var(--s1)}
.rmrow{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.rmid{font-family:var(--mono);font-size:13px}
.rmsub{font-size:12px;color:var(--t2)}
.rmmsg{margin:0;font-size:13px;line-height:1.4;font-weight:600;overflow-wrap:anywhere}
.rmorig{margin:0;font-size:12px;color:var(--t2);overflow-wrap:anywhere}
.rmorig b{color:var(--t1)}
.rmsid{font-family:var(--mono);font-size:11px}
.rmpend{display:flex;flex-direction:column;gap:4px;padding:8px;border-radius:8px;border:1px solid var(--amb);background:var(--amb2)}
.rmpend.disp{border-color:var(--red);background:var(--red2)}
.rmpend small{color:var(--t2)}
.rmsettled{padding:8px;border-radius:8px;border:1px solid var(--grn);background:var(--grn2);font-size:12px;overflow-wrap:anywhere}
.rmsettled .rmfp{margin:2px 0 0}
.pill.bad{background:var(--red2);color:var(--red);border-color:transparent}
.rmsides{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:6px}
.rmside{padding:6px 8px;border-radius:6px;background:var(--s1);border:1px solid var(--bd);min-width:0}
.rmside small{color:var(--t2)}
.pill.live{background:var(--ac2);color:var(--ac);border-color:transparent}
.rmposts{display:flex;flex-direction:column;gap:8px}
.rmpost{display:flex;gap:8px;align-items:flex-start;min-width:0}
.rmpost.k-system{opacity:.85}
.rmpost .av.sm{width:22px;height:22px;font-size:9px;border-radius:6px;flex:0 0 auto}
.rmpb{flex:1 1 auto;min-width:0}
.rmpm{display:flex;gap:6px;align-items:baseline;flex-wrap:wrap;font-size:12px}
.rmpm small{color:var(--t3)}
.rmk{font-size:11px;font-weight:600;padding:1px 6px;border-radius:6px;background:var(--s2);color:var(--t2)}
.rmk.proposal{background:var(--ac2);color:var(--ac)}
.rmk.agree{background:var(--grn2);color:var(--grn)}
.rmk.disagree,.rmk.counter{background:var(--red2);color:var(--red)}
.rmk.decision{background:var(--amb2);color:var(--amb)}
.rmpid{font-family:var(--mono);font-size:11px;color:var(--t2)}
.rmtext{margin:2px 0 0;font-size:12.5px;line-height:1.4;overflow-wrap:anywhere}
.rmev{margin:2px 0 0;font-size:11.5px;color:var(--t2);overflow-wrap:anywhere}
.rmfp{margin:2px 0 0;font-size:11px;color:var(--t3);font-family:var(--mono);overflow-wrap:anywhere}
.rmnote{margin:0;font-size:12px;color:var(--t2);overflow-wrap:anywhere}
.rmnote.warn{color:var(--amb)}
.rmacts{display:flex;flex-direction:column;gap:10px;padding-top:8px;border-top:1px solid var(--bd)}
.rmform{display:flex;flex-direction:column;gap:6px}
.rmdecide{padding:10px;border-radius:10px;border:1px solid var(--bd2);background:var(--s1)}
.rmta{width:100%;box-sizing:border-box;resize:vertical;font:inherit;font-size:13px;padding:7px 9px;border-radius:8px;border:1px solid var(--bd2);background:var(--s0,var(--s1));color:var(--t1)}
.rmbtns{display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:flex-end}
.rmlab{display:inline-flex;gap:6px;align-items:center;font-size:12px;color:var(--t2)}
.rmsel{font:inherit;font-size:13px;padding:6px 8px;border-radius:8px;border:1px solid var(--bd2);background:var(--s1);color:var(--t1)}
.btn.ok{background:var(--grn2);color:var(--grn);border-color:var(--grn)}
.rmmsgline{font-size:12px;color:var(--t2);min-height:1em}
@media (max-width:640px){.room{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}.rmlist{flex-direction:row;overflow-x:auto;overflow-y:hidden;border-right:0;border-bottom:1px solid var(--bd);min-width:0}.rmch{flex:0 0 auto;max-width:170px}.rmpane{padding:10px 2px}.rmbtns{justify-content:stretch}.rmbtns .btn{flex:1 1 auto}}
`;
