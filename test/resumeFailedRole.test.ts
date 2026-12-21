// @vitest-environment happy-dom
//
// The page's Resume for a run that is still `reviewing` with a role the
// watchdog failed (page/resume.js isResumable, run.js, view.js), matching the
// backend (resume.ts assertResumable). The fixture moment is the page
// preview's `resume-failed-role`.

import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS page module
import { createRunView } from "../page/run.js";
// @ts-expect-error plain JS page module
import { runsList } from "../page/view.js";
// @ts-expect-error plain JS page module
import { isResumable, stopReason } from "../page/resume.js";
// @ts-expect-error fixture module
import { airlockRun } from "./fixtures/airlock.mjs";

const q = (el: ParentNode, id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement;
const noImages = { get: () => null, failed: () => false };

function runView(d: any) {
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
  });
  document.body.replaceChildren(v.el);
  v.update(d);
  return v.el as HTMLElement;
}

describe("Resume for a reviewing run with a failed role", () => {
  it("isResumable matches the backend: stopped, reviewing with a failed role, or a storage pause", () => {
    expect(isResumable({ status: "reviewing", failed_roles: [] })).toBe(false);
    expect(isResumable({ status: "reviewing" })).toBe(false);
    expect(isResumable({ status: "reviewing", failed_roles: ["anatomy"] })).toBe(true);
    expect(isResumable({ status: "needs-owner", owner_pause: { kind: "storage" } })).toBe(true);
    expect(isResumable({ status: "closed", failed_roles: ["anatomy"] })).toBe(false);
    expect(stopReason({ status: "reviewing", failed_roles: ["anatomy", "framing"] })).toMatch(/failed the anatomy and framing reviewers/);
  });

  it("shows Resume run… in the header, enabled, and the dialog names the failed role", () => {
    const d = airlockRun("resume-failed-role");
    expect(d.run.status).toBe("reviewing");
    const el = runView(d);
    const btn = q(el, "sb-resume-open") as HTMLButtonElement;
    expect(btn.hidden).toBe(false);
    expect(btn.disabled).toBe(false);
    btn.click();
    const reason = q(document.body, "sb-resume-reason");
    expect(reason).not.toBeNull();
    expect(reason.textContent).toContain("The watchdog failed the anatomy reviewer");
    expect(reason.className).not.toContain("amb");
  });

  it("hides it for a plain reviewing run, and the runs list offers Resume… only with a failed role", () => {
    const plain = airlockRun("running");
    expect(q(runView(plain), "sb-resume-open").hidden).toBe(true);
    const list = runsList([airlockRun("resume-failed-role").run, plain.run], Date.now(), () => {}, null, () => {});
    document.body.replaceChildren(list);
    expect(document.querySelectorAll('[data-testid="sb-run-resume"]')).toHaveLength(1);
  });
});
