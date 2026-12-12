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
