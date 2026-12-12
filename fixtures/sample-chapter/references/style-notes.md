# Style Notes — Board Format for Scene S4

The format rules every pane of this fixture follows. A `coverage` reviewer checks a board
against this list; anything in a pane that breaks a rule here is a format finding, not a
drawing one.

## Frame

- Every pane is drawn **16:10**, 800 × 500 px, inside a ruled border. Nothing is drawn
  outside the border.
- Each pane has a **header band**: the scene header `SCENE S4 — AIRLOCK` at the left and the
  **pane number** at the right, white on black.
- **Pane numbers are unique** and run `S4-01` … `S4-12` in story order, scene prefix first.
  A pane number is never reused, never skipped, and never written anywhere but the header
  pill (and the caption, where it opens the line).

## Figures

- Both leads are **1.75 m**; see `mara-sheet.png` and `ilo-sheet.png` for costume and the
  height scale bar.
- Each figure carries its **chest patch** (`M`, `I`) and its **name under the feet**, so a
  pane can be read without the sheets.
- Mara is frame **left** and Ilo frame **right** unless the pane camera puts them the other
  way round; a pane that reverses them is a deliberate reverse and is drawn as one.

## Dialogue

- Balloons sit in the **upper third** of the frame, **above the speaker**, with a tail
  pointing down at them.
- Every balloon line opens with the **manuscript line number**, then the speaker in capitals,
  then the line in quotes: `11 MARA: “Door D-3. I'm through.”`. The numbers give the reading
  order when the speakers are not left to right.
- A pane carries **every** line of its beat. A line the board drops is a coverage gap, not a
  cut.

## Captions and Location

- A **caption band** runs along the foot of every pane: the pane number, then one line of
  action from the beat. No dialogue in the caption.
- A **location plate** names the room the pane plays in (`AIRLOCK A`, `CORRIDOR C`,
  `OPS ROOM`). A pane that straddles two rooms plates both, on the side each room is on.
- Set dressing is labelled with its **model id** (`BENCH B-1`, `VALVE HV-03`), on the floor
  under the prop, so the drawing and the environment model can be compared by eye.

## Shot Size and Angle

- Shot size and camera angle are **not written on the board**. They are read from the
  drawing, which is what the `framing` reviewer reports and the geometry engine compares
  against the pane camera.
- Annotations in red dashed boxes are **staging notes** (a route, a wall), not shot
  specifications.

## Pages

- Storyboard pages hold **six panes, 2 × 3**, in story order, left to right then down, with
  the pane number under each box.
- A page header names the scene and `PAGE n OF m` with the pane range.
- Page boxes are recorded in `boards/pane-boxes.json` in 0–1 page coordinates, which is what
  `sbr_set_panes` takes.
