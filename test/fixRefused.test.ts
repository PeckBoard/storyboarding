// A picture the image tool refuses (1.19.3): the fix desk hands that in, the
// ticket leaves the queue with its findings open, and the round goes on. The
// live run lost 32 panes of a round to one refused pane.

import { describe, expect, it } from "vitest";
import { getRound } from "../src/fixdesk";
import { ledgerLite } from "../src/records";
import { BOX, ended, err, ok, reviewAs, run, seedAuto, triage } from "./autoSeed";

describe("a picture the image tool refuses", () => {
  it("is handed in as refused: its ticket leaves the queue and the next one comes", () => {
    const s = seedAuto();
    reviewAs(s.reviewId, "character", { sessionId: "r-c" }, { 1: [{ message: "Patch on the wrong shoulder", box: BOX }], 2: [{ message: "Hair too long", box: BOX }] });
    reviewAs(s.reviewId, "anatomy", { sessionId: "r-a" });
    triage(s, s.reviewId, { sessionId: "fr-1" }, () => ({ status: "open" }));
    ended("fr-1");
    const round = () => getRound(s.runId, s.reviewId)!;
    const sid = { sessionId: round().session_id! };
    const [first, second] = round().tickets;
    expect(round()).toMatchObject({ status: "working", current: first.id });
    expect(s.host.sessions.map((x) => String(x.input.system_prompt)).join("\n")).toContain('sbr_fix_proposed({ ticket_id, refused: "<what the tool said>" })');
    const out = ok("sbr_fix_proposed", { ticket_id: first.id, refused: "The request was blocked by the safety system, twice." }, sid);
    expect(out).toMatchObject({ status: "refused", next_ticket: second.id });
    expect(round().tickets[0]).toMatchObject({ status: "rejected", proposal: null, decided: { by: "the image tool", note: expect.stringContaining("REFUSED by the image tool") } });
    expect(round()).toMatchObject({ status: "working", current: second.id });
    expect(err("sbr_fix_proposed", { ticket_id: first.id, refused: "again" }, sid)).toContain("nothing more to hand in");
    // Its turn ends: the next ticket's brief, as after any ticket.
    ended(sid);
    expect(s.host.sent.filter((m) => m.session_id === sid.sessionId).pop()!.text).toContain(second.id);
    expect(ledgerLite(s.runId).filter((e) => e.status === "open")).toHaveLength(2);
    expect(run(s.runId).status).toBe("reviewing");
  });
});
