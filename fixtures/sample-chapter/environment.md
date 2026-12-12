# Environment Model — Scene S4 “Airlock”

The same model as `environment.json`, written out so an environment builder can enter it by
hand with `sbr_env_upsert`. Generated from `environment.json` by `generate.mjs`, so the two
cannot drift; `environment.json` holds full precision and is the canonical copy.

## Conventions

- Metres throughout. `x` runs **east**, `y` runs **south** (SVG orientation), `z` is up.
- `yawDeg` runs from east towards south; `pitchDeg` is positive looking **up**.
- Pane cameras: `z` 1.5 m (eye height), `fovDeg` 55°, `aspect` 400 / 240 ≈ 1.6667.
- Every pane camera in this scene has the same pitch, -5.7106° (it drops 0.1 m of
  height per metre of distance to the pair it frames).
- Wall `height` is 2.6 m everywhere.
- Pane keys are pane **indexes** as strings: `"0"` is S4-01 and `"11"` is S4-12.
- Walls are **segments** and several share an id; an opening is the gap between two segments.

## Rooms

| id | name | x | y | w | h | level |
| --- | --- | --- | --- | --- | --- | --- |
| A | Airlock A | 0 | 0 | 8 | 9 | 0 |
| C | Corridor C | 8 | 2 | 12 | 5 | 0 |
| O | Ops Room | 20 | 0 | 10 | 10 | 0 |
| S | Storage | 0 | 9 | 8 | 5 | 0 |

## Wall Segments

| id | x1 | y1 | x2 | y2 | height | notes |
| --- | --- | --- | --- | --- | --- | --- |
| W-1 | 0 | 0 | 8 | 0 | 2.6 |  |
| W-2 | 0 | 0 | 0 | 9 | 2.6 |  |
| W-3 | 0 | 9 | 3 | 9 | 2.6 | south wall of Airlock A; the gap at x 3–4.5 is door D-4 to Storage |
| W-3 | 4.5 | 9 | 8 | 9 | 2.6 | south wall of Airlock A; the gap at x 3–4.5 is door D-4 to Storage |
| W-4 | 8 | 0 | 8 | 2 | 2.6 | east wall of Airlock A; the gap at y 4–5.5 is hatch D-2 |
| W-4 | 8 | 2 | 8 | 4 | 2.6 | east wall of Airlock A; the gap at y 4–5.5 is hatch D-2 |
| W-4 | 8 | 5.5 | 8 | 7 | 2.6 | east wall of Airlock A; the gap at y 4–5.5 is hatch D-2 |
| W-4 | 8 | 7 | 8 | 9 | 2.6 | east wall of Airlock A; the gap at y 4–5.5 is hatch D-2 |
| W-5 | 8 | 2 | 20 | 2 | 2.6 |  |
| W-6 | 8 | 7 | 20 | 7 | 2.6 |  |
| W-7 | 20 | 0 | 20 | 3.4 | 2.6 | west wall of Ops Room; the gap at y 3.4–4.7 is door D-3 |
| W-12 | 20 | 4.7 | 20 | 7 | 2.6 | SOLID bulkhead, (20, 4.7) → (20, 7): no opening of any kind |
| W-7 | 20 | 7 | 20 | 10 | 2.6 | west wall of Ops Room; the gap at y 3.4–4.7 is door D-3 |
| W-8 | 20 | 0 | 30 | 0 | 2.6 |  |
| W-9 | 30 | 0 | 30 | 10 | 2.6 |  |
| W-10 | 20 | 10 | 30 | 10 | 2.6 |  |
| W-11 | 0 | 9 | 0 | 14 | 2.6 |  |
| W-13 | 0 | 14 | 8 | 14 | 2.6 |  |
| W-14 | 8 | 9 | 8 | 14 | 2.6 |  |

Openings worth naming:

- `W-4` has a gap at **x = 8**, y 4 → 5.5: that is **hatch D-2** between Airlock A and
  Corridor C.
- `W-7` has a gap at **x = 20**, y 3.4 → 4.7: that is **door D-3** between Corridor C and the
  Ops Room.
- `W-12` is the **solid bulkhead** from (20, 4.7) to (20, 7). It has no opening; anything
  crossing x = 20 above y 4.7 goes through plate.
- `W-3` has a gap at y = 9, x 3 → 4.5: **door D-4** down to Storage.

## Doors

| id | kind | x1 | y1 | x2 | y2 |
| --- | --- | --- | --- | --- | --- |
| D-2 | hatch | 8 | 4 | 8 | 5.5 |
| D-3 | door | 20 | 3.4 | 20 | 4.7 |
| D-4 | door | 3 | 9 | 4.5 | 9 |

## Items

`rotationDeg` is 0 for every item; `source` is the manuscript and `provisional` is false.

