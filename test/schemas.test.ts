// The per-role `sbr_report` schemas (PLAN.md, Reviewer Views): every refusal
// names the JSON path of the offending value, and only declared fields are
// stored.

import { describe, expect, it } from "vitest";
import { ROLE_SCHEMAS, describeSchema, schemaFor, validateReport } from "../src/schemas";
import { REVIEWER_ROLES } from "../src/types";

const ctx = { paneCount: 5 };

function bad(role: string, data: unknown): string {
  try {
    validateReport(role, data, ctx);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error(`${role} report was accepted: ${JSON.stringify(data)}`);
}

describe("every reviewer role has a schema", () => {
  it("covers the eleven roles and nothing else", () => {
    expect(Object.keys(ROLE_SCHEMAS).sort()).toEqual([...REVIEWER_ROLES].sort());
    expect(schemaFor("orchestrator")).toBe(null);
    expect(bad("orchestrator", {})).toContain("'orchestrator' is not a reviewer role");
  });

  it("accepts an empty report from any role (a role reports what it has)", () => {
    for (const role of REVIEWER_ROLES) expect(validateReport(role, {}, ctx)).toEqual({});
  });

  it("describes its shape for the brief", () => {
    expect(describeSchema("dialogue")).toContain("lines: array of { line*: whole number");
    expect(describeSchema("geospatial")).toContain("note: text");
  });
});

describe("dialogue", () => {
  it("takes the line mapping", () => {
    const data = validateReport(
      "dialogue",
      { headline: "218 lines", lines: [{ line: 218, speaker: "ILO", text: "Seal's holding.", pane: 3, status: "mapped" }] },
      ctx,
    );
    expect(data).toEqual({
      headline: "218 lines",
      lines: [{ line: 218, speaker: "ILO", text: "Seal's holding.", pane: 3, status: "mapped" }],
    });
  });

  it("allows a line with no pane yet", () => {
    expect(validateReport("dialogue", { lines: [{ line: 1, pane: null }] }, ctx)).toEqual({
      lines: [{ line: 1, pane: null }],
    });
  });

  it("names the path of a bad row", () => {
    expect(bad("dialogue", { lines: [{ speaker: "ILO" }] })).toBe("data.lines[0].line is required");
    expect(bad("dialogue", { lines: [{ line: 1, pane: 9 }] })).toContain(
      "data.lines[0].pane is 9; it must be from 0 to 4",
    );
    expect(bad("dialogue", { lines: [{ line: 1, status: "guessed" }] })).toContain(
      "data.lines[0].status must be one of mapped, missing, reordered, reworded",
    );
    expect(bad("dialogue", { lines: [{ line: 1, speaker: "x".repeat(200) }] })).toContain(
      "data.lines[0].speaker is 200 characters, over the limit of 120",
    );
    expect(bad("dialogue", { lines: {} })).toBe("data.lines must be an array of objects");
    expect(bad("dialogue", { linez: [] })).toContain("unknown field data.linez; data takes only: headline, lines");
    expect(bad("dialogue", "nope")).toBe("data must be an object");
  });
});

describe("boxes and points", () => {
  it("takes a box in 0–1 pane coordinates", () => {
    const data = validateReport(
      "anatomy",
      { panes: [{ pane: 1, boxes: [{ box: [0.1, 0.2, 0.3, 0.4], label: "right hand" }] }] },
      ctx,
    );
    expect((data.panes as any)[0].boxes[0].box).toEqual([0.1, 0.2, 0.3, 0.4]);
  });

  it("names the offending coordinate", () => {
    expect(bad("anatomy", { panes: [{ pane: 1, boxes: [{ box: [0.1, 0.2, 0.3] }] }] })).toContain(
      "data.panes[0].boxes[0].box must be [x, y, w, h]",
    );
    expect(bad("anatomy", { panes: [{ pane: 1, boxes: [{ box: [0.1, 0.2, 0.3, 2] }] }] })).toContain(
      "data.panes[0].boxes[0].box[3] is 2; it must be from 0 to 1",
    );
    expect(bad("anatomy", { panes: [{ pane: 1, boxes: [{ box: [0.9, 0.2, 0.3, 0.1] }] }] })).toContain(
      "data.panes[0].boxes[0].box reaches outside the pane",
    );
    expect(bad("anatomy", { panes: [{ pane: 1, boxes: [{ box: [0, 0, 0, 0.5] }] }] })).toContain(
      "must have a width and a height above 0",
    );
  });

  it("takes joint point lists per figure", () => {
    const data = validateReport("anatomy", { panes: [{ pane: 0, figures: [[[0.1, 0.2], [0.3, 0.4]]] }] }, ctx);
    expect((data.panes as any)[0].figures).toEqual([[[0.1, 0.2], [0.3, 0.4]]]);
    expect(bad("anatomy", { panes: [{ pane: 0, figures: [[[0.1]]] }] })).toContain(
      "data.panes[0].figures[0][0] must be [x, y]",
    );
  });
});

describe("the other roles", () => {
  it("character: references, per-pane boxes and state rows", () => {
    const data = validateReport(
      "character",
      {
        references: [{ character: "Mara", sheet: "refs/mara.png", notes: ["suit patch on the left shoulder"] }],
        panes: [{ pane: 0, boxes: [{ character: "Mara", box: [0, 0, 0.5, 0.5] }] }],
        states: [{ label: "Suit patch", valuesByPane: { "0": "present", "4": "missing" } }],
      },
      ctx,
    );
    expect((data.states as any)[0].valuesByPane).toEqual({ "0": "present", "4": "missing" });
    expect(bad("character", { states: [{ label: "x", valuesByPane: { "9": "y" } }] })).toContain(
      "data.states[0].valuesByPane has the key '9'",
    );
    expect(bad("character", { references: [{ sheet: "x" }] })).toBe("data.references[0].character is required");
  });

  it("environment: the pane it compared with and the differences", () => {
    expect(
      validateReport("environment", { panes: [{ pane: 3, previous: 1, differences: [{ note: "valve moved" }] }] }, ctx),
    ).toEqual({ panes: [{ pane: 3, previous: 1, differences: [{ note: "valve moved" }] }] });
    expect(bad("environment", { panes: [{ pane: 3, differences: [{ box: [0, 0, 1, 1] }] }] })).toBe(
      "data.panes[0].differences[0].note is required",
    );
  });

  it("shot_grammar and framing: what the drawing shows", () => {
    expect(validateReport("shot_grammar", { panes: [{ pane: 0, shot: "MS", side: "left" }] }, ctx)).toBeTruthy();
    expect(bad("shot_grammar", { panes: [{ pane: 0, shot: "medium" }] })).toContain(
      "data.panes[0].shot must be one of ECU, CU, MCU, MS, WS, EWS",
    );
    expect(validateReport("framing", { panes: [{ pane: 0, shot: "CU", angle: "low" }] }, ctx)).toBeTruthy();
    expect(bad("framing", { panes: [{ pane: 0, angle: "tilted" }] })).toContain(
      "data.panes[0].angle must be one of low, eye, high, overhead, dutch",
    );
  });

  it("coverage: beats and the format checklist", () => {
    expect(
      validateReport("coverage", { beats: [{ beat: "Mara seals the hatch", panes: [0, 1] }], checklist: [{ item: "Pane numbering", status: "ok" }] }, ctx),
    ).toBeTruthy();
    expect(bad("coverage", { beats: [{ beat: "x", panes: [9] }] })).toContain(
      "data.beats[0].panes[0] is 9; it must be from 0 to 4",
    );
  });

  it("cold_read: a summary per pane, comparison rows added later", () => {
    expect(validateReport("cold_read", { panes: [{ pane: 0, summary: "A hatch, two figures" }] }, ctx)).toBeTruthy();
    expect(bad("cold_read", { panes: [{ pane: 0 }] })).toBe("data.panes[0].summary is required");
    expect(
      validateReport("cold_read", { comparison: [{ pane: 0, beat: "seal it", match: "partial" }] }, ctx),
    ).toBeTruthy();
    expect(bad("cold_read", { comparison: [{ pane: 0, match: "sort of" }] })).toContain(
      "data.comparison[0].match must be one of match, partial, mismatch",
    );
  });

  it("timing_sound: seconds and cues", () => {
    expect(
      validateReport("timing_sound", { panes: [{ pane: 0, seconds: 1.2, needed_seconds: 2.7, sfx: ["hiss"] }] }, ctx),
    ).toBeTruthy();
    expect(bad("timing_sound", { panes: [{ pane: 0, seconds: -1 }] })).toContain(
      "data.panes[0].seconds is -1; it must be from 0 to 3600",
    );
  });

  it("inventory: the required list and the audit", () => {
    expect(
      validateReport(
        "inventory",
        { required: [{ id: "T-1", name: "Wall clock", room: "ops", w: 0.3, d: 0.1, h: 0.3 }], audit: [{ id: "T-1", status: "missing", pane: 4 }] },
        ctx,
      ),
    ).toBeTruthy();
    expect(bad("inventory", { audit: [{ id: "T-1", status: "gone" }] })).toContain(
      "data.audit[0].status must be one of present, missing, wrong-room, wrong-size, extra",
    );
  });

  it("geospatial: nothing but a note (its checks are computed)", () => {
    expect(validateReport("geospatial", { note: "confirmed both route breaks" }, ctx)).toEqual({
      note: "confirmed both route breaks",
    });
    expect(bad("geospatial", { panes: [] })).toContain("unknown field data.panes; data takes only: headline, note");
  });
});
