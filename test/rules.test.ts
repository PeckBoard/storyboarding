// The flow rules on plain data (PLAN.md, Reviews and Changes): scope,
// finding identity, fixed/still/new, the round cap and the closing rules.

import { describe, expect, it } from "vitest";
import {
  allPanes,
  closingReasons,
  computeScope,
  countBySeverity,
  countByStatus,
  fingerprint,
  hasOpenBlockerOrMajor,
  ledgerId,
  matchLedger,
  openCount,
  ownerPauseReason,
  reconcile,
  reviewLabel,
  rolesFinished,
  rolesWithResult,
  sceneOf,
  scopesOverlap,
  unionScope,
  worstOpen,
} from "../src/rules";
import type { LedgerEntry, LedgerStatus, RoleState, Severity } from "../src/types";

function entry(over: Partial<LedgerEntry> & { id: string }): LedgerEntry {
  return {
    id: over.id,
    status: (over.status ?? "open") as LedgerStatus,
    role: over.role ?? "anatomy",
    pane: over.pane ?? 0,
    severity: (over.severity ?? "MAJOR") as Severity,
    message: over.message ?? "a problem",
    fingerprint: over.fingerprint ?? fingerprint(over.role ?? "anatomy", over.pane ?? 0, over.message ?? "a problem"),
    first_review: over.first_review ?? "rv1",
    last_review: over.last_review ?? "rv1",
    regressions: over.regressions ?? 0,
    waiver: over.waiver ?? null,
    note: over.note ?? "",
    updated_at: "2026-12-12T00:00:00.000Z",
  };
}

function role(over: Partial<RoleState> & { role: any }): RoleState {
  return {
    role: over.role,
    model: "claude:claude-opus-5",
    session_id: over.session_id ?? "s9",
    status: over.status ?? "clear",
    current_pane: null,
    activity: "",
    panes: over.panes ?? {},
    findings: over.findings ?? 0,
    reports: over.reports ?? 1,
    progress_seq: 0,
    seq_at_last_end: 0,
    idle_ends: 0,
    briefed_at: null,
    finished_at: null,
  };
}

