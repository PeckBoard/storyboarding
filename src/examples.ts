// The example picture of a finding (docs/WRITER.md, Example Pictures): what the
// pane SHOULD look like, given by the reviewer with the finding itself and shown
// to the artist, the arbiter and the owner. Nothing is generated: it is drawn
// from the set plan or a mannequin, or it is a marked part of a picture that
// already shows it right.
//
//   guide/<run>:ex:<ledger id>  Example
//
// A finding a sweep linked (`SB-F010: …`) shares the example of its origin
// unless that one is about the origin's own pane.

import { GUIDE, paneCamera, poseArgs, setMockOf, setTry } from "./guides";
import { readFileBase64 } from "./host";
import { contentId, imageSize, mimeOf } from "./image";
import { type PoseGuide, drawPose } from "./mannequin";
import type { Op } from "./records";
import { getLedgerEntry } from "./records";
import type { MockObject } from "./setMock";
import { getDoc, getEnv, getImageMeta, getPanes, nowIso, putDoc, putImage, readImage, requireRun } from "./store";
import { isObjectSheet } from "./objects";
import { type EnvCamera, type EnvPosition, type ReviewerRole, type Run, LIMITS } from "./types";
import { argsOf, boxArg, isObj, onlyKeys, optString, paneArg, reqEnum, reqString } from "./validate";

export const EXAMPLE_KINDS = ["set", "pose", "picture", "words"] as const;
export type ExampleKind = (typeof EXAMPLE_KINDS)[number];

export interface Example {
  kind: ExampleKind;
  pane: number;
  /// What to take from it.
  note: string;
  /// The pane's image and the set plan it was given on.
  sha: string | null;
  env_rev: number;
  camera?: Partial<EnvCamera>;
  positions?: Record<string, Partial<EnvPosition>>;
  guide?: PoseGuide;
  /// `picture`: another pane as it was then, or a reference file.
  of?: { pane: number | null; label: string; path: string | null; sha: string | null; box: [number, number, number, number] | null };
  words?: string;
  by_session: string;
  at: string;
}

/// Roles whose findings are about text, order or sound: words can be their example.
const WORD_ROLES: readonly ReviewerRole[] = ["dialogue", "coverage", "timing_sound", "cold_read", "emotion"];

const HOW =
  'example shows what is right, as a picture: { kind: "set", note, camera?, positions? } the set plan as this camera sees it, with your correction; ' +
  '{ kind: "picture", note, pane or file, box } the part of another pane or of a reference picture that has it right';

function howFor(role: ReviewerRole): string {
  if (WORD_ROLES.includes(role)) return `${HOW}; or { kind: "words", note, words } the exact words, order or sound it should have`;
  if (role === "objects") return 'example is the object\'s sheet: { kind: "picture", note, file: "<its sheet path>", box? }, or, for an object without one, the pane that has it right: { kind: "picture", note, pane, box }';
  if (role === "anatomy") return `${HOW}; or { kind: "pose", note, figures, cover?, move? } the right pose, as sbr_pose takes it (measure it first with sbr_pose({ pane, figures }))`;
  return HOW;
}

const KEYS: Record<ExampleKind, string[]> = {
  set: ["camera", "positions"],
  pose: ["figures", "cover", "move"],
  picture: ["pane", "file", "box"],
  words: ["words"],
};

