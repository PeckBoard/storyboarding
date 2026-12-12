# Storyboards

A Peckboard plugin that reviews a storyboard against its manuscript with one
Peckboard session per reviewer role, and shows the review live on a page.
It replaces the Blender-based `storyboard-review` skill workflow.

Eleven reviewers check every pane — dialogue, anatomy, character, environment,
shot grammar, story coverage, cold read, timing & sound, geospatial (2D),
framing (3D) and inventory — while an environment model, drawn as a 2D plan and
a 3D view, feeds **computed** geometry checks (180° line, routes through walls,
sightlines, camera position, expected shot size). Changes are reviewed in
scoped, batched rounds against a findings ledger with stable ids, so a finding
can be reported, fixed, and seen to be fixed.

`docs/PLAN.md` is the source of truth for the whole build; the approved design
is `design/f-reviewer-views.html` (open it in a browser and click **Simulate
run**, then **Simulate change**).

## What Works Today
Cards 1 (skeleton), 2 (flow engine) and 3 (environment and geometry):

- the **Storyboards** sidebar page: a runs list and a run view (header with the
  storyboard and environment revision pills, the phase bar, the reviews and
  sessions column, the storyboard stage, the enabled reviewers and their
  models, and the activity feed), light and dark, desktop and 380 px;
- the run-control MCP tools `sbr_start`, `sbr_list`, `sbr_get`, `sbr_cancel`,
  with strict validation;
- the document store: the 250,000-byte check on every write, the collection
  layout of PLAN.md's Data Model, and the chunked image store;
- **the flow engine**: storyboard intake (`sbr_set_panes`, which ingests the
  pane images), round 1 over every pane, change reviews with a batching window
  and scope rules, superseding, the findings ledger with stable ids and
  fixed / still / new, the round cap, waivers, the final review and the
  closing rules — all derived from accepted tool calls, never set by an agent;
- **the reviewer tools** `sbr_brief`, `sbr_pane_start`, `sbr_pane_done`,
  `sbr_finding`, `sbr_report` (a strict schema per role) and
  `sbr_ledger_update`, plus `sbr_phase` and `sbr_submit_change`;
- the orchestrator's prompt and the `session.agent.ended` watchdog;
- the page's data routes: `GET run` (reviews, per-role state, findings,
  ledger, changes, panes, the environment model and its computed checks),
  `GET findings`, `GET env` (one environment revision), and the owner's
  `POST change`, `POST panes` (pane-box adjustment) and `POST waive`;
  `sbr_env_upsert` (patch by id on a draft revision) and `sbr_env_commit`
  (freeze it as a revision, split per room when it would not fit), the pure
  `src/geometry/` checks — the 180° line, routes against walls, sightlines,
  the camera's room, object jumps, the expected shot size by projection, the
  in-frame check and the drawn-vs-expected comparison — the **computed**
  findings they write for the geospatial and framing reviewers, and
  `sbr_geo_checks`.

The designed page with a view per reviewer is card 4.

```bash
npm install
./build.sh    # esbuild + extism-js → dist/plugin.wasm
npm test      # bundle + vitest
```

Needs Node 20+ and `extism-js` on `PATH`. `esbuild.js` bundles `page/main.js`
into `src/generated/pageBundle.ts` (not committed) and then the plugin into
`dist/index.js`.

## Try It on a Scratch Peckboard

Both scripts run from the **Peckboard checkout root** (the directory above
`peck-plugins/`), never against your own install: the server gets a fresh data
dir and HOME inside the checkout, a random high port and
`PECKBOARD_NO_RESUME=1`.

```bash
# 1. build, then start the scratch server (leave it running)
peck-plugins/storyboarding/build.sh
node peck-plugins/storyboarding/scripts/scratch-peckboard.mjs

# 2. in another shell: drive the MCP tools end to end
node peck-plugins/storyboarding/scripts/mcp-smoke.mjs

# 3. stop it; it deletes its own data dir and HOME
echo stop > tmp-sb-scratch/stop && rmdir tmp-sb-scratch 2>/dev/null
```

`scratch-peckboard.mjs` installs the wasm, approves the plugin, registers a
sample story folder (a manuscript, a reference and three pane images) and
writes `tmp-sb-scratch/info.json` with the base URL, the login, an API token
and the folder id. Open that base URL in a browser, sign in with the printed
username and password, and the **Storyboards** item is in the sidebar.
`tmp-sb-scratch/server.log` has the server output.

`mcp-smoke.mjs` runs two parts. Part 1 (run control) opens a session, reads the
page's `GET state`, checks the validation of `sbr_start` (unknown folder, path
escape, unknown model, unknown argument, unknown role), starts a run, compares
`sbr_get` with the page's `GET run`, checks that the run's own orchestrator
session is refused run control, and cancels. Part 2 drives a FULL mock run with
mock sessions: set panes → round 1 with a finding → two changes inside one
batch window → the change review (fixed / still / new) → the final review →
closed, checking the page's answer at each step. `--status-only` checks just
that the tools are listed and answer (for a registry install). It prints one
line per check and exits non-zero on a failure.

Never run `scripts/verify.sh`, a workspace `cargo test` or the Peckboard e2e
suite for this plugin: its checks are `npm test` and `./build.sh`.

## Layout

| File | Role |
| --- | --- |
| `src/manifest.ts` | Identity, hooks, permissions, sidebar entry, routes, tool schemas |
| `src/lib.ts` | Hook and tool dispatch |
| `src/state.ts` | `GET state`, `GET run`, `GET findings`, `GET env`, `GET image` |
| `src/state.ts` | `GET state`, `GET run`, `GET findings`, `GET image` |
| `src/userActions.ts` | The owner's page actions: record change, adjust pane boxes, waive |
| `src/runs.ts` | Start (validation, orchestrator session) and cancel |
| `src/tools.ts` | The run-control MCP tools and their schemas |
| `src/sessionTools.ts` | The tools a run's own sessions report through, and their schemas |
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
| `src/host.ts` | Host-function FFI (keep in sync with `src/index.d.ts`) |
| `page/` | The page: style, DOM helpers, pure helpers, views, bridge (bundled into the wasm) |
| `test/` | vitest: scaffold, FFI, store, rules, flow, schemas, images, tools, page routes |
| `test/` | vitest: scaffold, FFI, store and image chunks, tool validation, page |
| `test/` | vitest: scaffold, FFI, store, rules, flow, schemas, images, tools, page routes, geometry, environment tools |

Every `hostCall("peckboard_*")` must also be declared in `src/index.d.ts`, or
it fails at runtime with "not a function" while vitest passes;
`test/ffi.test.ts` guards both directions.
