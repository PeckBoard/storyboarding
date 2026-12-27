// Forms: the searchable dropdown every Peckboard- or folder-sourced field
// uses (never free text), the New run form and the Record change form.
// PLAN.md, Page → Other screens. User and agent text only via textContent.

import { h, icon, setChildren } from "./dom.js";
import { artistModels, artistNote, isSourceFile, safeModels, sourceUrlProblem } from "./util.js";

let comboSeq = 0;

/// A searchable dropdown. options: [{ value, label, hint }]. `multiple`
/// keeps several values. `value` is a string (single) or string[] (multiple).
/// Returns { el, get(), set(v), setOptions(list), disable(bool) }.
export function combo({ options = [], value = null, multiple = false, placeholder = "Choose…", onChange, testid, label, emptyText = "Nothing to choose" }) {
  const id = "sbc" + ++comboSeq;
  let opts = options.slice();
  let val = multiple ? (Array.isArray(value) ? value.slice() : []) : value;
  let open = false;
  let active = 0;
  const btnText = h("span", { class: "cb-text" });
  const btn = h(
    "button",
    { class: "cb-btn", type: "button", "aria-haspopup": "listbox", "aria-expanded": "false", "aria-label": label || placeholder, testid },
    btnText,
    icon("chevDown"),
  );
  const search = h("input", { class: "cb-search", type: "search", placeholder: "Search…", "aria-label": "Search " + (label || "options"), "aria-controls": id });
  const list = h("div", { class: "cb-list", role: "listbox", id, "aria-multiselectable": multiple ? "true" : null });
  const pop = h("div", { class: "cb-pop" }, h("div", { class: "cb-sr" }, icon("search"), search), list);
  pop.hidden = true;
  const el = h("div", { class: "cb" }, btn, pop);

  const labelOf = (v) => {
    const o = opts.find((x) => x.value === v);
    return o ? o.label : v;
  };
  function paintBtn() {
    if (multiple) {
      btnText.textContent = val.length ? (val.length <= 2 ? val.map(labelOf).join(", ") : `${val.length} chosen`) : placeholder;
      btnText.classList.toggle("ph", !val.length);
    } else {
      btnText.textContent = val ? labelOf(val) : placeholder;
      btnText.classList.toggle("ph", !val);
    }
  }
  function filtered() {
    const q = search.value.trim().toLowerCase();
    return q ? opts.filter((o) => (o.label + " " + (o.hint || "") + " " + o.value).toLowerCase().includes(q)) : opts;
  }
  function paintList() {
    const shown = filtered();
    active = Math.max(0, Math.min(active, shown.length - 1));
    setChildren(
      list,
      shown.length
        ? shown.map((o, k) => {
            const on = multiple ? val.includes(o.value) : val === o.value;
            const row = h(
              "div",
              { class: "cb-opt" + (on ? " on" : "") + (k === active ? " hot" : ""), role: "option", "aria-selected": on ? "true" : "false", "data-value": o.value },
              multiple ? h("span", { class: "cb-box" }, on ? icon("check") : null) : null,
              h("span", { class: "cb-l" }, h("b", { text: o.label }), o.hint ? h("small", { text: o.hint }) : null),
            );
            return row;
          })
        : h("div", { class: "cb-empty", text: opts.length ? "No match" : emptyText }),
    );
  }
  // Picking is delegated to the list and remembered from the press: a row the
  // list repainted between press and release (a poll, an options refresh)
  // would otherwise swallow the click, and the first pick would not take.
  // The press never moves focus out of the search box (no blur, no close).
  let pressed = null;
  const rowValue = (t) => {
    const row = t && t.closest ? t.closest(".cb-opt") : null;
    if (!row || !list.contains(row)) return null;
    const o = opts.find((x) => x.value === row.dataset.value);
    return o ? o.value : null;
  };
  list.addEventListener("pointerdown", (e) => {
    pressed = rowValue(e.target);
  });
  list.addEventListener("mousedown", (e) => {
    e.preventDefault();
    pressed = rowValue(e.target) ?? pressed;
  });
  list.addEventListener("click", (e) => {
    // A repainted row leaves the click on the list itself (the common ancestor).
    const v = rowValue(e.target) ?? (e.target === list ? pressed : null);
    pressed = null;
    if (v !== null && v !== undefined) pick(v);
  });
  function pick(v) {
    if (multiple) {
      val = val.includes(v) ? val.filter((x) => x !== v) : [...val, v];
      paintList();
    } else {
      val = v;
      close();
    }
    paintBtn();
    if (onChange) onChange(api.get());
  }
  function onDoc(e) {
    if (!el.contains(e.target)) close();
  }
  function show() {
    if (btn.disabled) return;
    open = true;
    pop.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    search.value = "";
    active = 0;
    paintList();
    search.focus();
    document.addEventListener("mousedown", onDoc);
  }
  function close() {
    open = false;
    pop.hidden = true;
    btn.setAttribute("aria-expanded", "false");
    document.removeEventListener("mousedown", onDoc);
  }
  btn.addEventListener("click", () => (open ? close() : show()));
  search.addEventListener("input", () => {
    active = 0;
    paintList();
  });
  search.addEventListener("keydown", (e) => {
    const shown = filtered();
    if (e.key === "ArrowDown") {
      active = Math.min(shown.length - 1, active + 1);
      paintList();
      e.preventDefault();
    } else if (e.key === "ArrowUp") {
      active = Math.max(0, active - 1);
      paintList();
      e.preventDefault();
    } else if (e.key === "Enter") {
      if (shown[active]) pick(shown[active].value);
      e.preventDefault();
    } else if (e.key === "Escape") {
      close();
      btn.focus();
    }
  });
  const api = {
    el,
    get: () => (multiple ? val.slice() : val),
    set(v) {
      val = multiple ? (Array.isArray(v) ? v.slice() : []) : v;
      paintBtn();
      if (open) paintList();
    },
    setOptions(list2) {
      opts = list2.slice();
      if (multiple) val = val.filter((v) => opts.some((o) => o.value === v));
      else if (val && !opts.some((o) => o.value === val)) val = null;
      paintBtn();
      if (open) paintList();
    },
    disable(d) {
      btn.disabled = !!d;
      if (d) close();
    },
  };
  paintBtn();
  return api;
}