/// Check the `example` of a finding, or say how to give one. Null when it may be
/// left out (`required` false: a review that began before examples).
export function exampleArg(run: Run, role: ReviewerRole, pane: number, sbRev: number, raw: unknown, sid: string, required: boolean): Example | null {
  if (raw === undefined || raw === null) {
    if (!required || role === "cold_read") return null;
    throw new Error(`example is required, and nothing was saved. ${howFor(role)}`);
  }
  if (!isObj(raw)) throw new Error(`example must be an object. ${howFor(role)}`);
  const kind = reqEnum(raw, "kind", EXAMPLE_KINDS, "example");
  onlyKeys(raw, ["kind", "note", ...KEYS[kind]], `example (${kind})`);
  const panes = getPanes(run.id, sbRev);
  const own = panes[pane];
  const ex: Example = { kind, pane, note: reqString(raw, "note", 300, "example"), sha: own?.image ?? null, env_rev: Number(run.env_rev) || 0, by_session: sid, at: nowIso() };
  if (kind === "words") {
    if (!WORD_ROLES.includes(role) && paneCamera(run, pane)) throw new Error(`words show an artist nothing. ${howFor(role)}`);
    ex.words = reqString(raw, "words", LIMITS.fix, "example");
    return ex;
  }
  if (kind === "set") {
    if (role === "cold_read") throw new Error("the cold reader is not shown the set plan; give another pane as the picture");
    Object.assign(ex, setTry(raw));
    setMockOf(run, pane, ex.env_rev, ex.camera, ex.positions); // it can be drawn
    return ex;
  }
  if (kind === "pose") {
    if (role !== "anatomy") throw new Error(`a pose goes with an anatomy finding. ${howFor(role)}`);
    const meta = own?.image ? getImageMeta(own.image) : null;
    if (!meta || !(meta.width > 0)) throw new Error(`pane ${pane} has no image of its own to pose on; give a picture instead`);
    ex.guide = poseArgs(raw);
    const { problems } = drawPose(ex.guide, meta.width, meta.height);
    if (problems.length) throw new Error(`the pose of the example cannot be drawn: ${problems.join("; ")}`);
    return ex;
  }
  const box = boxArg(raw, "box", "example");
  const file = optString(raw, "file", LIMITS.path, "example");
  if (file) {
    if (raw.pane !== undefined && raw.pane !== null) throw new Error("example takes pane or file, not both");
    if (role === "cold_read") throw new Error("the cold reader reads the boards only; name a pane");
    const ref = run.references.find((r) => r === file) ?? run.references.find((r) => file.startsWith(`${r.replace(/\/+$/, "")}/`));
    if ((!ref && !isObjectSheet(run.id, file)) || file.includes("..")) throw new Error(`example.file must be a reference of the run: ${run.references.join(", ") || "it has none"}`);
    ex.of = { pane: null, label: file.split("/").pop()!, path: file, sha: storeReference(file), box };
    return ex;
  }
  const other = paneArg(raw, "pane", panes.length, "example");
  const p = panes[other];
  const sha = p.image ?? p.page_image;
  if (!sha) throw new Error(`pane ${other} has no image`);
  if (other === pane && !box) throw new Error("the same pane is no example of what is right: name another pane, or give a box around the part of this one that is right");
  ex.of = { pane: other, label: p.label, path: p.image_path ?? null, sha, box };
  return ex;
}

/// Keep a reference picture for the page; one too large is opened by its path.
function storeReference(path: string): string | null {
  const bytes = readFileBase64(path);
  if (!bytes.base64 || bytes.truncated || bytes.size > LIMITS.imageBytes) return null;
  const size = imageSize(bytes.base64);
  const sha = contentId(bytes.base64);
  if (!getImageMeta(sha)) putImage(sha, { mime: mimeOf(path), width: size.width, height: size.height }, bytes.base64);
  return sha;
}

const keyOf = (runId: string, id: string) => `${runId}:ex:${id}`;

export function exampleOp(runId: string, id: string, ex: Example): Op {
  return { op: "put", c: GUIDE, k: keyOf(runId, id), d: ex };
}

export function saveExample(runId: string, id: string, ex: Example): void {
  putDoc(GUIDE, keyOf(runId, id), ex);
}

function stored(runId: string, id: string): Example | null {
  const v = getDoc(GUIDE, keyOf(runId, id));
  return v && typeof v === "object" && typeof v.kind === "string" ? (v as Example) : null;
}

type EntryLike = { id: string; pane: number; message: string; provenance?: string };

/// The example of a ledger entry: its own, the one it shares with the finding
/// its sweep began at, or (a measured finding) the set plan itself.
export function exampleOf(run: Run, e: EntryLike): (Example & { from: string }) | null {
  const own = stored(run.id, e.id);
  if (own) return { ...own, from: e.id };
  const origin = /^(SB-F\d+):/.exec(e.message)?.[1];
  const shared = origin ? stored(run.id, origin) : null;
  if (origin && shared) {
    // The plan as THIS pane's camera sees it; a try was about the other one.
    if (shared.kind === "set" && paneCamera(run, e.pane)) return { ...shared, pane: e.pane, camera: undefined, positions: undefined, from: origin };
    if (shared.kind === "picture" || shared.kind === "words") return { ...shared, from: origin };
  }
  if (e.provenance === "computed" && paneCamera(run, e.pane)) {
    return { kind: "set", pane: e.pane, note: "the set plan as this pane's camera sees it", sha: null, env_rev: Number(run.env_rev) || 0, by_session: "", at: "", from: e.id };
  }
  return null;
}

export interface ExamplePicture {
  ledger_id: string;
  pane: number;
  kind: ExampleKind;
  note: string;
  from?: string;
  words?: string;
  /// A stored picture, or one drawn now.
  sha?: string;
  base64?: string;
  /// Where on that picture to look, 0–1.
  box?: [number, number, number, number] | null;
  of?: string;
  file?: string;
  left_to_right?: MockObject[];
}