| id | name | room | x | y | w | d | h | rotationDeg |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| L-1 | Locker | A | 0.3 | 0.3 | 1.2 | 0.6 | 2 | 0 |
| B-1 | Bench | A | 3 | 0.4 | 2.4 | 0.5 | 0.45 | 0 |
| R-1 | Suit rack | A | 0.3 | 6.5 | 0.6 | 2 | 1.9 | 0 |
| HV-03 | Valve | A | 7.4 | 4.1 | 0.3 | 0.3 | 1.2 | 0 |
| P-4 | Crate | A | 5.5 | 7.2 | 1 | 1 | 0.8 | 0 |
| E-1 | Extinguisher | C | 12 | 2.1 | 0.25 | 0.25 | 0.6 | 0 |
| CT-1 | Cart | C | 15 | 6 | 1.2 | 0.7 | 0.9 | 0 |
| K-1 | Console | O | 22 | 0.3 | 2.5 | 0.8 | 1.1 | 0 |
| K-2 | Console | O | 26 | 0.3 | 2.5 | 0.8 | 1.1 | 0 |
| T-1 | Table | O | 24 | 4.5 | 2.5 | 1.4 | 0.75 | 0 |
| CH-1 | Chair | O | 23.3 | 4.95 | 0.5 | 0.5 | 0.9 | 0 |
| CH-2 | Chair | O | 26.7 | 4.95 | 0.5 | 0.5 | 0.9 | 0 |
| SC-1 | Wall screen | O | 29.7 | 3 | 0.2 | 3 | 2.2 | 0 |
| S-1 | Shelf | S | 0.3 | 9.4 | 0.5 | 3.5 | 2 | 0 |
| S-2 | Shelf | S | 7.2 | 9.4 | 0.5 | 3.5 | 2 | 0 |
| P-9 | Crate | S | 3 | 12 | 1.2 | 1.2 | 1 | 0 |

## Characters

| id | name | heightM | colour |
| --- | --- | --- | --- |
| mara | Mara | 1.75 | #5ec8ff |
| ilo | Ilo | 1.75 | #c38bff |

## Positions per Pane

Ilo stands 1.1 m west and 0.6 m south of Mara in every pane.

| pane | label | Mara x | Mara y | Mara facingDeg | Ilo x | Ilo y | Ilo facingDeg |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | S4-01 | 3 | 5 | 0 | 1.9 | 5.6 | 180 |
| 1 | S4-02 | 6 | 5 | 0 | 4.9 | 5.6 | 180 |
| 2 | S4-03 | 9 | 4.7 | 0 | 7.9 | 5.3 | 180 |
| 3 | S4-04 | 12 | 4.5 | 0 | 10.9 | 5.1 | 180 |
| 4 | S4-05 | 15 | 4.6 | 0 | 13.9 | 5.2 | 180 |
| 5 | S4-06 | 18 | 4.4 | 0 | 16.9 | 5 | 180 |
| 6 | S4-07 | 21 | 4.2 | 0 | 19.9 | 4.8 | 180 |
| 7 | S4-08 | 23 | 5 | 0 | 21.9 | 5.6 | 180 |
| 8 | S4-09 | 25 | 6 | 0 | 23.9 | 6.6 | 180 |
| 9 | S4-10 | 26 | 7 | 0 | 24.9 | 7.6 | 180 |
| 10 | S4-11 | 25 | 8 | 0 | 23.9 | 8.6 | 180 |
| 11 | S4-12 | 24 | 8 | 0 | 22.9 | 8.6 | 180 |

## Pane Cameras

| pane | label | x | y | z | yawDeg | pitchDeg | fovDeg | aspect |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | S4-01 | 4.3294 | 5.984 | 1.5 | -160 | -5.7106 | 55 | 1.6667 |
| 1 | S4-02 | 6.95 | 2.7019 | 1.5 | 120 | -5.7106 | 55 | 1.6667 |
| 2 | S4-03 | 5.6309 | 6.0261 | 1.5 | -20 | -5.7106 | 55 | 1.6667 |
| 3 | S4-04 | 11.45 | 2.8 | 1.5 | 90 | -5.7106 | 55 | 1.6667 |
| 4 | S4-05 | 10.6912 | 3.5319 | 1.5 | 20 | -5.7106 | 55 | 1.6667 |
| 5 | S4-06 | 13.45 | 4.7 | 1.5 | 0 | -5.7106 | 55 | 1.6667 |
| 6 | S4-07 | 21.95 | 1.9019 | 1.5 | 120 | -5.7106 | 55 | 1.6667 |
| 7 | S4-08 | 21.2529 | 2.0111 | 1.5 | 70 | -5.7106 | 55 | 1.6667 |
| 8 | S4-09 | 21.6309 | 5.2739 | 1.5 | 20 | -5.7106 | 55 | 1.6667 |
| 9 | S4-10 | 25.45 | 3.3 | 1.5 | 90 | -5.7106 | 55 | 1.6667 |
| 10 | S4-11 | 21.8788 | 5.2358 | 1.5 | 50 | -5.7106 | 55 | 1.6667 |
| 11 | S4-12 | 21.9465 | 8.8472 | 1.5 | -20 | -5.7106 | 55 | 1.6667 |

## Required Items

The inventory reviewer's independently derived list (the `required` array). Every row but
`FA-1` is also in `items`.

| id | name | room | w | d | h | source | state |
| --- | --- | --- | --- | --- | --- | --- | --- |
| FA-1 | First aid kit | A | 0.35 | 0.18 | 0.45 | manuscript S4-01, S4-11 | **not in the model** |
| R-1 | Suit rack | A | 0.6 | 2 | 1.9 | manuscript S4-01 | in the model |
| B-1 | Bench | A | 2.4 | 0.5 | 0.45 | manuscript S4-01 | in the model |
| HV-03 | Valve | A | 0.3 | 0.3 | 1.2 | manuscript S4-02 | in the model |
| E-1 | Extinguisher | C | 0.25 | 0.25 | 0.6 | manuscript S4-04 | in the model |
| T-1 | Table | O | 2.5 | 1.4 | 0.75 | manuscript S4-09 | in the model |
| SC-1 | Wall screen | O | 0.2 | 3 | 2.2 | manuscript S4-10 | in the model |
