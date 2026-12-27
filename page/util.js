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
  if (isWrite(run)) {
    bits.push("writer");
    if (!run.pane_count && run.drawn) bits.push(`${run.drawn} drawn`);
  }
  bits.push(run.pane_count ? `${run.pane_count} panes` : "no panes yet");
  bits.push(`storyboard r${run.sb_rev}`);
  bits.push(`environment r${run.env_rev}`);
  if (run.open_findings) bits.push(`${run.open_findings} open`);
  return bits.join(" · ");
}

// ── writer mode (docs/WRITER.md) ─────────────────────────────────────────────

/// The phases only a write run has, in PHASES order before `intake`.
export const WRITE_PHASES = [
  { id: "ingest", label: "Ingest" },
  { id: "shot_plan", label: "Plan" },
  { id: "drawing", label: "Draw" },
];
const WRITE_IDS = new Set(WRITE_PHASES.map((p) => p.id));

/// A run in writer mode (`mode` absent means review).
export function isWrite(run) {
  return !!run && run.mode === "write";
}

/// The phase list a run's bar shows: a review run never shows the writer
/// phases; a write run always does, even if the answer's list lacks them.
export function runPhases(run, phases) {
  const list = Array.isArray(phases) ? phases : [];
  if (!isWrite(run)) return list.filter((p) => !WRITE_IDS.has(p.id));
  const missing = WRITE_PHASES.filter((w) => !list.some((p) => p.id === w.id));
  const all = [...missing, ...list];
  // The bar follows the write flow (ingest → plan → environment → draw →
  // review): drawing starts only once the environment is committed, so Draw
  // sits after Environment however the list orders it.
  const draw = all.find((p) => p.id === "drawing");
  const env = all.findIndex((p) => p.id === "environment");
  if (!draw || env < 0) return all;
  const rest = all.filter((p) => p !== draw);
  rest.splice(rest.findIndex((p) => p.id === "environment") + 1, 0, draw);
  return rest;
}

/// Allowed writer source files (sbr_start), by extension.
export const SOURCE_EXTS = ["pdf", "docx", "odt", "md", "txt", "html", "epub"];
export function isSourceFile(path) {
  const m = /\.([a-z0-9]+)$/i.exec(String(path || ""));
  return !!m && SOURCE_EXTS.includes(m[1].toLowerCase());
}

/// Models the artist may use: codex: or grok: only.
export function artistModels(models) {
  return safeModels(models).filter((m) => /^(codex|grok):/.test(m.id));
}

/// What the provider of an artist model lets it draw, or null (types.ts `sfwOnly`).
export function artistNote(id) {
  if (/^codex:/.test(id || "")) {
    return { tone: "warn", label: "SFW only", text: "Refuses nudity, also when only hair or the camera angle hides it. The artist is told to give everyone visible cover in every shot: clothes, a blanket, a towel." };
  }
  if (/^grok:/.test(id || "")) {
    return { tone: "ok", label: "Allows more, by its own rules", text: "xAI decides what it draws, and that can change. The artist gets no extra rule about cover, and is never asked for sexual scenes." };
  }
  return null;
}

/// Why a writer source URL is refused, or "" when it is fine (the same rules
/// sbr_start applies: http/https, ≤ 2000 chars, no credentials).
export function sourceUrlProblem(raw) {
  const s = String(raw || "").trim();
  if (!s) return "Enter the source URL.";
  if (s.length > 2000) return "The URL is longer than 2000 characters.";
  let u;
  try {
    u = new URL(s);
  } catch (_e) {
    return "That is not a URL.";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "The URL must start with http:// or https://.";
  if (u.username || u.password) return "Leave credentials out of the URL.";
  return "";
}

/// Is a shot-plan row drawn, and with which image? A row may say so itself
/// (`drawn` / `image`); otherwise a pane with the row's id as label counts,
/// and while drawing the first `run.drawn` rows (the artist draws in order).
/// Returns { drawn, image, pane } (pane: the ingested pane or null).
export function shotState(row, k, run, panes) {
  const pane = (panes || []).find((p) => p.label === row.id) || null;
  if (pane) return { drawn: true, image: pane.image || row.image || null, pane };
  if (row.drawn === true || row.image) return { drawn: true, image: row.image || null, pane: null };
  if (row.drawn === false) return { drawn: false, image: null, pane: null };
  return { drawn: k < ((run && run.drawn) || 0), image: null, pane: null };
}

/// The manuscript text a row's span covers, from the excerpt the page gets
/// (its first characters only). { text, cut, missing }.
export function spanExcerpt(excerpt, span, max = 600) {
  const ex = typeof excerpt === "string" ? excerpt : "";
  const a = span && Number.isFinite(span.start) ? Math.max(0, span.start) : 0;
  const b = span && Number.isFinite(span.end) ? span.end : a;
  if (!ex || a >= ex.length || b <= a) return { text: "", cut: false, missing: true };
  let text = ex.slice(a, Math.min(b, ex.length)).trim();
  let cut = b > ex.length;
  if (text.length > max) {
    text = text.slice(0, max).trimEnd();
    cut = true;
  }
  return { text, cut, missing: false };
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
