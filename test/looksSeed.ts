// Test helper: a committed look timeline written straight to the store, for
// tests that need sbr_draw_start (it refuses a plan with cast and no
// committed looks) but are not about the looks themselves.

import { type LookTimeline, emptyLooks, putLooks } from "../src/looks";

export function commitLooks(runId: string, timeline?: LookTimeline): void {
  const t: LookTimeline = timeline ?? {
    mara: [
      {
        from_pane: 0,
        clothing: "orange EVA suit, chest patch 'M'",
        hair: "short, dark",
        face: "",
        cosmetics: "",
        damage: "",
        accessories: "",
        held_props: "",
        build_notes: "",
        cite: null,
      },
    ],
  };
  const doc = emptyLooks(runId);
  doc.rev = 1;
  doc.draft = JSON.parse(JSON.stringify(t));
  doc.committed = JSON.parse(JSON.stringify(t));
  putLooks(doc);
}
