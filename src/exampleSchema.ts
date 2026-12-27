// The `example` argument of a finding (examples.ts), in a module of its own: the
// tool tables read it while they load.

export const EXAMPLE_SCHEMA = {
  type: "object",
  description:
    "How it SHOULD be, as a picture the artist gets with the fix. kind set: the set plan as this pane's camera sees it, with camera or positions corrected. " +
    "pose (anatomy): the right pose, with figures, cover and move as in sbr_pose. picture: the part (box) of another pane, or of a reference file of the run, that has it right. " +
    "words (only for text, order or sound): the exact words. note: what to take from it.",
  properties: {
    kind: { type: "string", enum: ["set", "pose", "picture", "words"] },
    note: { type: "string", description: "What to take from it, in one sentence (max 300 characters)." },
    camera: { type: "object", description: "set: this camera instead; what you leave out keeps the plan's value (x, y, z, yawDeg, pitchDeg, fovDeg, aspect)." },
    positions: { type: "object", description: "set: character id → { x, y, facingDeg, z, posture }." },
    figures: { type: "array", items: { type: "object" }, description: "pose: as sbr_pose takes them." },
    cover: { type: "array", items: { type: "array" }, description: "pose: outlines around the wrong part as it is drawn now." },
    move: { type: "object", description: "pose: a small thing out of reach, moved." },
    pane: { type: "integer", minimum: 0, description: "picture: the pane that has it right." },
    file: { type: "string", description: "picture: a reference file of the run instead of a pane." },
    box: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4, description: "picture: the part to look at, [x, y, w, h] in 0–1 coordinates." },
    words: { type: "string", description: "words: exactly what it should say, or in which order." },
  },
  required: ["kind", "note"],
  additionalProperties: false,
};
