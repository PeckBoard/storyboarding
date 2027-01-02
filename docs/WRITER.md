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
  review findings → owner's fixes recorded by the orchestrator with sbr_submit_change (citing ledger_ids);
  in write mode, after triage, the plugin sends open RESTAGE entries to the artist itself (one redraw
  brief, no per-pane briefs; sbr_redraw({ ledger_ids }) re-sends) → sbr_pane_drawn per pane → one change recorded automatically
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
| `sbr_redraw` | `{run_id, ledger_ids:[], restage?: boolean}` | write mode, after round 1: OPEN ledger ids only (`pane_ids`/`notes` refused); the plugin derives the panes and builds the notes from the findings verbatim, then sends ONE redraw brief to the artist; each following `sbr_pane_drawn` replaces the pane image; when all are redrawn the plugin registers ONE new storyboard revision (same `registerPanes` path as `sbr_set_panes`) and submits one change covering them, carrying the `ledger_ids` (same path as `sbr_submit_change`). A `RESTAGE:` entry restages its row from the reviewer's fix (see Sequence Framing Checks). The plugin calls the same path itself for RESTAGE entries after triage |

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

## What the Artist Model Draws (1.15.1)

OpenAI's models refuse nudity, also when only hair, shadow or the crop hides it
(`sfwOnly` in `src/types.ts`). For such an artist the shot planner and the
environment builder are told to give anybody undressed ONE plain opaque cover and
to name it in the row and the look, and the artist and the fix desk (by its own
model) to draw it. Every painting session is told never to draw a sexual scene,
and to answer a refusal with plainer cover in the picture, once, never by
rewording. A refused picture is never passed to another provider. The New run form
says which it is beside the artist model (`artistNote` in `page/util.js`).

## Autonomous Runs (Both Modes, 1.10.0)

`settings.autonomous` (default true, also for a run from before 1.10.0, which
has no such setting): a run goes from start to finish without asking a person
anything. `false` keeps the owner's flow exactly as the other sections
describe it: where they say "the owner decides" or "pauses", an autonomous run
does what this section says. Code: `arbiter.ts` (the arbiter), `autopilot.ts`
(what comes next, replacements, limits, lost sessions), `report.ts`.

**No questions.** Every prompt, brief, message and nudge of an autonomous run
carries `AUTONOMOUS_LINE` (prompt.ts) and names neither the owner nor
`ask_user` anywhere else (`autopilot.test.ts` scans them all).

**The arbiter** (role `arbiter`): one session at a time, created by the plugin
(`startArbiter`), on `settings.arbiter_model`, else the model of the first
reviewer role that reads drawings, else the run's; never Fable. The queue is
not stored: `openCases` reads it off the ledger's digest rows, the threads and
the fix tickets.

| Case | When | Decision |
| --- | --- | --- |
| `finding` | a `needs-decision` entry (dispute, silence, originator gone, sent by the findings reviewer) | `fixed`, `resolved-by-evidence`, or `open` with `must_change` |
| `thread` | a thread nobody ruled (`owner`), also when the findings reviewer ends two turns without ruling | `choose` + `proposal_id`, or `no-change` (its findings then come one by one) |
| `conflict` | `sbr_fix_conflict` with two or more asks | `choose` + `keep`: those stay open, the others are settled |
| `fix_image` | a proposed ticket, while no review runs | `accept` or `reject` |

- `sbr_arbiter_next({})` answers one case: findings with evidence, fix and box,
  the proposal and counterargument, the discussion, panes and neighbours to
  open, manuscript lines, references, looks, camera, positions and computed
  checks. `sbr_arbiter_decide({ case_id, decision, reason, evidence, must_change?,
  proposal_id?, keep? })` must give back the case's `evidence` id, a hash of
  everything the case rests on; when that changed the call is refused and the
  case is offered again. A settlement needs a look at the pane
  (`sbr_pane_image`), an image decision a look at both the pane and the
  proposal (`sbr_pane_image({ pane, fix: "<ticket>" })`, arbiter only).
- **Independence** is checked on every call: the caller's index role is
  `arbiter`, it is the session `arbiter/<run>` names, it is no orchestrator,
  reviewer, builder, artist or fix desk of the run by the run's own records,
  and it neither filed, proposed, posted on nor debated the case. Its other
  tools are read-only: it cannot post, open a thread, record a change or be
  briefed.
- It cannot waive, name a severity, or decide what is not the case it was
  given. An entry is decided at most twice on the same evidence (pane image and
  environment); after that it stays open and is reported.
- Settled as `settled: { kind: "arbiter", by_session, rationale, evidence }`
  with a `decision` post by the arbiter. `open` stores `ruling`, which the next
  fix image or redraw asks for. The owner overturns it with `room/decide`;
  reopening stores the owner's note as the ruling. Re-filing on the same
  evidence needs a `counter`, as for an agreement.
- **Groups.** `sbr_arbiter_next` gives up to 8 findings that share a view or a
  problem (`same_view`: likely duplicates first, then the same pane and the
  next two; at most 3 panes), and `sbr_arbiter_decide({ decisions: [...] })`
  decides them in one call. Each is checked, decided and recorded by itself; a
  refused one does not hold up the others. Four groups a turn, twelve a
  session, then a fresh session. Only a decision counts as progress.
- **Likely duplicates** (`similar.ts`): the ledger links a finding to an entry
  only by a named `ledger_id` or the exact fingerprint (role, pane, first
  twelve words) and a sweep hit to its origin. The same problem filed by
  another role, on another pane or in other words gets its own id.
  `likely_duplicates` points the arbiter and the findings reviewer at up to
  five such entries (one names the other's id, or 60% of the words are the
  same within three panes). Nothing is merged, linked or hidden.

**Triage in batches** (`takeTriageBatch`): a findings reviewer's brief hands out
at most 40 untriaged entries, pane by pane, and a fresh session takes each next
batch (`run.triage`). Entries with a proposal are not triaged: they are being
settled. A session that stops part-way is asked for the rest, then replaced;
after two replacements what is left counts as open and the run goes on. It also
goes on after a resume, at once, and before the last review of a run past its
round cap. Originators are asked when the triage is done, once for everything
(`askOriginators`). An originator that only posts a note about a proposal gets
one turn for it, then it counts as silent.

**What a resume costs** (`backlog.test.ts`, the live shape: 1,130 open entries,
348 untriaged, nobody answering): 9 triage sessions (one turn each at best), 44
earlier sessions asked (2 to 3 turns each), 12 arbiter sessions with 34 turns
for 860 cases, and 11 reviewers for the last review.
The findings reviewer judges the drawings, so it runs on the model of the first
reviewer role that reads drawings (`drawingModel`), not on the orchestrator's
(1.10.1). A triage given up on another model than that one starts again by
itself, once, with its replacements counted anew.
A proposal nobody can answer (its originator has no session, or none of this
run) goes to the arbiter once the triage is done (`escalateUnowned`, 1.10.2).

**What comes next** (`advance`, at the end of every tick and turn end), once
the triage, the originators, the threads and the arbiter are done: every open
entry goes to the fix desk or the artist at once (`routeOpen`); a batch window
stays open while they and the arbiter work, so accepted images are ONE change;
then the change review.

**The end.** The run is `closing` once `roundCap` change reviews left a blocker
or major open, an entry regressed twice, nothing more can be fixed, or the
hard bound is reached (`reviewBound`: 4 + 2 × roundCap reviews; `createReview`
refuses more than two beyond it). A closing run starts no change review, fix
desk, redraw or thread. The arbiter clears its queue, one last review of every
pane runs if anything changed since the last review of every pane, and the run
closes: `status: "closed"`, `outcome: "clear" | "closed_with_open_findings"`.
That review's findings are recorded and reported, never sent round again, and
nobody is asked about what it no longer saw: the report says so per entry.

**The report**: `report/<run>` (counts, revisions, models, reviews, failed
roles) and `report/<run>:<n>`, 100 open findings a part, each with `why_open`;
the decisions are `arbiter/<run>:d:<n>`, 50 a part. A failed run gets a partial
one (`outcome: null`).

