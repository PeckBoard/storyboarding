// `sbr_pane_image`: the only way a session can SEE a drawing (PLAN.md, MCP
// Tools → Pane Images). A Peckboard session has no file tool that reads an
// image, so the tool answers with the stored bytes as `_image_base64`, which
// core turns into an MCP image content block.

import { describe, expect, it } from "vitest";
import { PNG_1X1 } from "./fakeHost";
import { err, ok, reviewerSid, seedReviewing, seedRun, ORC, USER } from "./seed";
import { getReview } from "../src/store";

describe("sbr_pane_image", () => {
  it("answers a reviewer with the pane's own drawing", () => {
    const seeded = seedReviewing({ roles: ["dialogue", "anatomy"] });
    const sid = reviewerSid("anatomy");
    ok("sbr_brief", { review_id: seeded.reviewId, role: "anatomy" }, sid);

    const out = ok("sbr_pane_image", { pane: 2 }, sid);
    expect(out._image_base64).toBe(PNG_1X1);
    expect(out._image_mime).toBe("image/png");
    expect(out.mime).toBe("image/png");
    expect(out.label).toBe(seeded.labels[2]);
    expect(out.kind).toBe("pane");
    expect(out.sb_rev).toBe(1);
    expect(out.width).toBe(1);
    expect(out.height).toBe(1);

    // Looking at a pane moves the page's live line, but it is not a pane
    // result and never marks the pane `checking` (card 5d), nor is it
    // progress for the watchdog.
    const review = getReview(seeded.runId, seeded.reviewId)!;
    expect(review.roles.anatomy.current_pane).toBe(2);
    expect(review.roles.anatomy.panes["2"]).toBe("pending");
    expect(review.roles.anatomy.activity).toContain(seeded.labels[2]);
  });

  it("is refused to a session that is not part of a run", () => {
    seedReviewing({ roles: ["dialogue"] });
    const e = err("sbr_pane_image", { pane: 0 }, USER);
    expect(e).toContain("only a storyboarding run's own sessions");
  });

  it("answers the orchestrator too, on the run's latest revision", () => {
    const seeded = seedReviewing({ roles: ["dialogue"] });
    const out = ok("sbr_pane_image", { pane: 0 }, ORC);
    expect(out.label).toBe(seeded.labels[0]);
    expect(out._image_base64).toBe(PNG_1X1);
  });

  it("names the pane range when the index is outside it", () => {
    const seeded = seedReviewing({ roles: ["dialogue"] });
    const e = err("sbr_pane_image", { pane: seeded.labels.length }, ORC);
    expect(e).toContain("pane");
  });

  it("says which call to make when the pane has no image of its own", () => {
    const seeded = seedRun({ roles: ["dialogue"] });
    ok("sbr_set_panes", {
      panes: seeded.labels.map((label, i) => ({
        label,
        page: 1,
        page_image: "boards/ch4/S4-01.png",
        box: [0, i / seeded.labels.length, 1, 1 / seeded.labels.length],
      })),
    });
    const own = err("sbr_pane_image", { pane: 0 }, ORC);
    expect(own).toContain("page: true");

    const page = ok("sbr_pane_image", { pane: 0, page: true }, ORC);
    expect(page.kind).toBe("page");
    expect(page._image_base64).toBe(PNG_1X1);
    expect(page.box).toEqual([0, 0, 1, 1 / seeded.labels.length]);
  });

  it("refuses the page image of a pane that has none", () => {
    seedReviewing({ roles: ["dialogue"] });
    const e = err("sbr_pane_image", { pane: 0, page: true }, ORC);
    expect(e).toContain("without page");
  });

  it("refuses an unknown argument", () => {
    seedReviewing({ roles: ["dialogue"] });
    const e = err("sbr_pane_image", { pane: 0, pages: true }, ORC);
    expect(e).toContain("pages");
  });
});
