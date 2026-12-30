# Storyboarding Plugin Build Plan

Owner-approved on 2026-12-12 (Peckboard plan `7ce5ecd0`, v3). This file is the source of truth for every build card. When a card and this file disagree, this file wins. If you settle an open point or change a contract, write it here in the same commit.

## Goal

A Peckboard plugin that reviews a storyboard against its manuscript with one Peckboard session per reviewer role and shows the review live on a plugin page. It replaces the Blender-based `storyboard-review` skill workflow.

## References

- Approved design: `design/f-reviewer-views.html` (open it in a browser and click **Simulate run**, then **Simulate change**, then click each session). Earlier designs `a-`…`e-*.html` are history only.
- Template plugin (same stack, same session-backed pattern): `peck-plugins/release-testing/` (read its `docs/PLAN.md`, `src/`, `page/`, `scripts/`, `test/`). Copy its patterns rather than inventing new ones: manifest built from code, `ROUTES` map, store helpers with size checks, `session_index`, watchdog in `session.agent.ended`, page bundle inlined by esbuild, `plugin-ui-fetch` bridge, throttled refetch on `plugin-data` frames plus a poll while live, `scripts/scratch-peckboard.mjs`, `scripts/mcp-smoke.mjs`.
- Host limits learned from the survey: store documents are capped at 256 KiB; `peckboard_read_file_base64` is capped at 1 MiB and only works inside a tool call; the page bridge carries text only; the `peckboard_exec` allowlist has no image tools; plugin pages run in a sandboxed iframe without `allow-same-origin`.
- **Page CSP (settled, card 1; header added in card 4): `data:` images load.** Core stamps none of its global security headers on `/plugin-api/*` — the plugin owns its response headers (`peckboard/src/security.rs`, `security_headers`; core passes a plugin's headers through, `src/routes/plugin_api.rs`). Card 1 checked in a real browser that a `data:image/png` decodes. Card 4 adds the page's own policy, because the page shows text agents wrote — see Page → Security.
- **Model catalog (settled, card 1): no vision flag.** `peckboard_list_models` returns `{id, display_name, provider, account_id, thinking, tier}` only (`peckboard/src/plugin/host.rs`, `list_models_impl`), so the plugin cannot enforce "vision-capable model for every role except `dialogue`, `coverage` and `timing_sound`". The rule stays advisory: the tool schema and the New run form say it, the plugin does not refuse. Fable models are filtered out of every list the plugin offers.
- **Permissions (settled, card 1):** `provide_mcp_tools`, `data_store`, `models_read`, `project_files_read`, `project_files_write`, `session_orchestrate`, `user_authority`, `contribute_sidebar` — all in `ALLOWED_PERMISSIONS` (`peckboard/src/plugin/manager.rs`). NOT `process_exec`: the only command in the plan is `pdftoppm` during intake, and the orchestrator session runs that itself. `peckboard_list_project_files` / `_read_file` / `_read_file_base64` / `_write_file` work only inside a tool call and act on the CALLING session's folder, so file work belongs in the run sessions' tools, never in a page route.

## Roles

Fourteen reviewer roles plus the orchestrator (`scale` came with 1.16.0, `emotion` with 1.18.0, `objects` with 1.24.0). Role ids are fixed and used everywhere (store, tools, page):

| Role id | Name | Checks |
| --- | --- | --- |
| `orchestrator` | Orchestrator | Runs the flow, spawns reviewers, launches the findings reviewer, records changes |
| `dialogue` | Dialogue | Every manuscript line mapped to a pane: wording, speaker, order |
| `anatomy` | Anatomy | Hands, joints, posture, suit seals |
| `character` | Character | Each character against the reference sheet and the previous appearance; state timeline |
| `environment` | Environment | Set geography, fixtures and set states against the previous pane in the same room |
| `shot_grammar` | Shot grammar | 180° line, 30° rule, eyelines, shot-size progression |
| `coverage` | Story coverage | Every beat covered; board format checklist |
| `cold_read` | Cold read | Reads boards only, never the manuscript; summary compared afterwards |
| `timing_sound` | Timing & sound | Shot length vs dialogue, sound effect and music placement (only when the run has timings or audio) |
| `geospatial` | Geospatial · 2D | Routes, positions, sightlines on the 2D plan |
| `framing` | Framing · 3D | Drawn pane vs the pane camera in the 3D model |
| `inventory` | Inventory | Every required item present, in the right room, at the right size |
| `objects` | Objects | Every object against its own reference picture: the same look in every pane |
| `scale` | Scale | Everything at the size it has: measured against the set plan, the people beside it and the panes around it |
| `emotion` | Emotion | Every face against what the moment calls for: overdone, too flat or the wrong emotion |

The environment model is built and edited by an `environment_builder` session (the old Geospatial Scene Preserver). It is not one of the eleven reviewers. The inventory reviewer must never be the session that built or edited the environment revision it audits.

## Architecture

```text
Plugin page (iframe, vanilla JS) --fetch bridge--> Plugin WASM (TS / Extism)
Plugin WASM --data_store--> runs, reviews, panes, findings, environment, reports, images
Plugin WASM --orchestrate--> orchestrator session --spawn_subagent--> reviewer subagents
Reviewer subagents --sbr_* MCP tools--> Plugin WASM
Plugin WASM --geometry engine--> computed findings (2D and 3D)
data_store writes --plugin-data WS frame--> page refetch
```

Plugin id `storyboarding` (wasm file `storyboarding.wasm`). MCP tool prefix `sbr_`. Sidebar label "Storyboards".

## Data Model

All documents stay under 250,000 bytes (check before writing; build every document before writing any). Split per run, per review and per pane so no `store_list` loads more than one run.

| Collection / key | Content |
| --- | --- |
| `runs/<run>` | id, folder id, title, manuscript path, reference paths, storyboard revision, environment revision, status, settings (`batchWindowSec` default 60, `roundCap` default 3, enabled roles, model per role), orchestrator session id, review ids in order, created/updated |
| `panes/<run>:<sbRev>` | ordered panes: index, label (`S4-01`), page number, box on the page `[x,y,w,h]` in 0–1, image ref, page image ref, sha256 |
| `img/<sha>:<n>` | image bytes as base64 chunks of at most 200,000 characters; `img/<sha>` holds mime, width, height, chunk count |
| `reviews/<run>:<review>` | id, kind (`full`, `change`, `final`), scope (pane indexes), change ids, status (`batching`, `running`, `done`, `superseded`, `cancelled`), storyboard and environment revisions, batch deadline, started/finished, per-role state: session id, status, current pane, activity text, pane statuses (`pending`, `checking`, `clear`, `finding`, `n/a`), finding count |
| `findings/<run>:<review>` | findings of that review: id, stable ledger id (`SB-F001`), role, pane, box `[x,y,w,h]` 0–1 or null, map pin `[x,y]` metres or null, object/wall id, severity (`BLOCKER`, `MAJOR`, `MINOR`), message, evidence, proposed fix, computed (bool), kind for change reviews (`new`, `still`), created |
| `ledger/<run>` | stable ledger ids → status (`open`, `fixed`, `resolved-by-evidence`, `needs-decision`, `waived`), first and last review, regression count, waiver (who, when) |
| `changes/<run>:<change>` | id, summary, panes touched, environment touched (bool), storyboard and environment revisions it produced, submitted by (session or user), at |
| `env/<run>:<envRev>` | environment model, see below; split into `env/<run>:<envRev>:<room>` documents if one room set would pass the size limit |
| `reports/<run>:<review>:<role>` | role-specific view data, see Reviewer Views |
| `session_index/<session>` | run, review, role |
| `activity/<run>` | last 200 events, newest first |


### Document Shapes Settled in Card 1

The collections card 1 writes have their fields fixed here; `src/types.ts` is the code side of this table. Later cards add fields, they do not rename these.

`runs/<run>`: `id`, `folder_id`, `title`, `manuscript` (folder-relative), `references` (folder-relative paths), `storyboard_source` (folder-relative directory or PDF), `sb_rev` (0 until panes are registered), `env_rev` (0 until the first commit), `status`, `phase`, `settings { batchWindowSec, roundCap, roles, models }` (settings keys stay camelCase as written above; `models` is role id → model id and every enabled role has one), `model` (the orchestrator's), `session_id`, `review_ids`, `pane_count`, `open_findings`, `now` (the page's live line), `error`, `started_by` (`user:<id>` or `session:<id>`), `created_at`, `updated_at`.

Run `status`: `intake` → `reviewing` → `closed`, plus `needs-owner` (round cap or a twice-regressed ledger id), `cancelled` and `failed`. `intake` and `reviewing` are the live states (the page polls every 5 s in them, 30 s otherwise).

Run `phase`, the design's phase bar: `intake`, `environment`, `freeze`, `review`, `findings`, `fixes`, `re_review`, `close`.

`activity/<run>`: `{ items: [{ at, text, status }] }`, newest first, at most 200 lines of at most 200 characters; `status` is `info`, `finding`, `done` or `failed`.

`session_index/<session>`: `{ run_id, review_id, role }`; `review_id` is null for the orchestrator and the environment builder. Its presence is also the guard that refuses a run's own session the run-control tools.


### Document Shapes Settled in Card 2

The flow engine's collections. `src/types.ts` is the code side of this table, `src/rules.ts` the rules that read it.

`panes/<run>:<sbRev>`: `{ run_id, sb_rev, items: Pane[], created_at }`. A `Pane` is `{ index, label, page, box, image, page_image, image_path, page_image_path, scene }` — `box` is the pane's rectangle on its page image in 0–1 (null when the pane is its own file), `image`/`page_image` are `img/` content ids, `image_path`/`page_image_path` the folder-relative source paths (`sbr_brief` hands those to the reviewer so it can open the drawing), `scene` the label prefix (`S4-01` → `S4`), which the 180° check groups by. **One document per revision**: every `sbr_set_panes` and every pane-box adjustment writes a new `sb_rev` and leaves the old one readable, because a running review froze it.

`reviews/<run>:<review>`: `{ id, run_id, kind, label, scope, change_ids, status, sb_rev, env_rev, batch_deadline, round, roles, tally: { fixed, still, new }, superseded_by, created_at, started_at, finished_at }`. `batch_deadline` is epoch milliseconds while `batching` and null once running. `round` is 0 for the full and final reviews and 1…n for change reviews. `label` is "Round 1 · full pass", "Change review 2", "Final review · every pane".

`roles` is role id → `{ role, model, session_id, status, current_pane, activity, panes, findings, reports, progress_seq, seq_at_last_end, idle_ends, briefed_at, finished_at }`. `panes` is pane index (as a string key) → `pending` | `checking` | `clear` | `finding` | `n/a`; every pane outside the scope is `n/a`. Role `status` is `queued` (spawned, not briefed) → `live` (briefed) → `clear` or `findings`, plus `failed` (the watchdog gave up) and `stopped` (its review was superseded or cancelled). **It is derived, never set by an agent**: a role becomes `live` on `sbr_brief` and finishes when every pane in scope has a result AND it has sent at least one `sbr_report`.

`findings/<run>:<review>`: `{ run_id, review_id, items: Finding[] }`, each `{ id, ledger_id, role, pane, box, map_pin, object_id, wall_id, severity, message, evidence, fix, computed, kind, created_at }`. `kind` is null in the full review (there was nothing to compare) and `new` or `still` in a change or final review.

`ledger/<run>`: `{ run_id, entries, next }`, `entries` keyed by ledger id (`SB-F001`, numbered by `next`), each `{ id, status, role, pane, severity, message, fingerprint, first_review, last_review, regressions, waiver, note, updated_at }`. The `fingerprint` is `role|pane|the first twelve significant words of the message`, lower-cased: that is how a later round recognizes the same problem after a rewording. `regressions` counts the times the entry went from fixed back to found; two pauses the run.

`changes/<run>:<change>`: `{ id, run_id, summary, panes, env_touched, items, set_states, sb_rev, env_rev, submitted_by, review_id, at }`. `items` and `set_states` are the environment ids the change touched, which is what widens the scope to later panes.

`reports/<run>:<review>:<role>`: `{ run_id, review_id, role, data, reported_by, updated_at }`. `data` is the role's view shape from Reviewer Views, validated strictly; top-level keys are MERGED across calls, so a role can report its lines first and its comparison rows later.

`runs/<run>` gains: `active_review_id`, `change_ids`, `env_session_id`, `owner_reason` (why it paused for the owner), and the orchestrator watchdog's `progress_seq`, `seq_at_last_end`, `idle_ends`. `session_index/<session>` gains `idle_ends`, the watchdog counter for a session with no review state of its own, and `role` may now also be `findings_reviewer`.

A run's reviews and changes are read through `review_ids` and `change_ids` — never `store_list` — so no read ever loads more than one run.

### Image Ingestion Settled in Card 2

`sbr_set_panes` reads each image with `peckboard_read_file_base64` (the calling orchestrator's folder; capped at 1 MiB by core, and refused above that with the byte count). The type comes from the file name (`png`, `jpg`, `jpeg`, `webp`, `gif`; anything else is refused before the read). `sha` is OPTIONAL: when the caller passes its own content hash the image is stored under it, and when it does not the plugin hashes the base64 itself (a 64-bit FNV-1a plus the length, `src/image.ts`), so dedup works either way. `width`/`height` are read out of the file header (PNG, GIF and JPEG); an unreadable header stores `0, 0`, which the page takes as "lay it out at its natural size".
`img/<sha>`: `{ mime, width, height, chunks, base64_len }`; `img/<sha>:<n>` is `{ data }`, `n` from 0, at most 200,000 base64 characters each and at most 8 chunks (≈ 1.1 MB of base64, above core's 1 MiB file read). Chunks are written before the header and the header is deleted before the chunks, so a reader never sees a half-written or half-deleted image. `sha` is the caller's content hash of the source file, so an image ingested twice is stored once.
## Environment Model

Units are metres, map coordinates `x` east and `y` south (SVG orientation), `z` up. One model per connected environment, versioned: every `sbr_env_commit` produces a new revision and an entry in the run.

```text
rooms:      [{ id, name, x, y, w, h, level }]
walls:      [{ id, x1, y1, x2, y2, height }]          openings are gaps between wall segments; one id may be several segments
doors:      [{ id, kind: door|hatch|window, x1, y1, x2, y2, statesByPane? }]
items:      [{ id, name, room, x, y, w, d, h, rotationDeg, source, provisional, positionsByPane? }]
characters: [{ id, name, heightM, colour }]
positions:  { [paneIndex]: { [characterId]: { x, y, facingDeg } } }
cameras:    { [paneIndex]: { x, y, z, yawDeg, pitchDeg, fovDeg, aspect } }
setStates:  [{ id, label, valuesByPane: { [paneIndex]: string }, motivatedBy?: beat }]
required:   [{ id, name, room, w, d, h, source }]       inventory reviewer's independently derived list
```

### Environment Rules Settled in Card 3

The code side is `src/types.ts` (the document), `src/env.ts` (reading a call into the model) and `src/envTools.ts` (the tools).

`env/<run>:<envRev>`: `{ run_id, env_rev, committed, rooms, walls, doors, items, characters, positions, cameras, setStates, required, split_rooms, edited_by, created_at, updated_at }`.

- **Revisions and the draft.** Revisions `1 … run.env_rev` are COMMITTED and never written again; `run.env_rev + 1` is the draft `sbr_env_upsert` edits (`committed: false`). `sbr_env_commit` only flips that flag and bumps `run.env_rev`, so nothing is copied and no running review's frozen revision moves. A new draft starts as a copy of the revision in force, so an edit never loses what an earlier revision established. A commit needs at least one room.
- **Splitting.** When a revision would pass the 250,000-byte document budget, its items and required rows are written per room into `env/<run>:<envRev>:<room>` and the shell lists those rooms in `split_rooms`; `getEnv` rejoins them. Every part is size-checked before the first write, so a split write cannot fail half-way, and a single room that will not fit is refused with the limit named.
- **Patch semantics, ids stable.** Every list is upserted BY ID: an id the model already holds is updated field by field (what the call leaves out keeps its value), a new id must carry every field without a default, nothing is renamed, and `remove: { rooms, walls, doors, items, characters, set_states, required }` is the only way an entry leaves the model. Removing a room that still holds items is refused by name; removing a character also drops its positions.
- **Walls are SEGMENTS and may share an id.** `W-4` is four rows in the mockup, and the openings are the gaps between them, so a wall row is identified by its id AND its two ends and must always carry all four coordinates. To move a segment, remove the wall and add its segments again. Doors, items, rooms, characters, set states and required rows have unique ids.
- **Defaults.** Wall `height` 2.6 m; character `heightM` 1.75 m; camera `z` 1.5 m, `pitchDeg` 0, `fovDeg` 55, `aspect` 400 / 240 — the mockup's lens. A new camera must carry `x`, `y` and `yawDeg`. `yawDeg` runs from east towards south (the map's own sense of `y`) and `pitchDeg` is positive looking UP.
- **`positionsByPane` on an item** records where it stands in a pane when it is moved during the scene; the object-jump check reads it, and the position in force at a pane is the latest entry at or before it, else the item's base `x, y`.
- **Cross-references are checked**: an item or required row must name a room the model holds, and a position must name a character it holds. Pane keys of `positions`, `cameras`, `statesByPane` and `positionsByPane` must be pane indexes of the storyboard.
- **Who may write what.** `sbr_env_upsert` and `sbr_env_commit` are the environment builder's; the inventory reviewer may write only `required` (and `remove.required`). `sbr_env_get` is open to any run session, and a session with no `session_index` entry that names a run REGISTERS as that run's environment builder on its first `sbr_env_get` / `sbr_env_upsert` / `sbr_env_commit`, exactly as a findings reviewer registers on its first `sbr_ledger_update`. The run records it as `env_session_id`.
- **The inventory reviewer never audits a revision it edited** (PLAN.md, Roles). Three things enforce it: a session cannot hold two roles (`sbr_brief` refuses the builder's session), the run's `env_session_id` is refused as an inventory writer, and an inventory write is refused when the session appears in the `edited_by` list of the revision its review froze. Its `required` rows land in the DRAFT, which is always a later revision than the one it audits.
- **`sbr_env_get`** answers with the revision the caller's review froze, else the draft, else the last committed revision; `env_rev` names another. A revision that was never written comes back as an empty model with `missing` saying what the checks cannot do yet.

## Geometry Engine

Pure TypeScript in `src/geometry/`, no host calls, fully unit-tested. It runs on every environment commit and when a review starts, and writes **computed** findings attributed to `geospatial` or `framing`. The sessions for those roles read the computed results through `sbr_brief`/`sbr_geo_checks`, add judgement findings that need the drawing (for example an object drawn on the wrong side), and supply what only vision can tell (drawn shot size, drawn camera angle) through `sbr_report`; the engine then compares drawn against expected.

| Check | Rule |
| --- | --- |
| 180° line | Sign of the cross product of (character B − character A) and (camera − A) changes between consecutive panes of the same scene for the same pair |
| Route vs walls | Segment from a character's position in pane n−1 to pane n properly intersects a wall segment (openings are gaps, so passing a door is clear) |
| Sightline | Segment between two characters intersects a wall |
| Camera position | Camera lies inside some room |
| Object jump | An item moves between panes with no set-state change recorded |
| Expected shot size | Project each character's box (0.44 × 0.3 × height) through the pane camera; frame-height fraction ≥ 1.6 `CU`, ≥ 1.1 `MCU`, ≥ 0.72 `MS`, else `WS` |
| In frame | A character's projected box lies outside the frame while the drawing shows it, or the reverse |

Projection: camera basis from `lookAt(eye, target)` in right-handed coordinates `(x, −y, z)`; focal length `(W/2) / tan(fov/2)`. The mockup's `proj`, `charBox`, `expShot`, `sideOf` and `segHit` are the reference implementation.


### Geometry Rules Settled in Card 3

`src/geometry/` is `vec.ts` (vectors and `W3`, the map → world bridge), `plan.ts` (`orient`, `properlyCross`, `segHit`, `crossPoint`, `roomOf`, `sideOf`), `camera.ts` (`lookAt`, `cameraBasis`, `proj`, `charBox`, `projectCharacter`, `shotOf`, the thresholds) and `checks.ts` (the checks). `src/geo.ts` is the only module that joins it to the store.

- **Facts, not just findings.** A check answers with a FACT per thing it could decide — `{ id, check, role, pane, ok, severity, message, evidence, fix, map_pin, object_id, wall_id, characters, data }` — whether or not anything is wrong. The facts that are not `ok` become computed findings; the rest are what `sbr_brief` and `sbr_geo_checks` show a reviewer so it can confirm them. Check ids: `line_180`, `route_wall`, `sightline`, `camera_room`, `object_jump`, `expected_shot`, `in_frame`, `drawn_shot`, `drawn_angle`, `drawn_side`, `drawn_in_frame`.
- **A fact's `id` is stable** (`route_wall:7:ilo:W-12`): the same model and panes always produce the same id. A finding records it as `computed_id`, which is how one computed fact never opens a second ledger id, however often the engine runs.
- **Role attribution.** Everything decided on the 2D plan is the `geospatial` reviewer's (`line_180`, `route_wall`, `sightline`, `camera_room`, `object_jump`); everything decided by projecting through the pane camera is the `framing` reviewer's (`expected_shot`, `in_frame`, `drawn_*`). A fact of a role the run disabled is dropped — there would be nobody to confirm it. The `shot_grammar` reviewer is SHOWN the 180° line, the expected shot size and the drawn-side result as advice, because its cut cards are computed from the same model, but the findings stay the geospatial and framing reviewers'.
- **Severity**: `route_wall` is a `BLOCKER` (it cannot be drawn at all); `line_180`, `sightline`, `camera_room`, `object_jump` and every `drawn_*` mismatch are `MAJOR`. `expected_shot` and `in_frame` are informational facts and never findings on their own.
- **A pair check only compares consecutive panes of the SAME SCENE** (the label prefix, `S4-01` → `S4`), and is reported on the later pane: a cut to another scene is neither a walk nor a continuous eyeline.
- **Object jump**: an item counts as moved past 0.25 m (a drawing is not a survey), and the move is motivated when ANY set state takes a new value at the later pane.
- **Expected camera angle**: `pitchDeg ≥ 15` → `low`, `≤ −45` → `overhead`, `≤ −15` → `high`, else by height (`z ≤ 1.0` → `low`, `z ≥ 2.2` → `high`, else `eye`). A drawn `dutch` angle is never compared: the model has no roll.
- **The frame is measured in fractions of its own height** (width `aspect`, height 1), so a shot-size fraction is the same number the mockup's 400 × 240 canvas produces and does not depend on how many pixels the page draws.
- **What only vision can tell** reaches the engine through two reports: `framing.panes[]` gives `shot`, `angle` and `characters` (the characters the drawing shows), `shot_grammar.panes[]` gives `shot` and `side` (which side of frame the model's FIRST character is drawn on). The drawn-vs-expected facts exist only for the panes a report has reached.
- **When it runs.** On every `sbr_env_commit` (the answer says what it found per check), when a review starts (`createReview` / `startReview` → `recordComputedFindings`), and again when the `framing` or `shot_grammar` reviewer reports — that last one is what turns a drawn-vs-expected mismatch into a computed finding. Every pass is idempotent. Results are never cached: a check is cheap and the drawn comparison changes the moment a reviewer reports.
- **A review keeps the revision it froze.** A commit during a running review does not rewrite that review's computed findings; the commit's answer says so and asks for a change (`sbr_submit_change` with `env_touched`), whose change review freezes the new revision and carries its computed findings.
- **A computed finding is not a pane RESULT.** It is counted against its role, but it does not set the pane's state, because the engine records it before the reviewer has looked — a pane with a result would let the role finish without checking it.
- **Scope from the model** (`envScope`): a touched set state persists into each later pane until the pane that gives it a new value, which the model now says. An item has no "appears in" list, so a touched item still persists to the end of the storyboard — too wide rather than too narrow.

## Reviews and Changes

- **Round 1** (`full`): all enabled reviewers on every pane.
- **Change review** (`change`): created by `sbr_submit_change` (from a session or the page's "Record change" form). Scope = touched panes ±1, plus every later pane in which a touched item or set state persists. It starts in `batching` with a deadline of `batchWindowSec`; changes submitted before the deadline join it and widen the scope. When the deadline passes it moves to `running`, freezes the storyboard and environment revisions, and all enabled reviewers check only the scope.
- **Superseding**: a new change touching panes of a review that is still `running` marks that review `superseded` (its sessions are told to stop) and its scope joins the new batch.
- **Results**: a change review reports, against the open ledger entries in its scope, `fixed` (no longer found), `still` (found again; reuse the ledger id) and `new`.
- **Closing**: a `final` review of every pane on the latest revisions runs when no change review is pending. The run closes only when every enabled reviewer reports zero open findings in it, and every ledger entry is `fixed`, `resolved-by-evidence` or `waived`. Only the user waives, and only `MINOR` findings.
- **Round cap**: after `roundCap` change reviews that leave a blocker or major open, or when the same ledger id regresses twice, the run pauses with status `needs-owner` and the page shows why.
- **Findings reviewer and fixes**: after a review with findings, the orchestrator launches a fresh findings-reviewer session (system prompt `review`) that verifies findings, reconciles overlaps and sets `needs-decision` where needed. Fixes are made by the owner or by sessions; every fix is recorded with `sbr_submit_change`.


### Flow Rules Settled in Card 2

These answer the questions the summary above leaves open. The code is `src/flow.ts` (the documents and the sessions) and `src/rules.ts` (the pure rules, unit-tested on plain data).

- **No timer: a deadline and a tick.** A wasm plugin has no clock of its own, so the batch window is a deadline on the review document and `tick(run)` compares it with the clock. `tick` runs on EVERY accepted MCP tool call, EVERY page route (`GET state` ticks every live run, `GET run` ticks that run) and the `session.agent.ended` hook. A window that closes while nothing happens is therefore acted on by the next thing that happens.
- **One review at a time.** A batch window that closes while another review is still `running` waits for it and starts on the first tick after that review finishes. Two reviews at once would put two sessions of the same role on the same panes, and the page shows one live review.
- **Round 1 is started by `sbr_phase`.** `sbr_phase({ phase: "review" })` freezes the revisions, creates the `full` review over every pane and answers with one spawn line per enabled role (role, model, the one-line `sbr_brief` prompt). Calling it again returns the existing round 1 rather than starting a second.
- **The final review starts by itself.** On any tick, a run that is `reviewing` with no review batching or running, a finished round 1, and every ledger entry `fixed` / `resolved-by-evidence` / `waived` gets a `final` review over every pane on the current revisions, and the orchestrator is told to spawn its reviewers. One per pair of revisions. The run then closes only if every enabled reviewer reports `clear` in it and the ledger is still settled; a final review that finds something leaves the run `reviewing` in phase `findings`.
- **A change supersedes any overlapping live review, including the final one.** Overlap is measured against the panes the change named (its full scope when it named none, e.g. an environment-only change).
- **Scope when there is no environment model yet.** A touched set state persists into each later pane until the pane that gives it a new value; a touched item persists into every later pane (card 3's model may narrow that with the panes an item appears in). With no model at all, both persist to the end of the storyboard: the scope is too wide rather than too narrow. A change that names neither panes nor items nor set states is refused — nothing would be re-reviewed.
- **`still` vs `new`.** `sbr_finding` matches the finding against the ledger by the id the reviewer named, else by fingerprint. A match in a change or final review is `still` and reuses the ledger id; anything else is `new`. A match that this same review first opened is `new`, not `still`. An entry that was `fixed` and is found again is reopened and its `regressions` goes up.
- **`fixed` is only claimed on evidence.** When a review finishes, an open entry in its scope is called `fixed` only if the ROLE THAT OWNS IT finished with a usable result (`clear` or `findings`). A role the watchdog failed, or one stopped by a supersede, proves nothing, so its entries stay open.
- **The round cap counts finished change reviews.** `roundCap` or more `done` change reviews with a `BLOCKER` or `MAJOR` still open, or any entry with two regressions, sets the run `needs-owner` with `owner_reason`, and no further review starts. Recording a change picks the run back up (`reviewing`): a person has acted.
- **Waivers are a page route, not a tool** (`POST /waive`), and only for a `MINOR`. A waived entry cannot be reopened by a session.
- **The ledger is shown late.** `sbr_brief` lists the open ledger entries in scope for the reviewer's OWN role, and only in a change or final review, and only once that role has sent at least one `sbr_report`; calling `sbr_brief` again after reporting is how a reviewer sees them. `cold_read` is never shown the manuscript, the references or the ledger, in any round.
- **Pane-box adjustment is intake, not a change.** `POST /panes` writes a new storyboard revision and is refused while a review is batching or running, where the Record change form is the right door.
## Sessions

- The plugin starts one orchestrator session per run (`peckboard_orchestrate_create_session`), with a prompt built in `src/prompt.ts`. The orchestrator spawns reviewer subagents itself with `spawn_subagent`, one fresh session per role per review, with a one-line prompt: call `sbr_brief({review_id, role})`.
- Model per role comes from the run settings (dropdown of `peckboard_list_models`; Fable models are excluded from the list). UI roles have no special model; vision-capable models are required for every role except `dialogue`, `coverage` and `timing_sound`.
- Status is derived by the plugin from accepted tool calls, never set by an agent. Watchdog as in release-testing: one nudge after a silent turn, fail the role after a second.
- Planner and reviewer sessions are refused the run-control tools so runs never recurse.

### Session Rules Settled in Card 2

- **A session registers itself.** A reviewer's first `sbr_brief({ review_id, role })` writes its `session_index` entry; a findings reviewer's first `sbr_ledger_update({ run_id, … })` writes one with role `findings_reviewer`. From that call on the session is a run session and is refused `sbr_start` and `sbr_cancel`, so runs never recurse. A second session cannot take a role another session already holds in the same review, and a session cannot change role.
- **The orchestrator's watchdog only counts turns it was meant to act in.** It ends its turns on purpose while the reviewers work, so a silent turn is ignored (and the counter reset) whenever a review is batching or running. When the run IS waiting for it — no panes yet, or a review finished and the findings or the fixes are its move — one silent turn earns a nudge and the second fails the run.
- **A reviewer gets one nudge, then its role is failed** (`failed`), which does not hold the review open: the review finishes without it and its ledger entries are not called fixed. The environment builder and the findings reviewer get one nudge and are then left alone with an activity line, because neither holds a review open. Card 5d refined what a reviewer's turn end does (A Turn End Settles the Role) and what counts as a helper's silent turn.
- **`sbr_report` may be amended.** A reviewer reports only its own role; the orchestrator and the findings reviewer may pass `role` to amend another role's report (the cold-read comparison rows), which does not count as that role's own report.

## MCP Tools

Validation is strict; errors name the JSON path so the agent can retry. The calling session is resolved through `session_index`.

| Tool | Who | Purpose |
| --- | --- | --- |
| `sbr_start`, `sbr_list`, `sbr_get`, `sbr_cancel` | any session except run sessions | Run control. `sbr_start` takes `folder_id`, `title`, `manuscript`, `storyboard_source` (required), `references`, `model`, `settings`; paths must be folder-relative (no absolute path, no `..`). Reading (`sbr_list`, `sbr_get`) is open to every session; `sbr_start` and `sbr_cancel` are refused to any session with a `session_index` entry |
| `sbr_submit_change` | any session, page | Record a change: `summary` (required), `panes`, `env_touched`, `items`, `set_states`. `run_id` is optional inside a run's own session. Names nothing → refused |
| `sbr_set_panes` | orchestrator | Register panes and page boxes for a NEW storyboard revision; ingests images (≤1 MiB each, png/jpg/webp/gif) into `img/` chunks. Each pane needs `label` plus `image`, or `page_image` and `box`; `sha` and `page_sha` are optional content hashes |
| `sbr_phase` | orchestrator | Report intake/environment/review progress text. `phase: "review"` also freezes the revisions, creates round 1 and answers with the spawn line per role |
| `sbr_brief` | reviewers | Returns role instructions, scope, revisions, pane list with image paths, manuscript path, computed geometry results for the role, previous ledger entries in scope (only after the reviewer's first report for change reviews; never for `cold_read`) |
| `sbr_pane_image` | any run session | The drawing itself, as an MCP image block: `{ pane, page? }`. The ONLY way a session can see a pane — see Pane Images Settled in Card 5 |
| `sbr_pane_start`, `sbr_pane_done` | reviewers | Current pane and pane result |
| `sbr_finding` | reviewers | Severity, pane, box, evidence, fix, optional map pin / object / wall |
| `sbr_report` | reviewers | Role view data (schemas below) |
| `sbr_env_get`, `sbr_env_upsert`, `sbr_env_commit` | environment builder (get: any run session; the inventory reviewer may upsert only `required`) | Environment model edits and versioning. `upsert` edits the DRAFT revision and `commit` freezes it; see Environment Rules Settled in Card 3 |
| `sbr_geo_checks` | geospatial, framing | Computed results for a pane range |
| `sbr_ledger_update` | orchestrator, findings reviewer | Ledger status changes except waivers |

### Pane Images Settled in Card 5

The first real-model run (card 5, 2026-12-12) found that **no reviewer could see a pane**: every vision role reported that it had no image-viewing tool and stopped. A Peckboard session's `peckboard_read_file` is UTF-8 only, the managed browser opens `http(s)` URLs only, and a folder file has no URL — so the plan's "open and look at each pane image with your own file tools" cannot be done.

`sbr_pane_image({ pane, page? })` is the fix and is now the only way any session sees a drawing. Core turns `_image_base64` (plus `_image_mime`) in a tool result into an MCP image content block and leaves the rest of the object as text (`peckboard/src/routes/mcp.rs`, the same path `browser_screenshot` uses), so the plugin answers with the stored bytes of the pane and the model sees pixels.

- **Who.** Any session with a `session_index` entry — reviewers, the orchestrator, the environment builder, the findings reviewer. Everyone else is refused by name.
- **Which revision.** A reviewer sees the revision ITS review froze; every other run session sees the run's latest.
- **`page: true`** answers with the whole page image the pane is drawn on, and its rectangle on that page, for a pane registered as a box on a page. A pane with no image of its own says so and names the call to make instead, and the other way round.
- **It is not a pane result** (changed in card 5d): the call moves the page's live line ("Looking at S4-04", or "Comparing with S4-02" for a pane outside the review's scope) and sets the current pane only for a pane IN scope. It never sets or leaves a pane `checking`, and it is not progress for the watchdog. The released v0.1.0 set `checking` on whatever pane was read, so an out-of-scope comparison read held a role open for good.
- **Intake of page images** therefore goes in two calls: register each page once as a pane with `box [0, 0, 1, 1]`, look at it with `sbr_pane_image({ pane, page: true })`, then call `sbr_set_panes` again with the real panes and boxes — the second call makes the revision the review freezes.
- The reviewer instructions, the orchestrator's system prompt and the `storyboard-review` skill all say this; `test/paneImage.test.ts` covers the answer, the refusals and the two directions of the page/pane error.

### A Reported Role May Still Work (Settled in Card 5)

The same run found the ledger rule unusable: a reviewer is shown the open ledger entries in its scope only AFTER its first `sbr_report` (so its own pass stays independent), but a role whose panes all had a result and that had reported was finished, and every further `sbr_finding` was refused. The shot-grammar reviewer said so in its own words. "Report one of these again only if you can still see it" therefore could not be done.

A role's state is still DERIVED, but it is no longer terminal while its review runs: `sbr_pane_start`, `sbr_pane_done`, `sbr_finding` and `sbr_report` are refused only when the role is `failed` (the watchdog gave up) or `stopped` (its review was superseded or cancelled), and `settleRole` re-derives the status on every later call, so a role that was `clear` and then files one reads `findings`. A review that has already finished refuses everything, as before, because the review itself is no longer `running`. `test/lateFinding.test.ts` covers the second brief, the `still` finding after it, and the failed-role refusal.

## Reviewer Views

Each role's view on the page is built from its `reports/` document plus its findings and pane statuses. Report schemas (all optional fields may be absent until reported):

| Role | Report data |
| --- | --- |
| `dialogue` | lines: `[{ line, speaker, text, pane \| null, status }]` |
| `anatomy` | per pane: joints `[[x,y]...]` per figure (0–1), close-up boxes with labels |
| `character` | references `[{ character, sheet, notes[] }]`, per pane character boxes, state rows `[{ label, valuesByPane }]` |
| `environment` | per pane: previous pane in the same room, differences `[{ box, note }]`; set-state rows come from the model |
| `shot_grammar` | drawn shot size per pane, `side` (which side of frame the model's FIRST character is drawn on), eyeline notes; cut cards are computed from the model |
| `coverage` | beats `[{ beat, ref, panes[] }]`, format checklist `[{ item, status }]` |
| `cold_read` | summary per pane, written before comparison; comparison rows `[{ pane, beat, summary, match }]` added by the findings reviewer |
| `timing_sound` | shot durations, dialogue placement, sound effect and music cues |
| `geospatial` | nothing extra; checks are computed |
| `framing` | drawn shot size and angle per pane, and `characters`: the characters the DRAWING shows (by model id or name), which the in-frame check is compared against |
| `inventory` | required items and audit results per item |
| `orchestrator` | computed from reviews, ledger and changes |

## Page

Vanilla JS in `page/`, bundled into `src/generated/pageBundle.ts` (not committed). Match `design/f-reviewer-views.html` closely: layout, tokens, components, animations.

- **Header**: run title, storyboard and environment revision pills, review label, phase bar, Orchestrator link, primary action.
- **Left**: Reviews list (full pass, each change review with its changes, status and fixed/still/new tally), then Sessions (role, model, live status, activity, per-pane progress bar; ↗ opens the session with `plugin-ui-open-session`).
- **Centre**: Overview tabs Pane (drawn pane with red boxes, 3D camera inset, ghost overlay), Page (whole page with pane boxes), 2D map (whole environment, room filter, inventory list), 3D map (orbit with cutaway walls and the pane camera cone; through-camera with expected boxes). Clicking a session opens its reviewer view; "← Overview" returns. Follow live switch. Pane filmstrip, dimmed outside the active review's scope.
- **Right**: mini 2D map, severity stats, live findings feed (new and still-open tags in change reviews).
- **Other screens**: run list, New run form (folder, manuscript, storyboard source and references are dropdowns or file pickers fed by the host, never free text; model per role is a dropdown), pane-box adjustment on page images before the run starts, Record change form.
- **3D**: the canvas renderer from the mockup (painter's algorithm, 1 m quads, near-plane culling). No three.js.
- **Live**: refetch on `plugin-data` frames throttled to 300 ms with a trailing call; poll every 5 s while a review is batching or running, 30 s otherwise; refetch on visibility.
- Light and dark themes (`?theme=`), desktop and 380 px.

### HTTP Routes

The page is global (a sidebar entry at `/plugin-api/v1/storyboarding`) and talks to the plugin only through `/api/plugin-ui/storyboarding/*`, declared in the manifest from the `ROUTES` map so the two cannot drift. Every route answers `200 {json}` or `400 { error }` with a message that names what was wrong. Reading a run TICKS its clock (see Flow Rules), which is how the batching window works without a timer.

| Route | Answer |
| --- | --- |
| `GET /state` | `{ runs, folders, models, roles, phases, defaults, scope_folder }` — runs newest first (each with `live`), the folder and model dropdown data (never a Fable model), the role table (id, name, initials, colour, `text_only`, `reviewer`) for all 14 role ids, `{ model, batchWindowSec, roundCap }` defaults and `scope_folder`, the folder the page was opened from (its Folders-page item's `x-peckboard-folder-id`) or null on the sidebar page. It also ticks EVERY live run |
| `GET /run?id=&review=` | the whole run screen, below. It can be opened straight from `#/run/<id>` with no `GET state` behind it. `review=` (optional) answers about that earlier review instead of the live one; an id that is not the run's is a 400 |
| `GET /env?id=&rev=` | `{ run_id, env_rev, committed_rev, draft_rev, env, geo, panes }` — one revision of the environment model with its computed checks, so the page can open an earlier revision beside the one under review. `rev` defaults to the last committed revision; `rev=0` answers `env: null`; a revision past the draft is refused by name |
| `GET /files?folder=` | the New run form's file pickers: `{ folder_id, available, live, files: [{ path, size, kind }], dirs: [{ path, images }], truncated, indexed_at, hint }`. `kind` is `text`, `image` or `pdf` (anything else, hidden and build directories are left out); `dirs` are the directories holding images (storyboard source candidates). Listed live with `peckboard_list_project_files` when the request carries that folder's scope, and kept in `files/<folder>`; otherwise the kept index is answered (`live: false`), or `available: false` with a `hint` saying to open Storyboards from Folders → that folder |
| `GET /findings?id=&review=` | `{ review_id, findings, counts }` — one earlier review's findings (the run answer carries the live review's inline) and `counts` by severity |
| `GET /image?sha=&n=` | one base64 chunk: `{ sha, n, chunks, mime, width, height, base64_len, data }`. The bridge carries text only, so the page fetches `n = 0 … chunks - 1` and joins them into a `data:` URL |
| `POST /start` | `{ run }` — the same validation as `sbr_start`, recorded as `user:<id>` |
| `POST /change` | `{ change, review, joined, superseded }` — the Record change form; the same scope, batching and superseding rules as `sbr_submit_change`. Body `{ id, summary, panes, env_touched, items, set_states }` |
| `POST /panes` | `{ sb_rev, pane_count, adjusted }` — pane-box adjustment on the page images, writing a NEW storyboard revision. Body `{ id, boxes: [{ index \| label, box }] }`. Refused while a review is batching or running |
| `POST /waive` | `{ entry, open_findings, run }` — waive one `MINOR` ledger entry as `user:<id>`. Body `{ id, ledger_id, note }`. The only way to waive anything |
| `POST /cancel` | `{ ok: true }` — stops the orchestrator and every reviewer session and cancels the live review |

`GET /run?id=` answers:

| Key | Shape |
| --- | --- |
| `run` | the `runs/<run>` document plus `live` |
| `activity` | `activity/<run>`'s lines, newest first |
| `roles` | the role table, as in `GET /state` |
| `phases` | `[{ id, label }]` for the phase bar |
| `reviews` | every review in creation order: the `reviews/<run>:<review>` document plus `seconds_left` (0 unless batching), `sessions` (the per-role state as an ARRAY in the run's role order, for the Sessions list) and `findings` (its finding count) |
| `review` | the id of the review the answer is about: the one `review=` named, else the one batching or running, else the newest |
| `live_review` | the id of the review batching or running, or null (the page uses it to tell "showing an earlier review" from "following live") |
| `findings` | that review's findings in full |
| `ledger` | every `ledger/<run>` entry, sorted by id |
| `changes` | every change in submission order |
| `panes` | the panes of the revision the shown review froze, WITHOUT image data: `{ index, label, page, scene, box, image, page_image, image_path, page_image_path, findings }` (`image`/`page_image` are shas for `GET /image`, `findings` is the count against that pane in the shown review) |
| `panes_sb_rev` | which storyboard revision those panes are, so the header can say so when the run has moved on |
| `env` | the environment model of the revision the shown review froze: `{ env_rev, committed, rooms, walls, doors, items, characters, positions, cameras, set_states, required, edited_by, created_at, updated_at, counts }`, or null before the first commit |
| `env_rev` | which environment revision `env` and `geo` are |
| `geo` | the computed checks of that revision: `{ env_rev, problems, missing, expected_shot: { [pane]: shot }, by_pane: { [pane]: fact[] } }`, or null before the first commit. A fact is `{ id, check, role, pane, ok, severity, message, evidence, fix, map_pin, object_id, wall_id, characters, data }` |
| `reports` | role id → that role's `reports/` data for the shown review, which is what each reviewer view draws |
| `counts` | `{ open_findings, ledger: {by status}, severity: {by severity of the shown review}, findings_by_review: { [reviewId]: n } }` |

Card 2's two extension points for card 3 are now filled in: `envScope` in `src/flow.ts` reads the committed model, and `geoBrief` in `src/sessionTools.ts` returns `src/geo.ts`'s block for `geospatial`, `framing` and `shot_grammar` (and `{ available: false }` with a plain note when no revision has been committed).

### Page Settled in Card 4

- **Security.** The page response carries its own `Content-Security-Policy` (`PAGE_CSP` in `src/page.ts`): `default-src 'none'; script-src 'sha256-<hash of the inlined bundle>'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; font-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'`, plus `x-content-type-options: nosniff` and `referrer-policy: no-referrer`. `esbuild.js` writes the bundle's sha256 next to it (`PAGE_JS_SHA256`), so only that one script runs; data reaches the page only through the parent's postMessage bridge, which a CSP does not govern. Every user and agent string is rendered with `textContent` / SVG text nodes; `innerHTML` only ever receives the static icon set. Checked in a real browser with the header on (scratch instance and `scripts/page-preview.mjs`).
- **Routes on the page.** `#/` runs list, `#/new` New run form, `#/run/<id>` the run on its live review, `#/run/<id>/review/<review>` on an earlier one (clicking a review in the list switches the whole screen; clicking the live one follows live again).
- **File pickers.** Core lists a folder's files only for a request with that folder's scope, and the sidebar page has none, so the manifest also contributes the page as a Folders-page item (`folder_items`): opened there, `GET files` lists live. The sidebar page reads the index kept from the last such listing and otherwise says where to open it. Every Peckboard- or folder-sourced field is a searchable dropdown (`page/forms.js` `combo`); only the title, the change summary, the waiver note and the two numbers take typing.
- **Drawing the model.** `page/geo.js` is the page's port of the mockup's `proj`, `lookAt`, `charBox`, `expShot`, `sideOf` and `segHit`, with card 3's conventions (Environment Rules: `yawDeg` from east towards south, `pitchDeg` positive up, horizontal `fovDeg`, `z` 1.5 m, aspect 400 / 240, a character the box 0.44 × 0.3 × `heightM`). It reads `set_states` (the answer's name) or `setStates`. Where `geo` carries an answer the page shows the engine's: the geospatial view's checks are the engine's facts for the pane, and the expected shot size is `geo.expected_shot`; the page's own geometry draws the plan, the 3D views and the cut cards, and stands in only when `geo` is null.
- **Reviewer views** are built from the shown review's `reports`, findings, pane states, `env` and `geo` (`page/lenses.js`), one per role plus the environment builder's model summary; parts that need the model say so plainly when there is none.
- **Preview.** `node scripts/page-preview.mjs` serves the built page, with its CSP, in the same sandbox Peckboard uses, answering the bridge from `test/fixtures/airlock.mjs` (the design's scenario in plugin data); `?at=change|running|noenv|empty&theme=light|dark`.
## Storyboard Intake

- Image per pane: the orchestrator lists the files and calls `sbr_set_panes`.
- Page images or PDF: the orchestrator renders pages with `pdftoppm` through `run_command` into the run's work folder inside the project, proposes pane boxes by looking at each page, crops panes, and calls `sbr_set_panes` with both the page images and the boxes. The owner can adjust boxes on the page before the run starts; an adjustment creates a new storyboard revision.

## Testing

- `npm test` (vitest): store, flow engine (batching, superseding, scope widening, fixed/still/new, closing rules, round cap), geometry engine (every check with planted cases, including the mockup's scenario: one 180° break at S4-01 → S4-02, Ilo's route through W-12, S4-05 drawn CU vs expected MS), tools validation, page rendering with fixtures. The geometry is `test/geometry.test.ts` on the mockup fixture in `test/mockEnv.ts`, and the environment tools, their permissions, the per-room splitting, the computed findings and the page's environment answers are `test/envTools.test.ts`.
- `./build.sh` builds `dist/plugin.wasm`; `test/ffi.test.ts` keeps `src/index.d.ts` in sync with host calls.
- `scripts/mcp-smoke.mjs`: end-to-end against a scratch Peckboard with mock sessions — run control, then a full mock run (start → set panes → round 1 with a finding → two changes in one batch window → the change review → the ledger settled → the final review → closed), then the environment and geometry part (builder registers, draft, commit, computed findings, `GET run` / `GET env`, the briefs and `sbr_geo_checks`), with the page's answers checked at each step.

## Execution Steps

| Card | Covers | Depends on |
| --- | --- | --- |
| 1 Skeleton | Repo scaffold, manifest, permissions, store helpers, image chunk store, page shell with bridge and live refresh, run control tools, scratch and smoke scripts, README, CSP check | — |
| 2 Flow engine | Data model, reviews, batching, superseding, scope rules, ledger, closing, round cap, sessions and prompts, reviewer tools, intake tools, watchdog, `GET` state routes for the page (documented here) | 1 |
| 3 Environment and geometry | Environment tools and versioning, geometry engine, computed findings, `sbr_geo_checks` | 2 |
| 4 Page | Every screen and view in Page, using fixtures until card 3 lands | 2 |
| 5 Skill, e2e, release | Rewrite the `storyboard-review` skill to drive the plugin, e2e on the provider test instance, registry release | 3, 4 |

Cards 3 and 4 run at the same time in separate git worktrees (`git -C peck-plugins/storyboarding worktree add .worktrees/step-3 -b step-3`, card 4 `step-4`), each lands by rebasing on `origin/main`, re-running `npm test` and `./build.sh`, and pushing to `main`, then removes its worktree and branch.

### Card 5 Outcome (2026-12-12)

**Released `v0.1.0`** (tag at commit `6cfee3c`, asset sha256 `0da586eedd18ee6329371c8d4c299fb30051f1e03d724814799a03ca1a37f1c5`, registry entry in `PeckBoard/plugins` commit `c8711bb`, `min_peckboard` 0.1.190). A scratch Peckboard on 0.1.190 installed it from the PUBLIC registry (`SB_FROM_REGISTRY=1`): it reports 0.1.0 and the whole of `scripts/mcp-smoke.mjs` passes on it (the smoke script's own fix, `c0a3a60`, came after the tag; it changes no plugin code).

**The skill.** `docs/skill-storyboard-review.md` is the rewritten `storyboard-review` (v1.4.0): no Blender anywhere, the plugin drives the review, and the v1.3.0 rules the owner approved are kept (the eleven roles and what each checks, the severities, the ledger with stable ids, the cold read that never sees the manuscript or the ledger, the inventory auditor that is never the builder, the round cap, and the change-review rules: all reviewers on the touched panes ±1, the batching window, superseding, and the final full pass). Installing it needs `skill_update`, which is **blocked for worker sessions** ("worker sessions execute their own card and cannot administer …"), so the body is in the repository and the installed skill is still 1.3.0 until the owner runs the update.

**The fixture.** `fixtures/sample-chapter/` — twelve panes, two pages with boxes, a manuscript, two reference sheets, a beat sheet, board format rules and the environment model, with five planted defects; `test/fixture.test.ts` holds them planted. The sample chapter uses the mockup's character positions and its S4-05 camera. The eleven other cameras are placed farther back to match the wide drawings. The fixture test submits drawn shot sizes for all twelve panes and requires exactly one mismatch (S4-05).

**The e2e** ran on the provider test instance (core 0.1.190, plugin 0.1.0) with real models: orchestrator, environment builder and five reviewers on `claude:claude-opus-5-5`, the other six on `claude:sonnet` (Sonnet 5.5). Run 2 `sbmxl1jhis03am6lt`: 12 panes registered and the environment committed inside a minute, round 1 over all 12 panes with all eleven reviewers live and 116 findings, two owner changes recorded from the page inside one 90 s window and batched into one change review over panes 3–7 with all eleven reviewers and `still` / `new` kinds on its findings. The engine caught the three planted geometry defects: `line_180` on S4-02, `route_wall` through `W-12` on S4-08 (BLOCKER), and `drawn_shot` on S4-05 (drawn CU, camera 3.62 m, MS expected) once the framing reviewer reported the drawn size. A red finding box appeared on the page within 1 s of the finding for 33 of the 34 boxed findings (max 408 ms).

Four defects the run found, all fixed and covered by tests:

1. **No reviewer could see a pane** — see Pane Images Settled in Card 5. Run 1 (`sbmxl186w3003xwxh`) was cancelled over it.
2. **A reviewer that had reported could not file what the ledger showed it** — see A Reported Role May Still Work.
3. **One drawn-shot problem was reported twice**, once per reporting role; the shot-grammar fact now exists only where it disagrees with framing's.
4. **`scripts/mcp-smoke.mjs` read a tool result as an error on core 0.1.190**, which appends a queued-message text block to a tool result; it now takes the first block that parses as JSON.

Not shown by the run: the findings reviewer, the final review and the close (the run was cancelled after the change review, with 137 ledger entries open), and the page-image intake path. Both are covered by `scripts/mcp-smoke.mjs` and the unit tests only.

### Card 5c Watchdog Decision (2026-12-13)

The reviewer watchdog needs to recover an incomplete role when its session has ended, even when the last turn made progress. In the earlier run `sbmxl1jhis03am6lt`, the environment reviewer ended its 54-second turn at 23:32:45 after filing a report. The change scope was pane indexes 3–7. At event 19 the reviewer opened index 2 as a comparison, and the plugin changed that out-of-scope pane to `checking`. The final pane result said there were no panes left in scope while returning role status `live`. That role stayed live until the owner cancelled at 23:44:56. In run `sbmxl375l8118nrwp`, all eleven roles finished Round 1 and Change Review 1 with usable results and no forced stop.

Keep comparison image reads available and limit pane progress mutations and completion checks to the frozen review scope. On turn end, check the authoritative pane and report state. If the role remains incomplete, give it a targeted nudge naming the missing results and fail it if recovery makes no progress. Add a separate inactivity deadline to cover a provider turn that never ends. The deadline needs to work when the Storyboards page is closed. A timed-out role must leave its ledger entries open and remain ineligible to clear the final review. Keep the released watchdog in place for this run so the evidence reflects the published artifact.

The helper watchdog also logged that the findings reviewer stopped without finishing after it had written ledger updates and all twelve cold-read comparison rows. Helper progress and completion need to be checked before the watchdog sends that message.

The published artifact reproduced the scope bug on Change Review 15 of `sbmxl375l8118nrwp` (`rvmxl63ze01e2tioc`). Shot Grammar session `e94f0e4a-2e0a-46ba-932a-cba69a843a77` opened excluded index 6 at event 35, filed one report, and ended its turn at event 77. The role remained live with only out-of-scope pane 6 checking. A later verified overlapping change used the normal supersede workflow so this incomplete role could no longer hold the run.

### A Turn End Settles the Role (Card 5d, v0.1.1)

The two stuck roles above are fixed in v0.1.1 (`src/sessionTools.ts` `toolPaneImage`, `src/flow.ts` `settleRole` / `releaseChecking` / `finishWithReport`, `src/watchdog.ts` `reviewerEnded` / `helperEnded`, `src/rules.ts` `reconcile`; `test/stuckChecking.test.ts` reproduces both cases).

- **An image read never touches a pane's state** (Pane Images, above). Only `sbr_pane_start` sets `checking`, only for a pane in scope.
- **Only the panes in scope decide a role.** `settleRole` counts the panes of `review.scope` without a result; a pane outside the scope never holds a role open, whatever state an older plugin left on it.
- **A reviewer's turn end reads the authoritative state**, because nothing else will wake its session:
  1. The session is not looking at anything now: a pane outside the scope goes back to `n/a`, a pane in scope still `checking` (started, no result) goes back to `pending`, and the current pane is cleared. The role is then settled, so a role whose only gap was a stale `checking` pane finishes here.
  2. **A role that has filed its report finishes with what it reported** (`clear` or `findings`). Panes in scope it left without a result stay `pending` and an activity line says how many; `reconcile` is handed those panes (`unchecked`) and never calls an entry of that role on one of them `fixed`. So "fixed is claimed only for a role that finished with a usable result" now holds per pane.
  3. Otherwise the role is unfinished with no report. A turn with **no accepted call** (`sbr_pane_image` reads do not count) is a **silent turn**: one nudge, then `failed`. A turn that made progress but did not finish gets a nudge that names the panes still without a result; after `LIMITS.roleNudges` (3) such nudges the next one fails the role, so a reviewer that keeps ending turns cannot hold a review open for ever.
- **Helper progress.** The environment builder's and the findings reviewer's `session_index` entries now carry `progress_seq` / `seq_at_last_end`; an accepted call bumps `progress_seq` (registration counts as one). A helper turn that moved on is left alone; only a silent one is nudged, then given up on. That is what told the card 5c findings reviewer it had "stopped without finishing" right after its ledger updates.
- **Not done in v0.1.1:** the separate inactivity deadline for a provider turn that never ends (above). A role whose session never ends its turn is still only caught by the owner or a supersede.

### Card 5d Outcome (2026-12-13)

**Released `v0.1.1`** (tag at commit `29ded60`, asset sha256 `7f947cc6b01889b0c6a29a4ff360337d5bde6717894c1703a089933f49648535`, registry entry in `PeckBoard/plugins` commit `f94e039`, `min_peckboard` 0.1.190), the same way as v0.1.0. A scratch Peckboard on core 0.1.190 installed it from the PUBLIC registry and the whole of `scripts/mcp-smoke.mjs` passed on it; the provider test instance was upgraded from 0.1.0 to 0.1.1 from the registry.

**Run `sbmxl375l8118nrwp` did not close.** On 0.1.1, one fresh findings reviewer (Opus 5.5, system prompt `review`, session `163dd7ca-3ddf-4070-8689-bb65569c09d6`) marked 19 of the 27 unsettled MINOR entries `resolved-by-evidence` with a stated ground (the drawing, the geometry, or a placeholder-art annotation collision) and left 8. The stopped card 5c worker then kept driving the run outside card 5d's limits (storyboard r21 and r22, owner changes 19 and 20). Change reviews 19 and 20 both ran on 0.1.1 with all eleven roles finishing with usable results, no pane left `checking` and no watchdog nudge, and the findings reviewer drew no false "stopped" line. Then two orchestrator turns crashed at start in core (`Invalid MCP configuration … EACCES … worker-mcp/<session>.json`) and the orchestrator watchdog failed the run with 11 MINOR entries open. A failed run is terminal, so the final review was never opened. Not shown by a real-model run: the final review and the close, the waiver route on the test instance, and a role finishing at its turn end with panes unchecked (unit tests only).
