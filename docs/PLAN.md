# Storyboarding Plugin Build Plan

Owner-approved on 2026-12-12 (Peckboard plan `7ce5ecd0`, v3). This file is the source of truth for every build card. When a card and this file disagree, this file wins. If you settle an open point or change a contract, write it here in the same commit.

## Goal

A Peckboard plugin that reviews a storyboard against its manuscript with one Peckboard session per reviewer role and shows the review live on a plugin page. It replaces the Blender-based `storyboard-review` skill workflow.

## References

- Approved design: `design/f-reviewer-views.html` (open it in a browser and click **Simulate run**, then **Simulate change**, then click each session). Earlier designs `a-`…`e-*.html` are history only.
- Template plugin (same stack, same session-backed pattern): `peck-plugins/release-testing/` (read its `docs/PLAN.md`, `src/`, `page/`, `scripts/`, `test/`). Copy its patterns rather than inventing new ones: manifest built from code, `ROUTES` map, store helpers with size checks, `session_index`, watchdog in `session.agent.ended`, page bundle inlined by esbuild, `plugin-ui-fetch` bridge, throttled refetch on `plugin-data` frames plus a poll while live, `scripts/scratch-peckboard.mjs`, `scripts/mcp-smoke.mjs`.
- Host limits learned from the survey: store documents are capped at 256 KiB; `peckboard_read_file_base64` is capped at 1 MiB and only works inside a tool call; the page bridge carries text only; the `peckboard_exec` allowlist has no image tools; plugin pages run in a sandboxed iframe without `allow-same-origin`.
- **Page CSP (settled, card 1): `data:` images load.** Core stamps none of its global security headers on `/plugin-api/*` — the plugin owns its response headers (`peckboard/src/security.rs`, `security_headers`) — and this plugin's page response carries only `content-type`. The page therefore runs with NO `Content-Security-Policy` at all, so `img-src data:` is unrestricted. Checked in a real browser on a scratch instance: a `data:image/png` 1×1 decoded (`naturalWidth` 1). If a CSP is ever added to the page response it must list `img-src 'self' data:`.
- **Model catalog (settled, card 1): no vision flag.** `peckboard_list_models` returns `{id, display_name, provider, account_id, thinking, tier}` only (`peckboard/src/plugin/host.rs`, `list_models_impl`), so the plugin cannot enforce "vision-capable model for every role except `dialogue`, `coverage` and `timing_sound`". The rule stays advisory: the tool schema and the New run form say it, the plugin does not refuse. Fable models are filtered out of every list the plugin offers.
- **Permissions (settled, card 1):** `provide_mcp_tools`, `data_store`, `models_read`, `project_files_read`, `project_files_write`, `session_orchestrate`, `user_authority`, `contribute_sidebar` — all in `ALLOWED_PERMISSIONS` (`peckboard/src/plugin/manager.rs`). NOT `process_exec`: the only command in the plan is `pdftoppm` during intake, and the orchestrator session runs that itself. `peckboard_list_project_files` / `_read_file` / `_read_file_base64` / `_write_file` work only inside a tool call and act on the CALLING session's folder, so file work belongs in the run sessions' tools, never in a page route.

## Roles

Eleven reviewer roles plus the orchestrator. Role ids are fixed and used everywhere (store, tools, page):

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

