// The long lists of the run answer, a page at a time (docs/WRITER.md, Memory).
// `GET run` carries the newest findings of the shown review, the first ledger
// entries and the first room channels, each with its total. This keeps the
// pages loaded since and puts them back into every later answer:
//
//   findings  the rest is fetched by itself, page after page, because the pane
//             boxes, the map and the reviewer views draw all of them
//   ledger    ) the owner's "Load more"; pages already loaded are fetched
//   channels  ) again when the answer changes
//   thread    one long debate's posts, on request

export function createParts({ load, changed }) {
  let run = null;
  let review = null;
  let got = []; // findings of the shown review by position (holes = not loaded)
  let total = 0;
  let filling = false;
  let failed = 0;
  const extra = { ledger: [], channels: [] }; // loaded pages after the first
  const first = { ledger: 0, channels: 0 }; // rows the answer itself carries
  const totals = { ledger: 0, channels: 0 };
  const busy = { ledger: false, channels: false };
  const threads = new Map(); // id → { at, posts }
  let last = null;

  const rowsOf = (kind, d) => (kind === "ledger" ? d.ledger : d.room && d.room.channels) || [];

  async function fill() {
    if (filling) return;
    filling = true;
    const mine = review;
    try {
      // Newest first is on screen already; the holes are at the front.
      for (;;) {
        let hole = -1;
        for (let i = 0; i < total; i++) if (!got[i]) { hole = i; break; }
        if (hole < 0 || review !== mine) break;
        const res = await load({ part: "findings", review: mine, from: hole });
        if (review !== mine) break;
        const page = (res && res.findings) || [];
        if (!page.length) break;
        page.forEach((f, i) => (got[hole + i] = f));
        failed = 0;
        changed();
      }
    } catch (_e) {
      failed++;
    }
    filling = false;
    // The review was switched meanwhile: its own rest is still to fetch.
    if (review !== mine && failed < 3) fill();
  }

  async function page(kind, from) {
    const res = await load({ part: kind, from });
    totals[kind] = Number(res && res[kind + "_total"]) || totals[kind];
    return (res && res[kind]) || [];
  }

  async function again(kind) {
    if (busy[kind] || !extra[kind].length) return;
    busy[kind] = true;
    try {
      const pages = [];
      let from = first[kind];
      for (let i = 0; i < extra[kind].length; i++) {
        const rows = await page(kind, from);
        if (!rows.length) break;
        pages.push(rows);
        from += rows.length;
      }
      extra[kind] = pages;
      changed();
    } catch (_e) {
      // the loaded pages stay as they are until the next answer
    }
    busy[kind] = false;
  }

  function merge(d) {
    const ledger = rowsOf("ledger", d).slice(0, first.ledger);
    const channels = rowsOf("channels", d).slice(0, first.channels);
    return {
      ...d,
      findings: total ? got.filter(Boolean) : d.findings || [],
      ledger: ledger.concat(...extra.ledger),
      ...(d.room ? { room: { ...d.room, channels: channels.concat(...extra.channels) } } : {}),
      ...(d.threads
        ? { threads: d.threads.map((t) => (t.posts_cut && threads.has(t.id) && threads.get(t.id).at === t.updated_at ? { ...t, posts: threads.get(t.id).posts, posts_cut: 0 } : t)) }
        : {}),
    };
  }

  return {
    /// A new run answer: complete it with what is loaded, fetch the rest.
    update(d) {
      const newest = d.findings || [];
      total = Number(d.findings_total) || newest.length;
      if (run !== d.run.id || review !== d.review || got.length > total) {
        got = [];
        failed = 0;
      }
      run = d.run.id;
      review = d.review;
      got.length = total;
      newest.forEach((f, i) => (got[total - newest.length + i] = f));
      for (const kind of ["ledger", "channels"]) {
        const rows = rowsOf(kind, d);
        first[kind] = rows.length;
        totals[kind] = Number(kind === "ledger" ? d.ledger_total : d.room && d.room.channels_total) || rows.length;
      }
      const key = JSON.stringify([d.ledger, d.room, d.run.updated_at]);
      if (last !== null && last !== key) {
        again("ledger");
        again("channels");
      }
      last = key;
      if (total > newest.length && failed < 3) fill();
      return merge(d);
    },
    merge,
    /// Rows of a list that are not loaded.
    left(kind) {
      return Math.max(0, totals[kind] - first[kind] - extra[kind].reduce((n, p) => n + p.length, 0));
    },
    async more(kind) {
      if (busy[kind]) return;
      busy[kind] = true;
      try {
        const rows = await page(kind, first[kind] + extra[kind].reduce((n, p) => n + p.length, 0));
        if (rows.length) extra[kind].push(rows);
      } catch (_e) {
        // the button stays: try again
      }
      busy[kind] = false;
      changed();
    },
    async thread(id) {
      try {
        const res = await load({ part: "thread", thread: id });
        if (res && res.thread) threads.set(id, { at: res.thread.updated_at, posts: res.thread.posts });
        changed();
      } catch (_e) {
        // the button stays: try again
      }
    },
  };
}
