# Storyboard Review

> This file is the source of the local Peckboard skill `storyboard-review`
> (v2.4.0, installed with `skill_update`). The skill body below and the
> installed skill are kept identical; change both in the same commit. The
> Blender workflow of v1.3.0 is gone: the `storyboarding` plugin does that
> work now.

Use this workflow when reviewing a storyboard against its script, manuscript or
approved adaptation. The review itself is run by the **Storyboards** Peckboard
plugin (id `storyboarding`, MCP tools `sbr_*`): it holds the run, spawns one
fresh session per reviewer role, computes the geometry checks from an
environment model, keeps the findings ledger, and shows everything live on the
Storyboards page. You prepare the inputs, start the run, make the fixes it
asks for, and report the result. Do not review the panes yourself in place of
the reviewers, and never keep a second findings ledger.

If `sbr_start` is not among your tools the plugin is not installed: say so and
install **Storyboards** from the PeckBoard registry (Settings → Plugins) before
anything else. There is no Blender step in this workflow any more; the
continuity map is the plugin's environment model.

## What the Plugin Does and What You Do

| The plugin | You |
| --- | --- |
| Creates the run and its orchestrator session, derives every status from the tool calls it accepts | Pick the folder, the manuscript, the storyboard source, the references and a model per role |
| Spawns one fresh reviewer session per role per review and briefs it (`sbr_brief`) | Call `sbr_start`, then watch the run (`sbr_get`, `sbr_list`, the Storyboards page) |
| Computes the 2D and 3D geometry checks on every environment commit and every review | Record every fix with `sbr_submit_change` as soon as it is made |
| Keeps the ledger: stable ids, `still`/`new`/proposed `fixed`, regressions, the round cap, and the run room where findings are argued out; only a finding's originating reviewer (by agreeing) or the owner resolves it; what they cannot settle an independent arbiter session decides | Nothing: a run asks nobody anything. Report what its final report leaves open |
| Starts the final review and closes the run by itself | Deliver the storyboard, the ledger and the model summary at the end |

## Preparing a Run

- **One Peckboard folder** holds the manuscript, the storyboard and the
  references; every path you pass is folder-relative (no absolute path, no
  `..`).
- **Storyboard source**: a directory of one image per pane, a directory of page
  images, or a PDF. Pane images are `png`, `jpg`, `jpeg`, `webp` or `gif` and at
  most 1 MiB each; shrink a bigger one first.
- **References**: character, costume and prop sheets, the beat sheet, the style
  guide, the board format rules. They are what the character, inventory and
  coverage reviewers measure against.
- **Models**: give every role the strongest available Claude model. Every role
  except `dialogue`, `coverage` and `timing_sound` reads drawings, so those nine
  need a vision-capable model. Never use a Fable model anywhere.
- **Settings**: `batchWindowSec` (default 60) is how long a change review
  batches before it runs; `roundCap` (default 3) is how many change reviews may
  leave a blocker or major open before the run goes on to its last review and
  closes; `autonomous` (default true, see Autonomous Runs); `arbiter_model`
  (default: the model of the reviewers that read drawings; it must read
  images); `roles`
  enables fewer than the eleven (drop `timing_sound` when there are no timings
  or audio).

## Autonomous Runs

A run goes from start to finish without asking anybody
(`settings.autonomous`, default true). **No session of a run ever asks the
owner or the user a question, uses `ask_user` or waits for a person's answer**,
and you do not put its findings to the user while it runs either.

- What the sessions cannot settle goes to the **arbiter**: a fresh session the
  plugin creates itself, with no other part in the run. It decides disputed and
  unanswered resolutions, findings whose originator is gone, `needs-decision`
  entries, issue threads nobody could rule, contradicting fix requests and
  proposed fix images, one case at a time (`sbr_arbiter_next`,
  `sbr_arbiter_decide`), after looking at the panes. It never waives, never
  changes a severity and decides nothing that is not a case. Every other
  session is refused its tools.
- The originating reviewer is still asked first, and its silence is still not
  agreement: it only makes a case.
- Findings are triaged in batches of at most 40, a fresh findings reviewer
  each. If your brief gives you a `batch`, that is your whole part: set every
  entry in it and end your turn. `likely_duplicates` only points at entries that
  may be the same problem; each still gets its own status.
- A silent or lost session is replaced by a fresh one, at most twice per role
  and round. Then a reviewer role is marked failed and reported; an artist or
  orchestrator that cannot be replaced ends the run as `failed` with a partial
  report.
- At the round cap, or when an entry came back twice, or when nothing more can
  be fixed, the arbiter clears its queue, ONE last review of every pane runs if
  anything changed since the last full one, and the run closes as `closed` with
  the outcome `clear` or `closed_with_open_findings` and a **final report**:
  every open finding with why it is open, the arbiter's decisions, the counts,
  revisions and models.
- The owner may overturn any decision, accept or reject a fix image and waive a
  MINOR on the page at any time; whoever decides first wins.
- It still stops for a storage error or a missing folder, with the reason. A
  usage limit pauses it, and it goes on by itself once that session works
  again. A command waiting for approval in Peckboard is not silence: approve it
  ('always') so the artist and the fix desk can convert their images.

