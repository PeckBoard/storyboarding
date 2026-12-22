// Who made a repair (docs/WRITER.md, Repair Tools). The page's actions carry
// `user:<id>` and are the owner's; the repair tools (repairTools.ts) carry
// `repair by session <id>`, so no record ever says a session was the owner.

import { type Run } from "./types";

const REPAIR = "repair by session ";

/// The `by` of a repair tool's call.
export function repairBy(sessionId: string): string {
  return REPAIR + sessionId;
}

export function isRepairBy(by: string | null | undefined): boolean {
  return typeof by === "string" && by.startsWith(REPAIR);
}

/// An activity line of a repair: "Repair by session <id>: <text>".
export function repairLine(by: string, text: string): string {
  return `${by.charAt(0).toUpperCase()}${by.slice(1)}: ${text}`;
}
/// "Resumed by owner", or "Resumed (repair by session <id>)".
export function resumedText(by: string | null | undefined): string {
  return isRepairBy(by) ? `Resumed (${by})` : "Resumed by owner";
}

/// `by` of the run's last resume (resume.ts records it before any message).
export function lastResumeBy(run: Pick<Run, "resumes">): string {
  const all = run.resumes ?? [];
  return all.length ? (all[all.length - 1].by ?? "") : "";
}

/// Who resumed the run, as a message to one of its sessions names them.
export function resumerOf(run: Pick<Run, "resumes">): string {
  const by = lastResumeBy(run);
  return isRepairBy(by) ? by.slice("repair by ".length) : "the owner";
}
