# Storyboards

A Peckboard plugin that reviews a storyboard against its manuscript with one
Peckboard session per reviewer role, and shows the review live on a page.
It replaces the Blender-based `storyboard-review` skill workflow.

Thirteen reviewers check every pane — dialogue, anatomy, character, environment,
shot grammar, story coverage, cold read, timing & sound, geospatial (2D),
framing (3D) and inventory — while an environment model, drawn as a 2D plan and
a 3D view, feeds **computed** geometry checks (180° line, routes through walls,
sightlines, camera position, expected shot size). Changes are reviewed in
scoped, batched rounds against a findings ledger with stable ids, so a finding
can be reported, fixed, and seen to be fixed.

**Write mode** starts from the text instead: point a run at a chapter (a URL,
or a PDF, DOCX, ODT, EPUB, HTML, Markdown or text file in the folder). The
orchestrator extracts it into `manuscript.md`, plans the shots
(`sbr_shot_plan_set`), builds the environment, and an artist session on a
`codex:` or `grok:` model draws every pane with the CLI's own image generation
(`sbr_draw_start`, `sbr_pane_drawn`). The drawn panes then go through the same
review, and art fixes come back through `sbr_redraw`. `docs/WRITER.md` is its
contract.

`docs/PLAN.md` is the source of truth for the whole build; the approved design
is `design/f-reviewer-views.html` (open it in a browser and click **Simulate
run**, then **Simulate change**).

## What Works Today
Cards 1 (skeleton), 2 (flow engine), 3 (environment and geometry) and 4
(page):