/// A labelled field. A native input is wrapped in <label>; a dropdown is not,
/// because a click anywhere inside a <label> re-clicks its first button and
/// would reopen the list the user just picked from (the dropdown's button
/// carries its own aria-label).
function field(label, control, hint) {
  const native = /^(INPUT|TEXTAREA|SELECT)$/.test(control.tagName);
  return h(native ? "label" : "div", { class: "fld" }, h("span", { class: "fl", text: label }), control, hint ? h("small", { class: "fh", text: hint }) : null);
}

function fmtSize(n) {
  if (!n) return "";
  if (n < 1024) return n + " B";
  if (n < 1048576) return Math.round(n / 1024) + " KB";
  return (n / 1048576).toFixed(1) + " MB";
}

// ── New run ──────────────────────────────────────────────────────────────────

/// The New run form. `state` is `GET state`; `loadFiles(folderId)` answers
/// `GET files`; `onSubmit(body)` posts `POST start` and resolves the run.
/// Mode Review takes a manuscript and a storyboard; mode Write (docs/WRITER.md)
/// takes a source document (a folder file or a URL) and an artist model.
export function newRunForm({ state, loadFiles, onSubmit, onCancel }) {
  const folders = (state && state.folders) || [];
  const models = safeModels(state && state.models);
  const roles = ((state && state.roles) || []).filter((r) => r.reviewer);
  const defaults = (state && state.defaults) || {};
  const modelOpts = models.map((m) => ({ value: m.id, label: m.name || m.id, hint: m.id }));
  const artistOpts = artistModels(models).map((m) => ({ value: m.id, label: m.name || m.id, hint: m.id }));
  const err = h("div", { class: "err inline", role: "alert", testid: "sb-new-error" });
  err.hidden = true;

  let mode = "review";
  let srcKind = "file";
  const modeBtns = ["review", "write"].map((m) =>
    h("button", { type: "button", role: "radio", "data-mode": m, testid: "sb-new-mode-" + m, onclick: () => setMode(m) }, m === "review" ? "Review" : "Write"),
  );
  const modeSeg = h("div", { class: "seg mode", role: "radiogroup", "aria-label": "Mode", testid: "sb-new-mode" }, modeBtns);
  const modeHint = h("small", { class: "fh" });

  const filesNote = h("p", { class: "hint", testid: "sb-files-note" });
  const title = h("input", { class: "inp", type: "text", maxlength: "200", placeholder: "Chapter 4 — Airlock", testid: "sb-new-title" });
  const manuscript = combo({ placeholder: "Choose the manuscript", label: "Manuscript", testid: "sb-new-manuscript", emptyText: "No text files listed" });
  const source = combo({ placeholder: "Choose a folder of panes or a PDF", label: "Storyboard source", testid: "sb-new-source", emptyText: "No image folders or PDFs listed" });
  const docFile = combo({ placeholder: "Choose the chapter file", label: "Source file", testid: "sb-new-doc", emptyText: "No pdf, docx, odt, md, txt, html or epub files listed" });
  const docUrl = h("input", { class: "inp", type: "url", maxlength: "2000", placeholder: "https://example.com/chapter-4", testid: "sb-new-url", "aria-label": "Source URL", autocomplete: "off", spellcheck: "false" });
  const artist = combo({ options: artistOpts, value: artistOpts.length === 1 ? artistOpts[0].value : null, placeholder: "Choose the artist model", label: "Artist model", testid: "sb-new-artist", emptyText: "No codex: or grok: models available", onChange: (v) => noteArtist(v) });
  const refs = combo({ multiple: true, placeholder: "None", label: "References", testid: "sb-new-refs", emptyText: "No files listed" });
  // A reference library from an earlier chapter (sbr_export): its cast, looks
  // and environment seed the new run.
  const inherit = combo({ placeholder: "None", label: "Inherit library", testid: "sb-new-inherit", emptyText: "No libraries in this folder" });
  const model = combo({ options: modelOpts, value: defaults.model || (modelOpts[0] && modelOpts[0].value) || null, label: "Orchestrator model", testid: "sb-new-model" });
  const folder = combo({
    options: folders.map((f) => ({ value: f.id, label: f.name, hint: f.path })),
    value: (state && state.scope_folder) || (folders.length === 1 ? folders[0].id : null),
    placeholder: "Choose a folder",
    label: "Folder",
    testid: "sb-new-folder",
    onChange: (v) => fillFiles(v),
  });

  // Source: a folder file or a URL (a radio pair), then the control for it.
  const kindName = "sb-src-kind-" + ++comboSeq;
  const kindRadios = ["file", "url"].map((k) => {
    const r = h("input", { type: "radio", name: kindName, value: k, checked: k === "file", testid: "sb-new-src-" + k });
    r.addEventListener("change", () => {
      if (r.checked) setKind(k);
    });
    return h("label", { class: "chk" }, r, h("span", { text: k === "file" ? "File in the folder" : "Web page (URL)" }));
  });
  const docFileWrap = h("div", { class: "srcin" }, docFile.el);
  const docUrlWrap = h("div", { class: "srcin" }, docUrl);
  const sourceFld = h(
    "div",
    { class: "fld wide", testid: "sb-new-src" },
    h("span", { class: "fl", text: "Source" }),
    h("div", { class: "radios", role: "radiogroup", "aria-label": "Source kind" }, kindRadios),
    docFileWrap,
    docUrlWrap,
    h("small", { class: "fh", text: "The chapter to storyboard: pdf, docx, odt, md, txt, html or epub, or a public http(s) page." }),
  );
  const manuscriptFld = field("Manuscript", manuscript.el);
  const sourceSbFld = field("Storyboard source", source.el, "A folder of pane images, a folder of page images, or a PDF.");
  const artistFld = field("Artist model", artist.el, "Draws every pane with its own image tool; codex: and grok: models only.");
  // What the picked model's provider lets it draw.
  const artistNoteEl = h("div", { class: "mnote", role: "status", testid: "sb-artist-note" });
  artistFld.append(artistNoteEl);
  function noteArtist(v) {
    const n = artistNote(v);
    artistNoteEl.hidden = !n;
    setChildren(artistNoteEl, n ? [h("span", { class: "k " + n.tone, text: n.label }), h("span", { text: n.text })] : []);
  }
  noteArtist(artist.get());

  function setKind(k) {
    srcKind = k;
    docFileWrap.hidden = k !== "file";
    docUrlWrap.hidden = k !== "url";
  }
  function setMode(m) {
    mode = m;
    for (const b of modeBtns) {
      const on = b.dataset.mode === m;
      b.classList.toggle("on", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    }
    const write = m === "write";
    manuscriptFld.hidden = write;
    sourceSbFld.hidden = write;
    sourceFld.hidden = !write;
    artistFld.hidden = !write;
    modeHint.textContent = write
      ? "Write: an artist session draws the storyboard from the chapter, then the reviewers check it."
      : "Review: the reviewers check an existing storyboard against its manuscript.";
    err.hidden = true;
  }

  const enabled = new Set(roles.map((r) => r.id));
  const roleModels = {};
  const roleRows = roles.map((r) => {
    const cb = h("input", { type: "checkbox", checked: true, "aria-label": "Enable " + r.name, "data-role": r.id });
    cb.addEventListener("change", () => {
      if (cb.checked) enabled.add(r.id);
      else enabled.delete(r.id);
      roleModels[r.id].disable(!cb.checked);
    });
    roleModels[r.id] = combo({ options: modelOpts, value: defaults.model || null, label: r.name + " model", testid: "sb-new-role-model" });
    return h(
      "div",
      { class: "rrow" },
      h("label", { class: "rname" }, cb, h("i", { class: "rdot", style: { background: r.colour } }), h("span", { text: r.name }), r.text_only ? null : h("small", { class: "vis", text: "vision" })),
      roleModels[r.id].el,
    );
  });

  const win = h("input", { class: "inp num", type: "number", min: "5", max: "3600", value: String(defaults.batchWindowSec || 60), "aria-label": "Batch window in seconds" });
  const cap = h("input", { class: "inp num", type: "number", min: "1", max: "20", value: String(defaults.roundCap || 3), "aria-label": "Round cap" });
  const submit = h("button", { class: "btn pri", type: "submit", testid: "sb-new-submit" }, icon("plus"), "Start run");

  let filesSeq = 0;
  async function fillFiles(fid) {
    const my = ++filesSeq;
    for (const c of [manuscript, source, refs, docFile, inherit]) {
      c.setOptions([]);
      c.disable(true);
    }
    filesNote.textContent = fid ? "Listing the folder's files…" : "Choose a folder first.";
    if (!fid) return;
    try {
      const f = await loadFiles(fid);
      if (my !== filesSeq) return;
      inherit.setOptions((f.library_options || []).map((l) => ({ value: l.name, label: l.name, hint: l.kept ? "exported here" : l.path })));
      inherit.disable(false);
      if (!f.available) {
        filesNote.textContent = f.hint || "No file list for this folder.";
        return;
      }
      const files = f.files || [];
      manuscript.setOptions(files.filter((x) => x.kind === "text" || x.kind === "pdf").map((x) => ({ value: x.path, label: x.path, hint: fmtSize(x.size) })));
      source.setOptions([
        ...(f.dirs || []).map((d) => ({ value: d.path, label: d.path + "/", hint: `${d.images} image${d.images === 1 ? "" : "s"}` })),
        ...files.filter((x) => x.kind === "pdf").map((x) => ({ value: x.path, label: x.path, hint: "PDF · " + fmtSize(x.size) })),
      ]);
      docFile.setOptions(files.filter((x) => isSourceFile(x.path)).map((x) => ({ value: x.path, label: x.path, hint: fmtSize(x.size) })));
      refs.setOptions(files.map((x) => ({ value: x.path, label: x.path, hint: x.kind })));
      for (const c of [manuscript, source, refs, docFile]) c.disable(false);
      filesNote.textContent = f.live
        ? `${files.length} files listed${f.truncated ? " (list cut short)" : ""}.`
        : `${files.length} files, as listed ${f.indexed_at ? new Date(f.indexed_at).toLocaleString() : "earlier"}. ${f.hint || ""}`;
    } catch (e) {
      if (my === filesSeq) filesNote.textContent = String((e && e.message) || e);
    }
  }

  const form = h(
    "form",
    { class: "card form", testid: "sb-new-form", novalidate: true },
    h("div", { class: "ch" }, h("h2", { text: "New run" }), h("span", { class: "n", text: "Every reviewer gets a fresh session per review" })),
    h(
      "div",
      { class: "pad fgrid" },
      err,
      h("div", { class: "fld wide" }, h("span", { class: "fl", text: "Mode" }), modeSeg, modeHint),
      field("Folder", folder.el),
      field("Title", title),
      manuscriptFld,
      sourceSbFld,
      sourceFld,
      artistFld,
      field("References", refs.el, "Character sheets, set sheets, beat sheets."),
      field("Inherit library", inherit.el, "Cast, heights, looks and environment from an earlier chapter's export."),
      filesNote,
      field("Orchestrator model", model.el),
      h(
        "div",
        { class: "fld wide" },
        h("span", { class: "fl", text: "Reviewers and their models" }),
        h("small", { class: "fh", text: "Roles marked vision look at the drawings and need a vision-capable model (the plugin cannot check this)." }),
        h("div", { class: "rlist" }, roleRows),
      ),
      h("div", { class: "frow" }, field("Batch window (s)", win), field("Round cap", cap)),
      h("div", { class: "factions" }, h("button", { class: "btn ghost", type: "button", onclick: onCancel }, "Cancel"), submit),
    ),
  );
  setKind("file");
  setMode("review");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    err.hidden = true;
    const write = mode === "write";
    const body = {
      mode,
      folder_id: folder.get(),
      title: title.value.trim(),
      ...(write
        ? { source: srcKind === "file" ? { path: docFile.get() } : { url: docUrl.value.trim() }, artist_model: artist.get() }
        : { manuscript: manuscript.get(), storyboard_source: source.get() }),
      references: refs.get(),
      ...(inherit.get() ? { inherit: inherit.get() } : {}),
      model: model.get(),
      settings: {
        roles: roles.filter((r) => enabled.has(r.id)).map((r) => r.id),
        models: Object.fromEntries(roles.filter((r) => enabled.has(r.id) && roleModels[r.id].get()).map((r) => [r.id, roleModels[r.id].get()])),
        batchWindowSec: Number(win.value),
        roundCap: Number(cap.value),
      },
    };
    const missing = [
      !body.folder_id && "a folder",
      !body.title && "a title",
      !write && !body.manuscript && "the manuscript",
      !write && !body.storyboard_source && "the storyboard source",
      write && srcKind === "file" && !body.source.path && "the source file",
      write && !body.artist_model && "an artist model",
      !body.model && "a model",
    ].filter(Boolean);
    const urlProblem = write && srcKind === "url" ? sourceUrlProblem(body.source.url) : "";
    if (missing.length || urlProblem) {
      err.textContent = [missing.length ? "Choose " + missing.join(", ") + "." : "", urlProblem].filter(Boolean).join(" ");
      err.hidden = false;
      return;
    }
    submit.disabled = true;
    try {
      await onSubmit(body);
    } catch (ex) {
      err.textContent = String((ex && ex.message) || ex);
      err.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });
  fillFiles(folder.get());
  return form;
}