export function drawExample(run: Run, e: EntryLike): ExamplePicture | null {
  const x = exampleOf(run, e);
  if (!x) return null;
  const base = { ledger_id: e.id, pane: x.pane, kind: x.kind, note: x.note, ...(x.from !== e.id ? { from: x.from } : {}) };
  if (x.kind === "words") return { ...base, words: x.words };
  if (x.kind === "set") {
    const tried = !!x.camera || !!x.positions;
    const rev = tried && getEnv(run.id, x.env_rev) ? x.env_rev : Number(run.env_rev) || 0;
    const m = setMockOf(run, x.pane, rev, x.camera, x.positions);
    return { ...base, base64: m.canvas.png(), left_to_right: m.objects };
  }
  if (x.kind === "pose") {
    const meta = x.sha ? getImageMeta(x.sha) : null;
    if (!meta || !x.guide) return null;
    return { ...base, base64: drawPose(x.guide, meta.width, meta.height).canvas.png() };
  }
  const o = x.of!;
  return { ...base, ...(o.sha ? { sha: o.sha } : {}), box: o.box, of: o.label, ...(o.path ? { file: o.path } : {}) };
}

/// One line per ask that has an example, for a brief. `planned`: the image is
/// made from the set plan as it was decided, so a try of another camera or place
/// no longer counts.
export function exampleLines(run: Run, asks: { ledger_id: string }[], planned = false, max = 6): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const a of asks) {
    const e = getLedgerEntry(run.id, a.ledger_id);
    const x = e ? exampleOf(run, e) : null;
    if (!e || !x || (planned && x.kind === "set")) continue;
    // Asks that share a picture need it once.
    const key = x.kind === "set" && !x.camera && !x.positions ? `set:${x.pane}` : x.from;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(x.kind === "words" ? `- ${e.id}: ${x.note}: “${x.words}”` : `- sbr_example({ ledger_id: "${e.id}" }): ${x.note}`);
    if (out.length >= max) break;
  }
  return out.length ? ["EXAMPLES from the reviewers: LOOK at each before you draw; it shows what is meant, not a style:", ...out] : [];
}

/// What a session is told with an example.
export function exampleAnswer(run: Run, e: EntryLike): Record<string, unknown> {
  const p = drawExample(run, e);
  if (!p) return { ledger_id: e.id, example: null, next: "This finding has no example picture; go by its text." };
  const { base64, sha, box, ...rest } = p;
  const img = sha ? readImage(sha) : null;
  const where = box ? `Look at the part [x, y, w, h] = [${box.map((v) => Math.round(v * 1000) / 1000).join(", ")}] of it, in 0–1 coordinates.` : "";
  return {
    ...rest,
    ...(box ? { box } : {}),
    next:
      p.kind === "words"
        ? "The words it should have."
        : p.kind === "set"
          ? "What this pane's camera should see: blocks for position, size and order only; characters are simple stand-ins."
          : p.kind === "pose"
            ? "The right pose. RED is the character's own RIGHT, BLUE their LEFT; grey is what is wrong now."
            : `${where} ${img ? "" : `The picture is too large to show here: open ${p.file} yourself.`}`.trim(),
    ...(base64 ? { _image_base64: base64, _image_mime: "image/png" } : img ? { _image_base64: img.base64, _image_mime: img.meta.mime } : {}),
  };
}

export function toolExample(args: any, context: any, runOf: (a: Record<string, any>, context: any) => { run: Run; role: string | null }): unknown {
  const a = argsOf(args, ["run_id", "ledger_id"]);
  const { run, role } = runOf(a, context);
  if (role === "cold_read") throw new Error("the cold reader judges the boards only");
  const id = reqString(a, "ledger_id", 40);
  const e = getLedgerEntry(run.id, id);
  if (!e) throw new Error(`${id} is not a ledger entry of run ${run.id}`);
  return exampleAnswer(requireRun(run.id), e);
}

export const EXAMPLE_LINES: string[] = [
  "- EVERY finding carries an `example`: a picture of how it SHOULD be, which the artist gets with your fix.",
  "  Without one it is refused and not saved. It costs no image: { kind: \"set\", note, camera?, positions? } draws",
  "  the set plan as this pane's camera sees it, with your correction; { kind: \"picture\", note, pane or file, box }",
  "  marks the part of another pane, or of a reference picture, that has it right. note says what to take from it.",
  "  The answer shows you the picture: LOOK at it. If it does not show what you mean, file the finding again with a better one.",
];

export function exampleBrief(role: ReviewerRole): string[] {
  if (role === "cold_read") return [];
  return [
    ...EXAMPLE_LINES,
    ...(role === "anatomy" ? ["  For a hand, limb or head: { kind: \"pose\", note, figures, cover?, move? }, the pose as sbr_pose takes it."] : []),
    ...(WORD_ROLES.includes(role) ? ["  For text, order or sound: { kind: \"words\", note, words }, the exact words, order or sound it should have."] : []),
  ];
}