With `autonomous: false` disputes, fix images and the round cap wait for the
owner on the page. Where a section below says the owner decides or the run
pauses, that is this older flow; in an autonomous run read "the arbiter
decides" and "the run goes on".

## Starting the Run

```text
sbr_start({ folder_id, title, manuscript, storyboard_source, references, model, settings })
```

The answer carries the run id and the page hint. The plugin creates the
orchestrator session itself and sends it its instructions; you do not write that
prompt. Follow the run with `sbr_get({ id })` or on the Storyboards page, and
tell the user where to watch it.

Every session that belongs to a run — the orchestrator, each reviewer, the
environment builder, the findings reviewer — is refused `sbr_start` and
`sbr_cancel`, so runs never recurse. A reviewer also cannot change the
storyboard, the manuscript or the model.

## Write Mode

When there is a chapter but no storyboard yet, start the run in write mode and
the plugin draws the storyboard first, then reviews it exactly as above:

```text
sbr_start({ folder_id, title, mode: "write", source, artist_model, references, model, settings })
```

- **source**: exactly one of `{ path }` (folder-relative `pdf`, `docx`, `odt`,
  `md`, `txt`, `html` or `epub`) or `{ url }` (`http`/`https`, no credentials
  in it). Do not pass `manuscript` or `storyboard_source`; the plugin sets
  them to `.storyboards/<run id>/manuscript.md` and `.storyboards/<run id>/panes/`.
- **artist_model**: a `codex:` or `grok:` model with native image generation.
- **references**: the character sheets matter most here — the artist draws
  every character from them (name each sheet after its character id, e.g.
  `refs/mara-sheet.png` for cast `MARA`, so each pane brief can point at it).
- **Before you start**: the artist converts every image with `magick`,
  `convert` or `ffmpeg` through `run_command`, and the orchestrator runs
  `mkdir` and `sh` once. Plugin-created sessions are ordinary chat sessions
  whose commands wait for your approval, so approve the converter **'always'**
  the first time it asks (or allowlist it beforehand) — otherwise every pane
  waits on you.

The orchestrator then works through extra phases before the review:

1. **Ingest**: creates `.storyboards/<run id>/panes/`, probes once which
   converter exists (`sh -c 'for t in magick convert ffmpeg; do command -v
   "$t"; done; true'` — one `command -v` per tool, since dash stops at the
   first miss; the first one printed is the converter), extracts the text
   (`parse_web` / `fetch_url` for a URL,
   `pdftotext -layout` for a PDF, `pandoc -t gfm` for a document, a copy for
   `md`/`txt`), cleans it without rewriting a word, writes `manuscript.md` and
   calls `sbr_manuscript_set`.