`img/<sha>`: `{ mime, width, height, chunks, base64_len }`; `img/<sha>:<n>` is `{ data }`, `n` from 0, at most 200,000 base64 characters each and at most 8 chunks (≈ 1.1 MB of base64, above core's 1 MiB file read). Chunks are written before the header and the header is deleted before the chunks, so a reader never sees a half-written or half-deleted image. `sha` is the caller's content hash of the source file, so an image ingested twice is stored once.
## Environment Model

Units are metres, map coordinates `x` east and `y` south (SVG orientation), `z` up. One model per connected environment, versioned: every `sbr_env_commit` produces a new revision and an entry in the run.

```text
rooms:      [{ id, name, x, y, w, h, level }]
walls:      [{ id, x1, y1, x2, y2, height }]          openings are gaps between wall segments
doors:      [{ id, kind: door|hatch|window, x1, y1, x2, y2, statesByPane? }]
items:      [{ id, name, room, x, y, w, d, h, rotationDeg, source, provisional }]
characters: [{ id, name, heightM, colour }]
positions:  { [paneIndex]: { [characterId]: { x, y, facingDeg } } }
cameras:    { [paneIndex]: { x, y, z, yawDeg, pitchDeg, fovDeg, aspect } }
setStates:  [{ id, label, valuesByPane: { [paneIndex]: string }, motivatedBy?: beat }]
required:   [{ id, name, room, w, d, h, source }]       inventory reviewer's independently derived list
```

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

## Reviews and Changes

- **Round 1** (`full`): all enabled reviewers on every pane.
- **Change review** (`change`): created by `sbr_submit_change` (from a session or the page's "Record change" form). Scope = touched panes ±1, plus every later pane in which a touched item or set state persists. It starts in `batching` with a deadline of `batchWindowSec`; changes submitted before the deadline join it and widen the scope. When the deadline passes it moves to `running`, freezes the storyboard and environment revisions, and all enabled reviewers check only the scope.
- **Superseding**: a new change touching panes of a review that is still `running` marks that review `superseded` (its sessions are told to stop) and its scope joins the new batch.
- **Results**: a change review reports, against the open ledger entries in its scope, `fixed` (no longer found), `still` (found again; reuse the ledger id) and `new`.
- **Closing**: a `final` review of every pane on the latest revisions runs when no change review is pending. The run closes only when every enabled reviewer reports zero open findings in it, and every ledger entry is `fixed`, `resolved-by-evidence` or `waived`. Only the user waives, and only `MINOR` findings.
- **Round cap**: after `roundCap` change reviews that leave a blocker or major open, or when the same ledger id regresses twice, the run pauses with status `needs-owner` and the page shows why.
- **Findings reviewer and fixes**: after a review with findings, the orchestrator launches a fresh findings-reviewer session (system prompt `review`) that verifies findings, reconciles overlaps and sets `needs-decision` where needed. Fixes are made by the owner or by sessions; every fix is recorded with `sbr_submit_change`.

## Sessions

- The plugin starts one orchestrator session per run (`peckboard_orchestrate_create_session`), with a prompt built in `src/prompt.ts`. The orchestrator spawns reviewer subagents itself with `spawn_subagent`, one fresh session per role per review, with a one-line prompt: call `sbr_brief({review_id, role})`.
- Model per role comes from the run settings (dropdown of `peckboard_list_models`; Fable models are excluded from the list). UI roles have no special model; vision-capable models are required for every role except `dialogue`, `coverage` and `timing_sound`.
- Status is derived by the plugin from accepted tool calls, never set by an agent. Watchdog as in release-testing: one nudge after a silent turn, fail the role after a second.
- Planner and reviewer sessions are refused the run-control tools so runs never recurse.

## MCP Tools

Validation is strict; errors name the JSON path so the agent can retry. The calling session is resolved through `session_index`.

| Tool | Who | Purpose |
| --- | --- | --- |
| `sbr_start`, `sbr_list`, `sbr_get`, `sbr_cancel` | any session except run sessions | Run control. `sbr_start` takes `folder_id`, `title`, `manuscript`, `storyboard_source` (required), `references`, `model`, `settings`; paths must be folder-relative (no absolute path, no `..`). Reading (`sbr_list`, `sbr_get`) is open to every session; `sbr_start` and `sbr_cancel` are refused to any session with a `session_index` entry |
| `sbr_submit_change` | any session, page | Record a change (summary, panes, environment touched) |
| `sbr_set_panes` | orchestrator | Register panes and page boxes for a storyboard revision; ingests images (≤1 MiB each) into `img/` chunks |
| `sbr_phase` | orchestrator | Report intake/environment/review progress text |
| `sbr_brief` | reviewers | Returns role instructions, scope, revisions, pane list with image paths, manuscript path, computed geometry results for the role, previous ledger entries in scope (only after the reviewer's first report for change reviews; never for `cold_read`) |
| `sbr_pane_start`, `sbr_pane_done` | reviewers | Current pane and pane result |
| `sbr_finding` | reviewers | Severity, pane, box, evidence, fix, optional map pin / object / wall |
| `sbr_report` | reviewers | Role view data (schemas below) |
| `sbr_env_get`, `sbr_env_upsert`, `sbr_env_commit` | environment builder (get: any run session) | Environment model edits and versioning |
| `sbr_geo_checks` | geospatial, framing | Computed results for a pane range |
| `sbr_ledger_update` | orchestrator, findings reviewer | Ledger status changes except waivers |

## Reviewer Views

Each role's view on the page is built from its `reports/` document plus its findings and pane statuses. Report schemas (all optional fields may be absent until reported):

| Role | Report data |
| --- | --- |
| `dialogue` | lines: `[{ line, speaker, text, pane \| null, status }]` |
| `anatomy` | per pane: joints `[[x,y]...]` per figure (0–1), close-up boxes with labels |
| `character` | references `[{ character, sheet, notes[] }]`, per pane character boxes, state rows `[{ label, valuesByPane }]` |
| `environment` | per pane: previous pane in the same room, differences `[{ box, note }]`; set-state rows come from the model |
| `shot_grammar` | drawn shot size per pane, screen side, eyeline notes; cut cards are computed from the model |
| `coverage` | beats `[{ beat, ref, panes[] }]`, format checklist `[{ item, status }]` |
| `cold_read` | summary per pane, written before comparison; comparison rows `[{ pane, beat, summary, match }]` added by the findings reviewer |
| `timing_sound` | shot durations, dialogue placement, sound effect and music cues |
| `geospatial` | nothing extra; checks are computed |
| `framing` | drawn shot size and angle per pane |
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

The page is global (a sidebar entry at `/plugin-api/v1/storyboarding`) and talks to the plugin only through `/api/plugin-ui/storyboarding/*`, declared in the manifest from the `ROUTES` map so the two cannot drift. Card 1 serves:

| Route | Answer |
| --- | --- |
| `GET /state` | `{ runs, folders, models, roles, phases, defaults }` — runs newest first (each with `live`), the folder and model dropdown data (never a Fable model), the role table (id, name, initials, colour, `text_only`, `reviewer`) and `{ model, batchWindowSec, roundCap }` defaults |
| `GET /run?id=` | `{ run, activity, roles, phases }` — the run page can be opened straight from `#/run/<id>` with no `GET state` behind it |
| `GET /image?sha=&n=` | one base64 chunk: `{ sha, n, chunks, mime, width, height, base64_len, data }`. The bridge carries text only, so the page fetches `n = 0 … chunks - 1` and joins them into a `data:` URL |
| `POST /start` | `{ run }` — the same validation as `sbr_start`, recorded as `user:<id>` |
| `POST /cancel` | `{ ok: true }` |

Card 2 adds the review, finding and pane state to `GET /run` and documents it here.

## Storyboard Intake

- Image per pane: the orchestrator lists the files and calls `sbr_set_panes`.
- Page images or PDF: the orchestrator renders pages with `pdftoppm` through `run_command` into the run's work folder inside the project, proposes pane boxes by looking at each page, crops panes, and calls `sbr_set_panes` with both the page images and the boxes. The owner can adjust boxes on the page before the run starts; an adjustment creates a new storyboard revision.

## Testing

- `npm test` (vitest): store, flow engine (batching, superseding, scope widening, fixed/still/new, closing rules, round cap), geometry engine (every check with planted cases, including the mockup's scenario: one 180° break at S4-01 → S4-02, Ilo's route through W-12, S4-05 drawn CU vs expected MS), tools validation, page rendering with fixtures.
- `./build.sh` builds `dist/plugin.wasm`; `test/ffi.test.ts` keeps `src/index.d.ts` in sync with host calls.
- `scripts/mcp-smoke.mjs`: end-to-end against a scratch Peckboard with mock sessions.
- Final e2e (card 5): the dedicated provider test instance (see the folder's long-term memory note "Provider Testing Uses an Isolated Instance and Subagent Login") with a 12-pane sample storyboard, a manuscript and an environment, run with real models; recorded with the Peckboard browser tools.

## Execution Steps

| Card | Covers | Depends on |
| --- | --- | --- |
| 1 Skeleton | Repo scaffold, manifest, permissions, store helpers, image chunk store, page shell with bridge and live refresh, run control tools, scratch and smoke scripts, README, CSP check | — |
| 2 Flow engine | Data model, reviews, batching, superseding, scope rules, ledger, closing, round cap, sessions and prompts, reviewer tools, intake tools, watchdog, `GET` state routes for the page (documented here) | 1 |
| 3 Environment and geometry | Environment tools and versioning, geometry engine, computed findings, `sbr_geo_checks` | 2 |
| 4 Page | Every screen and view in Page, using fixtures until card 3 lands | 2 |
| 5 Skill, e2e, release | Rewrite the `storyboard-review` skill to drive the plugin, e2e on the provider test instance, registry release | 3, 4 |

Cards 3 and 4 run at the same time in separate git worktrees (`git -C peck-plugins/storyboarding worktree add .worktrees/step-3 -b step-3`, card 4 `step-4`), each lands by rebasing on `origin/main`, re-running `npm test` and `./build.sh`, and pushing to `main`, then removes its worktree and branch.
