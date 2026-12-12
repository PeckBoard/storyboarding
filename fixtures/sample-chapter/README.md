# Sample Chapter — A Storyboard With Known Faults

A complete, self-contained storyboard review input: one chapter of manuscript, the twelve
drawn panes that cover it, two storyboard pages, two character reference sheets, and the
environment model of the set the scene plays in. Five defects are planted on purpose, one
for each of five reviewer roles, so a whole run can be exercised end to end and judged
against a known answer.

Scene **S4 “Airlock”**: Mara and Ilo cross from Airlock A, down Corridor C, into the Ops
Room, in twelve panes `S4-01` … `S4-12`.

The planted defects are listed in **Planted Defects** below and **nowhere else** — the
manuscript, the drawings and the model do not mark them, which is the point.

## Files

| Path | What it is |
| --- | --- |
| `manuscript.md` | The chapter: twelve beats, one per pane, with 20 numbered dialogue lines |
| `environment.json` | The canonical environment model, in the shape `sbr_env_upsert` takes, plus a `required` array |
| `environment.md` | The same model as tables, for an environment builder entering it by hand |
| `boards/panes/S4-01.png` … `S4-12.png` | One drawing per pane, 800 × 500 (16:10) |
| `boards/pages/page-1.png`, `page-2.png` | The two storyboard pages, six panes each in a 2 × 3 grid |
| `boards/pane-boxes.json` | Each pane's box on its page, in 0–1 page coordinates, with both image paths |
| `references/mara-sheet.png`, `ilo-sheet.png` | Character reference sheets (name, 1.75 m, costume notes, front figure) |
| `references/beats.md` | The beat sheet: pane, beat, room, lines, action |
| `references/style-notes.md` | The board format rules this fixture follows |
| `generate.mjs` | Regenerates every image, `pane-boxes.json`, `environment.md`, `manuscript.md` and `references/beats.md` |

Every image is well under the 1 MiB that core allows per pane image (the largest is a page
at about 180 KB).

## How to Use It in a Run

Copy the whole `sample-chapter` directory into a Peckboard folder — `sbr_start` paths are
**folder-relative**, so they name the fixture from wherever it was copied, never with an
absolute path and never with `..`. With the directory at the folder root:

```json
sbr_start({
  "folder_id": "<folder>",
  "title": "Sample chapter — Scene S4 Airlock",
  "manuscript": "fixtures/sample-chapter/manuscript.md",
  "storyboard_source": "fixtures/sample-chapter/boards/panes",
  "references": ["fixtures/sample-chapter/references"]
})
```

Then, as the orchestrator:

- `sbr_set_panes` with the twelve panes. Either one image per pane
  (`{ label: "S4-01", image: "fixtures/sample-chapter/boards/panes/S4-01.png" }`) or the page
  images with boxes, straight out of `boards/pane-boxes.json`
  (`{ label, page_image, box }`). Both forms are in that file already.
- As the environment builder, `sbr_env_upsert` with the `rooms`, `walls`, `doors`, `items`,
  `characters`, `positions` and `cameras` of `environment.json`, then `sbr_env_commit`.
  `environment.md` is the same model to type in by hand.
- As the inventory reviewer, `sbr_env_upsert` with only the `required` array of
  `environment.json` — that is the list the audit compares against `items`.

Once the model is committed the geometry engine already finds defects 1–3 of the table below
without any drawing being read; defect 3 needs the `framing` reviewer to report
`panes[4].shot = "CU"` first.

## Planted Defects

| # | Defect | Where | Role | The Check That Should Catch It |
| --- | --- | --- | --- | --- |
| 1 | The 180° line is crossed on the cut: Mara is drawn frame **left** in S4-01 and frame **right** in S4-02, with the camera swinging to the other side of the pair | panes 0 → 1 | `geospatial` | Computed `line_180` fact, not ok, on pane index 1, naming S4-01 as the previous pane (MAJOR). `shot_grammar` is shown the same result as advice |
| 2 | Ilo walks through the solid bulkhead `W-12`: he is in Corridor C in S4-07 and inside the Ops Room in S4-08, and the straight line between the two positions crosses x = 20 at y 4.84, inside W-12 and past door D-3 (y 3.4–4.7) | panes 6 → 7 | `geospatial` | Computed `route_wall` fact, not ok, on pane index 7, `wall_id` `W-12`, character `ilo` (BLOCKER). The drawing makes it explicit: S4-08 shows Ilo through the plate with no door |
| 3 | S4-05 is drawn as a tight close-up — head and shoulders filling the frame — although the pane camera stands 4 m from the pair, which frames a medium shot | pane 4 | `framing` | `expected_shot["4"]` is `MS`; once the framing reviewer reports the drawn shot as `CU`, the computed `drawn_shot` fact on pane index 4 is not ok (MAJOR) |
| 4 | The manuscript mounts a **first aid kit, `FA-1`**, on the wall of Airlock A (S4-01, and Mara goes back for it in S4-11) and it is drawn in S4-01 and S4-02 — but the environment model has no such item | model | `inventory` | The `required` row `FA-1` in room `A` has no matching entry in `items`: the audit reports it missing from the model |
| 5 | Manuscript line **13** (`MARA: “Then follow the wall to the door.”`) appears in no pane: the S4-07 balloons carry lines 11 and 12 only | pane 6 | `dialogue` | The dialogue report's lines table leaves line 13 with `pane: null` — one line of the chapter is covered by no pane |

Two further computed results are honest consequences of the model, not drawing mistakes, and
should be confirmed rather than filed as drawing faults: a `sightline` fact on pane index 6
(Mara and Ilo talk through `W-12`, which S4-07 draws as it is) and a clean `camera_room`
fact on all twelve panes.

Everything else is ordinary and consistent: Mara is frame left and Ilo frame right in every
pane but S4-02, both figures are 1.75 m, every pane carries its own label and its beat's
lines, and no item moves during the scene.

## Regenerating

```bash
node fixtures/sample-chapter/generate.mjs
```

Run from the plugin root (the path inside the script is its own directory, so any cwd
works). It is deterministic: the same checkout always writes the same bytes. It renders the
images by screenshotting real HTML with Playwright, borrowed from the Peckboard web app at
`/home/infra/peckboard/web/node_modules/playwright` — override with `PLAYWRIGHT_PATH`. It
refuses to write an image whose text would be clipped or fall outside the frame, and refuses
any image of 1 MiB or more.

`test/fixture.test.ts` runs the geometry engine over `environment.json` and fails if the
planted defects stop being planted.
