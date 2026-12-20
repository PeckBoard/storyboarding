// @vitest-environment happy-dom
//
// The Room tab (page/room.js): a disputed proposal's channel shows the
// dispute with the last post from each side, and the owner's button decides
// as the pending proposal proposes.

import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS page module
import { roomView } from "../page/room.js";

const info = (role: string) => ({ name: role === "character" ? "Character" : role === "findings_reviewer" ? "Findings reviewer" : role, initials: "XX", colour: "#888" });
const labelOf = (pane: number) => `S4-${String(pane + 1).padStart(2, "0")}`;
const FP = { sb_rev: 1, env_rev: 0, looks_rev: 0, pane_sha: null };

function pending(extra: Record<string, unknown> = {}) {
  return {
    id: "PR-3",
    status: "resolved-by-evidence",
    rationale: "The red is the warning light",
    evidence: FP,
    proposer: { role: "findings_reviewer", session_id: "fr-1", via: "the findings reviewer" },
    at: "2026-12-20T10:00:00Z",
    notified: true,
    nudges: 0,
    disputed: false,
    escalated: null,
    ...extra,
  };
}

function render(p: Record<string, unknown>, posts: any[] = []) {
  const room = {
    channels: [
      { id: "general", kind: "general", count: 0, unread: 0, header: null },
      {
        id: "SB-F010",
        kind: "finding",
        count: posts.length,
        unread: 0,
        header: {
          ledger_id: "SB-F010",
          role: "character",
          pane: 8,
          severity: "MAJOR",
          status: p.escalated ? "needs-decision" : "open",
          message: "Mara's jacket is red here",
          originator: { role: "character", session_id: "ch-1", review_id: "r1" },
          pending_resolution: p,
          settled: null,
        },
      },
    ],
  };
  const el = roomView(room, { info, labelOf, sel: "SB-F010", posts, onSelect() {}, onPost: async () => {}, onDecide: async () => {}, drafts: {} });
  document.body.replaceChildren(el);
  return el as HTMLElement;
}

const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

describe("Room tab: disputes and the owner's button", () => {
  it("the owner's button reads \"Decide as PR-n proposes\"", () => {
    const el = render(pending());
    expect(q(el, "sb-room-agree")!.textContent).toBe("Decide as PR-3 proposes");
    expect(el.textContent).not.toContain("Agree with PR-3");
  });

  it("a disputed, escalated proposal shows \"Disputed — escalated to you\" with the last post from each side", () => {
    const posts = [
      { n: 1, kind: "proposal", author_role: "findings_reviewer", author_session: "fr-1", text: "first proposal", proposal_id: "PR-3", fingerprint: FP, at: "2026-12-20T10:00:00Z" },
      { n: 2, kind: "disagree", author_role: "character", author_session: "ch-1", text: "The light is off; the jacket is red.", proposal_id: "PR-3", fingerprint: FP, at: "2026-12-20T10:01:00Z" },
      { n: 3, kind: "note", author_role: "findings_reviewer", author_session: "fr-1", text: "Look again at the cuff.", fingerprint: FP, at: "2026-12-20T10:02:00Z" },
    ];
    const el = render(pending({ disputed: true, counter: "The light is off; the jacket is red.", escalated: "PR-3 disputed: The light is off; the jacket is red." }), posts);
    expect(q(el, "sb-room-disputed")!.textContent).toBe("Disputed — escalated to you");
    const sides = [...el.querySelectorAll('[data-testid="sb-room-side"]')].map((s) => s.textContent);
    expect(sides).toHaveLength(2);
    expect(sides[0]).toContain("Proposer · the findings reviewer");
    expect(sides[0]).toContain("Look again at the cuff.");
    expect(sides[1]).toContain("Originator · Character");
    expect(sides[1]).toContain("The light is off; the jacket is red.");
  });

  it("a disputed proposal not yet escalated says it waits for the proposer; an undisputed one shows no sides", () => {
    expect(q(render(pending({ disputed: true, counter: "no" })), "sb-room-disputed")!.textContent).toBe("Disputed — waiting for the proposer");
    const el = render(pending());
    expect(q(el, "sb-room-disputed")).toBeNull();
    expect(q(el, "sb-room-dispute")).toBeNull();
  });
});
