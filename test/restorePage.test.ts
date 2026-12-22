// @vitest-environment happy-dom
//
// The Restore-finding UI (page/restore.js, run.js): the Repair pill, the red
// banner and Resume disabled only while GET run lists `repair_needed`; the
// dialog's dry run, box validation, Restore enabled only once valid, apply
// then done then reload, the error with Try again, `already_restored`, the
// owner-only 401, and a mis-bound repair offered no Restore.

import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS page module
import { createRunView } from "../page/run.js";
// @ts-expect-error plain JS page module
import { parseBox, repairsOf, restoreDialog } from "../page/restore.js";
// @ts-expect-error fixture module
import { RESTORE_FID, airlockRepair, airlockRestoreStub, airlockRun } from "./fixtures/airlock.mjs";

const q = (el: ParentNode, id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement;
const qa = (el: ParentNode, id: string) => [...el.querySelectorAll(`[data-testid="${id}"]`)] as HTMLElement[];
const noImages = { get: () => null, failed: () => false };
const tick = () => new Promise((r) => setTimeout(r, 0));

function runView(at: string, stub?: any) {
  const restored: string[] = [];
  const calls: any[] = [];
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
    onRestore: async (id: string, b: any) => {
      calls.push({ id, ...b });
      return stub.call(b);
    },
    onRestored: (id: string) => restored.push(id),
  });
  document.body.replaceChildren(v.el);
  v.update(airlockRun(at));
  return { v, el: v.el as HTMLElement, restored, calls };
}

function dialog(call: (b: any) => any, item = airlockRepair(), reread?: () => Promise<void>) {
  const closed: number[] = [];
  const done: number[] = [];
  const wrap = restoreDialog({
    run: { id: "sb18", title: "Chapter 4 — Airlock" },
    item,
    restore: async (b: any) => call(b),
    onClose: () => closed.push(1),
    onDone: () => done.push(1),
    reread,
    retryMs: 0,
  });
  document.body.replaceChildren(wrap);
  return { wrap: wrap as any, closed, done };
}

function type(el: HTMLElement, value: string) {
  (el as HTMLInputElement).value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Repair banner on the run screen", () => {
  it("shows the pill, the banner and disables Resume with the reason only when repair_needed is non-empty", () => {
    const { el } = runView("restore-needed", airlockRestoreStub());
    expect(q(el, "sb-pill-repair").textContent).toBe("Repair needed");
    const ban = q(el, "sb-repair-banner");
    expect(ban.hidden).toBe(false);
    expect(q(ban, "sb-repair-title").textContent).toBe("A finding was never saved — Resume is blocked.");
    expect(q(ban, "sb-repair-text").textContent).toBe(
      "Anatomy's finding on pane 99 (S9-25) was never saved, but its sweep survived (pane 97 owed). Restore it before resuming.",
    );
    expect(q(ban, "sb-repair-restore").textContent).toBe("Restore finding…");
    const resume = q(el, "sb-resume-open") as HTMLButtonElement;
    expect(resume.hidden).toBe(false);
    expect(resume.disabled).toBe(true);
    expect(resume.getAttribute("title")).toBe("Resume is blocked: anatomy's finding on pane 99 (S9-25) was never saved; restore it first.");

    // The same run without a repair: no pill, no banner, Resume enabled.
    const plain = runView("resume-failed-role", airlockRestoreStub());
    expect(q(plain.el, "sb-pill-repair")).toBeNull();
    expect(q(plain.el, "sb-repair-banner").hidden).toBe(true);
    expect((q(plain.el, "sb-resume-open") as HTMLButtonElement).disabled).toBe(false);
    expect(q(plain.el, "sb-resume-open").getAttribute("title")).toBeNull();

    // And it clears on the next refresh once the list is empty.
    const { v } = runView("restore-needed", airlockRestoreStub());
    const d = airlockRun("restore-needed");
    d.repair_needed = [];
    v.update(d);
    expect(q(v.el, "sb-pill-repair")).toBeNull();
    expect(q(v.el, "sb-repair-banner").hidden).toBe(true);
    expect((q(v.el, "sb-resume-open") as HTMLButtonElement).disabled).toBe(false);
  });

  it("lists several repairs, each with its own button; a mis-bound one gets support text and no Restore", () => {
    const { v, el } = runView("restore-needed", airlockRestoreStub());
    const d = airlockRun("restore-needed");
    d.repair_needed = [
      airlockRepair(),
      airlockRepair({ finding_id: "fd-2", pane: 96, pane_label: null, owed: [94, 95] }),
      airlockRepair({ finding_id: "fd-3", kind: "mis_bound", role: "framing", pane: 12, pane_label: null }),
    ];
    v.update(d);
    expect(q(el, "sb-repair-title").textContent).toBe("3 findings need a repair — Resume is blocked.");
    const items = qa(el, "sb-repair-item");
    expect(items).toHaveLength(3);
    // pane 96 has no label in this run's panes: the index alone.
    expect(q(items[1], "sb-repair-text").textContent).toContain("on pane 96 was never saved");
    expect(q(items[1], "sb-repair-text").textContent).toContain("(panes 94, 95 owed)");
    expect(qa(el, "sb-repair-restore").map((b) => b.getAttribute("data-finding"))).toEqual([RESTORE_FID, "fd-2"]);
    expect(q(items[2], "sb-repair-restore")).toBeNull();
    expect(q(items[2], "sb-repair-manual").textContent).toBe("This cannot be restored here: contact support, or see the audit (sbr_audit) for finding fd-3.");
    expect(q(items[2], "sb-repair-text").textContent).toContain("is bound to SB-F307 (framing, pane 47), not its own entry");
    // The label comes from the run's own panes when the backend has none.
    const labelled = repairsOf({ repair_needed: [airlockRepair({ pane: 3, pane_label: null })], panes: [{ index: 3, label: "S4-04" }] });
    expect(labelled[0].pane_label).toBe("S4-04");
  });

  it("opens the dialog from the banner: dry run, apply, done, then reloads the run", async () => {
    const stub = airlockRestoreStub();
    const { el, restored, calls } = runView("restore-needed", stub);
    q(el, "sb-repair-restore").click();
    const wrap = q(el, "sb-restore") as any;
    await wrap.ready;
    expect(calls).toEqual([{ id: "sb18", finding_id: RESTORE_FID, dry_run: true }]);
    type(q(el, "sb-restore-box"), "0.58, 0.34, 0.07, 0.14");
    type(q(el, "sb-restore-source"), "session ba6b069a events 630–633");
    type(q(el, "sb-restore-evidence"), "glove on the wrong arm");
    q(el, "sb-restore-apply").click();
    await wrap.idle();
    expect(calls[1]).toEqual({ id: "sb18", finding_id: RESTORE_FID, dry_run: false, box: [0.58, 0.34, 0.07, 0.14], source: "session ba6b069a events 630–633", evidence: "glove on the wrong arm" });
    expect(q(el, "sb-restore-title").textContent).toBe("Restore missing finding — restored");
    q(el, "sb-restore-done").click();
    expect(q(el, "sb-restore")).toBeNull();
    expect(restored).toEqual(["sb18"]);
  });
});