describe("computeScope", () => {
  it("is the touched panes plus one on each side, clipped to the storyboard", () => {
    expect(computeScope({ paneCount: 6, panes: [3] })).toEqual([2, 3, 4]);
    expect(computeScope({ paneCount: 6, panes: [0] })).toEqual([0, 1]);
    expect(computeScope({ paneCount: 6, panes: [5] })).toEqual([4, 5]);
    expect(computeScope({ paneCount: 6, panes: [1, 2] })).toEqual([0, 1, 2, 3]);
  });

  it("ignores a pane the revision does not have", () => {
    expect(computeScope({ paneCount: 3, panes: [7, 1] })).toEqual([0, 1, 2]);
    expect(computeScope({ paneCount: 0, panes: [0] })).toEqual([]);
  });

  it("widens to every later pane for a touched item with no per-pane data", () => {
    // No environment model yet: an item that moved could be in any later
    // pane, so every later pane is re-checked rather than too few.
    expect(computeScope({ paneCount: 8, panes: [2], items: ["HV-03"] })).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("narrows an item to the panes the model says it appears in", () => {
    expect(
      computeScope(
        { paneCount: 8, panes: [2], items: ["HV-03"] },
        { items: [{ id: "HV-03", panes: [2, 5, 7] }] },
      ),
    ).toEqual([1, 2, 3, 5, 7]);
  });

  it("follows a set state until the pane that gives it a new value", () => {
    // The hatch is opened at pane 2 and set again at pane 5, so its state
    // persists through panes 3 and 4 only.
    const env = { setStates: [{ id: "D-2", valuesByPane: { "0": "closed", "2": "open", "5": "closed" } }] };
    expect(computeScope({ paneCount: 8, panes: [2], setStates: ["D-2"] }, env)).toEqual([1, 2, 3, 4]);
  });

  it("takes an unknown set state to persist to the end", () => {
    expect(computeScope({ paneCount: 5, panes: [1], setStates: ["nope"] }, { setStates: [] })).toEqual([
      0, 1, 2, 3, 4,
    ]);
  });

  it("covers the whole storyboard for an environment-only change", () => {
    expect(computeScope({ paneCount: 4, panes: [], items: ["T-1"] })).toEqual([0, 1, 2, 3]);
  });

  it("unions and overlaps", () => {
    expect(unionScope([3, 1], [2, 1])).toEqual([1, 2, 3]);
    expect(scopesOverlap([1, 2], [2, 9])).toBe(true);
    expect(scopesOverlap([1, 2], [3, 9])).toBe(false);
    expect(allPanes(3)).toEqual([0, 1, 2]);
  });
});

describe("finding identity", () => {
  it("matches the same problem after a rewording of the tail", () => {
    const a = fingerprint("anatomy", 6, "Right hand drawn with six fingers");
    const b = fingerprint("anatomy", 6, "right hand drawn with six fingers!");
    expect(a).toBe(b);
  });

  it("does not match another pane or another role", () => {
    const a = fingerprint("anatomy", 6, "Six fingers");
    expect(fingerprint("anatomy", 7, "Six fingers")).not.toBe(a);
    expect(fingerprint("character", 6, "Six fingers")).not.toBe(a);
  });

  it("finds the ledger entry by fingerprint or by the id the reviewer named", () => {
    const entries = [entry({ id: "SB-F001", pane: 6, message: "Six fingers on the right hand" })];
    expect(matchLedger(entries, { role: "anatomy", pane: 6, message: "six fingers on the right hand" })?.id).toBe(
      "SB-F001",
    );
    expect(matchLedger(entries, { role: "anatomy", pane: 6, message: "something else" })).toBe(null);
    expect(
      matchLedger(entries, { role: "anatomy", pane: 1, message: "x", ledger_id: "SB-F001" })?.id,
    ).toBe("SB-F001");
    expect(matchLedger(entries, { role: "anatomy", pane: 1, message: "x", ledger_id: "SB-F999" })).toBe(null);
  });

  it("numbers ledger ids", () => {
    expect(ledgerId(1)).toBe("SB-F001");
    expect(ledgerId(42)).toBe("SB-F042");
  });
});

describe("reconcile", () => {
  const entries = [
    entry({ id: "SB-F001", role: "anatomy", pane: 2 }),
    entry({ id: "SB-F002", role: "anatomy", pane: 4 }),
    entry({ id: "SB-F003", role: "dialogue", pane: 2 }),
    entry({ id: "SB-F004", role: "anatomy", pane: 9 }),
    entry({ id: "SB-F005", role: "anatomy", pane: 2, status: "waived" }),
  ];
  const base = { scope: [2, 3, 4], rolesDone: ["anatomy", "dialogue"], reviewId: "rv2" };

  it("calls an entry fixed when the role that found it looked again and did not", () => {
    const out = reconcile({ ...base, entries, found: ["SB-F002"] });
    expect(out.fixed.sort()).toEqual(["SB-F001", "SB-F003"]);
    expect(out.still).toEqual(["SB-F002"]);
  });

  it("does not count an entry this review itself opened as still open", () => {
    const fresh = entry({ id: "SB-F009", role: "anatomy", pane: 3, first_review: "rv2" });
    const out = reconcile({ ...base, entries: [...entries, fresh], found: ["SB-F009"] });
    expect(out.still).toEqual([]);
  });

  it("leaves an entry outside the scope alone", () => {
    const out = reconcile({ ...base, entries, found: [], scope: [2] });
    expect(out.fixed).not.toContain("SB-F004");
  });

  it("never calls an entry fixed on the word of a role that failed", () => {
    const out = reconcile({ ...base, entries, found: [], scope: [2, 4], rolesDone: ["dialogue"] });
    expect(out.fixed).toEqual(["SB-F003"]);
  });

  it("leaves a waived entry settled", () => {
    const out = reconcile({ ...base, entries, found: [], scope: [2] });
    // SB-F005 is waived, so the review does not get to call it fixed.
    expect(out.fixed.sort()).toEqual(["SB-F001", "SB-F003"]);
  });
});

describe("severity", () => {
  it("reports the worst open severity", () => {
    expect(worstOpen([entry({ id: "a", severity: "MINOR" }), entry({ id: "b", severity: "BLOCKER" })])).toBe(
      "BLOCKER",
    );
    expect(worstOpen([entry({ id: "a", severity: "BLOCKER", status: "fixed" })])).toBe(null);
    expect(hasOpenBlockerOrMajor([entry({ id: "a", severity: "MINOR" })])).toBe(false);
    expect(hasOpenBlockerOrMajor([entry({ id: "a", severity: "MAJOR" })])).toBe(true);
  });

  it("counts open entries, statuses and severities", () => {
    const entries = [
      entry({ id: "a" }),
      entry({ id: "b", status: "fixed" }),
      entry({ id: "c", status: "waived" }),
      entry({ id: "d", status: "needs-decision" }),
    ];
    expect(openCount(entries)).toBe(2);
    expect(countByStatus(entries)).toEqual({
      open: 1,
      fixed: 1,
      "resolved-by-evidence": 0,
      "needs-decision": 1,
      waived: 1,
    });
    expect(countBySeverity([{ severity: "MINOR" }, { severity: "MINOR" }, { severity: "BLOCKER" }])).toEqual({
      BLOCKER: 1,
      MAJOR: 0,
      MINOR: 2,
    });
  });
});

describe("completion and closing", () => {
  it("needs every role terminal", () => {
    expect(rolesFinished([role({ role: "anatomy" }), role({ role: "dialogue", status: "live" })])).toBe(false);
    expect(rolesFinished([role({ role: "anatomy" }), role({ role: "dialogue", status: "findings" })])).toBe(true);
    expect(rolesFinished([])).toBe(false);
  });

  it("trusts the result of a role that finished, not one that failed or stopped", () => {
    expect(
      rolesWithResult([
        role({ role: "anatomy", status: "clear" }),
        role({ role: "dialogue", status: "findings" }),
        role({ role: "coverage", status: "failed" }),
        role({ role: "cold_read", status: "stopped" }),
      ]),
    ).toEqual(["anatomy", "dialogue"]);
  });

  it("closes only after a done final review in which every role is clear and the ledger is settled", () => {
    const clear = [role({ role: "anatomy" }), role({ role: "dialogue" })];
    expect(closingReasons({ kind: "final", status: "done" }, clear, [entry({ id: "a", status: "fixed" })])).toEqual(
      [],
    );
    expect(closingReasons({ kind: "change", status: "done" }, clear, [])[0]).toContain("no final review");
    expect(closingReasons({ kind: "final", status: "running" }, clear, [])[0]).toContain("is running");
    expect(
      closingReasons({ kind: "final", status: "done" }, [role({ role: "anatomy", status: "findings" })], [])[0],
    ).toContain("did not report clear");
    expect(closingReasons({ kind: "final", status: "done" }, clear, [entry({ id: "a" })])[0]).toContain(
      "not fixed, resolved by evidence or waived",
    );
  });
});

describe("round cap", () => {
  it("pauses when the cap is reached and a blocker or major is still open", () => {
    const open = [entry({ id: "a", severity: "MAJOR" })];
    expect(ownerPauseReason(open, 2, 3)).toBe(null);
    expect(ownerPauseReason(open, 3, 3)).toContain("round cap 3");
    // Only a MINOR left: the cap does not pause the run.
    expect(ownerPauseReason([entry({ id: "a", severity: "MINOR" })], 5, 3)).toBe(null);
  });

  it("pauses when the same entry has regressed twice", () => {
    expect(ownerPauseReason([entry({ id: "SB-F007", regressions: 2 })], 0, 9)).toContain("SB-F007 has regressed 2");
    expect(ownerPauseReason([entry({ id: "SB-F007", regressions: 2, status: "fixed" })], 0, 9)).toBe(null);
  });
});

describe("labels", () => {
  it("names each kind of review", () => {
    expect(reviewLabel("full", 0)).toBe("Round 1 · full pass");
    expect(reviewLabel("final", 0)).toBe("Final review · every pane");
    expect(reviewLabel("change", 2)).toBe("Change review 2");
  });

  it("reads the scene out of a pane label", () => {
    expect(sceneOf("S4-01")).toBe("S4");
    expect(sceneOf("s12-3")).toBe("S12");
    expect(sceneOf("")).toBe("");
  });
});