// ── Record change ────────────────────────────────────────────────────────────

/// The Record change dialog. `panes`/`env` come from `GET run`; `onSubmit`
/// posts `POST change` and resolves its answer.
export function changeDialog({ panes, env, onSubmit, onClose }) {
  const err = h("div", { class: "err inline", role: "alert" });
  err.hidden = true;
  const summary = h("textarea", { class: "inp", rows: "3", maxlength: "400", placeholder: "What changed, e.g. S4-05 redrawn as a medium shot", testid: "sb-chg-summary", "aria-label": "Summary" });
  const paneSel = combo({ multiple: true, options: (panes || []).map((p) => ({ value: String(p.index), label: p.label, hint: p.page ? "page " + p.page : "" })), placeholder: "No panes", label: "Panes touched", testid: "sb-chg-panes" });
  const items = combo({ multiple: true, options: ((env && env.items) || []).map((o) => ({ value: o.id, label: o.id + " · " + o.name, hint: o.room })), placeholder: "No items", label: "Items touched", testid: "sb-chg-items", emptyText: "No environment model yet" });
  const states = combo({ multiple: true, options: ((env && env.setStates) || []).map((s2) => ({ value: s2.id, label: s2.label || s2.id })), placeholder: "No set states", label: "Set states touched", testid: "sb-chg-states", emptyText: "No set states in the model" });
  const envTouched = h("input", { type: "checkbox", "aria-label": "The environment model changed", testid: "sb-chg-env" });
  const submit = h("button", { class: "btn pri", type: "submit", testid: "sb-chg-submit" }, "Record change");
  const form = h(
    "form",
    { class: "dlg", role: "dialog", "aria-modal": "true", "aria-label": "Record change", testid: "sb-chg-form", novalidate: true },
    h("div", { class: "ch" }, h("h2", { text: "Record change" }), h("button", { class: "open on", type: "button", "aria-label": "Close", onclick: onClose }, icon("x"))),
    h(
      "div",
      { class: "pad fgrid one" },
      err,
      field("Summary", summary),
      field("Panes touched", paneSel.el, "Reviewed again with one pane either side, plus later panes the touched items or set states reach."),
      field("Items touched", items.el),
      field("Set states touched", states.el),
      h("label", { class: "chk" }, envTouched, h("span", { text: "The environment model changed" })),
      h("div", { class: "factions" }, h("button", { class: "btn ghost", type: "button", onclick: onClose }, "Cancel"), submit),
    ),
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    err.hidden = true;
    const body = {
      summary: summary.value.trim(),
      panes: paneSel.get().map(Number),
      items: items.get(),
      set_states: states.get(),
      env_touched: envTouched.checked,
    };
    if (!body.summary) {
      err.textContent = "Say what changed.";
      err.hidden = false;
      return;
    }
    if (!body.panes.length && !body.items.length && !body.set_states.length) {
      err.textContent = "Name at least one pane, item or set state, or nothing would be reviewed again.";
      err.hidden = false;
      return;
    }
    submit.disabled = true;
    try {
      await onSubmit(body);
    } catch (ex) {
      err.textContent = String((ex && ex.message) || ex);
      err.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });
  form.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !e.defaultPrevented) onClose();
  });
  const wrap = h("div", { class: "scrim" }, form);
  wrap.addEventListener("mousedown", (e) => {
    if (e.target === wrap) onClose();
  });
  setTimeout(() => summary.focus(), 0);
  return wrap;
}
