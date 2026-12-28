// The Pane history tab (docs/WRITER.md, Pane History): every image a pane had
// and every one that was tried, the one before / what was expected / the one
// after side by side, why each was accepted or rejected, the findings on it with
// their example pictures, and a box to ask about it. The view keeps its own
// element across the run screen's redraws, so a question being typed survives.
// All agent text goes in with textContent.

import { h, setChildren } from "./dom.js";

const STATUS = {
  first: ["pend", "First drawing"],
  redrawn: ["pend", "Drawn again"],
  accepted: ["ok", "Accepted"],
  rejected: ["bad", "Rejected"],
  near: ["warn", "Nearly right"],
  proposed: ["warn", "Being judged"],
};
const FINDING = { open: ["warn", "Open"], "needs-decision": ["warn", "Being decided"], fixed: ["ok", "Fixed"], "resolved-by-evidence": ["ok", "Settled"], waived: ["pend", "Waived"] };
const WHO = { arbiter: "Arbiter", owner: "You" };
/// A pane on screen is read again this often while its run works.
const RELOAD_MS = 15000;

export function day(at) {
  const d = at ? new Date(at) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
}

export function statusOf(v) {
  return v.current ? ["ok", "Current"] : STATUS[v.status] || ["pend", v.status];
}

/// What happened, in words, for the list on the right.
export function whyOf(v, versions) {
  if (v.chosen) return `You chose this version${v.reason ? `. The arbiter had said: ${v.reason}` : "."}`;
  if (v.status === "first") return "Made from the shot row.";
  if (v.status === "redrawn") return "Drawn again outside the fix rounds; no reason was kept.";
  if (v.reason) return v.reason;
  if (v.status === "proposed") return "Handed in; no decision yet.";
  return v.edit_of ? `An edit of version ${v.edit_of}. No reason was kept.` : versions.length ? "No reason was kept." : "";
}