- the **Storyboards** page, built to `design/f-reviewer-views.html`: a runs
  list, a New run form (folder, manuscript, storyboard source, references and
  every model are searchable dropdowns, never free text), and the run screen —
  header with revision pills, review label and phase bar; the Reviews list
  (click one to switch the whole screen to it) and the Sessions list (live
  status, activity, per-pane progress, ↗ opens the session); the overview
  tabs Pane (finding boxes, the pane camera's 3D inset, ghost overlay), Page
  (pane boxes, adjustable before a review runs), 2D map (room filter,
  inventory with hover, routes, cameras, pins, missing items) and 3D map
  (orbit with cutaway walls and the camera cone, or through the camera with
  the expected boxes, on the mockup's canvas renderer); Follow live; the
  filmstrip dimmed outside the review's scope; the mini map, severity stats
  and the live findings feed; a **reviewer view per session** (all eleven
  reviewers, the orchestrator with the ledger and MINOR waivers, the
  environment builder); the Record change form; light and dark, desktop and
  380 px; a strict Content-Security-Policy on the page response;
- the run-control MCP tools `sbr_start`, `sbr_list`, `sbr_get`, `sbr_cancel`,
  with strict validation;
- the document store: the 250,000-byte check on every write, the collection
  layout of PLAN.md's Data Model, and the chunked image store;
- **the flow engine**: storyboard intake (`sbr_set_panes`, which ingests the
  pane images), round 1 over every pane, change reviews with a batching window
  and scope rules, superseding, the findings ledger with stable ids and
  fixed / still / new, the round cap, waivers, the final review and the
  closing rules — all derived from accepted tool calls, never set by an agent;
- **the reviewer tools** `sbr_brief`, `sbr_pane_image` (the drawing itself, as
  an image — no Peckboard file tool can read one), `sbr_pane_start`,
  `sbr_pane_done`, `sbr_finding`, `sbr_report` (a strict schema per role) and
  `sbr_ledger_update`, plus `sbr_phase` and `sbr_submit_change`;
- the orchestrator's prompt and the `session.agent.ended` watchdog;
- the page's data routes: `GET run` (reviews, per-role state, findings,
  ledger, changes, panes, the environment model and its computed checks;
  `review=` for an earlier review), `GET findings`, `GET env` (one
  environment revision), `GET files` (the New run form's file pickers), and
  the owner's `POST start`, `POST change`, `POST panes` (pane-box adjustment)
  and `POST waive`;
- the environment tools `sbr_env_get`,
  `sbr_env_upsert` (patch by id on a draft revision) and `sbr_env_commit`
  (freeze it as a revision, split per room when it would not fit), the pure
  `src/geometry/` checks — the 180° line, routes against walls, sightlines,
  the camera's room, object jumps, the expected shot size by projection, the
  in-frame check and the drawn-vs-expected comparison — the **computed**
  findings they write for the geospatial and framing reviewers, and
  `sbr_geo_checks`.

```bash
npm ci        # also bundles the page (prepare)
npm test      # bundle + vitest
npm run build # bundle + peck-plugin-build → dist/storyboarding.wasm
```

Needs Node 20+ and the `peck-plugin` tool of the Peckboard plugin SDK
(`PECK_PLUGIN=<path>` or on `PATH`). `scripts/bundle-page.mjs` bundles
`page/main.js` into `src/generated/pageBundle.ts` (not committed) together
with its sha256, which the page's Content-Security-Policy pins; the SDK's
`peck-plugin-build` then builds the component (QuickJS) with the static
`manifest.json` embedded.

**Asking why.** The Pane history tab shows every version of a pane, why each was
accepted or rejected, and an example picture for each finding; its Ask box opens
a chat that explains how an image came about and can report what you saw
(docs/WRITER.md, Pane History and Asking About a Pane).

### Capabilities

| Capability             | Why                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------ |
| `store`                | runs, panes, images, reviews, findings, ledger, environment, reports, the file index |
| `files-read`           | list the scoped folder (New run file pickers); read pane images in `sbr_set_panes`   |
| `projects`             | `list_folders`: the folder dropdown and `folder_id` validation                       |
| `models`               | the model dropdowns of the New run form                                              |
| `sessions-orchestrate` | create the orchestrator and reviewer sessions, send to them, nudge them, stop them   |
| `sessions-read`        | the `session.agent.ended` watchdog (the hook's payload)                              |
| `user-authority`       | the authenticated page routes act for the signed-in user                             |

No `exec` (the orchestrator session runs `pdftoppm` itself), no `files-write`
(the plugin writes no folder file), no network. `manifest.json`'s `mcp_tools`
and `routes.authed` are generated from the code:
`PECK_UPDATE_MANIFEST=1 npm test -- manifest` rewrites them, and
`test/manifest.test.ts` fails when they drift.

## Try It on a Scratch Peckboard

Both scripts run from the **Peckboard checkout root** (the directory above
`peck-plugins/`), never against your own install: the server gets a fresh data
dir and HOME inside the checkout, a random high port and
`PECKBOARD_NO_RESUME=1`.

```bash
# 1. build, then start the scratch server (leave it running)
npm --prefix peck-plugins/storyboarding run build
node peck-plugins/storyboarding/scripts/scratch-peckboard.mjs

# 2. in another shell: drive the MCP tools end to end
node peck-plugins/storyboarding/scripts/mcp-smoke.mjs

# 3. stop it; it deletes its own data dir and HOME
echo stop > tmp-sb-scratch/stop && rmdir tmp-sb-scratch 2>/dev/null
```

To look at the page with a full live run behind it, seed one after step 1:
`node peck-plugins/storyboarding/scripts/page-seed.mjs` draws the design's
twelve panes and two pages as PNGs into the scratch folder, starts a run with
all eleven reviewers, commits the design's environment model, runs round 1
with findings and a report per role, and leaves a change review running
part-way. Without any Peckboard, `node scripts/page-preview.mjs` (from the
plugin directory, after `npm run bundle`) serves the built page with its CSP
in Peckboard's sandbox and answers it from `test/fixtures/airlock.mjs`
(`?at=change|running|noenv|empty&theme=light|dark`).

`scratch-peckboard.mjs` installs the component, grants it, registers a
sample story folder (a manuscript, a reference and three pane images) and
writes `tmp-sb-scratch/info.json` with the base URL, the login, an API token
and the folder id. Open that base URL in a browser, sign in with the printed
username and password, and the **Storyboards** item is in the sidebar.
`tmp-sb-scratch/server.log` has the server output.

`mcp-smoke.mjs` runs four parts. Part 1 (run control) opens a session, reads the
page's `GET state`, checks the validation of `sbr_start` (unknown folder, path
escape, unknown model, unknown argument, unknown role), starts a run, compares
`sbr_get` with the page's `GET run`, checks that the run's own orchestrator
session is refused run control, and cancels. Part 2 drives a FULL mock run with
mock sessions: set panes → round 1 with a finding → two changes inside one
batch window → the change review (fixed / still / new) → the final review →
closed, checking the page's answer at each step. `--status-only` checks just
that the tools are listed and answer (for a registry install). It prints one
line per check and exits non-zero on a failure.

Part 4 (write mode; `--write-only` runs it alone) drives a write run with a
mock artist: start refusals, manuscript → shot plan → environment → drawing →
round 1, then a redraw that comes back as one change. The scratch catalog has
no `codex:`/`grok:` model without a signed-in account, so start the scratch
server with `SB_FAKE_ARTIST=grok` (a dummy grok account whose CLI is kept off
`PATH`; the smoke drives the artist itself) and `SB_COMPONENTS=1` (installs the
component where the 0.2.x runtime expects it). Without `SB_FAKE_ARTIST` Part 4
prints `SKIP`; `SB_REQUIRE_ARTIST=1` makes that a failure.

Never run `scripts/verify.sh`, a workspace `cargo test` or the Peckboard e2e
suite for this plugin: its checks are `npm test` and `npm run build`.

## The Sample Chapter Fixture

`fixtures/sample-chapter/` is a whole small storyboard to run the plugin
against: a twelve-pane scene (`boards/panes/S4-01.png` … `S4-12.png`), the same
twelve laid out on two storyboard pages (`boards/pages/page-1.png`,
`page-2.png`) with their rectangles in `boards/pane-boxes.json`, the manuscript
(`manuscript.md`), two character reference sheets, a beat sheet and the board
format rules (`references/`), and the environment model both as data and as
prose for a builder session to enter (`environment.json`, `environment.md`).

Five defects are planted in it — a 180° break between S4-01 and S4-02, Ilo's
route through bulkhead `W-12` between S4-07 and S4-08, S4-05 drawn as a
close-up where the pane camera expects a medium shot, a required first aid kit
(`FA-1`) the environment model does not hold, and a manuscript line no pane
shows. `fixtures/sample-chapter/README.md` lists each with the role and the
check that should catch it, and `test/fixture.test.ts` runs the geometry engine
over `environment.json` so a defect cannot quietly stop being planted.
`node fixtures/sample-chapter/generate.mjs` regenerates every image (it renders
them with Playwright from the Peckboard checkout's `web/node_modules`).

## The storyboard-review Skill

`docs/skill-storyboard-review.md` is the source of the local Peckboard skill
`storyboard-review` (v1.4.0): it tells a session how to drive this plugin —
prepare the inputs, `sbr_start`, intake, the environment builder, the reviews,
recording every fix with `sbr_submit_change`, the ledger and the closing rules
— and it replaces the skill's Blender continuity-map workflow. Change the file
and the installed skill in the same commit.

## Release

Bump `version` in `manifest.json` and `package.json`, commit, and push a
matching tag (`v1.0.0`). `.github/workflows/release.yml` calls the Peckboard
plugin SDK's reusable `build-plugin.yml`, which builds `storyboarding.wasm`
and attaches it to the GitHub release; its sha256 goes into the registry entry
in `PeckBoard/plugins` (`registry-v2.json`). To check a published release the
way a user gets it, start
the scratch server with `SB_FROM_REGISTRY=1` (it installs from the public
registry instead of copying `dist/storyboarding.wasm`; the binary must meet the
entry's `min_peckboard`, set `SB_BIN`) and run `SB_EXPECT_VERSION=<version>
node peck-plugins/storyboarding/scripts/mcp-smoke.mjs <info.json>
--status-only`.

## Layout

| File | Role |
| --- | --- |
| `manifest.json` | Identity, capabilities, hooks, sidebar and folder entries, routes, tool schemas (static; tools and routes generated from the code) |
| `src/lib.ts` | Hook and tool dispatch |
| `src/state.ts` | `GET state`, `GET run`, `GET findings`, `GET env`, `GET image` |
| `src/userActions.ts` | The owner's page actions: record change, adjust pane boxes, waive |
| `src/runs.ts` | Start (validation, orchestrator session) and cancel |
| `src/files.ts` | `GET files`: the folder file index behind the New run form's pickers |
| `src/envTools.ts` | `sbr_env_get` / `_upsert` / `_commit` and `sbr_geo_checks`, and their schemas |
| `src/env.ts` | Reading an `sbr_env_upsert` call into the environment model (pure) |
| `src/geometry/` | The geometry engine: vectors, the 2D plan, the camera, the checks (pure) |
| `src/geo.ts` | The engine joined to the store: computed findings and the brief's `geo` block |
| `src/flow.ts` | Reviews, batching, superseding, findings, the ledger, closing, the tick |
| `src/rules.ts` | The pure flow rules: scope, fingerprints, reconcile, round cap, closing |
| `src/schemas.ts` | The per-role `sbr_report` schemas and their validator |
| `src/watchdog.ts` | `session.agent.ended`: nudge, then fail |
| `src/image.ts` | Pane-image helpers: file type, content id, pixel size |
| `src/validate.ts` | Strict argument validation with JSON paths |
| `src/store.ts` | Document layout, size checks, the image chunk store, activity, session index |
| `src/prompt.ts` | The orchestrator's prompt, the flow's messages and the reviewer briefs |
| `src/types.ts` | Roles, statuses, phases, limits, document types |
| `src/host.ts` | Host functions through the component SDK (`hostCall`) |
| `src/page.ts` | The page shell and its Content-Security-Policy |
| `page/` | The page (bundled into the wasm): `main.js` bridge and routes, `run.js` run screen, `lenses.js` reviewer views, `map2d.js` plan, `geo.js` geometry and 3D renderer, `forms.js` dropdowns and forms, `images.js`, `style.js` |
| `test/` | vitest: manifest, component (`handle` over fake host functions, denials), scaffold, store, rules, flow, schemas, images, tools, page routes, geometry, environment tools, page (on `test/fixtures/airlock.mjs`) |

Every `hostCall("peckboard_*")` needs its capability in `manifest.json`, or
it fails at runtime with "not available" while vitest passes;
`test/manifest.test.ts` guards it.