describe("Restore dialog", () => {
  it("renders the dry run: the record from the sweep, the new id and its label, the inputs, the sweep row and the safety note", async () => {
    const stub = airlockRestoreStub();
    const { wrap } = dialog((b) => stub.call(b));
    await wrap.ready;
    expect(stub.calls).toEqual([{ dry_run: true }]);
    expect(q(wrap, "sb-restore-title").textContent).toBe("Restore missing finding — dry run");
    const rec = q(wrap, "sb-restore-record").textContent;
    expect(rec).toContain(RESTORE_FID);
    expect(rec).toContain("anatomy · session ba6b069a…");
    expect(rec).toContain("99 · S9-25from sweep record");
    expect(rec).toContain("MAJORfrom sweep record");
    expect(rec).toContain("Left glove drawn on Alex's right scanner arm.");
    expect(q(wrap, "sb-restore-newid").textContent).toBe("SB-F326");
    expect(q(wrap, "sb-restore-keep").textContent).toBe("SB-F307 stays framing's (pane 47), untouched");
    expect(q(wrap, "sb-restore-sweep").textContent).toBe("Sweep: SB-F307 (framing)→SB-F326· pane 97 stays owed, answers kept");
    expect(q(wrap, "sb-restore-safety").textContent).toMatch(/^Restore backs up what it touches, then checks: SB-F307 unchanged/);
    expect((q(wrap, "sb-restore-box") as HTMLInputElement).value).toBe("");
    expect((q(wrap, "sb-restore-source") as HTMLInputElement).value).toBe("");
    expect((q(wrap, "sb-restore-apply") as HTMLButtonElement).disabled).toBe(true);
  });

  it("validates the box inline and keeps Restore disabled until the box is valid and the source filled", async () => {
    const stub = airlockRestoreStub();
    const { wrap } = dialog((b) => stub.call(b));
    await wrap.ready;
    const apply = q(wrap, "sb-restore-apply") as HTMLButtonElement;
    const err = q(wrap, "sb-restore-box-error");
    type(q(wrap, "sb-restore-box"), "0.4, 0.3, 2, 0.25");
    expect(err.hidden).toBe(false);
    expect(err.textContent).toMatch(/between 0 and 1/);
    expect(apply.disabled).toBe(true);
    type(q(wrap, "sb-restore-box"), "0.9, 0.3, 0.2, 0.25");
    expect(err.textContent).toMatch(/outside the pane/);
    type(q(wrap, "sb-restore-box"), "0.4, 0.3");
    expect(err.textContent).toMatch(/four numbers/);
    type(q(wrap, "sb-restore-box"), "0.4 0.3 0.2 0.25");
    expect(err.hidden).toBe(true);
    // A valid box alone is not enough: the source is required.
    expect(apply.disabled).toBe(true);
    type(q(wrap, "sb-restore-source"), "  ");
    expect(apply.disabled).toBe(true);
    type(q(wrap, "sb-restore-source"), "session ba6b069a");
    expect(apply.disabled).toBe(false);
    expect(stub.calls).toHaveLength(1);

    expect(parseBox("")).toEqual({ box: null, error: null });
    expect(parseBox("[0.1, 0.2, 0.3, 0.4]").box).toEqual([0.1, 0.2, 0.3, 0.4]);
    expect(parseBox("0.1, 0.2, 0, 0.4").error).toMatch(/above 0/);
    expect(parseBox("a, 0.2, 0.3, 0.4").error).toMatch(/must be a number/);
  });

  it("applies with box, evidence and source, then shows the checks and the Resume note; Done reloads", async () => {
    const stub = airlockRestoreStub();
    const { wrap, done, closed } = dialog((b) => stub.call(b));
    await wrap.ready;
    type(q(wrap, "sb-restore-box"), "0.58, 0.34, 0.07, 0.14");
    type(q(wrap, "sb-restore-source"), "session ba6b069a events 630–633");
    q(wrap, "sb-restore-apply").click();
    await wrap.idle();
    expect(stub.calls[1]).toEqual({ dry_run: false, box: [0.58, 0.34, 0.07, 0.14], source: "session ba6b069a events 630–633", evidence: "" });
    expect(q(wrap, "sb-restore-title").textContent).toBe("Restore missing finding — restored");
    expect(q(wrap, "sb-restore-verified").textContent).toContain("SB-F326 anatomy · pane 99 · S9-25 · restored and verified");
    expect(q(wrap, "sb-restore-verified").textContent).toContain("backup kept");
    const checks = qa(wrap, "sb-restore-check").map((c) => c.textContent);
    expect(checks).toHaveLength(5);
    expect(checks[0]).toBe("✓The label's owner entry (and its index row) is byte-identical before and after");
    expect(q(wrap, "sb-restore-resume-note").textContent).toBe(
      "Resume is now available. Resume puts the same anatomy session back to work on pane 97; nothing restarts until you press it.",
    );
    q(wrap, "sb-restore-done").click();
    expect(done).toEqual([1]);
    expect(closed).toEqual([]);
  });

  it("shows an error with Try again, which runs a fresh dry run and keeps the inputs", async () => {
    const stub = airlockRestoreStub();
    const { wrap } = dialog((b) => stub.call(b));
    await wrap.ready;
    type(q(wrap, "sb-restore-box"), "0.58, 0.34, 0.07, 0.14");
    type(q(wrap, "sb-restore-source"), "fail");
    q(wrap, "sb-restore-apply").click();
    await wrap.idle();
    expect(q(wrap, "sb-restore-title").textContent).toBe("Restore failed");
    expect(q(wrap, "sb-restore-error").textContent).toMatch(/failed verification and was rolled back/);
    q(wrap, "sb-restore-retry").click();
    await tick();
    await tick();
    expect(stub.calls.map((c: any) => c.dry_run)).toEqual([true, false, true]);
    expect(q(wrap, "sb-restore-title").textContent).toBe("Restore missing finding — dry run");
    expect((q(wrap, "sb-restore-box") as HTMLInputElement).value).toBe("0.58, 0.34, 0.07, 0.14");
    expect((q(wrap, "sb-restore-apply") as HTMLButtonElement).disabled).toBe(false);
  });

  it("goes straight to done when the finding is already restored", async () => {
    const stub = airlockRestoreStub("restore-done");
    const { wrap } = dialog((b) => stub.call(b));
    await wrap.ready;
    expect(q(wrap, "sb-restore-title").textContent).toBe("Restore missing finding — already restored");
    expect(q(wrap, "sb-restore-already").textContent).toBe("✓Already restored as SB-F326 — nothing to do");
    expect(q(wrap, "sb-restore-apply")).toBeNull();
    expect(q(wrap, "sb-restore-done")).not.toBeNull();
  });

  // 1.8.5 on a busy instance: core answered HTTP 500 and the dialog gave up.
  const cut = (status = 500, message = "plugin did not produce a response") => Object.assign(new Error(message), { status });

  it("tries a cut-off dry run again by itself, then opens as usual", async () => {
    const stub = airlockRestoreStub();
    let n = 0;
    const { wrap } = dialog((b) => {
      if (++n < 3) throw cut();
      return stub.call(b);
    });
    await wrap.ready;
    expect(n).toBe(3);
    expect(q(wrap, "sb-restore-title").textContent).toBe("Restore missing finding — dry run");
  });

  it("shows the server's full text and status once the tries are used up; a refusal is not tried again", async () => {
    let n = 0;
    const { wrap } = dialog(() => {
      n++;
      throw cut();
    });
    await wrap.ready;
    expect(n).toBe(3);
    expect(q(wrap, "sb-restore-error").textContent).toBe("plugin did not produce a response (HTTP 500)");
    expect(q(wrap, "sb-restore-error-note").textContent).toBe("The plugin was busy or ran out of time. Nothing was changed: a dry run writes nothing.");
    expect(q(wrap, "sb-restore-retry")).not.toBeNull();

    let m = 0;
    const refused = dialog(() => {
      m++;
      throw cut(400, "role anatomy has no session");
    });
    await refused.wrap.ready;
    expect(m).toBe(1);
    expect(q(refused.wrap, "sb-restore-error").textContent).toBe("role anatomy has no session (HTTP 400)");
  });

  it("asks after a cut-off apply whether the finding was restored: done, not yet, or unknown", async () => {
    const run = async (check: () => any, error: () => Error = cut) => {
      const stub = airlockRestoreStub();
      let applied = false;
      const { wrap } = dialog((b) => {
        if (!b.dry_run) {
          applied = true;
          throw error();
        }
        return applied ? check() : stub.call(b);
      });
      await wrap.ready;
      type(q(wrap, "sb-restore-box"), "0.58, 0.34, 0.07, 0.14");
      type(q(wrap, "sb-restore-source"), "session ba6b069a");
      q(wrap, "sb-restore-apply").click();
      await wrap.idle();
      return wrap;
    };
    const done = await run(() => ({ already_restored: true, display_id: "SB-F326" }));
    expect(q(done, "sb-restore-already").textContent).toContain("SB-F326");
    const not = await run(() => ({ dry_run: true }));
    expect(q(not, "sb-restore-error-note").textContent).toContain("Checked: the finding is not restored yet.");
    // The page's own timer (what the owner saw on 1.8.5): the same check, and
    // never a claim that nothing was changed.
    const late = await run(() => ({ dry_run: true }), () => Object.assign(new Error("Peckboard did not answer; retrying…"), { timeout: true }));
    expect(q(late, "sb-restore-error").textContent).toBe("No answer from Peckboard in time.");
    expect(q(late, "sb-restore-error-note").textContent).toContain("may still be running");
    expect(q(late, "sb-restore-error-note").textContent).not.toContain("Nothing was changed");
    const lateDone = await run(() => ({ already_restored: true, display_id: "SB-F326" }), () => Object.assign(new Error("x"), { timeout: true }));
    expect(q(lateDone, "sb-restore-already").textContent).toContain("SB-F326");
    const unknown = await run(() => {
      throw cut();
    });
    expect(q(unknown, "sb-restore-error-note").textContent).toContain("It is not known whether the finding was restored");
  });

  it("re-reads the run after a cut-off apply, before it asks (that finishes a half-done write)", async () => {
    const stub = airlockRestoreStub();
    const order: string[] = [];
    const { wrap } = dialog(
      (b) => {
        order.push(b.dry_run ? "dry" : "apply");
        if (!b.dry_run) throw cut();
        if (!order.includes("apply")) return stub.call(b);
        if (!order.includes("reread")) throw cut(400, "finding already has a finding record");
        return { already_restored: true, display_id: "SB-F326" };
      },
      undefined,
      async () => void order.push("reread"),
    );
    await wrap.ready;
    type(q(wrap, "sb-restore-box"), "0.58, 0.34, 0.07, 0.14");
    type(q(wrap, "sb-restore-source"), "session ba6b069a");
    q(wrap, "sb-restore-apply").click();
    await wrap.idle();
    expect(order).toEqual(["dry", "apply", "reread", "dry"]);
    expect(q(wrap, "sb-restore-already").textContent).toContain("SB-F326");
  });

  it("answers a 401 with Owner only and no Try again", async () => {
    const { wrap } = dialog(() => {
      const e: any = new Error("owner only: sign in to the Peckboard page to use this");
      e.status = 401;
      throw e;
    });
    await wrap.ready;
    expect(q(wrap, "sb-restore-title").textContent).toBe("Owner only");
    expect(q(wrap, "sb-restore-error").textContent).toMatch(/Only the owner can restore a finding/);
    expect(q(wrap, "sb-restore-retry")).toBeNull();
  });
});
