// Sequence framing: the shot-plan guard (docs/WRITER.md, Shot Plan Framing
// Guard). A write-mode plan of mostly close-ups reads as a set of portraits,
// not a film, so `sbr_shot_plan_set` (and a restage on `sbr_redraw`) refuses
// a plan that breaks these rules. A tight pane (ECU, CU, MCU) with a
// `motivation` does not count against them.
//
//   share     unmotivated tight panes are at most MAX_UNMOTIVATED_TIGHT_SHARE
//             of all panes
//   run       at most MAX_UNMOTIVATED_TIGHT_RUN unmotivated tight panes in a
//             row within one scene
//   opening   no unmotivated tight pane in a scene before its first MS or
//             wider shot (MS, MLS, LS, ELS)
//
// Scene = the pane id's prefix (`S1-04` → `S1`), as the geometry pair checks
// use (rules.ts `sceneOf`).

import { sceneOf } from "./rules";
import { type ShotPane, WIDE_SHOTS, isTightShot } from "./types";

/// Largest share of all panes that may be unmotivated tight shots.
export const MAX_UNMOTIVATED_TIGHT_SHARE = 0.35;
/// Most unmotivated tight panes in a row within one scene.
export const MAX_UNMOTIVATED_TIGHT_RUN = 2;
/// The share rule only applies to plans of at least this many panes; a tiny
/// plan's share says nothing (MS + CU is 50%). Run and opening rules always apply.
export const MIN_PANES_FOR_SHARE_RULE = 8;

type Row = Pick<ShotPane, "id" | "shot" | "motivation">;

function unmotivatedTight(p: Row): boolean {
  return isTightShot(p.shot) && !p.motivation;
}

/// Every rule the plan breaks, one sentence each naming the panes; empty when
/// the plan passes.
export function shotPlanFramingProblems(plan: Row[]): string[] {
  const out: string[] = [];
  if (!plan.length) return out;

  const tight = plan.filter(unmotivatedTight);
  const share = tight.length / plan.length;
  if (plan.length >= MIN_PANES_FOR_SHARE_RULE && share > MAX_UNMOTIVATED_TIGHT_SHARE) {
    out.push(
      `too many close-ups: ${tight.length} of ${plan.length} panes (${Math.round(share * 100)}%) are ` +
        `unmotivated ECU/CU/MCU, over the ${Math.round(MAX_UNMOTIVATED_TIGHT_SHARE * 100)}% limit ` +
        `(${tight.map((p) => p.id).join(", ")}). Widen some (MS or wider, OTS, profile) or give the ` +
        "ones that are tight on purpose a motivation",
    );
  }

  // Runs and openings, scene by scene in plan order.
  const runs: string[][] = [];
  const openings: string[] = [];
  let scene: string | null = null;
  let current: string[] = [];
  let established = false;
  const flush = () => {
    if (current.length > MAX_UNMOTIVATED_TIGHT_RUN) runs.push(current);
    current = [];
  };
  for (const p of plan) {
    const s = sceneOf(p.id);
    if (s !== scene) {
      flush();
      scene = s;
      established = false;
    }
    if (unmotivatedTight(p)) {
      current.push(p.id);
      if (!established) openings.push(p.id);
    } else {
      flush();
    }
    if ((WIDE_SHOTS as readonly string[]).includes(p.shot)) established = true;
  }
  flush();
  for (const r of runs) {
    out.push(
      `${r.length} unmotivated close-ups in a row (${r.join(", ")}), over the limit of ` +
        `${MAX_UNMOTIVATED_TIGHT_RUN} in a row within one scene: break the run with a wider or ` +
        "off-axis shot, or motivate the close-ups",
    );
  }
  if (openings.length) {
    out.push(
      `unmotivated close-up before the scene's first MS or wider shot (${openings.join(", ")}): open the ` +
        "scene wider (MS, MLS, LS or ELS) first, or motivate the close-up",
    );
  }
  return out;
}

/// Throw when the plan breaks a framing rule. `what` names the plan in the
/// error ("the shot plan", "the restaged shot plan").
export function assertShotPlanFraming(plan: Row[], what = "the shot plan"): void {
  const problems = shotPlanFramingProblems(plan);
  if (!problems.length) return;
  throw new Error(
    `${what} is refused by the framing rules: ${problems.join("; ")}. A tight pane (ECU, CU, MCU) ` +
      "counts against these rules unless its `motivation` is reaction, insert, reveal, emotion_peak, " +
      "pov or direct_address.",
  );
}