/// o: { images, load(pane), guide({ ticket } | { ledger } | { target: pane, v }), ask(pane | null, question), use(pane, version), openSession(id), onPane(index) }
export function createHistoryView(o) {
  // `data-keep`: the run screen takes this element out and puts it back at every
  // refresh, which scrolls it to the top; run.js keeps its place.
  const el = h("div", { class: "hv", testid: "sb-history", "data-keep": "hv" });
  let pane = null;
  let count = 0;
  let live = false;
  let data = null;
  let error = "";
  let sel = null; // the version compared
  let example = null; // the finding whose example is shown instead
  let tver = null; // the version of the target picture shown
  let at = 0;
  let loading = false;
  let shown = "";
  const guides = new Map(); // "t:<ticket>" | "l:<ledger>" → { url, note, … } | { error }

  // ── the ask box, one element for good ──────────────────────────────────────
  const input = h("input", { class: "inp", type: "text", maxlength: "1000", autocomplete: "off", testid: "sb-ask-text" });
  const msg = h("p", { class: "hvn", role: "status", testid: "sb-ask-msg" });
  const NOTE = "Opens a chat that looks up every version, finding and decision of this pane. It changes nothing without your yes.";
  const askBtn = h("button", { class: "btn pri", type: "submit", testid: "sb-ask" }, "Ask");
  const askAll = h("button", { class: "btn ghost", type: "button", testid: "sb-ask-all", onclick: () => ask(null, "") }, "Ask about the whole chapter");
  async function ask(p, q) {
    askBtn.disabled = askAll.disabled = true;
    msg.textContent = "Opening the chat…";
    try {
      const res = await o.ask(p, q);
      input.value = "";
      msg.textContent = NOTE;
      o.openSession(res.session_id);
    } catch (e) {
      msg.textContent = (e && e.message) || "The chat could not be opened.";
    } finally {
      askBtn.disabled = askAll.disabled = false;
    }
  }
  const form = h("form", { class: "hvask", onsubmit: (e) => {
    e.preventDefault();
    ask(pane, input.value.trim());
  } }, input, askBtn);

  // ── choosing a version ─────────────────────────────────────────────────────
  let using = false;
  let used = ""; // what the last choice did, or why it failed
  let usedBad = false;
  async function use(v) {
    using = true;
    used = "";
    draw();
    try {
      const r = await o.use(pane, v);
      usedBad = false;
      const list = (ids, one, many) => (ids.length ? ` ${ids.length} ${ids.length === 1 ? one : many}.` : "");
      used = `Version ${r.version} is the current drawing now.${list(r.fixed, "finding counts as fixed", "findings count as fixed")}${list(r.reopened, "finding is open again", "findings are open again")}`;
      sel = null;
    } catch (e) {
      usedBad = true;
      used = (e && e.message) || "The version could not be changed.";
    } finally {
      using = false;
    }
    await read();
    draw();
  }
  function choose(v) {
    if (v.current) return used ? h("p", { class: usedBad ? "hverr" : "hvok", role: "status", testid: "sb-use-msg", text: used }) : null;
    const ok = data.can_choose;
    const fixes = v.asks.some((a) => !a.fixed);
    return h("div", { class: "hvuse" },
      h("div", {},
        h("b", { text: "Prefer this one? " }),
        h("span", { text: ok ? `Version ${v.n} becomes the current drawing${fixes ? ", and what it was asked to fix counts as fixed, by your decision" : ""}. You can switch back at any time.` : "You can choose a version when the run has closed or is paused: right now its sessions are working with the drawings." }),
        usedBad && used ? h("p", { class: "hverr", role: "alert", testid: "sb-use-msg", text: used }) : null),
      h("button", { class: "btn pri", type: "button", testid: "sb-use", disabled: !ok || using, onclick: () => use(v) }, using ? "Changing…" : `Use version ${v.n}`));
  }

  // ── loading ────────────────────────────────────────────────────────────────
  async function read() {
    if (loading || pane === null) return;
    loading = true;
    const my = pane;
    try {
      const d = await o.load(my);
      if (my === pane) {
        data = d;
        error = "";
      }
    } catch (e) {
      if (my === pane) error = (e && e.message) || "The history could not be loaded.";
    } finally {
      loading = false;
      at = Date.now();
    }
    if (my !== pane) read();
    draw();
  }

  function guide(key, q) {
    const g = guides.get(key);
    if (g) return g;
    guides.set(key, { busy: true });
    o.guide(q)
      .then((r) => guides.set(key, { ...r, url: r.base64 ? `data:${r.mime};base64,${r.base64}` : null }))
      .catch((e) => guides.set(key, { error: (e && e.message) || "Not available" }))
      .finally(draw);
    return guides.get(key);
  }

  // ── pieces ─────────────────────────────────────────────────────────────────
  function pic(url, alt, tag, box, failed) {
    return h(
      "div",
      { class: "hvp" },
      url ? h("img", { src: url, alt }) : h("span", { class: "hvw", text: failed || "Loading…" }),
      url && box ? h("i", { class: "hvbox", style: { left: `${box[0] * 100}%`, top: `${box[1] * 100}%`, width: `${box[2] * 100}%`, height: `${box[3] * 100}%` } }) : null,
      tag ? h("span", { class: "hvt", text: tag }) : null,
    );
  }
  const stored = (sha, alt, tag, box) => {
    const im = o.images.get(sha);
    return pic(im && im.url, alt, tag, box, o.images.failed(sha) ? "Image failed to load" : "");
  };
  const figure = (title, text, p) => h("figure", {}, p, h("figcaption", {}, h("b", { text: title }), text ? ` · ${text}` : ""));

  function compare(v, vs) {
    const before = v.before ? vs.find((x) => x.sha === v.before && x.n < v.n) : null;
    const g = v.expected ? guide(`t:${v.ticket_id}`, { ticket: v.ticket_id }) : null;
    return [
      v.before ? figure("Before", before ? `version ${before.n}` : "", stored(v.before, `Before version ${v.n}`, before ? `Version ${before.n}` : null)) : null,
      g ? figure("Expected", v.redrawn_guide ? "drawn again today; the artist may have had an earlier one" : "what it was compared with", pic(g.url, `What version ${v.n} was compared with`, null, null, g.error)) : null,
      figure(v.current ? "Now" : v.before ? "After" : STATUS[v.status][1], `version ${v.n}`, stored(v.sha, `Version ${v.n} of ${data.label}`, `Version ${v.n}`)),
    ].filter(Boolean);
  }

  function exampleFig(f) {
    const g = guide(`l:${f.ledger_id}`, { ledger: f.ledger_id });
    if (g.words) return [h("figure", {}, h("p", { class: "hvwords", text: `“${g.words}”` }), h("figcaption", {}, h("b", { text: "Example" }), ` · ${g.note}`))];
    const p = g.sha ? stored(g.sha, `Example for ${f.message}`, g.of || null, g.box) : pic(g.url, `Example for ${f.message}`, null, null, g.error || (g.file ? `Too large to show: ${g.file}` : ""));
    const cur = data.versions.find((v) => v.current);
    return [cur ? figure("Now", `version ${cur.n}`, stored(cur.sha, `Version ${cur.n}`, `Version ${cur.n}`)) : null, figure("Example", g.note || "", p)].filter(Boolean);
  }

  // ── the target picture the reviewers agree on ──────────────────────────────
  function targetCard() {
    const t = data.target;
    if (!t || !t.versions.length) return null;
    const last = t.versions[t.versions.length - 1];
    const v = t.versions.find((x) => x.v === tver) || (t.settled && t.versions.find((x) => x.v === t.settled.v)) || last;
    const g = guide(`g:${pane}:${t.review_id}:${v.v}`, { target: pane, v: v.v });
    const state = t.settled
      ? t.settled.by === "all"
        ? ["ok", `Agreed · version ${t.settled.v}`]
        : t.settled.by === "arbiter"
          ? ["warn", `Settled by the arbiter · version ${t.settled.v}`]
          : ["pend", `Nobody answered · version ${t.settled.v}`]
      : t.pass
        ? ["warn", t.pass < 3 ? `Being agreed on · pass ${t.pass} of 2` : "Split · with the arbiter"]
        : ["pend", "Not settled"];
    const who = (a) => (a.agreed === last.v ? ["ok", "Agrees"] : a.agreed ? ["warn", `Agreed to version ${a.agreed}`] : t.waiting.includes(a.role) ? ["pend", "Asked"] : ["pend", "No answer"]);
    return h("section", { class: "hvc", testid: "sb-target" },
      h("h4", {}, "Target picture ", h("span", { class: `k ${state[0]}`, text: state[1] })),
      h("p", { class: "hvn", text: t.current ? "What the reviewers agree the next image of this pane must show. Drawn from the set plan, to scale; no image is generated for it." : "Agreed for an earlier drawing of this pane." }),
      h("div", { class: "hvtg" },
        figure(`Version ${v.v}`, v.by, pic(g.url, `Target picture, version ${v.v}`, null, null, g.error)),
        h("div", {},
          v.points.length ? h("ol", { class: "hvpts" }, v.points.map((p) => h("li", { text: p }))) : h("p", { class: "hvn", text: "No points yet: the picture alone." }),
          t.asked.length ? h("ul", { class: "hvwho" }, t.asked.map((a) => h("li", {}, h("span", { class: `k ${who(a)[0]}`, text: who(a)[1] }), " ", a.role))) : null,
          t.settled ? h("p", { class: "hvn", text: t.settled.why }) : t.waiting.length ? h("p", { class: "hvn", text: `Waiting for: ${t.waiting.join(", ")}.` }) : null)),
      h("ol", { class: "hvtv" }, t.versions.map((x) => h("li", { class: x === v ? "sel" : "" },
        h("button", { type: "button", testid: "sb-target-version", "aria-pressed": x === v ? "true" : "false", onclick: () => {
          tver = x.v;
          draw();
        } }, `Version ${x.v} · ${x.by}`),
        h("p", { text: x.why }),
        h("p", { class: "dim", text: [day(x.at), x.figures ? `${x.figures} figure${x.figures === 1 ? "" : "s"} posed` : ""].filter(Boolean).join(" · ") })))));
  }

  function draw() {
    const nav = (d, label, text) => h("button", { class: "btn ghost", type: "button", "aria-label": label, testid: d < 0 ? "sb-history-prev" : "sb-history-next", disabled: pane === null || pane + d < 0 || pane + d >= count, onclick: () => o.onPane(pane + d) }, text);
    const head = h("div", { class: "hvtop" }, h("h3", {}, data ? data.label : "", " ", h("span", { class: "dim", text: pane === null ? "" : `Pane ${pane + 1} of ${count}` })), nav(-1, "Previous pane", "‹"), nav(1, "Next pane", "›"), h("span", { class: "sp" }), askAll);
    if (!data) {
      setChildren(el, head, h("p", { class: error ? "hverr" : "hvn", role: error ? "alert" : null, text: error || "Loading…" }));
      return;
    }
    const vs = data.versions;
    const v = vs.find((x) => x.n === sel) || vs.find((x) => x.current) || vs[vs.length - 1];
    const ex = example && data.findings.find((f) => f.ledger_id === example);
    const pick = (n) => () => {
      sel = n;
      example = null;
      used = "";
      draw();
    };
    const strip = h("div", { class: "hvstrip", "data-keep": "hv-strip" }, vs.map((x) => {
      const [tone, text] = statusOf(x);
      return h("button", { class: `hvv${v === x && !ex ? " sel" : ""}${x.current ? " now" : ""}`, type: "button", "aria-pressed": v === x && !ex ? "true" : "false", testid: "sb-version", onclick: pick(x.n) },
        stored(x.sha, "", null), h("span", { class: `k ${tone}`, text: `${x.n} · ${text}` }), h("small", { text: day(x.at) }));
    }));
    const findings = data.findings.map((f) => {
      const [tone, text] = FINDING[f.status] || ["pend", f.status];
      const fixedIn = f.status === "fixed" ? vs.find((x) => x.status === "accepted" && f.asked_in.includes(x.n)) : null;
      return h("li", { testid: "sb-history-finding" },
        h("span", { class: `k ${tone}`, text: fixedIn ? `Fixed in ${fixedIn.n}` : text }),
        h("div", {}, h("p", { text: f.message }), h("p", { class: "dim" }, `${f.role} · ${f.severity} · ${f.ledger_id}${f.asked_in.length ? ` · asked in version ${f.asked_in.join(", ")}` : ""}`)),
        f.example ? h("button", { class: `btn ghost sm${ex === f ? " on" : ""}`, type: "button", testid: "sb-example", onclick: () => {
          example = ex === f ? null : f.ledger_id;
          draw();
          // The picture is at the top.
          if (example) el.scrollTop = 0;
        } }, ex === f ? "Hide example" : "Show example") : null);
    });
    const why = vs.map((x) => {
      const [tone, text] = statusOf(x);
      const fixed = x.status === "accepted" ? x.asks.filter((a) => a.fixed).length : 0;
      return h("li", { class: `${tone}${v === x && !ex ? " sel" : ""}` },
        h("button", { type: "button", onclick: pick(x.n) }, `Version ${x.n} · ${text.toLowerCase()}`),
        h("p", { text: whyOf(x, vs) }),
        x.by || x.asks.length ? h("p", { class: "dim", text: [x.chosen ? `You, ${day(x.chosen)}` : WHO[x.by] || x.by, x.asks.length ? `asked to fix ${x.asks.length} finding${x.asks.length === 1 ? "" : "s"}${fixed ? `, ${fixed} fixed` : ""}` : "", x.review].filter(Boolean).join(" · ") }) : null);
    });
    input.placeholder = `Ask about ${data.label}…`;
    input.setAttribute("aria-label", `Ask about ${data.label}`);
    if (!msg.textContent) msg.textContent = NOTE;
    const left = strip.isConnected ? 0 : (el.querySelector(".hvstrip") || {}).scrollLeft;
    const typing = document.activeElement === input;
    setChildren(
      el,
      head,
      error ? h("p", { class: "hverr", role: "alert", text: error }) : null,
      h("div", { class: "hvmain" },
        h("div", { class: "hvcol" },
          h("section", { class: "hvc" },
            h("h4", {}, ex ? `Example for ${ex.ledger_id}` : v.before ? `Version ${v.n} compared with the one before` : `Version ${v.n}`),
            h("div", { class: "hvcmp" }, ex ? exampleFig(ex) : compare(v, vs)),
            ex ? null : choose(v),
            strip,
            data.tries.waiting ? h("p", { class: "hvn", text: "A new image of this pane is on the fix desk's list." }) : null),
          targetCard(),
          h("section", { class: "hvc" }, h("h4", { text: "Findings on this pane" }), findings.length ? h("ul", { class: "hvf" }, findings) : h("p", { class: "hvn", text: "None." }), data.findings_cut ? h("p", { class: "hvn", text: `${data.findings_cut} older ones are not listed.` }) : null)),
        h("section", { class: "hvc hvwhy" }, h("h4", { text: "Why it looks like this" }), data.row ? h("p", { class: "hvn", text: `The shot: “${data.row.action}”` }) : null, h("ol", {}, why), form, msg)),
    );
    if (left) el.querySelector(".hvstrip").scrollLeft = left;
    if (typing) input.focus();
  }

  return {
    el,
    /// The run screen redrew: the pane it is on now.
    show(p, n, isLive) {
      live = isLive;
      const moved = p !== pane;
      count = n;
      if (moved) {
        pane = p;
        data = null;
        error = "";
        sel = null;
        example = null;
        tver = null;
        used = "";
        shown = "";
        msg.textContent = NOTE;
        read();
      } else if (live && Date.now() - at > RELOAD_MS) read();
      const key = `${pane}/${count}`;
      if (key !== shown) {
        shown = key;
        draw();
      }
    },
    /// An image arrived.
    imagesChanged: draw,
  };
}

