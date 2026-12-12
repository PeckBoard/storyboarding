// Pure helpers for the page: labels, times, the refresh throttle and the
// image-chunk joiner. No DOM, so they are unit-testable on their own.

/// A run that is still moving on its own (drives the 5 s poll).
export function isLive(run) {
  return !!run && (run.status === "intake" || run.status === "reviewing");
}

const RUN_STATUS_LABELS = {
  intake: "Intake",
  reviewing: "Reviewing",
  "needs-owner": "Needs you",
  closed: "Closed",
  cancelled: "Cancelled",
  failed: "Failed",
};

export function runStatusLabel(run) {
  if (!run) return "";
  return RUN_STATUS_LABELS[run.status] || run.status || "";
}

/// Pill tone for a run status: ok (green), bad (red), live (amber) or plain.
export function runTone(run) {
  if (!run) return "";
  if (run.status === "closed") return "ok";
  if (run.status === "failed" || run.status === "needs-owner") return "bad";
  if (isLive(run)) return "live";
  return "";
}

/// Phase bar cells for a run: every phase before the current one is done, the
/// current one is on. `phases` is the list `GET state` returns.
export function phaseSteps(run, phases) {
  const list = Array.isArray(phases) && phases.length ? phases : [];
  const at = list.findIndex((p) => p.id === (run && run.phase));
  return list.map((p, i) => ({
    id: p.id,
    label: p.label,
    done: at >= 0 && i < at,
    on: i === at,
    width: at >= 0 && i < at ? 100 : i === at ? 45 : 0,
  }));
}

export function toMs(t) {
  if (!t) return 0;
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? ms : 0;
}

/// "just now", "4 min ago", "3 h ago", "2 d ago".
export function relTime(ms, now) {
  if (!ms) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return m + " min ago";
  const hr = Math.round(m / 60);
  if (hr < 36) return hr + " h ago";
  return Math.round(hr / 24) + " d ago";
}