**Silent or lost sessions** are replaced by a fresh one with the resume brief
(resume.ts, `fresh…`), at most twice per role and round
(`run.replacements`; a reviewer's count is on its role, `replaced`):

| Session | After two replacements |
| --- | --- |
| reviewer | the role is `failed` and reported |
| orchestrator, artist | the run is `failed` |
| environment builder | the run is `failed` with no model committed; else the waiting thread ends unapplied |
| findings reviewer | the triage ends; entries stand as filed |
| fix desk, arbiter | what they did not do stays open and is reported |

From round 1 on the orchestrator only spawns reviewers and the findings
reviewer; any that has not shown up 5 minutes after it was asked for, the
plugin starts itself. A session that no longer exists, or shows no activity for
20 minutes (60 with a turn running), is treated as one more silent turn.

**A command approval** is visible after all: core's event tail
(`sessions-read`) shows a `question` with no `question-resolved`. The turn is
then not counted and the session not replaced (`run.approval_wait`). A
session's own `ask_user` looks the same but for the tool called before it, and
counts as silence.

**Usage limits** pause the run (`owner_pause.auto`). It goes on at that
session's next turn end that is not a limit, whoever started the turn: core
delivers a chat session's parked turn after the reset, and the plugin sends the
session a message every 15 minutes (core parks no subagent's turn). A deleted
session lifts the pause and is replaced. Others that hit a limit meanwhile are
told to go on.

**More fix rounds** (`rounds.ts`, 1.11.0): `sbr_resume({ run_id, more_rounds })`
(1 to 10) takes a stopped run, or one that closed with open findings, off its
way to the end (`run.extension`). Its last review is triaged like any other;
then each round:

1. A pane with open geospatial, framing or computed findings is one arbiter case
   (`plan`): `drawing` or `plan` is wrong. What the plan has wrong goes to a
   fresh environment builder in one job (`run.plan_job`); its commit is one
   change, and no image is made for those findings.
2. Everything open, whichever review found it, is one ticket per pane
   (`buildPaneTickets`, at most 24 asks). A pane with a RESTAGE, a finding with
   no box, a computed one or more than 4 asks is redrawn whole (`whole`).
3. The arbiter accepts an image that is better and names in `keep` the asks it
   does not fix; the others are fixed on its authority.
4. The change review covers the images and the plan.

No other review starts until a finished one's findings went to the fix desk
(`roundWaits`, 1.11.3), and a plan-or-drawing decision holds for later reviews
while the pane, its camera, its positions and the set are as they were.

In any autonomous run a finding a change review did not file again is proposed
as fixed only where something changed since it was last looked at
(`unchangedSince`, 1.11.3): the pane, one next to it, its camera or positions,
the set, the looks, or a recorded change that names the pane.
The run closes when nothing is open, after the rounds given, or when a round
left more than 90% of the findings open. An entry that regressed twice does not
end it.
**Fixes guided by pictures** (1.12.0; `guides.ts`, `setMock.ts`, `mannequin.ts`,
`raster.ts`): in these rounds a fix is painted from a picture of what is
expected, and judged against it.

- `sbr_set_mock({ pane, camera?, positions? })` draws what the pane's camera
  sees in the set plan: labelled blocks, characters as standing stand-ins, and
  the visible things from left to right. `camera` and `positions` try a
  correction out; nothing is saved, and it never makes a session part of a run
  (nor does `sbr_env_get` once a model is committed, 1.11.4). The environment,
  geospatial and framing reviewers look at it before they file, the arbiter
  before it says `drawing` or `plan`, the builder of a plan job before it commits.
- `sbr_pose` draws a body part as a mannequin from joints marked on the pane.
  Limb lengths are fixed shares of the standing height, so an arm that is
  marked longer than it can be is refused, with the numbers. The anatomy
  reviewer calls it with its finding's `ledger_id`
  (`guide/<run>:pose:<ledger>`), the fix desk with a body-part ticket.
- **Tickets.** A whole-pane ticket with a set finding carries `mock`. A pane
  whose only findings are body parts (at most 4, each with a small box) gets a
  `limb` ticket: the plugin writes `guides/<ticket>-guide.xpm`, `-put.xpm`,
  `-area.xpm` and, for a thing moved within reach, `-moved.xpm` (XPM: a plugin
  can write only text, and the host call takes at most 4 MiB of JSON; the PNM
  files used before 1.13.2 broke that limit on dark panes, where each dark
  sample is a six-byte escape). One command builds the plate
  (the enlarged crop with the mannequin over the wrong part), the desk paints
  one image from it, and `sbr_fix_proposed({ generated })` answers the command
  that puts it back with a soft edge. All other pixels stay the pane's.
- **The block-out** (1.13.0; `blockOut`, `figureIn`): a pane whose layout is
  wrong (a geospatial, framing or computed finding, or a set finding that covers
  more than an eighth of it) is not an edit of the old drawing, which keeps the
  old layout: it is painted OVER the set plan. The desk poses every character in
  the shot with `sbr_pose`; the plugin puts them into the block picture as
  mannequins, at the size and depth the plan gives them (so a rail passes in
  front of them), and writes it without labels (`guides/<ticket>-base.xpm`,
  openings as dark surfaces). A character left out, posed away from its place or
  with a limb that is too long is refused. The arbiter compares with that same
  picture. Measured on the live run: set objects 0.5 to 2.5% of the frame off,
  against 4 to 11% for edits of the old drawing.
- **When a round hardly helped** (1.13.6): what the newest review filed for the
  first time does not count against the fixes before it; the run closes early
  only when more than nine tenths of what was open before is still open.
- **What carries a body** (1.13.5; `restingOf`, `postureIn`): a position may say
  `posture` (standing, sitting, lying, floating) and `z`, the height of what
  carries the character. Without `z` they are ON the item they are placed on;
  without `posture` the shot row of a pane with one character decides. Before,
  a stand-in stood on the floor through a bed, and the live run's S1-01 was
  painted that way. The anatomy reviewer names what carries each body, and the
  arbiter answers the check `rests`.
- **A resume starts from the newest review** (1.13.5): unpainted tickets of an
  older fix round are dropped; the next round is made from newer findings.
- **Tries that learn** (1.13.4; `learned`, fixdesk.ts): one pane of the live run
  had nine images rejected, each for something else, because every image was made
  from nothing and a round knew nothing of the one before. As long as a pane's
  drawing is unchanged, a new ticket carries why its images were rejected over
  all rounds (`again`, `before`) and the last pose (`hint`). The arbiter may
  reject a whole-pane image as `nearly_right`, with the layout checks answered:
  the next ticket then has `start` and EDITS that image. After two failed edits
  of it, or when the pane's camera or places change, a try starts from the block
  picture again. Nothing stops the tries but the rounds and `PANE_IMAGES`.
- **Not asked twice** (1.13.4; `refused`): when the originator or the arbiter said
  that a finding is not fixed, it is not proposed as fixed again on that very
  image. Exceptions: a finding about the set when the pane's camera, places or
  plan changed, and one that compares panes (`comparesPanes`).
- A shot through a character's eyes (`POV`, motivation `pov`) has no
  `camera_inside` finding (1.13.4).
- **Which file is current** (1.13.3; `sbr_files`): an accepted fix stays in
  `fixes/` beside the rejected ones and `panes/` keeps the first drawing, so the
  folders do not tell. The tool answers pane label → file for a storyboard
  revision, on a closed run too, and for the run's own sessions writes
  `final-r<rev>.sh`, which copies them into a new folder `final-r<rev>/` and
  leaves out, by name, a file whose size is not that of the image the run holds.
- **Few points, not many findings** (1.13.1): a pane can hold two dozen findings
  that say one thing in many words, some of them against the set plan. The
  `plan` case therefore also covers set findings on a pane with a camera, and a
  `drawing` answer needs `must_change`: at most five short points that agree
  with the plan. The ticket (`points`) gives the artist those, the findings that
  are not about the layout (at most six), and only the ids of the rest. A
  finding that wants something the plan does not have makes the plan wrong, or
  is dropped, before anything is drawn. A reject may not ask for what the
  expected picture contradicts.
- **At most two images a pane and round** (`followUp`, `PANE_IMAGES`): a body
  part an accepted image left wrong (`keep`) or that waited for it (`rest`), or
  a rejected image once more, told what was wrong with it.
- **The arbiter** looks at `sbr_pane_image({ pane, guide: "<ticket>" })` besides
  before and after, and an accept must answer every `checks` question of the
  case with `{ ok, saw }`. One that is not ok makes the image a reject.
- **Words** (`wordCases`): open dialogue and coverage findings of a write run
  are one arbiter case per pane first. `words` replaces the row's action text
  in a new shot plan revision and settles them without an image.
- **Chosen panes, and no waiting** (1.25.7): `sbr_resume({ more_rounds: 1, only_panes })`
  fixes those panes once, then the run has its last review of every pane and closes by
  itself. `sbr_resume({ finish: true })` does the same without another fix, also for a
  run that waits after a trial.
- **A trial**: `sbr_resume({ more_rounds, trial_panes })` works at most 12 panes
  and then waits for the owner (`needs-owner`). It counts as no round; the next
  resume does the rest.

**The clock**: core's `timer.tick` hook (about every 30 s, not under
`PECKBOARD_NO_RESUME`) ticks every live autonomous run, so nothing waits for an
open page.

**`needs-owner`** is left for usage limits, storage errors and runs paused
before 1.10.0. Those never start by themselves, not even when their session
works again: they wait for a resume. One past its round cap then goes straight
to what is left of its triage, the arbiter's queue, one last review and the
close; no more fixes are made.

**GET run** carries `autonomy: { on, outcome, closing, arbiter: { session_id,
model, status, waiting, waiting_by_kind, current, decided, sessions, given_up },
report, reviews: { run, most }, replacements, approval_wait }`;
`part=report&from=` answers `{ rows, unsettled }` and `part=decisions&from=`
`{ decisions, decisions_total }`.

Live check: `scripts/verify-autonomous.mjs`.

## Watchdog Pauses

With `autonomous: false` (an autonomous run replaces the session instead,
above; a usage limit pauses both).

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

## Resuming a Run

`POST /api/plugin-ui/storyboarding/resume` `{ id, note?, model? }` (resume.ts;
a page route, owner only like `room/decide`: a request without the signed-in
user or made with a session's MCP token gets 401). Allowed when the run is
`needs-owner`, `failed` or `cancelled`; refused for `closed` (and a live run),
and for a run whose folder or frozen storyboard/environment revision (the
run's, or the current review's) is missing. `note` ≤ 2000 characters, kept
verbatim; `model` is checked against the catalog like `sbr_start`'s (no Fable).

The repair tool `sbr_resume` runs the same code for the owner's chat session
(Repair Tools); it says "Resumed (repair by session <id>)" where the text
below says "Resumed by owner".

1. **Taking stock** (`takeStock`): phase; the current review (batching or
   running, else the one the cancel stopped, else the newest); the roles that
   finished it (`clear`/`findings`, no sweep owed); each unfinished role's owed
   panes (`panesWithoutResult`) and sweep panes; the ledger's pending, disputed
   and escalated resolutions; the artist's owed panes or redraw; fix desk
   rounds with open tickets; a findings triage still open.
2. **Reviews**: a review the cancel stopped runs again (`running`; a review
   cancelled while batching batches again with its deadline now). In the
   current review every unfinished role (`queued`/`live`/`failed`/`stopped`) is
   set back to `live` (or `queued` if never briefed) with `idle_ends`, `nudges`
   and the progress mark reset; finished roles are not touched.
3. **Sessions**, each sent only what it owes: an unfinished reviewer in its own
   session; if that send fails (session gone) or it never had one, a fresh
   session for the same role (system prompt `briefPrompt`, indexed, recorded on
   the role) told only the panes it owes, never another reviewer's findings.
   The artist (`artistNextMessage`), the fix desk (ticket brief/nudge; gone →
   the round restarts as `stalled` through `startFixDesk`), the environment
   builder (phase `environment`) and the findings reviewer (phase `findings`
   with untriaged entries) the same way.
4. **Orchestrator**: a "Resumed by owner" brief (where things stand, the
   sessions the plugin already resumed, the owner's note verbatim). Its own
   session, unless it has none, the run failed because it could not be
   created/started/resumed, the send fails, or `model` is given: then a fresh
   orchestrator session (on `model`, recorded as `run.model`) gets the same
   brief, and the old one is terminated.
5. **Run**: status `intake` or `reviewing` by phase (`reviewing` whenever a
   review is batching or running); `owner_pause`, `owner_reason` and `error`
   cleared; the orchestrator's and every run session's silence counters
   restart from 0; `resumes[]` gets `{at, from_status, to_status, note, model,
   by, failed_reason?, owner_reason?}` (the stop reason moves here; 30 kept);
   activity "Resumed by owner: <note>".

The ledger is never written: its JSON is byte-identical before and after. The
pending-resolution counters (`nudges`, `dispute_ends`) live inside ledger
entries and are therefore left as they were.

Page: **Resume run…** in the run header and a **Resume…** button next to a
resumable run's row in the runs list open the dialog (`page/resume.js`): the
stop reason, a note textarea, the orchestrator model as a searchable dropdown
preset to the current model, Resume / Cancel, errors inline.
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

## Look Timeline (Both Modes)

A per-run document `looks/<run>` (`src/looks.ts`): per character id an ordered
list of look states

```ts
{ from_pane: number;   // 0-based pane index the state is in force from
  clothing, hair, face, cosmetics, damage, accessories, held_props, build_notes: string; // ≤ 600 each
  cite: string | null } // manuscript line/char span or quote CAUSING the change, ≤ 400
```

plus `rev` (committed revisions), `draft`, `committed` (copy at the last
commit), `dirty`, `edited_by`, `inherited_from`. `run.looks_rev` mirrors `rev`.

| Tool | Who | Effect |
| --- | --- | --- |
| `sbr_look_get({ run_id })` | any run session | draft + committed, `pane_count` |
| `sbr_look_upsert({ run_id, character, state })` | environment builder only (the orchestrator is refused) | add a state, or patch the one with the same `from_pane` field by field; refused when any state after the character's first has no `cite`; `from_pane` bounded like envTools' panes (shot plan rows in a write run, else registered panes) |
| `sbr_look_commit({ run_id })` | environment builder only (the orchestrator is refused) | draft → committed, `rev + 1`; refused with an empty draft |

- The state in force at pane i is the last one with `from_pane ≤ i`.
- Gates: write mode `sbr_draw_start` needs `rev ≥ 1` when any shot-plan row has
  cast; review mode `sbr_phase review` (round 1) needs it when the committed
  environment has characters AND a reference file name contains `sheet` or a
  character id (3+ chars). Otherwise lenient.
- Artist pane briefs and redraw briefs carry `- Look (draw EXACTLY this; …)`:
  per cast member the committed state in force for that pane.
- The character reviewer's `sbr_brief` adds the rule (identical until a cited
  state changes it; otherwise a finding citing the state), one line per pane in
  scope with the states in force, and `looks: { [pane]: { [character]: state } }`.
- Prompts: the environment builder builds it after the model (both modes).

## Build and Height Check

The character report's `panes[]` rows take an optional
`heights: [{ character, top, bottom }]` (0–1 of the pane height; rows, since
the report field language has no object maps). `geometry/checks.ts`
`checkHeights`: for each pair of characters the pane camera projects whole
(in frame, not cut by the top or bottom edge) with drawn heights for both,
compare drawn ratio with projected ratio (model heights and positions);
`|drawn/projected − 1| > HEIGHT_TOLERANCE` (0.12) → MAJOR `height_mismatch`,
role `character`, id `height_mismatch:<pane>:<a>:<b>`. The engine re-runs on a
character `sbr_report`, and the character brief's `geo` block shows these facts.

## Reference Library (Export / Import)

`src/library.ts`. The plugin has `files-read` but no file-write capability, so
(no new capability was added):

- `sbr_export({ run_id, name })` (orchestrator) and `POST export {id, name}`
  (page) build the library, check it with the import validator, keep it in the
  store (`library/<folder>:<name>`) and answer `{ name, path, json }`; the
  orchestrator writes `json` to `path` =
  `.storyboards/library/<name>/library.json` with its own `write_file`.
- Library JSON (`format: "storyboards-library"`, `version: 1`): `name`,
  `source_run_id`, `chapter_title`, `exported_at`, `cast[{id, name, heightM,
  colour, build_notes}]`, `looks{id: {final, timeline}}`,
  `canonical_panes{id: [{from_pane, pane, path}]}` (first pane per state with
  the character in it, an image path, and no open BLOCKER/MAJOR ledger entry),
  `references`, `reference_sheets`, `style{references, notes}`, `environment`
  (sbr_env_upsert shape: rooms, walls, doors, items, characters, set_states;
  set/door states at their FINAL value keyed `"0"`, moved items at their last
  position, no positions or cameras) or null. Paths stay folder-relative.
- `sbr_start({ …, inherit })` (+ New run form "Inherit library", options from
  `GET files` `library_options`: kept libraries plus `.storyboards/library/*/
  library.json` found in the listing): loads the kept library, else reads the
  file; validates strictly (unknown keys, ids, paths, heights, env rows via
  `applyEnvPatch`); refuses an unknown name before anything is created. Seeds:
  references merged, `run.inherited_from`, environment as DRAFT r1 (env_rev
  stays 0; cast heights win), looks draft with each character's final state at
  pane 0, cite `inherited from <name>` (not committed: the builder extends and
  commits).

## Page: Looks and Export

- Overview tab "Looks" (both modes): per character a horizontal track of state
  cards (from pane, summary, cite); a card opens its pane (before the panes are
  registered, its shot-plan row). Committed shown, else the draft (marked).
- Header "Export": a name field under the header; the answer's path is shown
  with a note that the orchestrator writes the file.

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
`sbr_ledger_update` still self-registers an unregistered caller. Each ledger
row also carries `originator_role` and `pending_resolution`. The findings
reviewer TRIAGES; it never sets a final status: its `fixed` and
`resolved-by-evidence` (and `open` on a needs-decision entry) become a
pending resolution its originator must agree to (Originating-Reviewer
Agreement); only `needs-decision` applies at once.

## The Orchestrator Does Not Decide (Both Modes)

The owner's rule: the orchestrator orchestrates, it does not decide. It has no
say over whether a finding is valid, how serious it is, whether it is fixed or
whether a fix is acceptable. Enforced in code:

- `sbr_ledger_update`: orchestrator refused ("the findings reviewer or the
  owner decides"); the findings reviewer's statuses are proposals to the
  finding's originator (only its agreement or the owner resolves), the owner
  settles needs-decision on the page (`POST room/decide`) or via `ask_user`.
- What a finding asks for can be corrected (1.24.6): `sbr_ledger_update` with
  status open and `fix`, by the findings reviewer or the session that filed it.
  `correctFix` (fixdesk.ts) puts the text on the newest finding, on a ruling and
  on undecided tickets. A `note` with an unchanged status is not stored, and the
  answer says so: SB-F4205 kept asking for a palm prompt that three sessions had
  agreed to drop.
- `sbr_room_post`: the orchestrator may post a `note` only (mediation:
  questions, summaries, invitations by mention); proposal, counter,
  evidence, agree and disagree are refused.
- `sbr_report`: orchestrator refused, also as an amend; the findings reviewer
  keeps the amend (cold-read comparison rows).
- `sbr_fix_accept`: refused to every session; only the page's
  `POST fix/accept` / `fix/reject`. Fix desk conflicts still go to
  needs-decision.
- Look timeline (`looks.ts` `WRITERS`): environment builder only.
- `sbr_redraw({ run_id, ledger_ids, restage? })`: every id must be an OPEN
  ledger entry on a pane; the panes are derived from them and the artist's
  notes are built from each entry's latest finding, verbatim:
  `<id> (<role>, <severity>, <label>): <message> Fix: <fix>`. `pane_ids` and
  `notes` are refused. `restage` is a boolean: a `RESTAGE:` entry restages
  its row from the reviewer's fix (`camera_note` = the fix verbatim, `shot` =
  the first shot size token in it); `true` with no RESTAGE entry, or an
  object, is refused.
- Routing after triage (`maybeAutoFixDesk`): once the findings reviewer has
  set every open entry, area fixes go to the fix desk and, in write mode,
  open RESTAGE entries go to the artist as one redraw (`autoRedrawRestage`),
  with no orchestrator step. Review mode leaves open entries for the owner
  and the fix desk. `sbr_redraw` stays for re-sending.
- `sbr_submit_change` from the orchestrator must cite `ledger_ids` (open or
  needs-decision, on the named panes) when those panes have such entries.
  The ids are stored on the change; neither they nor the summary change a
  status.
- `sbr_phase` notes are progress text: while a review runs/batches or an
  entry is open or needs-decision, a note containing a term of
  `ORCHESTRATOR_JUDGEMENT_TERMS` (whole words, case-insensitive, simple
  inflections) is refused: "the orchestrator does not judge findings; the
  findings reviewer or the owner decides".
- Prompts: the orchestrator's rules open with "You orchestrate; you never
  decide. …" (also in the kickoff); the findings reviewer's brief tells it to
  decide on evidence alone and ignore orchestrator commentary; the
  needs-decision relay quotes the entry verbatim with no opinion.

## Fix Desk (Both Modes)

Reviewers (any model) file findings with a `box` and a `fix`; they do not
draw. The fix desk (`src/fixdesk.ts`) paints area-only fix images.

- **Start.** After a review is done, when the findings reviewer's turn ends
  with progress AND its triage is complete (watchdog `helperEnded` →
  `maybeAutoFixDesk`: newest done review with findings, nothing batching or
  running, no round yet, `untriaged()` empty — every ledger entry the review
  found that is still `open` has been set by `sbr_ledger_update` since,
  tracked in `review.triaged` by `noteTriaged`; otherwise an activity line
  "Fix desk waits for triage"), or when
  the orchestrator calls `sbr_fix_desk_start({ run_id, review_id? })` (no
  triage wait; also
  restarts a `stalled` round). ONE session per review round, role
  `fix_desk` (`session_index` carries the review id), model
  `settings.fix_model` else, in write mode, `run.artist_model`. Review mode
  without `settings.fix_model` → round `skipped` with an activity note.
- **Settings.** `settings.fix_model` (codex:/grok: only, like the artist);
  `settings.fix_severities` (case-insensitive, stored upper case; default
  `FIX_SEVERITIES` = BLOCKER, MAJOR, MINOR — the owner's default is ALL open
  findings; narrow it to e.g. `["blocker","major"]`).
- **Tickets.** Built when the round starts, from the review's findings
  (latest per ledger id): ledger entry still `open` (never
  resolved-by-evidence, needs-decision, waived or fixed), severity in
  `fix_severities`, a `box`, not computed, not
  `RESTAGE:` (also `SB-Fnnn: RESTAGE:` from a sweep) — RESTAGE goes to
  the artist (write mode: `autoRedrawRestage` right after the triage). Grouped by pane label into ONE ticket per pane with the
  merged asks `{ledger_id, role, severity, message, fix, box}` and the
  padded pixel rects (box ± 4 % of the pane, clipped). Panes cut from a page
  image or of unknown pixel size get no ticket. What was left out is in
  `round.notes` and the activity line.
- **Per ticket** (one per turn, like the artist): brief → `sbr_pane_image`
  → generate ONE edited image of the whole pane → end turn → next turn
  composite ONLY the rects onto the ORIGINAL (`compositeCommands`, the run's
  converter first, else magick → convert → ffmpeg; one plain command each):
  magick/convert `ORIG ( EDIT -resize WxH! ) ( -size WxH xc:black -fill white
  -draw "rectangle …" -blur 0xσ ) -composite -quality 90 OUT` (mask inset by
  the feather width so the ramp stays inside the padded rect); ffmpeg
  `drawbox → gblur → maskedmerge`, the same soft mask (hard-edged crops until
  1.14.1). A pane whose last images were rejected because the patch showed
  (`showsPatch`) gets a NO PATCH ticket: the edited image is taken whole, and the
  arbiter is told to look for anything else that changed. Output
  `.storyboards/<run>/fixes/<ticket>.jpg`; the brief says to `mkdir -p` the
  folder once. Then `sbr_fix_proposed({ ticket_id, path })`.
- **Proposal check.** Under `<work>/fixes/`, jpg/png, ≤ 1 MiB, exactly the
  original's pixel size, not the original's sha. `src/image.ts` reads
  headers only (no PNG inflate / JPEG decode in the wasm plugin), so pixels
  outside the rects are NOT verified: `verified_outside: false` is stored
  and the page says so. `changedOutside()` is the pure check for decoded
  rasters, for when a decoder exists.
- **Conflicts.** `sbr_fix_conflict({ ticket_id, ledger_ids, note })`: those
  entries → `needs-decision` and leave the ticket; no asks left → ticket
  `conflict`.
- **Watchdog** (`fixDeskEnded`): a turn with progress gets the next
  ticket's brief (never from inside a tool call) or the continue message; a
  silent turn is nudged; the third silent turn in a row (`FIX_IDLE_ENDS` =
  `LIMITS.artistIdleEnds`) stops the round (`stalled`) and tells the
  orchestrator. The run is not paused. While a round is `working` the
  orchestrator's silent turns count as waiting (`orchestratorHasWork`).
- **Decide.** Owner only: `POST fix/accept {id, ticket_id}`, `POST fix/reject
  {id, ticket_id, note?}`. `sbr_fix_accept` is refused to every session (the
  orchestrator orchestrates, it does not decide).
  Accept refuses a pane whose image changed since the proposal, registers a
  NEW storyboard revision with the fixed pane (`registerPanes`, all other
  panes as they were; write mode also updates `drawing.drawn`), and records
  the change: the first accept calls `submitChange` (scope ± 1); every later
  accept of the same round while that change review still batches JOINS that
  change (panes, summary, `sb_rev`) and widens the review's scope ± 1, so the
  round is ONE change. Reject closes the ticket; its findings stay open.
  Accepting is the OWNER's decision: every ask's ledger entry is set `fixed`
  on the owner's authority through the agreement gate (an owner decision on
  its room channel, with the rationale "the owner accepted fix …"). No
  session can accept (`sbr_fix_accept` is refused to all). Tickets skip an
  entry with a pending resolution.
- **Store.** `fixdesk/<run>` `{review_ids}`; per round a head
  `fixdesk/<run>:<review>` (`FixRound` without its tickets: `{status:
  working|done|stalled|skipped, model, session_id, current, notes, change_id,
  layout: 2, shards}`), index shards `fixdesk/<run>:<review>:idx:<n>` `{rows:
  {tid}[]}` and one record per ticket `fixdesk/<run>:<review>/<tid>`;
  `getRound` answers the same `FixRound` with `tickets` (Storage and
  Identity). Ticket status queued → briefed → proposed → accepted | rejected,
  or conflict.
- **GET run** adds `fix_desk: { rounds, model }`. Roles list adds `fix_desk`
  ("Fix desk", "FX").
- **Page.** Pane view: a "Proposed fix" chip ("Fix ticket" before a
  proposal) opens the fix view (`page/fixes.js`): Before / After toggle, the
  padded rects numbered over the image, the merged asks by role (severity,
  ledger id, fix), conflicts, and Accept fix / Reject while proposed.

## Example Pictures (Both Modes, 1.14.0)

Every finding carries an `example` of how the pane SHOULD look
(`src/examples.ts`). `sbr_finding` refuses one without it, before anything is
stored. Nothing is generated for it:

- `set`: the set plan as this pane's camera sees it, with the reviewer's own
  camera or positions tried in it.
- `pose` (anatomy only): the right pose, as `sbr_pose` takes it; an impossible
  one is refused.
- `picture`: a marked part of another pane, or of a reference file of the run.
- `words`: only for roles whose subject is text, order or sound, or where the
  set plan has no camera for the pane.

It is stored with the finding, in the same write
(`guide/<run>:ex:<ledger id>`); filing the finding again replaces it. A finding
a sweep linked shares its origin's example (a `set` one as the plan from its own
camera), and a computed finding has the set plan itself. The artist's brief
names the examples, the arbiter's case too, and `sbr_example({ ledger_id })`
shows one. An image that is made from the decided set plan is not told about a
`set` example: what the plan should be was settled before it.