export const HISTORY_CSS = `
.hv { width: 100%; height: 100%; overflow: auto; align-self: stretch; padding: 4px 4px 16px; color: var(--tx); font-size: 12.5px; line-height: 1.45; }
.hvtop { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; flex-wrap: wrap; }
.hvtop h3 { font-size: 15px; font-weight: 600; margin-right: 6px; }
.hvtop h3 .dim { font-weight: 400; font-size: 12px; }
.hvtop .sp { flex: 1; }
.hvmain { display: grid; grid-template-columns: minmax(0, 1fr) minmax(260px, 360px); gap: 14px; align-items: start; }
.hvcol { display: grid; gap: 14px; min-width: 0; }
.hvc { background: var(--s1); border: 1px solid var(--bd); border-radius: var(--r); padding: 14px; min-width: 0; }
.hvc h4 { font-size: 13px; font-weight: 600; margin: 0 0 10px; }
.hvcmp { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
.hvcmp figure { margin: 0; min-width: 0; }
.hvcmp figcaption { color: var(--t2); font-size: 12px; margin-top: 6px; }
.hvcmp figcaption b { color: var(--tx); }
.hvp { position: relative; aspect-ratio: 16 / 9; border-radius: 10px; overflow: hidden; border: 1px solid var(--bd2); background: var(--s2); display: grid; place-items: center; }
.hvp img { width: 100%; height: 100%; object-fit: contain; display: block; grid-area: 1 / 1; }
.hvw { color: var(--t3); font-size: 11.5px; padding: 6px; text-align: center; overflow-wrap: anywhere; }
.hvt { position: absolute; left: 8px; top: 8px; background: rgba(10, 11, 15, 0.8); color: #eceef4; padding: 2px 7px; border-radius: 6px; font-size: 10.5px; }
.hvbox { position: absolute; border: 2px solid var(--amb); border-radius: 4px; box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.5); }
.hvwords { padding: 16px; border: 1px solid var(--bd2); border-radius: 10px; font-size: 14px; }
.hvtg { display: grid; grid-template-columns: minmax(220px, 1fr) minmax(0, 1fr); gap: 14px; margin-top: 10px; align-items: start; }
.hvtg figure { margin: 0; min-width: 0; }
.hvtg figcaption { color: var(--t2); font-size: 12px; margin-top: 6px; }
.hvtg figcaption b { color: var(--tx); }
.hvc h4 .k { margin-left: 6px; font-weight: 500; }
.hvpts { margin: 0 0 12px; padding-left: 18px; display: grid; gap: 5px; }
.hvwho { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; color: var(--t2); }
.hvtv { list-style: none; margin: 14px 0 0; padding: 12px 0 0; border-top: 1px solid var(--bd); display: grid; gap: 9px; }
.hvtv li button { font-weight: 600; font-size: 12.5px; color: var(--tx); padding: 0; text-align: left; }
.hvtv li.sel button { color: var(--ac); }
.hvtv li p { margin: 2px 0 0; color: var(--t2); overflow-wrap: anywhere; }
.hvtv li p.dim { color: var(--t3); font-size: 11.5px; }
.hvstrip { display: flex; gap: 10px; margin-top: 14px; overflow-x: auto; padding: 2px 2px 8px; }
.hvv { width: 150px; flex: none; text-align: left; display: grid; gap: 5px; justify-items: start; color: var(--t2); }
.hvv .hvp { width: 100%; border-width: 2px; }
.hvv.now .hvp { border-color: var(--grn); }
.hvv.sel .hvp { border-color: var(--ac); }
.hvv small { font-size: 11px; color: var(--t3); }
.hvf { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
.hvf li { display: grid; grid-template-columns: 96px minmax(0, 1fr) auto; gap: 10px; align-items: start; }
.hvf li > .k { justify-self: start; }
.hvf p { margin: 0; overflow-wrap: anywhere; }
.btn.sm { padding: 4px 9px; font-size: 11.5px; }
.btn.sm.on { background: var(--ac2); color: var(--tx); }
.hvwhy ol { list-style: none; margin: 10px 0 0; padding: 0; }
.hvwhy li { border-left: 2px solid var(--bd2); padding: 0 0 14px 14px; margin-left: 5px; position: relative; }
.hvwhy li:last-child { border-color: transparent; padding-bottom: 4px; }
.hvwhy li::before { content: ""; position: absolute; left: -6px; top: 5px; width: 9px; height: 9px; border-radius: 9px; background: var(--t3); }
.hvwhy li.ok::before { background: var(--grn); }
.hvwhy li.bad::before { background: var(--red); }
.hvwhy li.warn::before { background: var(--amb); }
.hvwhy li button { font-weight: 600; font-size: 12.5px; color: var(--tx); padding: 0; text-align: left; }
.hvwhy li.sel button { color: var(--ac); }
.hvwhy li p { margin: 3px 0 0; color: var(--t2); overflow-wrap: anywhere; }
.hvwhy li p.dim { color: var(--t3); font-size: 11.5px; }
.hvask { display: flex; gap: 8px; margin: 12px 0 8px; }
.hvn { color: var(--t3); font-size: 11.5px; margin: 6px 0 0; }
.hvuse { display: flex; align-items: center; gap: 12px; margin-top: 14px; padding: 11px 14px; border: 1px solid var(--ac3); background: var(--ac2); border-radius: 11px; }
.hvuse > div { flex: 1; min-width: 0; }
.hvuse span { color: var(--t2); }
.hvuse .btn { flex: none; }
.hvuse .hverr { margin: 6px 0 0; }
.hvok { color: var(--grn); margin: 12px 0 0; }
.hverr { color: var(--red); margin: 0 0 10px; }
@media (max-width: 900px) {
  .hvmain { grid-template-columns: minmax(0, 1fr); }
  .hvtg { grid-template-columns: minmax(0, 1fr); }
  .hvf li { grid-template-columns: minmax(0, 1fr); gap: 5px; }
  .hvf li > .btn { justify-self: start; }
  .hvuse { flex-direction: column; align-items: flex-start; }
}
`;
