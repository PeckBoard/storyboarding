# Writer Mode — Contract

Writer mode turns chapter text into a storyboard, then hands it to the
existing review flow unchanged. This file is the contract between the
core (src/), the prompts (src/prompt.ts, skill doc) and the page (page/).
Field and tool names here are binding; change them here first.

## Flow

```
sbr_start(mode="write", source=...)            status intake, phase ingest
  orchestrator: extract text → manuscript.md   (run_command / fetch_url); mkdir -p <work>/panes;
                probe the converter once      (`sh -c 'for t in magick convert ffmpeg; do command -v "$t"; done; true'`)
                                              (one `command -v` per tool: dash exits 127 at the first miss of
                                              `command -v a b c`); converter = the FIRST line's last path part
  sbr_manuscript_set                           phase → shot_plan
  orchestrator: plan the shots
  sbr_shot_plan_set                            phase → environment
  orchestrator/env builder: sbr_env_* commit   (existing tools, unchanged)
  orchestrator: sbr_draw_start(converter)      phase → drawing; plugin creates artist session
  artist: generate ONE image, end turn; next turn convert + sbr_pane_drawn
  sbr_pane_drawn (per pane)                    plugin sends next pane brief (with env summary) when that turn ends
  all panes drawn → plugin calls the set_panes path itself → phase review, round 1
  review findings → owner/orchestrator sbr_submit_change as today;
  in write mode the orchestrator asks the artist to redraw (sbr_redraw: ONE brief for all listed panes,
  no per-pane briefs) → sbr_pane_drawn per pane → one change recorded automatically
```

Review mode (`mode` absent or `"review"`) is the old behaviour, except the
generic usage-limit pause (see Watchdog Pauses), which applies to every run.

## Run Fields (types.ts)

```ts
mode?: "review" | "write";            // absent = "review"
source?: { kind: "file"; path: string } | { kind: "url"; url: string } | null;
artist_model?: string | null;          // write mode only; must be a codex: or grok: model
artist_session_id?: string | null;
manuscript_rev?: number;               // 0 until sbr_manuscript_set
drawn?: number;                        // panes drawn for the current shot plan
converter?: "magick" | "convert" | "ffmpeg" | null; // from sbr_draw_start; the artist is given ONLY it
owner_pause?: { kind: "artist_silent" | "usage_limit" | "orchestrator_stopped"; role: string; session_id: string;
                resume_status: "intake" | "reviewing" } | null; // a watchdog pause (any mode)
drawn?: number;                        // panes drawn for the current shot plan
```