Only a review that STARTED on 1.14.0 or later asks for them (`review.examples`):
the sessions of one under way have the tools they began with. The cold reader
may give one but need not.

## Pane History (Both Modes, 1.14.0)

`GET history?id=&pane=` and `sbr_history({ pane, version?, picture? })`
(`src/history.ts`) list every image of a pane: its first drawing, every image
the fix desk handed in with who decided on it and why, and any other redraw. It
is derived from the fix tickets, so it covers earlier runs too, and it reads
only the pane's own tickets (a ticket's id names its pane). `GET guide?id=&ticket=`
draws again what a fix image was compared with, on the set plan of then
(`ticket.guide_env`; before 1.14.0 the review's, which the page says).
`picture: "given"` is the file the artist really painted over.

The page's **Pane history** tab (`page/history.js`) shows before / expected /
after, the strip of versions, the findings with their examples, and why each
version was accepted or rejected.

**Use version n** (`POST version/use { id, pane, version, sha }`, 1.15.0, owner
only, `useVersion` in `src/userActions.ts`): the owner makes any version the
pane's drawing, whatever the arbiter said of it: a new storyboard revision with
that image. What it was asked to fix is fixed on the owner's word; findings an
earlier choice had settled, and this version does not carry, open again. Only
while the run stands still (closed, cancelled, failed or paused). The choices are
kept in `guide/<run>:chosen:<pane>`.

## Asking About a Pane (Both Modes, 1.14.0)

`POST ask { id, pane?, question? }` (owner only, `src/ask.ts`) opens the run's
**storyboard guide**: one chat per run, on the run's model, that looks up the
history, the examples, the room and the sessions' own chats, looks at the
images, and explains. Its role is `guide`. It has no part in the run: its turn
ends are ignored, it is messaged also while the run is paused or closed, and it
cannot post in the room, open a thread or decide anything.

`sbr_owner_finding` (the guide only, after the owner said yes; `owner_said`
carries their words) files what the owner saw: an open entry with provenance
`owner`, an example picture, and no originator session, so nobody of the run
can close it by agreeing; the arbiter decides on its fix. It needs no triage and
is worked on in the next fix round.

## Issue Sweep (Both Modes)

A finding on pane N usually repeats nearby (`src/sweep.ts`).

- Every `sbr_finding` (any review kind) except the cold reader's, a
  computed one or a linked one opens a sweep (one per ledger id per role per
  review); the answer carries `sweep: {finding_id, ledger_id, panes, next}`.
- Window per side: N-3…N-1 and N+1…N+3, bounded by the run. `same: true` at
  M extends that side's limit to M ± 3 (bounded); a side ends when every
  pane of its window is answered (three clean panes past the last hit) or at
  the edge. Example (tested): hit at 54 → 51–53, 55–57; hit 56 → right to
  59; hit 53 → left to 50; clean 55, 57, 58, 59 → right done.
- `sbr_sweep({ review_id?, finding_id, pane, same, note?, box? })`: only an
  owed pane (error lists the owed ones; an answered pane is refused). A hit
  records a LINKED finding on M: same role and severity, message
  `<origin ledger id>: <message>`, `fix` copied, `box` from the call,
  `sweep_of` = origin ledger id; it enters the ledger like any finding. Sweep
  panes may lie outside a change review's scope.
- `sbr_report` is refused while the role owes sweep panes (the error lists
  them per ledger id) — the first report and any later one. `sbr_pane_done`
  does not answer a sweep; its answer carries `sweep_owed` as a reminder.
- An owed sweep holds the review open: `syncSweepOwed` keeps
  `RoleState.sweep_owed` (panes owed) in step, and `settleRole` does not
  finish a role while it is above 0 — a role that finished and then files a
  finding goes back to `live`. At its turn end the watchdog does not
  `finishWithReport` it; it nudges it naming the owed panes per ledger id
  (`roleNudgeMessage` `sweeps`) and fails it on the usual nudge / silent-turn
  limits, which releases the review.
- Every reviewer brief except the cold reader's carries `SWEEP_LINES`.
- Store: `sweep/<run>:<review>` `{items: [{finding_id, ledger_id, role,
  origin, severity, message, fix, left: {limit, hits}, right, answers}]}`.

## Issue Threads (Both Modes)

Sessions of a run debate a disagreement (environment, placement, object,
camera, look, art fix) until it is decided what change happens
(`src/threads.ts`). The orchestrator only reads them.
Since 2.0.0 the threads are the CHANGE debates and the run room's finding
channels are the record: every thread post and decision is mirrored as a
plugin post on its linked ledger channels (`general` for a pane-only thread),
and the `sbr_thread_*` tools work as before. A thread decision decides what
CHANGE happens, never a finding's status: its entries stay unresolved until
their originator agrees (or the owner decides). The environment builder's
commit is CHECKED against the decided patch (`commitMismatch`: applying the
patch again to the committed model, or the decided look state against the
committed timeline, must change nothing); a commit that does not contain it
is not recorded as the thread's change (`threads_applied[i].refused`), the
thread stays decided, the builder is sent the exact patch again and the
finding channels say so.

| Tool | Who | Effect |
| --- | --- | --- |
| `sbr_thread_open({ run_id?, ledger_ids?, pane?, topic, question, invite })` | any run session but the orchestrator | topic `environment\|placement\|object\|camera\|look\|art`; at least one ledger id or a pane; `invite` = roles present on the run (`runRoleSessions`: environment_builder, the current else latest review's reviewers, findings_reviewer, newest fix desk, artist); unknown/absent roles and `orchestrator` refused. The opener is a participant. Each invitee is woken (orchestrateSend) with the brief and how to post |
| `sbr_thread_post({ thread_id, stance, text, evidence, proposal?, proposal_id? })` | active participants (orchestrator refused) | `propose` with a `proposal`; `agree` / `object` with a `proposal_id` |
| `sbr_thread_rule({ thread_id, proposal_id \| null, reason })` | findings reviewer, not a participant, only a thread sent to it | a proposal → `ruled`; `null` → owner |
| `sbr_thread_get({ run_id?, thread_id? })` | any run session, orchestrator included | list, or one thread with `apply_instructions` once decided |

- **Proposals** (validated against the env draft, else the committed model):
  `{kind:"env", patch}` (sbr_env_upsert fields; every id must already exist —
  rows, walls, `remove` lists and position character ids; then `applyEnvPatch`);
  `{kind:"placement", pane, character, x, y, facingDeg}`; `{kind:"object",
  item, …item fields}` (a new item id is allowed, its room must exist);
  `{kind:"camera", pane, …camera fields}`; `{kind:"look", character, state}`
  (`state.cite` required, `parseLookState`); `{kind:"art", ledger_ids, text}`.
  Each is stored with readable diff `lines` (`items CT-1: x 1 → 3`), panes,
  items and set states.
- **Rounds.** A round ends when every active participant has posted since the
  last one ended (`round_posted`). **Decided** when every active participant's
  latest stance is agree with (or propose of) the same proposal
  (`consensus`). `THREAD_ROUND_CAP` = 4: after round 4 still split, or with
  fewer than two active participants, the findings reviewer is messaged to
  rule; if it is a participant, or there is none, or it rules `null`, the
  thread goes to the OWNER: linked entries → `needs-decision`, page route
  `POST thread/decide {id, thread_id, proposal_id | "none"}` (a proposal
  reopens those entries and applies it; `none` closes the thread).
- **Silent participants** (watchdog `threadsEnded`, every run session's turn
  end): a participant that owes the current round a post and did not post in
  that turn is nudged; the next such turn end drops it from the vote (noted in
  the thread), then the vote is re-evaluated.
- **Outcome routing** (no orchestrator step): env/placement/object/camera →
  the environment builder (`run.env_session_id`) is sent the exact
  `sbr_env_upsert` + `sbr_env_commit`; look → `sbr_look_upsert` +
  `sbr_look_commit`. The next commit of that kind records ONE change
  (`submitChange`, `env_touched` for env, `thread_id` + the thread's
  `ledger_ids`, panes = proposal panes ∪ thread pane ∪ ledger panes) and the
  thread becomes `applied` (no panes registered yet → applied, no change).
  No environment builder → the orchestrator is told to spawn one with a fixed
  prompt (`sbr_thread_get` → apply). Art, write mode → `redrawLedger` of the
  open linked entries with `Decided in issue thread <id>: <text>` appended to
  the notes verbatim; its change carries `thread_id` and marks the thread
  applied. Art, review mode → queued/briefed fix desk asks of those entries
  get the decided text as their `fix` (and `buildTickets` uses it later);
  applied at once.
- **Status:** open → decided | ruled | owner → applied (or closed: owner chose
  no change). An open thread or a decided one not applied yet counts as
  waiting for the orchestrator (`threadsBusy` in `orchestratorHasWork`).
- **Prompts:** reviewers (not the cold reader) and the findings reviewer get
  `THREAD_LINES`; the findings reviewer also how to rule; the orchestrator's
  rules say it reads threads only.
- **Store:** `threads/<run>` `{ids}`, `threads/<run>:<id>` `Thread`.
- **Page:** tab "Threads": per thread question, linked entries, participants
  (dropped marked), proposals as diffs, posts with stance and evidence,
  status, and Choose / No change buttons when the owner decides.

## Run Chat Room (Both Modes)

One persistent room per run (`src/room.ts`): a `general` channel plus one
channel per ledger entry (`SB-F010`, …). Members: every run session
(reviewers, findings reviewer, environment builder, fix desk, artist) and the
orchestrator as MEDIATOR; the cold reader is never a member.

| Tool | Who | Effect |
| --- | --- | --- |
| `sbr_room_post({ run_id?, channel, kind, text, evidence?, proposal?, mentions? })` | run sessions but the cold reader; the orchestrator `note` only | `note`, `evidence` (any channel); on a finding channel `proposal` (`{ status: fixed \| resolved-by-evidence \| open }`, or `{ withdraw: true }` by its proposer), `counter` (a reply to the stored rationale), `agree` / `disagree` (`proposal`: the pending `PR-n`) |
| `sbr_room_read({ run_id?, channel?, since? })` | run sessions but the cold reader | without `channel` the list with unread counts and each finding's header; with it the posts (after `since`), marked read |

- **Posts** are persisted with author role and session id, time, and the
  evidence fingerprint they refer to (`sb_rev`, `env_rev`, `looks_rev`, pane
  image sha). Up to `ROOM_LIMITS.posts` (120) per channel; text 600,
  evidence 400 characters.
- **Notifications:** a post wakes only who owes a reply (Waking Sessions,
  below).
- **Unread** counts per member (`room_seen/<run>:<session>`) and for the
  owner (`room_seen/<run>:owner`, marked by `POST room/read`): the room's post
  count less the read mark. One's own post moves the mark when nothing before
  it was unread.
- **Lists are cut.** `sbr_room_read` without a channel lists at most 100
  (`ROOM_READ_MAX`): what the caller owes an answer on first
  (`you_owe_an_answer`), then what it has not read; `channels_total` and `cut`
  say how many there are.
- **Independence:** a reviewer of a batching or running review sees no room
  content (channels of its scope panes and `general`) until its first
  `sbr_report`, like the ledger; the cold reader never gets room access.
- **Rationale memory:** every agreement, disagreement and owner decision is
  a post with its rationale and fingerprint; the latest resolution is also
  `LedgerEntry.settled`. A later reviewer's `sbr_brief` lists
  `settled_rationales` for the entries on its scope panes after its first
  report. Re-filing a settled finding (same ledger match) on UNCHANGED
  evidence (same pane image sha and environment revision as `settled`) is
  refused until that session posted a `counter` on its channel; changed
  evidence is a fresh look.
- **Page:** tab "Room" with the owner's unread badge: channel list with
  unread badges and a pending dot; the finding header (id, role, pane,
  severity, status, originator, pending resolution, settled rationale); the
  history; the owner's actions — a note on any channel, and on a finding
  "Agree with PR-n" and "Decide" (status dropdown + required rationale).
  No session controls. Routes: `GET room {id, channel}`, `POST room/read
  {id, channel}`, `POST room/post {id, channel, text, mentions?}`, `POST
  room/decide {id, ledger_id, status, note}`.
- **Store:** `room/<run>` `{counts, next_pr}`, `room/<run>:<channel>`
  `{posts}`, `room_seen/<run>:<who>` `{seen}`, `room_wake/<run>:<session>`
  (below).

## Waking Sessions (Both Modes)

A message to a session starts a turn and costs tokens, so the plugin decides
who gets one; a session cannot. (On 1.8.6 every post woke everyone who had
posted on the channel, so the sessions of a run paused at its round cap
answered each other's "still paused" for hundreds of turns.)

- **A run that is not live wakes nobody** (`wake.ts`). `orchestrateSend`
  (host.ts) is the only way a message leaves the plugin, and its guard holds
  every message to a session whose run is `needs-owner`, `cancelled`,
  `failed` or `closed`: posts, proposals, nudges, spawn requests, the
  owner's notes. Posts and proposals are stored; `sbr_room_post` answers that
  nobody was woken. The watchdog counts no silence, nudges nobody and fails no
  role meanwhile, and no fix desk starts.
- **When it goes on** — the owner's resume, a recorded change, or the paused
  session's own progress — `wakeAfterPause` sends each session that owes
  something ONE message: the findings waiting for its answer, and the newest
  messages held for it (at most 3). Sessions the resume briefs itself get only
  the room part.
- **While it is live** a post wakes the one who owes the next move on that
  finding (the originator of a pending resolution, the proposer of a
  disputed one) and the sessions it mentions WITH A QUESTION. Nobody else:
  not earlier posters, not the parties of a resolution that was agreed or
  that the owner decided. The owner's own note goes to the finding's
  originator and to who it mentions.
- **An escalated or `needs-decision` finding is the owner's**: posts and
  proposals on it are stored and wake nobody.
- **Coalesced:** one message at a time. While a session has not ended the turn
  a wake started, further wakes wait and reach it together in one message at
  that turn's end (`roomEnded`). A turn that agreed or disagreed with
  something counts as no silence.
- **Capped:** a session is woken about one channel at most 4 times
  (`WAKE_LIMITS.perChannel`) on the same evidence (pane image, storyboard,
  environment and looks revisions). A proposal or dispute past the cap goes to
  the owner as `needs-decision`.
- **Repeats:** a post that repeats its author's last one (same kind, same
  proposal, unchanged evidence) wakes nobody. A proposal of the status already
  pending on the same evidence adds nothing (`already_pending`); after a
  disagreement, the same reason on the same evidence is refused.
- None of this resolves anything: only the originator's explicit agreement or
  the owner does, and a session that cannot be reached sends its findings to
  the owner.

## Originating-Reviewer Agreement (Both Modes)

Every ledger entry records its ORIGINATOR at creation (`originator: {role,
session_id, review_id}`; entries from before 2.0.0 derive it from
`first_review`). Every ledger status write goes through ONE gate,
`requestLedgerStatus` (room.ts); the raw writer `writeLedgerStatus` (flow.ts)
is called by the gate only. The gate applies a status NOW only for:

- the OWNER (page routes: `room/decide`, `fix/accept`, `thread/decide`; the
  waiver keeps its own `waive` route and is recorded on the channel);
- the originator's own session asking for it (its explicit agreement);
- an escalation from `open` to `needs-decision` (still unresolved: the
  findings reviewer, the fix desk's conflicts, a thread sent to the owner).

Everything else becomes a PENDING RESOLUTION on the entry's channel
(`pending_resolution: {id, status, rationale, evidence, proposer, notified,
nudges, disputed, counter, dispute_ends, escalated}`) and the entry stays
`open` (or
`needs-decision`): the findings reviewer's `fixed` / `resolved-by-evidence`,
a change review that no longer finds it (`finishReviewIfDone` reconcile:
proposer `change_review`), a room `proposal`, a thread decision applied or a
redraw finished (both through their change review). The originator is
messaged with the proposal, rationale and fingerprint (the proposer named by
its role's display name, e.g. "the findings reviewer"); only its `agree`
(`sbr_room_post kind:"agree", proposal: "PR-n"`) applies it, storing
`settled`. `disagree` needs a counterargument (≥ 12 characters); the
originator's marks it `disputed` (`counter`: the counterargument, clipped)
and the proposer is told how to answer. An agreement and an owner's decision
are on the channel; nobody is messaged for them, because nobody owes a reply.

- **Disputes escalate, never resolve on their own.** A disputed proposal
  stays open for the proposer's reply: a NEW proposal on the entry from any
  non-orchestrator session (it replaces the disputed one, resets the count
  and messages the originator again) or a withdrawal (the entry stays as it
  was, with no pending proposal). Every turn end of the proposer or the
  originator that leaves the dispute unchanged counts (`dispute_ends`; the
  originator's own disagree turn does not); at `LIMITS.idleEnds` (2) the
  entry escalates to `needs-decision` with `escalated: "PR-n disputed:
  <counter>"`. A proposer that is the plugin itself (a change review) or
  cannot be reached (no session index, send refused) escalates at once when
  the dispute is posted.
- **Silence is not consent.** The watchdog (`roomEnded`, every run
  session's turn end): an originator that ends a turn without posting on the
  channel since the proposal is nudged; at `LIMITS.idleEnds` (2) such turn
  ends the entry escalates to `needs-decision` (pending kept, `escalated`
  set, a room note). An originator session that cannot be messaged (no
  session id, session index gone, send refused) escalates at once. Review
  completion, the final review and watchdog give-ups resolve nothing.
- `needs-decision` leaves only by the originator's agreement or the owner.
  A finding filed again against an entry withdraws a stale pending
  resolution and does not reopen a needs-decision entry.
- **Closing:** a pending or disputed entry is unsettled — the final review
  does not start and `closingReasons` lists it (`SB-F010 open (PR-1
  disputed)`) until the originator agrees or the owner decides.
- Routing: the fix desk and the write-mode RESTAGE redraw skip entries with
  a pending resolution; the orchestrator's silent turns while an originator
  owes an answer, or a dispute waits for its proposer, count as waiting
  (`roomBusy`; an escalated one is the owner's and does not).
- **The page** shows a disputed channel's last post from each side
  (proposer, originator) and "Disputed — escalated to you" once escalated
  ("Disputed — waiting for the proposer" before); the owner's
  "Decide as PR-n proposes" button applies the pending status as an owner
  decision.
- **The owner** (page user) may still waive MINORs, settle needs-decision,
  accept or reject fixes, and decide any finding's status directly without
  the originator; each is recorded on the channel as an owner decision. No
  session gains any of these.

## Sessions View (Both Modes)
The run screen's **Sessions** tab shows every session the run knows of as a
live tile: the orchestrator, the reviewers of the current review (earlier
reviews' reviewers collapsed under "Earlier reviews"), the findings reviewer,
the environment builder, the artist and the fix desk. It is read-only: it
never ticks the run and never sends a session anything.

`GET sessions?id=<run>[&full=<session>]` (owner only; a request without a
verified user gets 401, sessionsView.ts) answers
`{ run, review, banner, counts, tiles, earlier, full, events_source, at }`.
Each tile carries `role`, `label`, `colour`, `initials`, `session_id`,
`model`, `review` (`{id, kind, round, label}` or null), `status`,
`status_label`, `blocked`, `progress`, `pct`, `events` and
`links: { session, room }` (`session` is the id the page opens through the
host's open-session bridge; `room` the finding channel the session owes an
answer on, if any).

- **Status** is derived, in this order: `gone` (not in core's session list),
  `usage_limit` (the run paused for this session's limit), `awaiting_approval`
  (its newest `question` event is unanswered), `failed` (the plugin gave up
  on it), `working` (its turn is running), `waiting_originator` (the room
  waits on its agree / disagree, or on its reply to a dispute), else
  `idle_done`.
- **Progress**: reviewer `Pane x/y · n findings · k sweep panes owed`;
  artist `Drawn x/y` or `Redraw x/y`; findings reviewer
  `Triaged x/y · n pending · k disputed`; environment builder
  `Env r<n> · k open checks`; fix desk `Tickets x/y · …`; orchestrator
  `<phase> · waiting on <who>`.
- **Events**: the last 8 (50 for the tile `full=` names), oldest first, each
  `{ ts, seq, kind: tool|text|error|approval, text }`, text capped at 140
  characters. Core's `sessions-read` tail is slim (seq, kind and tool name,
  never text or arguments), so the plugin keeps the arguments of each run
  session's sbr_* calls in `feed/<session>` (the last 60) and pairs them in:
  `→ sbr_pane_done({pane: 3, result: "clear"})`. When core's tail cannot be
  read the feed alone stands in (`events_source: "plugin"`).
- **Order**: blocked (usage limit, awaiting approval, failed, gone), then
  working, then waiting, then idle; role order within each.

The page shows the paused / stopped banner above the tiles with a
`<span data-slot="resume">` for the Resume button, filter chips All / Working
(working) / Waiting (awaiting approval, owes an answer) / Stopped (usage
limit, failed, gone, idle) with counts, and a `minmax(300px, 1fr)` grid; a
clicked tile goes full width with its last 50 events. It polls every 2 s only
while the tab is open and the document visible, and stops on tab change.

## Memory (Both Modes)

The component has 128 MiB for everything it holds during a call, and
`store_list` answers every run's documents of a collection with their values.
On 1.8.6 GET run and `sbr_get` listed the whole `room` collection and kept two
more copies of it: at about 10 MB of posts both failed with "out of memory".

- **List only small collections:** `runs`, `session_index`, `intent`,
  `library`, `missed_end`. (`sbr_repair_findings` alone lists more, and takes
  only the keys from the text: `storeKeys`.) Anything that grows with a run is read by key. A listing is never
  cached, and the per-call read cache is bounded (`READ_CACHE_CHARS`).
- **Digests** (`records.ts`): `digest/<run>:ledger:<b>`,
  `digest/<run>:findings:<review>:<b>` and `digest/<run>:sweep:<review>:<b>`
  hold 64 short rows each (`LedgerLite`, `FindingLite`, `SweepLite`: who,
  where, status, the pending resolution's state, no long texts). Every count,
  list and "who owes what" question reads them. They are a CACHE: built on
  first read (an older run needs no migration), refreshed by a hook on every
  record write, compared with a few records on every page poll and turn end
  (`healLedgerDigest`). A decision is always made on the record itself.
- **`sbr_get`** answers the run and its activity and reads no room, finding or
  ledger entry.
- **GET run** carries the newest 150 findings of the shown review, the first
  150 ledger rows and the first 200 channels (short headers), with
  `findings_total`, `ledger_total` and `room.channels_total`; its counts are
  over everything. Reviews that are not shown come without their per-pane
  maps, and past 300,000 characters a thread comes without its posts
  (`posts_cut`). `GET run?id=&part=ledger|channels|findings|thread&from=`
  answers the rest a page at a time (`page/parts.js`): findings are fetched by
  the page itself, ledger rows, channels and long debates by "Load more".
  `GET room` carries the selected channel's whole header.
- **`sbr_brief`** for the findings reviewer lists at most 150 unresolved
  entries (`BRIEF_LEDGER_MAX`), the untriaged ones of its review first.
- Tests: `bigRun.test.ts` (reads and bytes per call at the live size and twice
  it); `scripts/verify-scale.mjs` (the real wasm host).

## Storage and Identity (1.8.0)

The ledger, the findings, the issue sweeps and the fix desk rounds are
per-item records with small index documents (`records.ts`, `fixdesk.ts`); no
document grows with the run. Before 1.8.0 each was ONE document, so the ledger
filled at roughly 300–350 entries, and a finding whose ledger write failed
kept an `SB-Fnnn` that was later reused.

```
ledger/<run>                     head { run_id, layout: 2, next, shards }
ledger/<run>:idx:<n>             { rows: { uid, id, rk?, aliases? }[] }
ledger/<run>/<uid>               LedgerEntry
findings/<run>:<review>          head { run_id, review_id, layout: 2, shards }
findings/<run>:<review>:idx:<n>  { rows: { fid, rk?, lid? }[] }
findings/<run>/<fid>             Finding (ledger_id, ledger_uid, ledger_alias?)
sweep/<run>:<review>             head; sweep/<run>:<review>:idx:<n> { rows: { fid }[] }
sweep/<run>:<review>/<fid>       SweepItem (ledger_id, ledger_uid)
fixdesk/<run>:<review>           round head; :idx:<n> { rows: { tid }[] }
fixdesk/<run>:<review>/<tid>     FixTicket
intent/<run>/<id>                { ops } of a multi-record write in progress
lock/<run>                       the call that writes the run now (Calls at Once)
missed_end/<id>                  a turn end whose run stayed busy
room/<run>:<uid>                 a finding channel's posts (named by display id)
backup/<run>/<stamp>             the migration's backup header { docs: { c, k }[] }
backup/<run>/<stamp>/<c>/<k>     one old document { parts, bytes }, its JSON in
                                 parts `…#<n>` { data } of 60,000 characters
quarantine/<run>                 head { run_id, layout, count, parts } of the
                                 links the migration could not resolve
quarantine/<run>:part:<n>        { run_id, part, parts, items }, < 150 KB
migration/<run>                  the migration's marker { state, cursor, total,
                                 stamp, backup, counts so far, tally, aborted,
                                 report_parts, error, summary }
migration/<run>:report:<n>       one part of the report's full lists, < 150 KB
```

- **Shards.** An index shard is cut at 48 KB (`INDEX_SHARD_BYTES`); readers
  also probe one shard past the head's count, so a shard written before its
  head update is never lost. `LIMITS.ledger` is 5000 per run and
  `LIMITS.findings` 1200 per review (tested at 1,050 entries and findings
  with maximum-length text).
- **Identity.** Every entry has a permanent `uid` (`le_…`). `SB-Fnnn` is a
  display label: unique, never reused, and the entry may keep old display ids
  as `aliases`. Findings carry `ledger_uid`, sweep items `ledger_uid`, linked
  findings `sweep_of_uid`; room channels are stored under the uid. Lookups
  (`findEntryRef`, `getLedgerEntry`) accept a display id, a uid or an alias,
  in that order.
- **Allocate first.** A new entry's uid and display id are reserved by ONE
  index write keyed by `(review, role, fingerprint[, computed id])` before
  anything else is written; a retry with the same key returns the finding
  already recorded (or reuses the reservation), so there is never a second
  row or a new id. The finding, its index row, the entry and the sweep item it
  opens are then written as one INTENT: the intent is stored, the operations
  run, the intent is deleted. `repairIntents(run)` runs on every tick, before
  every finding and on resume: it rolls a well-formed intent forward (each
  operation is idempotent; a record changed since is left alone) and drops a
  malformed one. `putLedger` writes only the entries the caller changed.
- **Storage errors are loud.** A document over the budget or a refused store
  write is a `StorageError` (`storage: …`). The tool answers with it (plus
  `storage: true`), and the run pauses as `needs-owner` with pause kind
  `storage` and the reason; the watchdog neither nudges nor fails a role while
  it is paused, and a session's progress does not lift it. Only the owner's
  resume does.
- **Computed findings.** They are created with `provenance: "computed"` and
  `originator.session_id: null`. The reviewer of the owning role confirms them
  in `sbr_report` (`confirmed`: check ids, ledger ids, uids or aliases); that
  session then becomes the originator and `confirmed_by` is recorded. Another
  role or another session cannot confirm. An unconfirmed computed entry's
  proposals go to the owner ("no authorised originator").
- **Legacy runs are read-only** (`legacy.ts`). A run whose ledger, findings,
  sweeps, fix desk rounds or room channels are still in the old layout — or
  whose migration is under way — is NEVER written by this code: there is no
  lazy migration. Every state-changing `sbr_*` call for it returns `storage:
  this run uses the old storage layout; the owner must migrate it (dry run
  first) on the Storyboards page` (plus `storage: true`) and changes nothing;
  `tick` does nothing for it; the watchdog skips it; a page write route gets
  the same message. The guard sits under every store write (`setWriteGuard`
  in `host.ts`): a write to any document keyed by the run, or carrying its
  `run_id`, is refused. The run's status is never written: it shows as
  stored, with `needs_migration: true` on `GET run` and `GET state`. Reads
  work through read-only legacy readers: `GET run`, `GET state`, `GET
  sessions`, `GET room`, `sbr_get`, `sbr_list` and the other read tools
  (`READ_ONLY_TOOLS` in `lib.ts`).
- **Migration** (`migrate.ts`), only by the owner's `POST migrate { id,
  dry_run, abort }` (owner only, 401 for a session). `dry_run: true` answers
  the report and writes nothing. `dry_run: false` does ONE STEP — at most
  `STEP_ITEMS` (150) store writes or verification reads, or `STEP_MS` (8 s),
  whichever comes first — records its place in `migration/<run>` and answers
  `{ report, done, progress: { phase, cursor, total, backed_up, written,
  checked, restored, calls } }`; the caller calls again until `done` is true.
  The phases: `backup` (every old document the migration will overwrite or
  delete is copied, in parts, and the backup header written last), `write`
  (the report parts, new records, then index shards, then the old heads are
  overwritten, then the moved room channels' old documents deleted),
  `verify`, then `migrated` — or, on a mismatch, `restore` (every old
  document put back byte for byte, every new one removed) and `rolled_back`.
  VERIFY goes in steps under the same budget: one check per record (one
  read) and per index (its head, shards and one probe), its cursor and
  running tallies (entries, findings, sweeps, tickets, moved channels,
  pending proposals, the first 50 problems) kept in the marker; the last step
  compares the tallies with the plan and goes to `migrated` or `restore`. A
  read that fails stops the step (resumable), it is not a mismatch. The plan
  is deterministic (uids and timestamps derive from the run and the
  migration's start) and, once the backup is complete, read from the backup;
  every write is idempotent. So a crash or a failed write or read inside a
  step leaves the marker at its last cursor and the next call resumes there.
  A rolled-back run stays legacy and read-only until the owner migrates again
  (a fresh backup). Migrating a migrated run is a no-op (`state:
  "current"`).
  **Abort.** `abort: true` (never with `dry_run: true`) forces `restore` from
  `backup`, `write` or `verify`, in steps like the rest (call again while
  `done` is false), and ends `rolled_back` with every old document
  byte-identical, `error: "aborted by the owner"` and `aborted: true` on the
  marker. Before the backup header exists nothing but backup parts has been
  written: the abort goes to `discard` instead, deletes those parts in steps,
  then removes the marker (the store is as it was; `report.state: "legacy"`,
  `progress: null`). Refused (400) when the run is already `migrated` ("already
  migrated"), already `rolled_back`, or has no migration under way.
  What it does: every existing entry keeps its display id and gets a uid;
  findings are linked by uid; a finding whose id the ledger holds for a
  different finding (same id, another fingerprint: a `new` finding, a sweep
  hit, or another role) or whose id has no entry at all becomes an entry of
  its own under a NEW display id, keeping the old one as an alias (grouped by
  old id, role and fingerprint); sweep items, sweep answers and `sweep_of` are
  re-pointed; fix desk rounds become a head plus one record per ticket; room
  channel documents and read marks move to uid keys; ambiguous links go to
  `quarantine/<run>`. Verification checks counts, order and references
  against the plan. The report: `{ state: legacy | migrating | migrated |
  rolled_back | current, counts, after (entries, findings, sweeps, tickets,
  channels, proposals, seen), references { resolved, unresolved }, collisions
  [{ display_id, claims }], orphans, renames [{ old_id, new_id, uid, reason,
  finding_ids }], ambiguous, truncated { collisions, orphans, renames,
  ambiguous }, report_parts, backup, verified, error }`.
  **Report parts.** An answer holds at most `REPORT_LIST_CAP` (200) items per
  list; `truncated` counts the items each list left out. The full lists are
  split into `migration/<run>:report:<n>` documents of under
  `REPORT_PART_BYTES` (150 KB) each, written first in the `write` phase and
  kept after a rollback. `GET migrate-report?id=&part=` (owner only, 401 for
  a session; `part` defaults to 0) answers one part `{ run_id, part, parts,
  collisions, orphans, renames, ambiguous }`: the stored part once the write
  phase has begun, else computed from a dry run (nothing written); a part out
  of range is a 400.
  **Quarantine.** Its items (any earlier ones first) are split into
  `quarantine/<run>:part:<n>` documents of under `QUARANTINE_PART_BYTES`
  (150 KB); the head `quarantine/<run>` holds `count` and `parts`. An old
  single `{ items }` document is read, backed up and replaced by a head;
  `readQuarantine(run)` reads either shape.
  **`sbr_migrate_dry_run({ run_id, part? })`** (MCP tool) lets the owner's
  own chat session look before migrating: refused to every run session
  (orchestrator, reviewers, builder), in `READ_ONLY_TOOLS` so it answers for
  a legacy run. Without `part` it answers `{ run_id, report, report_parts,
  progress, next }` — the same capped report as `POST migrate { dry_run: true
  }`; with `part: n` it answers `{ run_id, part, next }` with the same part
  `GET migrate-report` serves. STRICTLY READ-ONLY: it writes no report part,
  marker, activity, Sessions-feed record (lib.ts `NO_WRITE_TOOLS`) or storage
  pause. It works on a legacy, mid-migration, migrated (`state: "current"`)
  or rolled-back run; a missing run is `run <id> not found; call sbr_list for
  run ids`. The real migration is the owner's `POST migrate` on the page, or
  `sbr_migrate` (Repair Tools).
  **`sbr_audit({ run_id, finding_id?, display_id?, uid?, role?, review_id? })`**
  (MCP tool, audit.ts) shows exactly what the migration did with one finding
  (`finding_id`) or one ledger entry (`display_id` or `uid`: the entry plus
  every finding bound to it or carrying its label). Refused to every run
  session; in `READ_ONLY_TOOLS` and `NO_WRITE_TOOLS` like the dry run:
  STRICTLY READ-ONLY (raw reads only, no tick, no intent repair, no feed
  record). It answers `{ run_id, current, backup, mapping, role, cut }`:
  `current` holds the raw finding record(s) with their findings index rows,
  the ledger entry they point at (uid, id, aliases, role, pane, status,
  originator, provenance; `null` when unbound), the ledger index rows naming
  them, the sweep items whose origin is the finding (answered panes with
  `same` and `linked`, owed panes, `ledger_uid`) and the room channel(s);
  `backup` holds the same read from the migration's backup documents (old
  findings, ledger with `next`, sweep and room documents), raw, or
  `{ present: false, note }` when there is no backup; `mapping` is the verdict
  — `bound_to_own_entry` (its entry has the same role and pane),
  `bound_to_other_role_entry` (its uid is another role's or pane's entry),
  `unbound` (no entry), `lost_index_row` (1.10.0: bound to its own entry, but
  the finding or the entry has no row in its index), `orphan_label_only` (a display id the ledger gives to
  someone else, and no uid), `missing_origin` (1.8.4: no finding record in
  any review, current or backup, but sweep items still name it as their
  origin; the answer then holds those sweep items, current and backup, each
  with `verdict: "missing_origin"` and the origin's verbatim severity,
  message and fix, plus `mapping.origin`, `mapping.sweep_bound_to`, the
  entry the sweep is bound to, and `mapping.own_entry`, the entry the finding
  opened, if it is there) — with `display_id_owner`, `alias` and
  `alias_owner` (who owns the id it carried before a rename) and a
  plain-language `explanation`; `role` is the role's state in the review
  (default the run's active review): state, session, panes done and total,
  findings, owed sweep panes, the last refused `sbr_report` (from the Sessions
  feed), and `failed_reason` / `failed_at` for a failed role. Lists are capped
  (20 findings, sweeps and index rows; 120 sweep panes) and the answer stays
  under 150 KB; `cut` names what was left out.
- **Resume.** A `reviewing` run with a failed role can be resumed (the role
  goes back to work in its original session); the page shows Resume for it
  too (the run summary's `failed_roles`) and the dialog names the failed
  roles. A run in the old layout is
  refused until the owner has migrated it; every resume finishes any
  half-done write first and is refused with the reason if that fails. A run
  with a `migration/<run>` marker resumes only once it is `migrated`, and a
  run with `repair_required: { reason }` set is refused with that reason
  until it is cleared. From 1.8.4 it is also refused while any sweep item of
  the current review (any role) has an origin finding with no record, or an
  origin bound (by the item's `ledger_uid`, or its finding's) to an entry
  that is not of the item's role and origin pane; the reason names the
  finding id, role, origin pane and label.
- **Restoring a missing origin (1.8.4).** `POST
  /api/plugin-ui/storyboarding/restore-origin` `{ id, finding_id, dry_run?,
  box?, evidence?, source? }` (restore.ts; owner only, 401 for a session or a
  request without the signed-in user; the run page's Restore finding…). It repairs a
  finding whose write failed while the sweep it opened was stored. `dry_run`
  defaults to `true` and writes nothing. The sweep item(s) naming
  `finding_id` (all reviews; they must agree on role and origin) give the
  role, origin pane, severity, message, fix and `created_at` VERBATIM; `box`
  (`[x, y, w, h]` in 0–1, validated) and `evidence` (≤ 1200) come from the
  owner; `source` (≤ 400) is free text ("session … events …"). The answer:
  `{ run_id, finding_id, dry_run, review_id, role, session_id, display_id,
  uid, next_after, finding, ledger_entry, ledger_index_row,
  finding_index_row, label: { display_id, owner, untouched,
  recorded_as: "unsaved_label" }, sweep_rebinding: [{ review_id, finding_id,
  from: { ledger_id, ledger_uid }, to: { ledger_id, ledger_uid }, owed,
  answers_kept }], room_note, touched, checks }` plus `writes: 0` (dry run) or
  `applied: true, verified: true, backup` (apply). Apply: the touched
  documents (sweep item(s), ledger head and index shard, findings index,
  room index) are copied to `backup/<run>/restore-<ts>` (the migration's part
  layout, with an `absent` list); then ONE intent writes the finding record
  under its ORIGINAL id (`kind: null`, `session_id` the role's session in that
  review, `review_id`, `provenance: { kind: "restored", source, from: "sweep
  item", by, at }`, `unsaved_label`), a NEW ledger entry (a deterministic uid,
  the ledger's next display id — never a reused one; status open, originator
  that session, `provenance: "restored"`, `restored`, and the old label as
  `unsaved_label`, NOT an alias, since another entry owns it), its index row,
  the finding's index row, the sweep item(s) rebound to the new display id and
  uid (answers and owed panes kept, the sweep NOT answered), and a system note
  on the new entry's channel. Verification: the label owner's entry and index
  row byte-identical, the finding audits `bound_to_own_entry`, each sweep item
  points at the new uid with its answers and window unchanged, exactly +1
  ledger entry and +1 finding, and the resume guard silent about the finding;
  any mismatch puts every backed-up document back and removes the new ones.
  From 1.10.0 it first looks for what is stored (`action` in the answer): a
  finding whose record is there but not its index row is `reindexed`, with its
  record unchanged; one whose own ledger entry is there is `bound` to it, with
  no new entry or id; only else is it `restored` as above. `provenance.missing`
  names what nobody supplied (`box`, `evidence`).
  Refused (nothing written) when the finding is stored and indexed, no sweep
  item names it, the role has no session in that review, or an argument is
  invalid. Applying again once restored answers `{ applied: false,
  already_restored: true }` and writes nothing, after checking that the
  finding and its sweep are bound right. The verification reads only the
  restored finding's records (never the migration's backup), so its cost does
  not grow with the run (about 20 store reads); an apply first finishes a
  write an earlier cut-off one left. When core gives up on the plugin (HTTP
  5xx `plugin did not produce a response`: busy, or past its time limit) the
  page tries a dry run again up to 3 times. After a cut-off apply (5xx, or no
  answer within the page's 130 s) it re-reads the run, which finishes a
  half-done write, then asks with a dry run whether the finding was
  restored; it never claims that nothing changed. A rollback is one intent
  too, so a kill at any write is completed by the next GET run or apply.

## Calls at Once (1.10.0)

Core runs several calls of this plugin side by side, in instances that share
no memory. The manifest's `concurrency: 1` does not prevent it: the owner's
grant decides (Settings, calls at once, 1 to 16; time limit per call up to
610 s), and without a grant core 0.2.6 and later never goes below 5 calls and
120 s. Until 1.10.0 the plugin read an index, changed it and wrote it back as
if it were alone. On 2026-12-22 ten reviewers filing at once under a grant of
15 lost index rows and were given the same display ids.

**One lock per run** (`lock.ts`): `lock/<run>` `{ token, at, what }`, made with
core's atomic `store_put_if_absent` (in every component core, 0.2.0 on).

- **Who takes it.** Every call that writes a run, before it reads anything it
  acts on: tool calls (`lib.ts`), page actions (`http.ts`), a session's turn
  end, and the timer, run by run. What was read before is dropped.
- **Who does not.** Page polls, `sbr_list`, `sbr_get`, `sbr_audit`,
  `sbr_repair_check` and every dry run. A poll that finds something due
  (`tick`) takes the lock for the tick alone, and only if it is free.
  `sbr_pane_image` reads its image without it. A digest such a call had to
  build is stored at its end, under the lock, if it is free.
- **It cannot be forgotten.** `host.ts` refuses every store write, message and
  session change of a call that does not hold the lock of the run concerned.
  Documents of no run need none: images (stored under their own hash), folder
  file lists, exported libraries, and `missed_end`.
- **No deadlock.** A call holds at most one lock, and taking the one it holds
  is a no-op.
- **It is a lease.** A call core killed cannot give the lock back; it lapses
  60 s after its last renewal. A call that works for longer renews it from
  its host calls (every 10 s). One that could not renew for 45 s stops
  writing and answers `busy`, 15 s before anybody else may take over. So the
  lease is shorter than the longest possible call on purpose: a lease of
  610 s would block a run for ten minutes after a kill.
- **After a kill** the next call that takes the lock first finishes the write
  the dead one left (`repairIntents`). A finding, its index row, its entry, its
  sweep and the counts of its review and run are one intent, as are a sweep
  answer with what is still owed, and a room post with its count.
- **Waiting.** A tool call waits up to 30 s, a page action 6 s, the timer 1 s
  per run. Past that nothing was done: the tool answers `{ error: "Busy: …",
  busy: true, retry: true }`, the page 503. Who waited longest asks most
  often. A component cannot sleep, so a waiting call watches the clock (it
  costs CPU, and core gives other calls their turn every 10 ms). A turn end
  that could not get the lock is kept as `missed_end/<id>` and told by the next
  timer.
- **What it costs.** Writes of one run go one after another, 50 to 90 ms each
  on the real host with 60 panes and up to 670 findings. That is about 11 to
  20 writing calls a second per run; different runs do not wait for each
  other. The time is mostly the 15 to 20 store writes of a finding. Fifteen
  sessions that pause about 3 s between steps wait little: `sbr_finding` took
  92 ms (median) and 191 ms (95th percentile). With no pause at all they
  queue: 1.2 s and 2.4 s.
- **What it does not cover.** Clocks: the lease compares wall-clock times on
  one machine, so a clock set forward by more than 15 s during a call can let
  a second call in early. A single store write that hangs in core for more
  than 15 s after the lease was checked could land after a takeover.

Tests: `concurrency.test.ts` runs real plugin instances in worker threads on
one store and switches between them at every host call (`race.ts`), and kills a
call after each of its host calls. `scripts/verify-parallel.mjs` does it on the
real host with 15 sessions; `scripts/verify-repair.mjs` repairs a run an older
plugin broke.

## Repair Tools

Five MCP tools (`repairTools.ts`) let the owner's own chat session repair a
broken run when the owner asks. They run the page routes' own code, so the
backup, verification, rollback, idempotency and every guard are the page's.

- **`sbr_repair_check({ run_id? })`**: read-only (no tick, no intent repair, no
  feed record). One run: `{ run_id, title, status, phase, ok, problems: [{
  problem, text, fix }], notes, next }`, in the order to fix them. `problem` is
  one of `old_storage_layout`, `migration_unfinished`,
  `migration_rolled_back`, `half_done_writes`, `repair_required`,
  `lost_findings` (rows missing from an index), `missing_origin`, `mis_bound_origin`, `round_cap`, `paused`, `failed`,
  `cancelled`, `failed_roles`, `session_gone` (orchestrator, unfinished
  reviewers of the active review, environment builder, artist). No `run_id`:
  `{ runs: [{ run_id, ok, line }], total, not_checked }`, at most 100 runs or
  8 s. It reads indexes and single records only: a missing origin is a sweep
  index row with no findings index row; a wrong binding needs the item, so at
  most 100 sweep items of the one run are read, and `notes` counts the rest
  (the `sbr_resume` dry run checks all of them).
- **`sbr_migrate({ run_id, dry_run, confirm?, abort? })`**: one bounded step of
  `POST migrate` per applying call: `{ done, state, progress, confirm, next }`.
  Each unfinished step answers the NEXT step's `confirm`, so only the first
  needs a dry run. The report comes with the dry run and the last step.
- **`sbr_restore_origin({ run_id, finding_id, dry_run, box?, evidence?, source?,
  confirm? })`**: `POST restore-origin`, the same answer plus `confirm`.
- **`sbr_repair_findings({ run_id, dry_run, confirm? })`** (1.10.0): every
  finding, ledger entry and issue sweep the run lost to calls at once
  (`lost.ts`), whatever the run's status (`needs-owner` and `cancelled` too).
  Records were never lost, only their index rows and the display id, so:
  `index_entry`, `index_sweep`, `index_finding` put the row back and leave the
  record as it is; `bind_finding` recreates a finding from its sweep item and
  binds it to the entry it opened (same role and pane by the item's uid, or
  the same role, pane, message and originator session), with no new entry or
  id; `restore_finding` is `sbr_restore_origin` under a new id. An entry whose
  display id another entry has by now keeps its uid and gets the next id
  (`unsaved_label` keeps the old one). At the end display ids shown beside a
  uid, the reviews' finding counts and the run's open count are put right.
  The dry run answers `{ repairs, by_action, what, listed, not_listed,
  not_repairable?, confirm }`. Each applying call makes up to 20 repairs or
  takes 6 s and answers `{ done, repaired, by_action, items, failed?, left,
  confirm? }`; call again with that `confirm` until `done`. Each repair has its
  own backup, verification and rollback; one that fails is named in `failed`
  and does not stop the rest. A recreated finding has no box and no evidence
  (`provenance.missing`): the sweep item does not keep them. To find records
  that nothing names any more it asks the store for the KEYS of the findings,
  ledger and sweep collections, without reading their values into objects.
  `not_repairable`: panes a sweep answered "same problem" whose finding is not
  stored under the id the answer names; a reviewer has to look again.
- **`sbr_resume({ run_id, dry_run, note?, model?, confirm? })`**: `POST resume`.
  The dry run answers `would_change: { from_status, to_status, reason, note,
  model, sessions: [{ role, session_id, owes }], stock }`.

**Two calls.** `dry_run` defaults to true and writes nothing. Its `confirm`
token is a hash of the tool, the run, the arguments and the state the repair
starts from (migration: the old documents, or the marker; restore: every
document it would touch; repair findings: the repairs left and the ledger's
next id; resume: the run, its current review and the stock).
Applying needs `dry_run: false` and that token; one that no longer matches is
refused with "run the dry run again" and nothing is written. The token guards
against acting on a changed run; it is not a secret.

**Half-done writes.** While the run has a pending intent, the dry run of
`sbr_restore_origin`, `sbr_repair_findings` and `sbr_resume` shows that instead, and applying it only
finishes those writes (`step: "finish_half_done_writes"`); then run the dry
run again.

**Who is refused.** `refuseRunSession` (`tools.ts`), shared with `sbr_start`,
`sbr_cancel`, `sbr_migrate_dry_run` and `sbr_audit`: any session with a
`session_index` entry for any run (the index is never pruned, so earlier
reviews and replaced orchestrators count), and any session with such a session
among its parents (core's `parent_session_id`), which covers a reviewer that
has not called `sbr_brief` yet. The repair tools also refuse a call with no
session id, or when core's session list cannot be read.

**Who did it.** The tools write `repair by session <id>` where the page writes
the owner: the activity line, `resumes[].by`, the migration marker's `by`, a
restored finding's `provenance.by` with its entry's and room's note, and the
messages to the resumed sessions, which call the note the session's, not the
owner's.

They never settle, waive or reopen a finding, accept or reject a fix, decide in
the room or raise the round cap: those stay on the page.

## GET run Additions (page)
Both modes: `looks: { rev, dirty, inherited_from, committed, draft } | null`
(Look Timeline) and `run.looks_rev`, `run.inherited_from`; `threads: Thread[]`
(Issue Threads); `room: { channels: [{id, kind, count, unread, header}],
channels_from, channels_total, unread, pending, members: [{session_id, role}] }`
(Run Chat Room); `findings_total`, `ledger_total` (Memory).

`run.mode`, `run.source`, `run.artist_model`, `run.artist_session_id`,
`run.drawn`, and `shot_plan: (ShotPane & { drawn: boolean; image: string |
null })[] | null` (current rev; `image` is the stored image id for `GET
image`, set by `sbr_pane_drawn`, the newest one during a redraw), plus
`manuscript_excerpt: string | null` (first 4000 chars), plus
`drawing: { shot_plan_rev, current, drawn: {pane_id: {path, sha, at}},
redraw: {pane_ids, notes, ledger_ids?, done, started_at} | null } | null`. All three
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

## Target Pictures

**1.16.0** (`src/target.ts`). `sbr_resume({ more_rounds, targets: true })`: before a
fix round paints a pane, the reviewers agree on ONE picture of what its next image
must show. The run needs a set plan, and gets a `scale` reviewer from then on.

- **The picture is drawn by the plugin**, from the set plan, to scale: the set as
  blocks (`setMock.ts`), the characters posed in it as mannequins (`blockOut`), and
  at most eight short points for what a block cannot show. No image is generated
  for it, so it has no anatomy or sizes of its own to get wrong.
- **Who is asked**: every reviewer role with an open finding on the pane that
  judges drawings, the scale reviewer, and the anatomy reviewer when somebody
  is placed in the shot. Each in a FRESH session (one from
  before an update does not know the tools), one message per role for all its
  panes.
- **`sbr_target({ pane })`** shows the newest version with its points, every
  version (who, why), who agreed and the pane's open findings. `agree: true` is
  refused before the session was shown that version. `change: { why, points?,
  figures?, absent? }` makes a new version; a pose the body cannot take, or out
  of the place the plan has, is refused. The set itself is not changed here:
  that is the arbiter's plan-or-drawing case before it.
- **Two passes.** Pass 1 ends when everybody asked has answered, when a
  session's turn ended twice without it (reminded once), or after 25 minutes
  (1.25.3: two hours while the anatomy reviewer is at work and somebody is unposed).
  Everybody agreed to the newest version: settled. Else pass 2 asks those who
  have not agreed to the newest one, once. Still split: an arbiter case of kind
  `target` (`choose` with `version`, after looking; `must_change` adds points).
  Nobody answered: the first version is used. Nothing waits for ever.
- **Painting**: the pane's ticket is a whole-pane block ticket with `target`,
  the target's points and its pose as the pose to use; the arbiter's checks of
  the image gain `target`. A target holds while the pane has the same drawing
  and the same set plan; the next round starts from the one agreed before.
- **`sbr_measure({ pane, marks: [{ id, box }] })`** is the scale reviewer's rule:
  the outline of things as DRAWN against what the plan's camera sees
  (`SetMock.extents`), each alone and pair by pair. More than 15% off against
  each other is a finding; a thing cut by the frame proves nothing.
- **Seeing it**: the Pane history tab has a Target picture card (the picture of
  any version, the points, who agrees, who is waited for), `GET history`
  carries `target`, and `GET guide?target=<pane>&v=<n>` the picture. The activity
  log names every new version with its reason.

## Story Decisions

**1.17.0** (`src/story.ts`). A run never waits for its owner. Where the
manuscript, the shot plan and the set plan do not answer something a drawing
needs, or contradict each other, a session of the run decides it on the most
plausible reading and records it: `sbr_story_decision({ question, answer, why,
panes, options? })`. It is kept in `guide/<run>:story`.

- **It holds for everybody.** A reviewer's brief (`story_decisions`), a fix
  ticket's pane facts, an arbiter case and a target picture list the decisions
  of their panes; a decided question is not a finding. The same question on one
  of its panes is not recorded twice: the first answer stands, the arbiter may
  replace a reviewer's, and nobody replaces the owner's.
- **Your input** (`page/input.js`, `GET input`): every decision made without
  the owner, each with the pane as drawn, the three panes before and the one
  after, the set around it (`GET guide?mock=<pane>`), and the scene, shot and
  dialogue of its row. `POST input/answer` keeps it or puts the owner's answer
  in its place: then it is FINAL, and each of its panes gets a finding of the
  owner's (MAJOR, no triage) that the next fix round works on. `POST input/add`
  is a note of the owner's own on any pane, filed the same way.
- Nothing here pauses or wakes the run.

## Anatomy Findings Are Never Excused

**1.19.0** (`src/room.ts` `excuseRefused`). A ledger entry of the anatomy
reviewer cannot be set `resolved-by-evidence` by any session, by the plugin or
by the arbiter, and cannot be set `fixed` while its pane still has the image it
was found on. It stays open, and goes to the fix desk every round, until a new
image of the pane no longer has it. The owner's own decision on the page is the
owner's. `sbr_measure` takes no lock and a look at a target picture takes it
only for the line it writes: a dozen reviewers measure and look at once.

## Better Replaces Worse

**1.20.0.** Panes of one room were rejected round after round for a console a few
percent off, while the old drawing with twenty findings stayed.

- **How exact** (`arbiter.ts`): within about 8% of the frame, and within about 15%
  in size, counts as where the expected picture has a thing. Bodies, hands, faces,
  contacts, facing, side and order are not rounded.
- **A better drawing is taken although the set in it is not all right yet**: a
  whole-pane image may be accepted with `ok: false` on a set check (`sides`,
  `depth`, `set`, `target`) when `keep` names what it does not fix. Those asks
  stay open. `figure` and `rests` must be ok.
- **Set reference** (`rounds.ts` `anchorFinder`): a ticket painted over its blocks
  names the nearest ACCEPTED drawing of the same room (shot plan `room_id`) with no
  open finding on its set. Design, proportions and facing come from it, places and
  camera from the blocks.
- The second try of a round keeps the agreed `target` (it was dropped before).
- `sbr_story_decision({ ..., redraw: [pane] })` files a finding on each pane whose
  drawing has to change, so that it gets a ticket.

## Environment and Geospatial Findings Are Never Excused Either

**1.21.0** (`src/room.ts` `excuseRefused`). The rule of 1.19.0 holds for the
reviewers' environment and geospatial findings too, with one more way to settle
them: the set plan of their pane was corrected. A computed finding falls under it
once its reviewer confirmed it. In a conflict such a finding stays open when the
arbiter keeps the other one.

- `fixed` is measured against the review that last FILED the finding
  (`found_review`), not the one that last looked: a review that saw the new image
  and did not find it again had moved `last_review` on, so no anatomy or owner
  finding could be settled that way (1.19.0 to 1.20.2). What the originator or the
  arbiter called not fixed on a drawing stays so on that drawing.
- A computed finding set `resolved-by-evidence` is not opened again while the
  engine says word for word the same.

## A Good Drawing Is Edited, Not Painted Again

**1.22.0** (`src/fixdesk.ts` `editOfCurrent`). A pane whose drawing was painted
over the set plan and accepted is EDITED when something in it is still off: the
ticket starts from the drawing itself (`start.current`) and changes only what its
asks name. It is painted over its blocks again when an ask wants another pose or
camera (anatomy, framing, RESTAGE), when the plan of the pane changed since, or
after two rejected edits. The arbiter's check `kept` must be ok to accept a
whole-pane image: what was right in the pane and no ask names is still there, the
same design and number. Before, a size put right cost S9-01 its single handrail
and its lamps, and S9-33 its chair.

**1.24.2**. `kept` is weighed: an image that puts right a MAJOR fault and lost only
something small is accepted with `kept` `ok: false`, as long as an ask stays open
(`keep`). What it lost is stored on the ticket (`lost`), and the next ticket of the
pane brings it back (`restore`). S9-08 had kept a drawing with fourteen faults
because the far better one had nine posts instead of eight and a lamp less.
**1.24.3**: also when the image fixes every ask; what `kept` names then becomes a
MINOR environment finding of its own (`story.ts` `fileFlaw`). S9-39 was rejected in
three rounds, each time for another point nobody had filed.

## Sign-Off

**1.25.0** (`src/signoff.ts`). In an autonomous run a new image goes into the
storyboard when EVERY reviewer with a finding on its ticket says it is good to go,
and the anatomy reviewer too when somebody is in the shot. One no and it is painted
again, from everything that was named. The arbiter judges an image only when nobody
could be asked or somebody stayed silent. `settings.sign_off: false` leaves all
images to the arbiter, as before.

- **How**: one session per role (`run.sign_job`), at work while the fix desk paints
  the next pane. `sbr_signoff({})` lists what waits; a word is refused before the
  pane, the new image and what it was painted from were looked at. The panes beside
  it are judged along with it, as one movement.
- **Good to go with something small left**: `still` (own findings that stay open) or
  `left` (something small lost or added; it comes back with the next image, or is
  filed). Never a body, a hand or a face.
- **Not looked at twice**: the next change review does not give a role the panes it
  signed off, while that image, the panes beside it, the set plan and the looks are
  the same (`RoleState.signed`). That is no word on its other findings there. The
  last review still looks at everything. **1.25.1** (`seenPanes`): nor the panes it
  gave a result for in any earlier review, a superseded one included, while the
  drawing, those beside it, their cameras and people, and the set as it is at that
  pane are the same; the panes a change names are always looked at. A change review
  also waits while an issue thread is open or not applied yet: its commit would stop
  the reviewers half-way.
- **1.25.17** (`manifest.json`): `memory_mib` 512, the largest Peckboard allows, instead of
  the default 128. A higher number has to be approved by the operator once.
- **1.25.16** (`merge.ts`): the ffmpeg commands that put a part into a pane stay in
  yuvj444p. Through gbrp and back every pixel outside the boxes moved a little the same
  way; five edits were a green tint. Now 0.00 outside the boxes, also after five.
- **1.25.15** (`fixdesk.ts` `areaOf`): an edit ticket hands in its generated image with
  the boxes that had to change, and gets the command that puts only those into the image
  it edits; the rest stays the same pixels. Edits taken whole wore the picture down: after
  four of them Alex's clean cheek in S9-17 was a brown smudge. An older image of the pane
  can be the source ("put back the face from <file>"). Sign-off looks at faces enlarged.
- **1.25.14** (`fixdesk.ts` `editsOnly`): that holds for a pane without a set plan picture
  too (only objects wrong, no target); such a ticket still said "redraw this pane".
- **1.25.13** (`fixdesk.ts` `fixDeskNudge`): the reminder after a turn on an edit ticket asks
  for the edit, not for a pose and a base.
- **1.25.12** (`prompt.ts` `HAND_RULE`): the fingers of every open hand are counted one by
  one; a glove with three fingers went through every review in three panes in a row.
- **1.25.11** (`signoff.ts`): one main part too many or too few in the background is no
  reason for a no when the image puts right the worst fault of the pane (S8-02: the hand
  was right at last, and six pads for five threw it out three times). What is newly drawn
  into a pane is looked at like a first drawing (boots missing, a sleeve, a shirt).
- **1.25.10**: when EVERY ask of a pane begins with "EDIT:" the drawing in use is edited,
  however old it is and whatever it was made from; also for tickets already waiting.
- **1.25.9** (`rounds.ts` `decidedSince`): a target picture or a ruling from before a
  story decision on the pane that is still open is not carried into the next round.
- **1.25.8** (`guides.ts` `nearSides`, `prompt.ts` `HAND_RULE`): which side of a body is
  toward the camera is computed from the set plan and given to the anatomy reviewer, the
  sign-off, the target pictures and the painter; left or right of a hand is derived from
  back or palm and the thumb, never guessed. Four hands of 115 panes were the wrong ones.
- **1.25.6**: an anatomy or framing ask whose `fix` begins with "EDIT:" keeps the
  ticket an edit of the drawing in use (else it is painted anew over the mannequin).
- **1.25.4**: a pane gets a third image in a round when the second was nearly right
  (it is edited once more); one bolt, hole, slot, lamp or stroke too many is never a
  no by itself; a story decision that a later one replaces by name says so.
- **Poses**: the anatomy reviewer cannot agree to a target picture before everybody
  in the shot is posed, and a pose seen from behind where the set plan has the front
  (or the reverse) is refused (`guides.ts` `wrongWay`).

## Core Reviewers First

**1.23.0** (`src/core.ts`). In an autonomous run anatomy, environment and
geospatial look first, and alone (`review.stage` `core`). While any of their
findings is open on any pane, only their findings are worked on: tickets, target
pictures, and the plan and words questions leave the others' findings where they
are. Once nothing of theirs is open, the other reviewers get a review of their
own (`stage` `rest`, `startOthers`) of every pane that changed since they last
looked (`run.later_panes`). A drawing changed after that goes past the core
reviewers first again. The round cap counts for each kind by itself. A run that
closes with core findings open has its last review with the core reviewers only;
then the others look once, at the panes whose drawing changed since they last saw
it (`closing.others_review_id`, 1.24.9). What they find is reported, not worked. `settings.core_first: false`
has everybody look at once.

## The Room Is Emptied Between Rounds

**1.23.0** (`src/room.ts` `clearRoom`). When a new round's review starts, the
posts made before it are deleted: `general` and every finding's channel, except
one whose resolution is still argued. When the run closes, all of them are. What
was decided stays with the finding (`settled`, `ruling`), the arbiter's decisions
and the report. Deleting is done a few channels a tick. `general` no longer fills
up within a round either: its oldest posts go.

## Object Sheets

**1.24.0** (`src/objects.ts`). Every object that is seen again has ONE reference
picture, assigned to it: panes are painted from it and judged by it. The
`objects` reviewer is a core reviewer (`core.ts`); its findings are never excused
(`room.ts` `excuseRefused`) and are settled by a new image only.

- **When.** Before the first pane is drawn (`sbr_draw_start` waits for it), else
  before a fix round paints, for the items of the set plan nobody has looked at,
  for what the objects reviewer named since, and for sheets that failed.
  Autonomous runs with a set plan and a model that paints.
- **`run.object_job`**: `list` (a curator, role `objects`, groups items of one
  design into one object, says what it looks like and which pane has it right) →
  `draw` (role `object_artist`, one object per message: three-quarter, front,
  side and back on plain grey, in the plan's proportions) → `check` (the curator
  accepts or rejects; three tries, then the object goes without until the next
  round). Silent sessions are nudged, replaced once, then given up: a run never
  stops for a sheet.
- **Then** the objects reviewer alone looks at every pane the new sheets are in
  (`review.stage` `objects`), so what deviates is painted in the same round.
- **Where they are used**: every pane brief and fix ticket names the sheets of
  the objects in view (`objectLines`); the arbiter's check `objects` on a new
  image; `sbr_brief` of the reviewer (`object_sheets`, `objects_in_pane`); the
  Objects tab (`GET run?part=objects`).
- **Correcting one** (1.24.1): `sbr_object_set({ objects: [{ id, name, looks }], why })`
  by the curator or the objects reviewer replaces a wrong description; the sheet is
  painted again (`keep_sheet: true`: only the words were wrong). Until then it is no
  measure, and findings filed against the old sheet may be settled
  (`sheetChangedSince`). Every story decision is given to whoever names, paints or
  checks an object, and goes before what a drawing shows.
- **The object, not the moment** (1.24.4). A sheet shows its object at rest. What a
  screen shows, what is lit, open or worn in a pane comes from the set states of the
  plan (`statesAt`), which every painting brief, the arbiter's case and the objects
  reviewer's brief carry. The console's first sheet had the palm prompt on, and
  panes 80, 84 and 88 showed it long before pane 91 asks for it.
- **A correction changes only what it names** (1.24.5). The painter and the curator
  get the sheet that was in use (`correctedSheet`) and keep the rest of its design.
  The console was to lose its palm prompt and came back as another console, which
  would have put every pane painted from the old one in the wrong.
- What a camera has in view is estimated from the items' middles and the walls
  (`itemsInView`): the block picture is exact and too slow for every pane.
- Tools: `sbr_object` (look), `sbr_object_set` (curator, objects reviewer),
  `sbr_object_image` (object artist).
