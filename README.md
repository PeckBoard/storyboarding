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

Card 1 (skeleton) only:

- the **Storyboards** sidebar page: a runs list and a run view (header with the
  storyboard and environment revision pills, the phase bar, the reviews and
  sessions column, the storyboard stage, the enabled reviewers and their
  models, and the activity feed), light and dark, desktop and 380 px;
- the run-control MCP tools `sbr_start`, `sbr_list`, `sbr_get`, `sbr_cancel`,
  with strict validation;
- the document store: the 250,000-byte check on every write, the collection
  layout of PLAN.md's Data Model, and the chunked image store.

A started run creates its orchestrator session and then stops: the review flow
(panes, reviews, reviewer sessions, findings) is card 2, the environment and
the geometry engine card 3, and the full page card 4.

## Build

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

`mcp-smoke.mjs` opens a session, reads the page's `GET state`, checks the
validation of `sbr_start` (unknown folder, path escape, unknown model, unknown
argument, unknown role), starts a run, compares `sbr_get` with the page's
`GET run`, checks that the run's own orchestrator session is refused run
control, and cancels. `--status-only` checks just that the tools are listed and
answer (for a registry install). It prints one line per check and exits
non-zero on a failure.

Never run `scripts/verify.sh`, a workspace `cargo test` or the Peckboard e2e
suite for this plugin: its checks are `npm test` and `./build.sh`.

## Layout

| File | Role |
| --- | --- |
| `src/manifest.ts` | Identity, hooks, permissions, sidebar entry, routes, tool schemas |
| `src/lib.ts` | Hook and tool dispatch |
| `src/http.ts` | Page shell and the authed `/api/plugin-ui/storyboarding/*` routes |
| `src/state.ts` | `GET state`, `GET run`, `GET image` |
| `src/runs.ts` | Start (validation, orchestrator session) and cancel |
| `src/tools.ts` | The run-control MCP tools and their schemas |
| `src/store.ts` | Document layout, size checks, the image chunk store, activity, session index |
| `src/prompt.ts` | The orchestrator's prompt (a placeholder until card 2) |
| `src/types.ts` | Roles, statuses, phases, limits, document types |
| `src/host.ts` | Host-function FFI (keep in sync with `src/index.d.ts`) |
| `page/` | The page: style, DOM helpers, pure helpers, views, bridge (bundled into the wasm) |
| `test/` | vitest: scaffold, FFI, store and image chunks, tool validation, page |
| `scripts/` | Scratch Peckboard and the MCP smoke check |
| `docs/PLAN.md` | Build plan and contracts (source of truth) |
| `design/` | Approved designs; open the HTML files in a browser |

Every `hostCall("peckboard_*")` must also be declared in `src/index.d.ts`, or
it fails at runtime with "not a function" while vitest passes;
`test/ffi.test.ts` guards both directions.