In write mode `manuscript` is set to the folder-relative path the
orchestrator wrote (`<work>/manuscript.md`) by `sbr_manuscript_set`, and
`storyboard_source` is set to `<work>/panes/` (the artist's output dir).
`<work>` = `.storyboards/<run id>` (same work folder review mode uses).

New phases, inserted before `intake` in PHASES order, write mode only:
New phases, write mode only: `ingest` ("Ingest"), `shot_plan` ("Plan"),
`drawing` ("Draw"). PHASES order: ingest, shot_plan, intake, environment,
drawing, freeze, review, findings, fixes, re_review, close — so a write
run goes ingest → shot_plan → environment → drawing → review …
The page shows them only when `run.mode === "write"`.
## sbr_start Additions

- `mode`: `"review"` (default) | `"write"`.
- write: `source` required, exactly one of `{path}` (folder-relative, ext
  pdf/docx/odt/md/txt/html/epub) or `{url}` (http/https only, ≤ 2000
  chars, no credentials in the URL). `manuscript` and `storyboard_source`
  must be absent. `artist_model` required (must exist in models and start
  with `codex:` or `grok:`).
- review: `source` / `artist_model` must be absent; old rules apply.

## New Tools (orchestrator unless noted)

| Tool | Args | Effect |
| --- | --- | --- |
| `sbr_manuscript_set` | `{run_id, path, chars, title?}` | path = folder-relative .md the orchestrator wrote; plugin reads it (files-read, host `peckboard_read_file`) to check it exists, is non-empty and ≤ 1 MiB (core's read cap; was 2 MB); stores rev; phase → shot_plan |
| `sbr_shot_plan_set` | `{run_id, panes:[ShotPane]}` | strict validation, ≤ LIMITS.panes, plus the framing guard (Sequence Framing Checks); refused once the environment is committed (env_rev > 0); stores `shotplan/<run>:<rev>` (split per 250 KB); phase → environment |
| `sbr_draw_start` | `{run_id, converter?}` | requires env_rev ≥ 1 and a shot plan; `converter` (optional, `magick`/`convert`/`ffmpeg`) is what the orchestrator's one-time probe found and is stored on the run; creates artist session (artist_model), indexes it role `artist`, sends first pane brief; phase → drawing |
| `sbr_pane_drawn` (artist) | `{run_id, pane_id, path}` | path = folder-relative image under `<work>/panes/`, png/jpg/webp ≤ LIMITS.imageBytes; refuses another pane's current image (or the pane's own old one in a redraw); records it; the next pane brief goes out when the artist's turn ends; after the last one ingests all panes exactly as `sbr_set_panes` would (labels = pane ids, order = shot plan order) and starts round 1 |
| `sbr_redraw` | `{run_id, pane_ids:[], notes, restage?}` | write mode, after round 1: sends redraw brief to the artist; each following `sbr_pane_drawn` replaces the pane image; when all listed are redrawn the plugin registers ONE new storyboard revision (same `registerPanes` path as `sbr_set_panes`) and submits one change covering them (same path as `sbr_submit_change`). `restage` (see Sequence Framing Checks) amends listed rows as a new shot-plan revision |

`ShotPane`:
```ts
{ id: string;            // "S1-01", ≤ paneLabel
  beat: string;          // ≤ summary
  manuscript_span: { start: number; end: number }; // char offsets in manuscript.md
  shot: "ECU"|"CU"|"MCU"|"MS"|"MLS"|"LS"|"ELS"|"OTS"|"POV"|"INSERT";
  camera_id: string | null;   // leave null: derived from the env (below)
  room_id: string | null;     // leave null: derived from the env (below)
  cast: string[];             // env character ids
  props: string[];            // env item ids
  dialogue: { speaker: string; line: string }[];
  action: string;             // ≤ message
  prompt: string;             // image prompt, ≤ evidence
  motivation?: "reaction" | "insert" | "reveal" | "emotion_peak" | "pov" | "direct_address";
  camera_note?: string }      // set only by a restage (sbr_redraw), ≤ message
```

Room and camera are DERIVED, not re-planned: the shot plan is frozen once
the environment is committed, so `env.ts` `paneRoomCamera(model, index,
row)` fills a row's null ids from the latest committed environment model:
`camera_id` = `cam <pane index>` when the model has a camera for the pane
(cameras carry no id); `room_id` = the room the camera stands in
(`geometry/plan.ts` `roomOf`), else the room of the pane's cast positions
(the row's cast first). A row's own ids win. Used by `GET run` `shot_plan`
(the page's Shot plan Room column) and the artist's pane and redraw briefs
(`room <id> · camera <id>`). The stored plan is never rewritten.

The shot-plan `prompt` carries no speech balloons, captions, pane labels
or header bands, but DOES carry the in-world text the story or the style
notes require (name patches, signs, labels, screen text), spelled out
("chest patch reads 'M'").

## Artist Session

- Created by the plugin (sessions-orchestrate), model `artist_model`,
  system prompt `artistPrompt(run)` in prompt.ts.
- Each brief = one pane: shot plan row, style notes, the references list
  (character sheets by path), env camera/positions summary, previous
  pane id for continuity, and an "On model" line: per cast member the
  reference sheet whose file name contains the cast id (ids of 3+ chars)
  and the FIRST pane in plan order already drawn with them in it (its
  path under `<work>/panes/`), their canonical look. A redraw brief carries
  the same line per pane (the pane itself excluded). The artist generates
  ONE image with its native
  image tool, ends the turn (Peckboard copies it into
  `.peckboard/generated-images/`), then on the next turn converts it to
  ≤ 1 MiB JPEG at `<work>/panes/<pane_id>.jpg` and calls `sbr_pane_drawn`.
  Converter commands (`convertCommands`), each ONE plain command (no shell,
  so the owner can approve it 'always'): when `run.converter` is set, ONLY
  that one (the probe ruled the others out) and the artist is told it is
  the converter this machine has; when it is null, the fallback order
  `magick IN -resize 1600x1600> -quality 85 OUT` → `convert …` →
  `ffmpeg -y -loglevel error -i IN -vf "scale='min(1600,iw)':-2" -q:v 3 OUT`,
  try them in that order and remember the first that works. Either way
  `<work>/panes/` already exists (never mkdir).
- Style: greyscale line art unless the style notes in the references ask
  for colour (or another palette), then those. No speech balloons,
  captions, sound-effect lettering, pane numbers, pane labels, header bands
  or signatures: dialogue and captions live in the shot plan, and the
  plugin shows each pane's label and header itself, even when the style
  notes ask for them on the boards. The in-world text the style notes, the
  manuscript or the brief require (signs, name patches, labels, screens)
  IS drawn, spelled as the brief gives it.
- Watchdog: the image turn ends WITHOUT a tool call by design. Every turn
  end without `sbr_pane_drawn` gets `artistNudgeMessage(run, paneId)`
  (hand the image in if it exists, else generate it): the first after a
  brief is the normal image turn, the second a real nudge, the third
  (`LIMITS.artistIdleEnds` = 3) sets the run `needs-owner` with
  owner_reason "The artist has not handed in <pane> — open its session: it
  may be waiting for a command approval (approve magick/ffmpeg 'always'), or
  stuck" and NO further nudges (the plugin cannot see approval waits). Its
  next accepted `sbr_pane_drawn` returns the run to the status it had
  (`intake` while drawing) and drawing goes on. A turn that
  handed a pane in resets the count, and if a pane is still owed it is
  always sent something at that turn end: the next pane's brief in the
  first pass (briefs after the first go out here, not from
  `sbr_pane_drawn`), the continue message in a redraw (the plugin sends
  NO per-pane redraw brief). While the artist owes a
  pane, the orchestrator's silent turns count as waiting.
- `envSummary` for a pane brief = that pane's camera (position, yaw,
  pitch, field of view) and character positions/facing from the committed
  environment revision; omitted when the model has neither.

## Watchdog Pauses

Core's `session.agent.ended` gives only `{session_id, session_name,
is_worker, outcome: "completed"|"crashed", reason}`, so a command waiting
for the owner's approval is invisible. These watchdog pauses set the run
`needs-owner` with `owner_reason` (shown on the page as "Paused for you: …")
and `owner_pause` instead of failing it:

- the artist's third silent turn (above);
- a turn of ANY role (orchestrator, artist, environment builder, findings
  reviewer, reviewers; both modes) that ended `crashed` with a reason naming
  a limit (`limit`, `quota`, `usage`, or `rate` as a word): owner_reason
  "<Role name> hit a usage limit: <reason>". No nudge is sent and no idle
  turn is counted;
- the orchestrator's give-up (both modes): its prompt says "if the run truly
  cannot continue, say so with sbr_phase (note) and stop". A note in the
  phase the run is already in records `run.note_seq`; an orchestrator turn
  end whose last progress was such a note WHILE the run waits on it
  (`orchestratorHasWork`: live, no review batching or running, artist not
  owing panes) counts in `run.stall_ends`: the first is nudged, the second
  (`LIMITS.idleEnds`) pauses with kind `orchestrator_stopped` and
  owner_reason "the orchestrator stopped with the run waiting on it: <its
  note>". Real progress resets the count. So a run never idles in
  `reviewing` with nothing live.

While paused, that session's silent turns are not nudged or counted. When
the session the pause waits on makes progress (an accepted sbr_* call, seen
at its turn end; for the artist, at `sbr_pane_drawn`), the run goes back to
`owner_pause.resume_status`. A round-cap pause has no `owner_pause` and is
only lifted by a recorded change, as before.

A helper (environment builder, findings reviewer) that is given up on (its
second silent turn) now also messages the orchestrator, which otherwise
waits for it for ever: spawn a fresh one, or give up (→ the pause above).

## Sequence Framing Checks

A real run drew 54 of 116 panes as CU/ECU/MCU, 12 of the 14 opening tight
shots with the camera ~15° off the main character's facing (portraits, not a
film), and some cameras 0–0.14 m from a character. So:

- **Shot-plan guard** (`src/framing.ts`, run by `sbr_shot_plan_set` and by a
  restage). Tight = ECU, CU, MCU; a tight row with a `motivation` is exempt.
  Refused, naming the rule and the pane ids, when unmotivated tight panes are
  over `MAX_UNMOTIVATED_TIGHT_SHARE` (0.35) of all panes, more than
  `MAX_UNMOTIVATED_TIGHT_RUN` (2) in a row within one scene (scene = id prefix,
  `sceneOf`), or come before the scene's first MS or wider shot (MS, MLS, LS,
  ELS). The planner prompt states the rules and `motivation`.
- **Geometry** (`geometry/checks.ts` `checkFraming`). The pane's shot is the
  drawn one (framing, else shot_grammar report), else the shot plan's (write
  mode, via `geo.ts` `withPlan`); motivation comes from the plan row. The
  subject is the character nearest the camera; facing and camera yaw share
  the map's east-towards-south sense.
  - `lens_contact` (MAJOR, `framing`): tight pane, bearing subject → camera
    within `FRONTAL_DEG` (25°) of the facing, motivation not `pov` /
    `direct_address`. An ok fact is emitted for every other tight pane.
  - `frontal_run` (MAJOR, `shot_grammar`): `FRONTAL_RUN_MIN` (3) or more such
    panes in a row in one scene, one finding per pane listing the run.
  - `camera_inside` (MAJOR, `framing`): camera under `CAMERA_INSIDE_M` (0.3 m)
    horizontally from any character (no frontality is computed then).
  Fixes propose a restage. Review mode with no drawn shot: only
  `camera_inside`.
- **Reviewer briefs.** `shot_grammar` and `framing` (both modes) carry the
  sequence checklist: open each pane with its previous and next, check
  repeated tight frontal framing, unintended lens contact, unclear gaze
  target, hidden/cropped action, broken continuity across the cut; the `fix`
  is a concrete restage, the message starts with `RESTAGE:` when restaging is
  the fix; motivated close-ups are not density findings. In write mode their
  `panes[].shot_plan` is `{shot, motivation}` (null = none), and in a change
  review they are told to judge the cuts INTO and OUT OF each changed pane.
- **Restage on redraw.** `restage` maps a listed pane id to `{ shot?,
  motivation? (null clears), prompt?, camera_note? }`. The amended plan is
  checked by the guard (refused → nothing changes, no brief sent); otherwise it
  is stored as shot plan rev + 1, `run.shot_plan_rev` and `drawing.shot_plan_rev`
  move to it once the brief is sent, and the brief opens each restaged pane
  with a `- RESTAGE:` line (old → new shot, motivation, camera note). Pane ids
  and order never change, so the environment's pane indexes stay valid; move
  cameras with the env tools as before. The change review keeps scope ±1.

## Environment Builder in Write Mode

Before the panes are drawn (none registered), `sbr_env_get.panes` lists the
shot plan's rows: `{pane, index, id, label, scene, beat, shot, cast, props,
room_id, camera_id}` with `pane` = plan order (how they will be
registered), so positions and cameras are keyed per planned pane; the
geometry checks of `sbr_env_get` / `sbr_env_commit` run over the planned
panes too.

## Reviewer Briefs in Write Mode

Every reviewer's `sbr_brief` instructions add: speech and captions are not
drawn on purpose, so a missing speech balloon or caption is NOT a finding;
required in-world text may be drawn; pane labels, pane numbers and header
bands are rendered by the plugin, so one missing from the image is NOT a
finding even when the style notes ask for it. `dialogue`, `coverage` and
`timing_sound` also get each pane's shot-plan row in `panes[].shot_plan`
(`{beat, action, dialogue}`) and check attribution, coverage and timing
against those rows and the manuscript, not against text in the image.

## Findings Reviewer (Both Modes)

The orchestrator spawns it with `findingsReviewerMessage`'s prompt, whose
first instruction is `sbr_brief({ review_id, role: "findings_reviewer" })`.
That brief REGISTERS it (`session_index` role `findings_reviewer`,
`review_id: null`, like the environment builder), so its first look at a
pane (`sbr_pane_image`) is accepted — before, it registered only on its
first `sbr_ledger_update`, and the pane read its prompt asked for first was
refused (deadlock). The brief works on a finished review, refuses a session
that already holds another role, and returns the open `ledger` entries
(`ledger_id, pane, label, role, severity, status, message`), the panes, the
manuscript and references and its instructions (write mode adds: missing
balloons, captions, labels or header bands are resolved-by-evidence).
`sbr_ledger_update` still self-registers an unregistered caller.

## GET run Additions (page)

`run.mode`, `run.source`, `run.artist_model`, `run.artist_session_id`,
`run.drawn`, and `shot_plan: (ShotPane & { drawn: boolean; image: string |
null })[] | null` (current rev; `image` is the stored image id for `GET
image`, set by `sbr_pane_drawn`, the newest one during a redraw), plus
`manuscript_excerpt: string | null` (first 4000 chars), plus
`drawing: { shot_plan_rev, current, drawn: {pane_id: {path, sha, at}},
redraw: {pane_ids, notes, done, started_at} | null } | null`. All three
are null in review mode. Roles list includes the artist (role `artist`,
name "Artist", initials "AR").

## Core Implementation Notes

- Store: `manuscript/<run>` (path, chars, chars_read, bytes, title,
  excerpt), `shotplan/<run>:<rev>` header + `shotplan/<run>:<rev>:<n>`
  parts, `drawing/<run>` (the `drawing` object above).
- Every write tool requires `run_id` and refuses it when it is not the
  calling session's run, and refuses review-mode runs.
- Phase gates: `sbr_manuscript_set` in ingest/shot_plan;
  `sbr_shot_plan_set` in shot_plan/environment until the environment is
  committed (a re-plan before that makes a new rev; once `env_rev` > 0 it
  is refused — the environment's pane indexes follow the committed plan,
  so re-planning means cancelling and starting a new run);
  `sbr_draw_start` in environment.
- In write mode `sbr_set_panes` is refused, `sbr_phase` cannot set a
  write phase other than the current one, and `sbr_phase review` is
  refused until round 1 exists (the plugin starts it). In review mode
  `sbr_phase` refuses ingest/shot_plan/drawing.
- `ShotPane.id` is limited to letters, digits, `-`, `_`, `.` (it names the
  image file); spans are checked against the manuscript length as read.
- `sbr_start` schema requires only `folder_id` and `title`; the per-mode
  required fields are enforced in code.
- `sbr_pane_drawn` in drawing accepts only the pane the artist was briefed
  on; in a redraw only a listed pane. It refuses an image whose content
  sha equals the current image of any OTHER pane of the run (or, in a
  redraw, the pane's own previous image): the error tells the artist to
  hand in the newly generated one. Artist messages name the image by the
  file name its image tool reported; only if that is unknown the newest
  file in `.peckboard/generated-images/` created after the brief, checked
  by looking at it (that folder is shared with other sessions and runs).
- `sbr_pane_drawn` never sends the next pane brief itself (a per-turn
  provider would get it inside the tool result, draw the next pane in the
  same turn and end with nothing to wake it). The watchdog's artist turn
  end does: a turn that handed a pane in with one still owed always gets a
  message — the next pane's brief in the first pass, the continue message
  ("if you already generated <pane>, convert it and hand it in with
  sbr_pane_drawn; otherwise generate it now and end your turn") in a
  redraw. A brief or continue send that fails fails the run with the
  reason.
- A redraw's last hand-in checks the run status and the change limit
  BEFORE registering the new revision, and clears `drawing.redraw` only
  after the change is recorded, so a refused hand-in is retryable.
- The final review never starts while the artist owes panes (first pass
  or redraw).
- The artist prompt states the watchdog's real limit: the image turn is
  the first silent end after a brief; the third in a row pauses the run for
  the owner.
- Cancel stops the artist session too.

## Page

- New run form: Mode toggle (Review / Write). Write: Source = folder file
  picker (searchable dropdown, filtered to allowed extensions) OR URL
  text input (radio between the two), Artist model searchable dropdown
  filtered to codex:/grok: models; hide Manuscript and Storyboard source.
- Header: "Write" pill; phase bar includes Ingest / Plan / Draw.
- New overview tab "Shot plan": table of ShotPane rows, click → pane tab
  if drawn; manuscript span shown as excerpt on hover.
- Filmstrip shows placeholders for undrawn panes, filled as drawn.
- Artist reviewer-view (lens): current pane, drawn count, last image.
- Sessions: the environment builder's row shows "—" for its model: it is a
  subagent the orchestrator spawns, and the plugin never learns its model
  (it registers itself on its first sbr_env_* call), so the run model would
  be a guess.

- Dropdowns pick on the press, not only the click: the list delegates the
  click and remembers the pressed option, so a repaint between press and
  release (a poll, an options refresh) cannot swallow the first pick; the
  press never blurs the search box.
- The New run form does not prefer an un-limited model: core's
  `peckboard_list_models` exposes no usage-limit state.