/// "14:03:22" in the viewer's own timezone.
export function clock(t) {
  const ms = toMs(t);
  if (!ms) return "";
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/// One short line describing a run in the list.
export function runLine(run) {
  const bits = [];
  bits.push(run.pane_count ? `${run.pane_count} panes` : "no panes yet");
  bits.push(`storyboard r${run.sb_rev}`);
  bits.push(`environment r${run.env_rev}`);
  if (run.open_findings) bits.push(`${run.open_findings} open`);
  return bits.join(" · ");
}

/// "none yet", "1 run", "7 runs".
export function runCount(n) {
  if (!n) return "none yet";
  return n === 1 ? "1 run" : `${n} runs`;
}

/// Join the base64 chunks of `GET image` into a `data:` URL. `chunks` are the
/// chunk bodies in order; the caller fetched `n = 0 … chunks - 1`.
export function dataUrl(mime, chunks) {
  return `data:${mime || "image/png"};base64,${(chunks || []).join("")}`;
}
// ── reviews, sessions and findings ───────────────────────────────────────────

/// "all 12 panes", "S4-04 – S4-06 (3 panes)", "S4-01, S4-04, S4-09 (3 panes)".
export function scopeLabel(scope, panes) {
  const list = Array.isArray(scope) ? scope : [];
  const all = Array.isArray(panes) ? panes : [];
  if (!list.length) return "no panes yet";
  if (all.length && list.length >= all.length) return `all ${all.length} panes`;
  const label = (i) => {
    const p = all.find((x) => x.index === i);
    return p ? p.label : `pane ${i + 1}`;
  };
  const n = `${list.length} pane${list.length === 1 ? "" : "s"}`;
  if (list.length === 1) return `${label(list[0])} (1 pane)`;
  const contiguous = list.every((v, k) => k === 0 || v === list[k - 1] + 1);
  if (contiguous) return `${label(list[0])} – ${label(list[list.length - 1])} (${n})`;
  const shown = list.slice(0, 3).map(label).join(", ");
  return `${shown}${list.length > 3 ? ", …" : ""} (${n})`;
}

/// The status chip of a review in the Reviews list: { tone, text }.
export function reviewBadge(r) {
  if (!r) return { tone: "pend", text: "" };
  const sessions = Array.isArray(r.sessions) ? r.sessions : [];
  const finished = sessions.filter((s) => s.status === "clear" || s.status === "findings" || s.status === "failed").length;
  if (r.status === "batching") return { tone: "warn", text: `Batching · ${r.seconds_left || 0}s` };
  if (r.status === "running") return { tone: "warn", text: `Running ${finished}/${sessions.length}` };
  if (r.status === "superseded") return { tone: "pend", text: "Superseded" };
  if (r.status === "cancelled") return { tone: "pend", text: "Cancelled" };
  if (r.kind !== "full" && r.tally) {
    const t = r.tally;
    return { tone: t.still + t.new ? "bad" : "ok", text: `${t.fixed} fixed · ${t.still} open · ${t.new} new` };
  }
  const n = r.findings || 0;
  return { tone: n ? "bad" : "ok", text: `${n} finding${n === 1 ? "" : "s"}` };
}

/// A review is still moving (batching or running).
export function reviewLive(r) {
  return !!r && (r.status === "batching" || r.status === "running");
}

/// Avatar state dot for a role status.
export function roleTone(status) {
  if (status === "live") return "live";
  if (status === "clear") return "ok";
  if (status === "findings" || status === "failed") return "bad";
  return "";
}

/// Progress-bar cell class for a pane state.
export function dotClass(state) {
  return { checking: "w", clear: "o", finding: "x", "n/a": "na" }[state] || "";
}

/// "now", "12s ago", "4 min ago", "3 h ago".
export function ago(t, now) {
  const ms = toMs(t);
  if (!ms) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 2) return "now";
  if (s < 60) return s + "s ago";
  const m = Math.round(s / 60);
  if (m < 60) return m + " min ago";
  const hr = Math.round(m / 60);
  if (hr < 36) return hr + " h ago";
  return Math.round(hr / 24) + " d ago";
}

export function countSeverity(findings) {
  const c = { BLOCKER: 0, MAJOR: 0, MINOR: 0 };
  for (const f of findings || []) if (c[f.severity] !== undefined) c[f.severity]++;
  return c;
}

/// Models offered anywhere on the page: never a Fable model (PLAN.md).
export function safeModels(models) {
  return (Array.isArray(models) ? models : []).filter((m) => m && typeof m.id === "string" && !/fable/i.test(m.id + " " + (m.name || "")));
}

// ── refresh throttle ─────────────────────────────────────────────────────────

/** At most one call per `wait` ms during a burst, with a final call after the
 * burst ends (PLAN.md, Page → Live). `fn` may return a promise; a trigger
 * while a call is in flight queues one more call after it. `timers` is
 * injectable for tests: {now, setTimeout, clearTimeout}. */
export function createThrottle(fn, wait, timers) {
  const t =
    timers || {
      now: () => Date.now(),
      setTimeout: (f, ms) => setTimeout(f, ms),
      clearTimeout: (handle) => clearTimeout(handle),
    };
  let last = -Infinity;
  let timer = null;
  let inflight = false;
  let again = false;
  function run() {
    timer = null;
    if (inflight) {
      again = true;
      return;
    }
    last = t.now();
    inflight = true;
    let p;
    try {
      p = Promise.resolve(fn());
    } catch (_e) {
      p = Promise.resolve();
    }
    p.catch(() => {}).then(() => {
      inflight = false;
      if (again) {
        again = false;
        trigger();
      }
    });
  }
  function trigger() {
    if (timer !== null) return;
    if (inflight) {
      again = true;
      return;
    }
    timer = t.setTimeout(run, Math.max(0, last + wait - t.now()));
  }
  function cancel() {
    if (timer !== null) t.clearTimeout(timer);
    timer = null;
    again = false;
  }
  return { trigger, cancel };
}