2. **Plan**: writes the shot plan — one beat per pane, every manuscript line
   covered, dialogue attributed verbatim, an establishing shot per new
   location, the 180° rule kept, varied shot sizes, image prompts that spell
   out the in-world text the story or style notes need ("chest patch reads
   'M'") — and calls `sbr_shot_plan_set`. Room and camera are left null: the
   plugin derives them per pane from the committed environment model (the
   camera's room, else the cast's). A tight pane (ECU, CU, MCU) that is
   tight on purpose carries a `motivation` (`reaction`, `insert`, `reveal`,
   `emotion_peak`, `pov`, `direct_address`). The plugin refuses a plan whose
   UNMOTIVATED tight panes are over 35% of the panes (plans of 8+ panes), more than 2 in a row
   within one scene, or come before a scene's first MS or wider shot; the
   error names the rule and the panes.
3. **Environment**: a builder session builds the model with the `sbr_env_*`
   tools from the manuscript and the shot plan, one camera per pane;
   `sbr_env_get` lists the shot plan's rows as its panes until they are drawn.
4. **Draw**: `sbr_draw_start({ run_id, converter })` creates the **artist**
   session. It draws one pane per turn (greyscale storyboard line art unless
   the style notes ask for colour, 16:9; no speech balloons, captions, pane
   labels or header bands — the dialogue lives in the shot plan and the page
   shows the labels — but signs, name patches and labels the story needs are
   drawn), converts it to a JPEG of at most 1 MiB under
   `.storyboards/<run id>/panes/` (with only the converter the probe found;
   with none found, `magick` → `convert` → `ffmpeg`) and reports
   it with `sbr_pane_drawn`. Each brief names the first pane each character
   was drawn in as their canonical look. After the last pane the plugin
   registers the panes and starts round 1 by itself.
   If the artist ends three turns in a row without handing a pane in, a fresh
   artist takes over (with `autonomous: false` the run pauses as
   `needs-owner`). An artist whose command waits for approval is neither
   counted nor replaced: approve it ('always').

In write mode the reviewers check dialogue, coverage and timing against the
shot plan (their brief carries each pane's beat, action and dialogue), not
against text in the image: a missing speech balloon is not a finding, and
neither is a missing pane label or header band (the plugin renders those).

From round 1 on, the review, ledger, round cap and closing rules are the same.
The one difference: a pane whose art must change goes back to the artist
instead of to the owner. After the findings reviewer's triage the plugin sends
every open `RESTAGE:` entry to the artist itself; to re-send open entries, the
orchestrator calls `sbr_redraw({ run_id, ledger_ids, restage? })` with OPEN
ledger ids only (`pane_ids` and `notes` are refused). The plugin derives the
panes from the entries, gives the artist each finding's message and fix
verbatim, and records the change itself once every pane is redrawn — do not
also call `sbr_submit_change` or `sbr_set_panes` for it. A `RESTAGE:` entry
restages its pane from the reviewer's own fix (the camera note is the fix, the
shot size the first one it names) as a new shot-plan revision (refused,
changing nothing, if the amended plan breaks the framing rules); `restage:
false` redraws without it. The artist's brief carries the restage, and the
change review's `shot_grammar` and `framing` reviewers judge the cuts into and
out of each redrawn pane. The environment builder moves the pane camera with
the `sbr_env_*` tools as usual.

## Intake

The orchestrator registers the panes with `sbr_set_panes`, one entry per pane:

- **One image per pane**: list the files, sort them by name, pass `label` and
  the image path.
- **Page images or a PDF**: render the pages first (`pdftoppm -r 150 -png <file>
  <outdir>/page` through `run_command`, into a work directory inside the run's
  folder). Nothing can open an image from the folder, so register each page
  once as a pane of its own (`page_image` plus `box [0, 0, 1, 1]`), look at it
  with `sbr_pane_image({ pane, page: true })`, work out each pane's rectangle,
  and call `sbr_set_panes` again with the real panes and their boxes in 0–1
  page coordinates — that second call makes the revision the review freezes.
- Labels are the storyboard's own (`S4-01`); the order is the storyboard's
  order. The label prefix is the scene, and the pair checks only compare
  consecutive panes of the same scene.

Every `sbr_set_panes` writes a NEW storyboard revision and leaves the old one
readable, because a running review froze it. The owner may adjust pane boxes on
the page images before a review runs; that too is a new revision. Panes that
were redrawn are registered again before the change that reports them.

## The Environment Model

One model per connected environment, in metres, `x` east, `y` south, `z` up. A
dedicated **environment builder** session — never one of the reviewers — builds
and edits it with `sbr_env_get`, `sbr_env_upsert` and `sbr_env_commit`:

- rooms, wall segments (an opening is the GAP between segments, so a door or a
  hatch is clear), doors, items with their sizes, characters with their heights,
  a position per character per pane, a camera per pane (position, yaw, pitch,
  field of view), and the set states with the pane each takes a new value in;
- `sbr_env_upsert` patches the DRAFT revision by id, field by field; `remove`
  is the only way an entry leaves the model; `sbr_env_commit` freezes the draft
  as a revision and runs the geometry engine, which answers with what it found;
- a review keeps the revision it froze: a commit during a running review does
  not move it, so a model fix is recorded as a change like any other.

The engine computes, per pane: the 180° line, a route that crosses a wall, a
sightline through a wall, a camera outside every room, an object that jumps with
no set-state change, the expected shot size by projecting each character through
the pane camera, and whether a character is in frame. It also checks sequence
framing: `lens_contact` (a tight pane whose subject faces the lens — the camera
within 25° of their facing — unless the shot plan's motivation is `pov` or
`direct_address`), `frontal_run` (3 or more such panes in a row in one scene,
filed under `shot_grammar`) and `camera_inside` (a camera under 0.3 m from a
character). The shot is the drawn one a reviewer reported, else the shot plan's;
in review mode with no drawn shot only `camera_inside` runs. Those are
**computed** findings of the `geospatial` (2D) and `framing` (3D) reviewers
(`frontal_run`: `shot_grammar`); `shot_grammar` is shown the other facts as
advice. The reviewers confirm each fact against the
drawing and supply what only vision can tell (the drawn shot size, the drawn
angle, which side of frame a character is on) with `sbr_report`, and the engine
then compares drawn against expected.

The **inventory** reviewer must never be the session that built or edited the
environment revision it audits: it derives the required list itself from the
manuscript and the references, and may write only `required`. The plugin
enforces it; do not try to save a session by reusing the builder.

## The Character Look Timeline

Right after the environment model (write mode: after the shot plan; review
mode: after intake) the environment builder records each character's **look
timeline** with `sbr_look_upsert({ run_id, character, state })`: a state per
character from pane 0 (clothing layers, fastenings and colours, hair, face,
cosmetics, damage — wounds, dirt, wetness, tears — accessories, held props,
build notes), and a new state at every pane where the manuscript CHANGES the
look. Every state after a character's first must carry a `cite`: the line,
character span or quote that causes the change; the plugin refuses one
without. Then `sbr_look_commit`. Only the environment builder may write it
(the orchestrator is refused); reviewers read it (`sbr_look_get`).

- Write mode: `sbr_draw_start` is refused until a timeline is committed when
  the shot plan has any cast. Every artist pane brief and redraw brief carries
  the look in force for each cast member.
- Review mode: `sbr_phase review` is refused until a timeline is committed
  when the committed environment has characters and the references hold
  character sheets (no characters or no sheets: allowed).
- The character reviewer's brief lists the state in force per pane in scope:
  anything that differs from it without a cited change is a finding that
  cites the state.

## Build and Height

The character reviewer also checks build, height and proportions
(head-to-body ratio, limb length, shoulder width) against the reference sheet
(the authority) and the relative height of characters sharing a pane against
the model's character heights. For a pane with two or more characters it
reports `heights` (per character id, the drawn head top and feet as 0–1
fractions of the pane height) in its `panes` rows; the engine compares their
ratio with the camera's projection and files a MAJOR computed
`height_mismatch` (role `character`) when it is more than 12 % off.

## Reference Libraries for Later Chapters

When the owner asks, export a run's references with
`sbr_export({ run_id, name })` (or the run page's Export button): cast, heights,
the final look and full timeline per character, the first accepted pane per
look, reference sheets, style notes and the latest environment model (set
states at their final values). The plugin cannot write files: it keeps the
library itself and answers with `path`
(`.storyboards/library/<name>/library.json`) and `json`; the orchestrator
writes that json to that path with `write_file`. A later chapter's run starts
with `sbr_start({ …, inherit: "<name>" })` (New run form: Inherit library):
the cast and heights, each character's final look at pane 0 (cite
"inherited from <name>"), the environment as draft r1 and the references are
seeded. The library is checked strictly; an unknown name is refused.

## Reviews

- **Round 1** (`full`): `sbr_phase({ phase: "review" })` freezes the storyboard
  and environment revisions, creates the review over every pane, and answers
  with one spawn line per enabled role. The orchestrator spawns ONE fresh
  session per line with `spawn_subagent`, that exact model and that one-line
  prompt, then ends its turn. It never polls a reviewer.
- **Each reviewer** calls `sbr_brief({ review_id, role })`, takes the panes in
  scope in order (`sbr_pane_start`, then `sbr_pane_done` with `clear`, `finding`
  or `n/a`), **looks at each pane with `sbr_pane_image({ pane })`** — whose
  answer IS the drawing — reports each problem with
  `sbr_finding({ pane, severity, message, evidence, fix, box })` — one finding
  per problem, in its own words, with the evidence it saw and the fix it
  proposes — and finishes with `sbr_report` in its role's shape. Status is
  DERIVED from those calls; no agent sets it.
- **A Peckboard session has no file tool that can read an image**: `read_file`
  is text only and the managed browser opens `http(s)` URLs only. So
  `sbr_pane_image` is the ONLY way to see a pane, for every role and for the
  orchestrator; `sbr_pane_image({ pane, page: true })` answers with the whole
  storyboard page instead. Manuscripts, beat sheets and other TEXT files a
  session reads itself.
- **A silent turn** earns one nudge; a second fails that role. A failed role
  does not hold the review open, and its ledger entries are not called fixed,
  because it proved nothing.
- Every reviewer cites the storyboard and environment revisions its review
  froze; the brief states them.

### Reviewers and What Each Checks

| Role | Checks |
| --- | --- |
| `dialogue` | Every manuscript line mapped to a pane: wording, speaker, order, repeats. Spoken, internal and system dialogue each in its own form; visible text and performance cues labelled separately. An unmapped line is a finding. With no `timing_sound` reviewer, also that each sound effect and music cue sits on the right pane |
| `anatomy` | Proportions, hands, left and right, joints, posture, motion, contact, garment fit, suit seals. Trace the visible boundary where a hatch, suit or room is meant to be airtight: open seams, holes, disconnected edges. Report limits of visibility as uncertainty |
| `character` | Each character against the approved reference sheet AND its previous appearance: face, hair, build, age, costume layers and fastenings, accessories, wounds, dirt, wetness, damage, which hand holds which prop. States change only when the story causes them and persist afterwards. Drawing style against the style guide |
| `environment` | Set geography, scale, props, doors, vents, fixtures, damage, materials, lighting, time of day and interface state against the previous pane in the same room, allowing for action and camera. Cite the established reference and propose the smallest fix |
| `shot_grammar` | The axis of action and the 180° line across cuts, the 30° rule, eyeline matches, match on action, shot-size variety and progression, one clear focal point, readable silhouettes, panel reading order, a story reason for every move, angle and lens, and that a deliberate line cross is motivated on screen. Plus the sequence checklist (below) |
| `coverage` | Every beat of the assigned scope covered or clearly motivated — action, cause, reaction, reveal, transition — plus the board format checklist: unique sequential pane numbers, scene and sequence headers, transition marks, camera-move and action arrows, aspect ratio and safe areas, index matching the panes |
| `cold_read` | The boards and their on-board text ONLY. A beat-by-beat reading of what happens, who wants what and where things are, and a finding for every pane it could not follow. It is never given the manuscript, the references, the beats or the ledger, in any round, and must not go looking for them |
| `timing_sound` | Each shot's duration against its dialogue at a natural reading pace, its action and its camera move; total running time against the target; each sound effect, music cue and line on the correct shot and frame range; sync in the animatic. Cite timecodes. Enabled only when the run has timings or audio |
| `geospatial` | The computed 2D checks (routes, sightlines, object jumps, camera positions) confirmed against the drawing, plus what only the drawing shows: an object on the wrong side, a route the plan allows but the pane contradicts, an unexplained flip in screen direction |
| `framing` | The drawn pane against the pane camera in the 3D model: the drawn shot size and angle, and which characters the drawing shows, against the expected projection. A drawn close-up on a camera four metres away is a finding. Plus the sequence checklist (below) |
| `inventory` | Its own room-by-room required list, derived from the manuscript, the approved boards and the references without reading the builder's inventory, audited against the model and the panes: presence, identity, room, position, orientation, dimensions, set state. Absent, duplicate, misplaced, rotated, mis-scaled, proxy-only or unresolved items, each with measured evidence |

### The Sequence Checklist

`shot_grammar` and `framing` judge every pane together with its previous and
next pane (opening all three with `sbr_pane_image`) and check: repeated tight
frontal framing, unintended lens contact (eyes into the lens), an unclear gaze
target, hidden or cropped action, and continuity broken across the cut. Each
finding names its pane; its `fix` is a concrete restage (shot size plus camera
position or angle), and its message starts with `RESTAGE:` when restaging is the
fix. A close-up with a shot-plan `motivation` is intended and not a density
finding; in write mode the brief gives each pane's planned shot and motivation.

The `orchestrator` runs the flow and records changes; the `environment_builder`
owns the model and the look timeline. Neither reviews the storyboard.

## The Orchestrator Does Not Decide

The orchestrator orchestrates; it never decides. It has no say over whether a
finding is valid, how serious it is, whether it is fixed or whether a fix is
acceptable. It spawns sessions, registers inputs, relays the owner's decisions
verbatim and records changes. It never argues with, excuses, downgrades,
justifies or explains away a finding, and never tells a reviewer or the
findings reviewer what to conclude. The plugin enforces it:

- `sbr_ledger_update` is refused to the orchestrator: the findings reviewer
  proposes a status, the finding's originating reviewer agrees (or not), the
  owner settles needs-decision, decides directly and waives.
- `sbr_room_post`: the orchestrator is the room's MEDIATOR — a `note` only
  (questions, summaries, invitations by mention); never a proposal, an
  agreement, a vote or a ruling.
- `sbr_report` is refused to the orchestrator: a reviewer reports its own role
  and only the findings reviewer amends another's.
- `sbr_fix_accept` is refused: the owner accepts or rejects a fix on the page.
- `sbr_look_upsert` / `sbr_look_commit` are the environment builder's alone.
- `sbr_redraw` takes only OPEN `ledger_ids`; the plugin derives the panes and
  gives the artist the findings' own message and fix verbatim.
- `sbr_submit_change` from the orchestrator must cite the `ledger_ids` it
  addresses on panes with open entries; it never changes a status.
- An `sbr_phase` note is progress text only: while reviews or findings are
  open, a note with a judgement word (false positive, not a real issue,
  acceptable, intentional, waive, ignore, dismiss, justified, by design) is
  refused.
- After the findings reviewer's triage the plugin routes every open entry by
  itself, so none is left for the orchestrator to pick from.

The findings reviewer triages on the evidence alone and ignores any
orchestrator commentary about a finding; what it sets is a proposal to the
reviewer that filed the finding.

## Finding Severity

- **BLOCKER**: the story is wrong or unreadable here — a missing or wrong beat,
  line or speaker, a continuity break that misleads the viewer, a route that
  cannot be drawn at all, a model that fails its inventory or scale audit, or a
  pane the cold read could not follow.
- **MAJOR**: a clear craft or continuity error a viewer would notice — an
  unmotivated line cross, an off-model character, a wrong prop, a timing that
  cuts off a line, a drawn-versus-expected mismatch.
- **MINOR**: polish or taste that does not mislead the viewer.

No reviewer drops a finding because of its severity. The findings reviewer may
raise or lower one and records why.

## The Findings Ledger

The plugin keeps it; there is no ledger file to maintain. Each entry has a
stable id (`SB-F001`), its role, pane, severity, message, the review that first
and last saw it, a regression count and a status: `open`, `fixed`,
`resolved-by-evidence`, `needs-decision` or `waived`. A later round recognises
the same problem by its fingerprint even after a rewording, so an id is reused
rather than a duplicate opened; an entry that was fixed and is found again is
reopened and its regression count goes up.

- The ledger is **shown late**: a reviewer sees the open entries in scope for
  its own role only in a change or final review, and only after its first
  `sbr_report` (call `sbr_brief` again to see them), so its own pass stays
  independent. `cold_read` is never shown it.
- After a review with findings the orchestrator launches ONE fresh findings
  reviewer (system prompt `review`). Its first call is
  `sbr_brief({ review_id, role: "findings_reviewer" })`, which registers it
  (so it can look at panes with `sbr_pane_image`) and lists the open ledger
  entries. It verifies each finding against the pane and the manuscript,
  reconciles overlapping reports, adds the cold-read comparison rows
  (`sbr_report` with `role: "cold_read"`), and triages each entry with
  `sbr_ledger_update`: `needs-decision` when the evidence cannot settle it
  (applied at once; the arbiter decides), `resolved-by-evidence` when the drawing proves the
  finding wrong, `fixed` only when the fix can be seen — those two are a
  PENDING RESOLUTION sent to the reviewer that filed the finding, and the
  entry stays open until it agrees. It does not fix the storyboard. If it
  stops without finishing, a fresh one takes over.
- An orchestrator that gives up (a note with `sbr_phase` and nothing else,
  twice, while the run waits on it) is replaced by a fresh one; with
  `autonomous: false` the run pauses with its note as the reason.
- **Only the user waives, and only a `MINOR`** — on the Storyboards page, with a
  note. A waived entry cannot be reopened by a session. No session proposes a
  waiver, and none puts a `needs-decision` entry to the user: the arbiter
  decides it.

## The Run Room

Every run has a chat room (`sbr_room_read` / `sbr_room_post`): a `general`
channel and one channel per finding (`SB-F010`). Every run session posts there
except the cold reader, which never sees it; a reviewer of a running review
sees the channels of its panes only after its first `sbr_report`. Kinds:
`note`, `evidence`, `proposal` (`{ status }` — a resolution), `counter` (a
reply to a finding's stored rationale), `agree` / `disagree` (with a pending
resolution's `PR-n`; a disagreement carries the counterargument). A post that
mentions a role or lands on a finding wakes the sessions concerned; the page's
Room tab shows the channels with the owner's unread counts, each finding's
originator and pending resolution, the history and the owner's actions. The
orchestrator mediates there and nothing more.

## Originating-Reviewer Agreement

Each ledger entry records the session that filed it (its originator). Nothing
resolves an entry but that session's explicit `agree`, the arbiter's decision
on a case, or the owner. ("The owner" as the one an entry goes to below is the
arbiter in an autonomous run.)

- The findings reviewer's `fixed` / `resolved-by-evidence`, a change review
  that no longer finds it, a room proposal, a thread decision or a redraw are
  all a PENDING RESOLUTION on its channel; the entry stays `open` and the
  originator is messaged with the proposal, rationale and evidence.
- Silence is not consent: an originator that ends turns without answering is
  nudged, then the entry goes to the owner as `needs-decision` (still
  unresolved). An originator session that is gone escalates at once.
- A disagreement disputes the proposal. It stays open for the proposer's
  reply: a new proposal (which asks the originator again) or a withdrawal.
  After two turn ends of the proposer or the originator with neither, the
  entry goes to the owner as `needs-decision` ("PR-n disputed: <counter>");
  a proposal from the plugin itself (a change review) or from a proposer
  that is gone goes to the owner at once. A dispute never resolves on its
  own.
- `needs-decision` leaves only by the originator's agreement or the owner.
- The run cannot close, and its final review does not start, while an entry
  is pending or disputed.
- The owner (on the page) can always decide a status directly, waive a
  MINOR, and accept or reject fixes; each is recorded on the channel.
- Agreed and decided rationales are kept: later reviewers see them after their
  first report, and re-filing a settled finding on the SAME evidence (pane
  image and environment unchanged) needs a `counter` to the rationale first.

Never answer for an originator.

## Issue Sweep

Every reviewer except the cold reader sweeps each finding: after
`sbr_finding` on pane N, its answer lists panes N-3…N-1 and N+1…N+3 (inside
the run, even outside the review's scope). Look at each one and answer it with
`sbr_sweep({ review_id, finding_id, pane, same, note, box })`. `same: true`
records a linked finding on that pane (message prefixed with the origin's
ledger id) and extends that side three panes past the hit; a side ends after
three clean panes past its last hit or at the run's edge. `sbr_pane_done`
does not answer a sweep, and `sbr_report` is refused until every swept pane
is answered. A reviewer that still owes sweep panes is not done — also after
its report, for a finding filed later — so its review stays running until it
answers them or the watchdog fails it; the watchdog's nudge names the owed
panes.

## Issue Threads

When sessions of a run disagree about the environment, a character's
placement, an object, a camera, a look or what fix to make, any of them except
the orchestrator opens a thread with `sbr_thread_open({ ledger_ids or pane,
topic, question, invite })`; the plugin wakes the invited roles (environment
builder, the current review's reviewers, findings reviewer, fix desk, artist).
Participants post with `sbr_thread_post`: `propose` a concrete change (env
patch with existing ids only, placement, object, camera, look with a cite, or
art text), or `agree` / `object` to a proposal id, always with evidence. It is
decided when every active participant agrees on one proposal. After 4 rounds
still split, or with fewer than two active participants, the findings reviewer
rules (`sbr_thread_rule`); if it took part, or rules `null`, the linked entries
become needs-decision and the owner picks a proposal (or no change) on the
page's Threads tab. A participant that ends a turn owing a post is nudged
once, then dropped from the vote. The plugin applies the outcome itself: env,
placement, object, camera and look changes go to the environment builder, whose
commit records ONE change citing the thread and its ledger ids; an art fix is
redrawn with the decided text (write mode) or replaces the fix desk's ask
(review mode). A thread decides the CHANGE, never a finding's status: its
entries stay unresolved until their originator agrees. The environment
builder's commit is checked against the decided patch; a commit without it is
not recorded as the thread's change. Thread posts are mirrored on the
findings' room channels. The orchestrator only reads threads (`sbr_thread_get`).

## The Fix Desk

The plugin opens one fix desk session per review round once the findings
reviewer's turn ends with EVERY open entry that review found set with
`sbr_ledger_update` (open, needs-decision, resolved-by-evidence or fixed);
the orchestrator can start it earlier with `sbr_fix_desk_start({ run_id })`. It runs
on `settings.fix_model` (a codex: or grok: model) or, in write mode, the
artist model; review mode without `fix_model` skips it with an activity note.
Every finding whose entry is still `open`, with a box and a severity in
`settings.fix_severities` (default all three), becomes part of ONE ticket per
pane — never a resolved-by-evidence, needs-decision, waived or fixed one;
`RESTAGE:` findings go to the artist instead (write mode: the plugin sends
them itself after the triage). The desk paints an edited pane, composites only the
padded boxes onto the original and proposes it (`sbr_fix_proposed`), or sends
contradicting asks to the owner (`sbr_fix_conflict` → needs-decision). Only
the owner accepts or rejects each proposal, on the page: `sbr_fix_accept` is
refused to every session, the orchestrator included. Accepting is the owner's
decision, so the accepted asks' entries are set `fixed` on the owner's
authority (recorded on their channels). Accepted fixes become one storyboard
revision and one change per batch window, re-reviewed ± 1 like any change. A
rejected fix leaves its findings open for the owner.

## Changes and Re-Review

Every fix the owner makes — or one made by a session spawned for it at the
owner's request — is recorded as it happens:

```text
sbr_submit_change({ summary, panes, env_touched, items, set_states, ledger_ids })
```

- From the orchestrator, a change on panes with open or needs-decision
  entries must cite the `ledger_ids` it addresses, or it is refused. The
  citation is recorded only, and the summary is free text: neither changes a
  ledger status — the change review and the findings reviewer propose, the
  finding's originating reviewer agrees, and the owner decides.
- A change that names neither panes nor items nor set states is refused: nothing
  would be re-reviewed. Name the items and set states you touched, or the later
  panes they appear in are not re-checked.
- **Scope**: the touched panes ±1, plus every later pane in which a touched item
  or set state persists. ALL enabled reviewers check that scope, in fresh
  sessions, on the frozen revisions.
- **Batching window**: a change starts a review in `batching` with a deadline of
  `batchWindowSec`; a change recorded before the deadline joins the same review
  and widens its scope. Record the rest of your fixes inside the window so they
  are reviewed together. One review runs at a time: a window that closes while
  another review is running waits for it.
- **Superseding**: a new change touching the panes of a review that is still
  running marks that review `superseded` — its sessions are told to stop — and
  its scope joins the new batch. That includes the final review.
- **Results**: against the open ledger entries in its scope, a change review
  reports `fixed` (no longer found — a PROPOSAL sent to the entry's
  originator, never a resolution by itself), `still` (found again, same ledger
  id) and `new`. `fixed` is only proposed when the role that owns the entry
  finished with a usable result.
- Panes that were redrawn are registered again with `sbr_set_panes` first, which
  makes the new storyboard revision the change review freezes.

## Round Cap and Usage Limits

An autonomous run never pauses at its round cap: it closes with its report
(Autonomous Runs). Tell the user what the report leaves open and what was
tried. With `autonomous: false`: after `roundCap` finished change reviews that still leave a `BLOCKER` or
`MAJOR` open, or as soon as one ledger entry regresses twice, the run pauses as
`needs-owner` with the reason on the page and no further review starts. Report
the open entries, what was tried and the specific blocker to the user, and wait
for direction. Recording a change picks the run back up: a person has acted.
Stop and report in the same way when a required source, design decision or
permission blocks progress.

A session whose turn crashes on a usage, rate or quota limit (any role, both
modes) also pauses the run as `needs-owner` ("<role> hit a usage limit: …")
instead of being nudged. It goes on by itself once that session works again:
Peckboard resumes it after the reset, and the plugin tries it every 15 minutes.

## Resuming a Run

A run that is `needs-owner`, `failed` or `cancelled` can be picked back up by
the owner with **Resume run…** on the Storyboards page (the run header, or the
run's row in the runs list), or by the owner's own chat session with
`sbr_resume` when the owner asks (Repair Tools, below). A session that belongs
to a run can never resume one. A run paused before 1.10.0 never starts by
itself: it waits for this resume, then follows the autonomous rules; past its
round cap that is the arbiter's queue, one last review and the close. A closed run cannot be resumed, nor can one
whose folder or frozen storyboard or environment revision is gone.

The dialog shows why the run stopped and takes a note for the orchestrator
(sent verbatim) and, optionally, a different orchestrator model. On resume the
plugin:

- keeps the ledger exactly as it was: no status changes, nothing settled;
- leaves every finished reviewer finished, and resumes each unfinished one in
  its own session with only the panes it still owes (a fresh session for the
  same role if its session is gone; it is never shown another reviewer's
  findings);
- resumes the artist, the fix desk, the environment builder and the findings
  reviewer the same way when they still owe work;
- sends the orchestrator a "Resumed by owner" brief with where things stand
  and the owner's note, in its own session, or in a fresh one when that session
  is gone or a new model was picked;
- sets the run back to `intake` or `reviewing` by its phase, clears the pause,
  moves the stop reason into the run's resume history and logs
  "Resumed by owner: <note>".

If you are the orchestrator and get that brief: carry on from where the run
stopped, do not redo finished work, and do not spawn a session for a job the
brief says the plugin already resumed.

A `reviewing` run with a failed reviewer can be resumed too (the owner's
`POST resume`): the failed role goes back to work in its ORIGINAL session.
Before any session is put back to work the plugin checks the run's storage:
a run still in the old storage layout is migrated first, and a half-done
write is finished; if either fails, the resume is refused with the reason.

## Repair Tools

When the owner asks you to repair a broken run, and only then:

1. `sbr_repair_check({ run_id })` lists what is wrong and the tool that fixes
   each problem, in order. Without `run_id` it gives one line per run.
2. `sbr_migrate` moves a run out of the old storage layout, one step per call;
   `sbr_restore_origin` brings back a finding that was never saved although its
   sweep was; `sbr_repair_findings` does that for every lost finding of a run at
   once, and puts back index rows it lost; `sbr_resume` puts a stopped run back
   to work.
3. Each of the four takes two calls. The first is a dry run: it writes
   nothing and answers what would change plus a `confirm` token. Show the owner
   what would change, then call again with the same arguments,
   `dry_run: false` and the token. `sbr_migrate` and `sbr_repair_findings` answer
   a new token with every step; keep calling with it until `done` is true. If a token is refused, run
   the dry run again.
4. Check again when you are done, and report what you repaired.

Every repair is recorded as "repair by session" with your session id, not as
the owner's. Never invent a box or evidence for a restored finding. If
`sbr_repair_findings` lists panes as `not_repairable`, tell the owner: a
reviewer has to look at them again. A tool that answers `busy: true` saved
nothing; call it again with the same arguments. These tools
decide nothing about the review: settling or waiving findings, accepting fixes
and the round cap stay the owner's, on the page. Sessions of a run, and their
subagents, are refused.

## Storage Pauses and Display Ids

- **Storage pause.** When the plugin cannot store a call (a store write
  fails, or a document would pass the size budget) the tool answers with an
  error starting `storage:` and the run pauses for the owner (`needs-owner`,
  pause kind `storage`, the reason on the page). If you get one: do not retry
  in a loop and do not work around it; end your turn and wait. The watchdog
  does not count those turns against you, and only the owner's resume lifts a
  storage pause.
- **Display ids versus uids.** `SB-F010` is a display label. Every ledger
  entry also has a permanent uid (`le_…`) that links really resolve by, and
  the plugin never reuses a display id. An entry may answer to an old display
  id as an alias (after the storage migration gave an orphan finding a new
  one); tools accept the display id, the uid or the alias.
- **Computed findings.** A geometry finding has no originating session until
  the reviewer of its role confirms it: pass its check id (or ledger id) in
  `sbr_report`'s `confirmed`. Until then a resolution of it goes to the
  owner.

## Sessions View

The owner watches every session of the run on the page's **Sessions** tab:
one tile per session with its status (working, awaiting approval, owes the
room an answer, usage limit, failed, gone or idle), its progress (panes
checked, findings, sweep panes owed, panes drawn, tickets, triage) and its
last few tool calls with their arguments. Two things follow for you:

- Everything you do through an sbr_* tool shows there with its arguments, so
  make each call say what you are doing; silent work does not show.
- A tile that "owes an answer" is you, if you filed the finding the room is
  waiting on: answer it with `sbr_room_post` (agree or disagree) before you
  end your turn.

The view is read-only. It never messages a session.

## Closing

When the ledger is settled (every entry `fixed`, `resolved-by-evidence` or
`waived` — agreed by its originator or decided by the owner, nothing pending)
and nothing is batching or running, the plugin starts a **final
review** of every pane on the latest revisions by itself and asks the
orchestrator to spawn its reviewers. The run closes only when every enabled
reviewer reports clear in that review and the ledger is still settled. What a
final review finds is triaged and fixed like any round's, until the round cap;
the last review of a closing run is only recorded and reported. You never set
the status.

An autonomous run also closes with findings still open (outcome
`closed_with_open_findings`). Read its final report on the page and give the
user every open finding with its reason.

Report at the end: the final storyboard and environment revisions, the
reviewers' clearances, the closed ledger with any user waivers, the inventory
and scale result, and the link to the run on the Storyboards page. Deliver the
storyboard, the ledger and the environment summary to the user as Peckboard chat
attachments with `share_file`, each with a descriptive caption, and confirm that
each share succeeded.

## What Not to Do

- No Blender, no `.blend` file, no separate scene-state or camera index: the
  environment model and its revisions replace all of it.
- Do not keep a ledger, a status or a pane list of your own beside the plugin's.
- Do not poll a reviewer or ask one how it is doing; the plugin reports when a
  review is done.
- Do not let a reviewer fix what it found, and do not fix a finding no reviewer
  has reported.
- Do not reuse a session across roles or across reviews, and never let the
  environment builder audit the inventory.
- Do not use a Fable model for any role.
