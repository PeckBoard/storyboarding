// @vitest-environment happy-dom
//
// The Migrate UI (page/migrate.js, run.js, view.js): the read-only header and
// banner of a run in the old storage layout, the dry run's report with its ID
// clashes, the step loop to the end, abort and restore, a migration resumed
// on reopening, retries, the owner-only 401 and the disabled writing actions.

import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS page module
import { createRunView } from "../page/run.js";
// @ts-expect-error plain JS page module
import { runsList } from "../page/view.js";
// @ts-expect-error plain JS page module
import { clashRows, migrateDialog, midMigration } from "../page/migrate.js";
// @ts-expect-error fixture module
import { airlockMigrationReport, airlockMigrationStub, airlockRun } from "./fixtures/airlock.mjs";

const q = (el: ParentNode, id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement;
const qa = (el: ParentNode, id: string) => [...el.querySelectorAll(`[data-testid="${id}"]`)] as HTMLElement[];
const noImages = { get: () => null, failed: () => false };
const tick = () => new Promise((r) => setTimeout(r, 0));

function runView(at: string, stub?: any) {
  const migrated: string[] = [];
  const v = createRunView({
    images: noImages,
    onBack: () => {},
    onOpenSession: () => {},
    onCancel: () => {},
    onSelectReview: () => {},
    onResume: async () => ({}),
    onWaive: async () => {},
    onChange: async () => {},
    onSaveBoxes: async () => {},
    onMigrate: async (_id: string, b: any) => stub.step(b),
    onMigrateReport: async (_id: string, part: number) => stub.part(part),
    onMigrated: (id: string) => migrated.push(id),
  });
  document.body.replaceChildren(v.el);
  v.update(airlockRun(at));
  return { v, el: v.el as HTMLElement, migrated };
}

/// A dialog over a stub, with no waiting between retries.
function dialog(stub: any, opts: Record<string, unknown> = {}) {
  const closed: number[] = [];
  const done: number[] = [];
  const wrap = migrateDialog({
    run: { id: "sb18", title: "Chapter 4 — Airlock" },
    migrate: async (b: any) => stub.step(b),
    loadReport: async (part: number) => stub.part(part),
    onClose: () => closed.push(1),
    onDone: () => done.push(1),
    sleep: async () => {},
    ...opts,
  });
  document.body.replaceChildren(wrap);
  return { wrap, closed, done };
}

describe("old storage: read-only run screen", () => {
  it("shows the pill, the banner and Migrate… only for needs_migration", () => {
    const stub = airlockMigrationStub();
    const { el } = runView("migrate-legacy", stub);
    expect(q(el, "sb-pill-legacy").textContent).toBe("Read-only · old storage");
    expect(q(el, "sb-legacy-banner").hidden).toBe(false);
    expect(q(el, "sb-legacy-banner").textContent).toContain("This run uses the old storage format and is read-only.");
    expect(q(el, "sb-legacy-banner").textContent).toContain("Start with a dry run — it only reads.");
    expect(q(el, "sb-migrate-open").hidden).toBe(false);
    // The paused banner would only repeat the storage message.
    expect(q(el, "sb-banner").hidden).toBe(true);

    const plain = runView("change", stub);
    expect(q(plain.el, "sb-pill-legacy")).toBeNull();
    expect(q(plain.el, "sb-legacy-banner").hidden).toBe(true);
    expect(q(plain.el, "sb-migrate-open").hidden).toBe(true);
  });

  it("disables Resume, Cancel, Record change and Adjust pane boxes with the reason", () => {
    const { el } = runView("migrate-legacy", airlockMigrationStub());
    // Adjust pane boxes lives on the Page tab.
    q(el, "sb-tab-page").click();
    for (const id of ["sb-resume-open", "sb-cancel", "sb-record-change", "sb-adjust"]) {
      const b = q(el, id) as HTMLButtonElement;
      expect(b, id).not.toBeNull();
      expect(b.disabled, id).toBe(true);
      expect(b.getAttribute("title"), id).toMatch(/old storage format/);
    }
    expect(q(el, "sb-resume-open").hidden).toBe(false);
    // A normal stopped run keeps them.
    const d = airlockRun("migrate-legacy");
    d.run.needs_migration = false;
    const plain = runView("change", airlockMigrationStub());
    plain.v.update(d);
    expect((q(plain.el, "sb-resume-open") as HTMLButtonElement).disabled).toBe(false);
    expect((q(plain.el, "sb-cancel") as HTMLButtonElement).disabled).toBe(false);
    expect(q(plain.el, "sb-cancel").getAttribute("title")).toBeNull();
  });

  it("badges an old-storage run in the runs list", () => {
    const legacy = airlockRun("migrate-legacy").run;
    const other = { ...airlockRun("change").run, id: "sb19" };
    const list = runsList([legacy, other], Date.now(), () => {}, () => {});
    expect(qa(list, "sb-run-legacy").length).toBe(1);
    expect(q(list, "sb-run-legacy").textContent).toBe("old storage");
    // Its Resume… button is disabled with the reason.
    const withResume = runsList([legacy], Date.now(), () => {}, () => {}, () => {});
    const rb = q(withResume, "sb-run-resume") as HTMLButtonElement;
    expect(rb.disabled).toBe(true);
    expect(rb.getAttribute("title")).toMatch(/old storage format/);
  });

  it("opens the dialog from the banner and runs to the end, then reloads the run", async () => {
    const stub = airlockMigrationStub();
    const { el, migrated } = runView("migrate-legacy", stub);
    q(el, "sb-legacy-migrate").click();
    const wrap = q(el, "sb-migrate") as any;
    await wrap.ready;
    expect(q(el, "sb-migrate-title").textContent).toBe("Migrate this run — dry run");
    q(el, "sb-migrate-start").click();
    await wrap.idle();
    expect(q(el, "sb-migrate-title").textContent).toBe("Migration complete");
    expect(migrated).toEqual(["sb18"]);
    q(el, "sb-migrate-done").click();
    expect(q(el, "sb-migrate")).toBeNull();
  });
});

describe("Migrate dialog", () => {
  it("renders the dry run: steps, counts, references and the ID clashes", async () => {
    const stub = airlockMigrationStub();
    const { wrap } = dialog(stub);
    await (wrap as any).ready;
    expect(stub.calls).toEqual([{ dry_run: true }]);
    const steps = [...q(wrap, "sb-migrate-steps").children].map((s) => [s.textContent, s.className]);
    expect(steps).toEqual([
      ["1 · Dry run", "on"],
      ["2 · Back up", ""],
      ["3 · Rewrite", ""],
      ["4 · Check", ""],
    ]);
    expect([...q(wrap, "sb-migrate-tiles").children].map((k) => k.textContent)).toEqual(["323findings", "390finding records", "322room channels", "56sweeps"]);
    expect(q(wrap, "sb-migrate-refs").textContent).toBe("✓All 1,055 references resolve · 0 orphans · 0 to set aside");
    expect(q(wrap, "sb-migrate-clashes").querySelector("h4")!.textContent).toBe("ID clashes — 2 findings get a new ID (old ID kept as an alias)");
    expect(qa(wrap, "sb-migrate-clash").map((r) => [...r.children].map((c) => c.textContent).join("|"))).toEqual([
      "SB-F152|framing · pane 41 keeps it||geospatial · pane 56|→|SB-F324",
      "SB-F216|framing · pane 34 keeps it||inventory · pane 53|→|SB-F325",
    ]);
    expect(q(wrap, "sb-migrate-more")).toBeNull();
    expect(q(wrap, "sb-migrate-aside")).toBeNull();
    expect(q(wrap, "sb-migrate-start").textContent).toBe("Migrate now");
  });

  it("shows truncated counts, orphans and the set-aside list when there are any", async () => {
    const report = airlockMigrationReport("legacy", {
      references: { resolved: 1000, unresolved: 3 },
      orphans: [{ finding_id: "F-z", review_id: "rv1", ledger_id: "SB-F400", role: "props", pane: 2 }],
      ambiguous: [{ kind: "sweep", ref: "SB-F9", review_id: "rv1", why: "the sweep's origin finding is gone" }],
      truncated: { collisions: 0, orphans: 0, renames: 5, ambiguous: 0 },
    });
    const { wrap } = dialog({ step: () => ({ report, done: true, progress: null }), part: () => ({}) });
    await (wrap as any).ready;
    expect(q(wrap, "sb-migrate-refs").textContent).toBe("!1,000 of 1,003 references resolve · 1 orphan · 1 to set aside");
    expect(q(wrap, "sb-migrate-clashes").querySelector("h4")!.textContent).toContain("7 findings get a new ID");
    expect(q(wrap, "sb-migrate-more").textContent).toBe("+ 5 more in the full report");
    expect(q(wrap, "sb-migrate-orphans").textContent).toContain("SB-F400");
    expect(q(wrap, "sb-migrate-aside").textContent).toContain("the sweep's origin finding is gone");
  });

  it("calls step after step until done, following the phases", async () => {
    const stub = airlockMigrationStub();
    const seen: string[] = [];
    const { wrap, done } = dialog({
      step: (b: any) => {
        const out = stub.step(b);
        // What the dialog showed before this call.
        const on = document.querySelector(".msteps .on");
        if (on) seen.push(on.textContent!);
        return out;
      },
      part: stub.part,
    });
    await (wrap as any).ready;
    q(wrap, "sb-migrate-start").click();
    await (wrap as any).idle();
    const real = stub.calls.filter((c: any) => !c.dry_run);
    // 1,108 operations, 150 a step: 8 steps per phase.
    expect(real.length).toBe(24);
    expect(real.every((c: any) => Object.keys(c).length === 0)).toBe(true);
    expect(new Set(seen)).toEqual(new Set(["1 · Dry run", "2 · Back up", "3 · Rewrite", "4 · Check"]));
    expect(q(wrap, "sb-migrate-title").textContent).toBe("Migration complete");
    expect([...q(wrap, "sb-migrate-tiles").children].map((k) => k.textContent)).toEqual(["325findings", "390finding records", "322room channels", "2renamed"]);
    expect(wrap.textContent).toContain("Nothing restarts until you use Resume run…");
    expect(done.length).toBe(1);
  });

  it("shows progress, the backup row, and keeps Close disabled while running", async () => {
    const stub = airlockMigrationStub("migrate-running");
    let release: () => void = () => {};
    let n = 0;
    const { wrap } = dialog({
      step: async (b: any) => {
        const out = stub.step(b);
        if (!b.dry_run && ++n === 1) await new Promise<void>((r) => (release = r));
        return out;
      },
      part: stub.part,
    });
    await tick();
    await tick();
    expect(q(wrap, "sb-migrate-title").textContent).toBe("Migrating…");
    expect(q(wrap, "sb-migrate-count").textContent).toBe("612 / 1,108");
    expect(wrap.querySelector(".msteps .on")!.textContent).toBe("3 · Rewrite");
    expect(q(wrap, "sb-migrate-backup").textContent).toBe("✓Backup complete · 1,108 documents");
    expect(q(wrap, "sb-migrate-step").textContent).toMatch(/^… step 9 of ~\d+/);
    expect(wrap.textContent).toContain("reopening Migrate… continues from where it stopped");
    expect((q(wrap, "sb-migrate-close") as HTMLButtonElement).disabled).toBe(true);
    release();
    await (wrap as any).ready;
    expect(q(wrap, "sb-migrate-title").textContent).toBe("Migration complete");
  });

  it("resumes a migration under way when it is reopened", async () => {
    const stub = airlockMigrationStub("migrate-running");
    const { wrap } = dialog(stub);
    await (wrap as any).ready;
    expect(stub.calls[0]).toEqual({ dry_run: true });
    // From write 612/1,108: 4 more write steps, then 8 check steps.
    expect(stub.calls.slice(1).length).toBe(12);
    expect(q(wrap, "sb-migrate-title").textContent).toBe("Migration complete");
    expect(midMigration({ phase: "write" })).toBe(true);
    expect(midMigration({ phase: "rolled_back" })).toBe(false);
    expect(midMigration(null)).toBe(false);
  });

  it("aborts after confirmation and restores the old data", async () => {
    const stub = airlockMigrationStub("migrate-running");
    const ctl: { gate: null | (() => void) } = { gate: null };
    const { wrap } = dialog({
      step: async (b: any) => {
        if (!b.dry_run && !b.abort && !ctl.gate) await new Promise<void>((r) => (ctl.gate = r));
        return stub.step(b);
      },
      part: stub.part,
    });
    await tick();
    await tick();
    q(wrap, "sb-migrate-abort").click();
    expect(q(wrap, "sb-migrate-confirm").textContent).toContain("Abort the migration?");
    q(wrap, "sb-migrate-keep").click();
    expect(q(wrap, "sb-migrate-confirm")).toBeNull();
    q(wrap, "sb-migrate-abort").click();
    q(wrap, "sb-migrate-abort-yes").click();
    if (ctl.gate) ctl.gate();
    await (wrap as any).ready;
    const aborts = stub.calls.filter((c: any) => c.abort);
    expect(aborts.length).toBe(8);
    expect(aborts.every((c: any) => c.abort === true && !c.dry_run)).toBe(true);
    expect(q(wrap, "sb-migrate-title").textContent).toBe("Migration aborted");
    expect(q(wrap, "sb-migrate-restored").textContent).toContain("The old data was restored exactly");
    expect((q(wrap, "sb-migrate-close") as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows a rollback with its reason", async () => {
    const stub = airlockMigrationStub("migrate-rollback");
    const { wrap, done } = dialog(stub);
    await (wrap as any).ready;
    expect(q(wrap, "sb-migrate-title").textContent).toBe("Migration rolled back");
    expect(q(wrap, "sb-migrate-reason").textContent).toContain("finding records: 389 written, 390 planned");
    expect(q(wrap, "sb-migrate-restored").textContent).toContain("restored exactly");
    expect(done.length).toBe(0);
  });

  it("retries a step that stopped on a storage error, then carries on", async () => {
    const stub = airlockMigrationStub("migrate-done");
    let failures = 2;
    const waits: number[] = [];
    const { wrap } = dialog(
      {
        step: (b: any) => {
          if (!b.dry_run && failures-- > 0) throw new Error("storage: the storage migration of run sb18 stopped in verify at 1050/1108 (call again to resume): host busy");
          return stub.step(b);
        },
        part: stub.part,
      },
      { sleep: async (ms: number) => waits.push(ms) },
    );
    await (wrap as any).ready;
    expect(waits).toEqual([1000, 2000]);
    expect(q(wrap, "sb-migrate-title").textContent).toBe("Migration complete");
  });

  it("says plainly that only the owner can migrate on a 401", async () => {
    const err: any = new Error("owner only: sign in to the Peckboard page to use this");
    err.status = 401;
    const { wrap } = dialog({ step: () => Promise.reject(err), part: () => ({}) });
    await (wrap as any).ready;
    expect(q(wrap, "sb-migrate-title").textContent).toBe("Owner only");
    expect(q(wrap, "sb-migrate-error").textContent).toContain("Only the owner can migrate a run");
    expect(q(wrap, "sb-migrate-retry")).toBeNull();
  });

  it("downloads the full report, or shows it when the download is blocked", async () => {
    const stub = airlockMigrationStub();
    const parts: number[] = [];
    const orig = URL.createObjectURL;
    const got: { blob: Blob | null } = { blob: null };
    (URL as any).createObjectURL = (b: Blob) => {
      got.blob = b;
      return "blob:x";
    };
    (URL as any).revokeObjectURL = () => {};
    try {
      const { wrap } = dialog({ step: stub.step.bind(stub), part: (n: number) => (parts.push(n), stub.part(n)) });
      await (wrap as any).ready;
      q(wrap, "sb-migrate-download").click();
      await tick();
      await tick();
      expect(parts).toEqual([0]);
      const json = JSON.parse(await (got.blob as unknown as Blob).text());
      expect(json.parts[0].renames.length).toBe(2);
      expect(q(wrap, "sb-migrate-json")).toBeNull();

      (URL as any).createObjectURL = () => {
        throw new Error("blocked");
      };
      q(wrap, "sb-migrate-download").click();
      await tick();
      await tick();
      expect((q(wrap, "sb-migrate-json").querySelector("textarea") as HTMLTextAreaElement).value).toContain("SB-F324");
    } finally {
      (URL as any).createObjectURL = orig;
    }
  });

  it("pairs each rename with the claim that keeps the old id", () => {
    const rows = clashRows(airlockMigrationReport());
    expect(rows.map((r: any) => [r.old_id, r.keeper.role, r.mover.role, r.new_id])).toEqual([
      ["SB-F152", "framing", "geospatial", "SB-F324"],
      ["SB-F216", "framing", "inventory", "SB-F325"],
    ]);
  });
});
