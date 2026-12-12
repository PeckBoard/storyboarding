// Pane and page images: fetched chunk by chunk through `GET image` (the
// bridge carries text only) and joined into `data:` URLs (util.js `dataUrl`),
// at most two images at a time, each once per page load. `get(sha)` returns
// the loaded entry or null and queues the load; `onReady` fires after each
// image arrives so the views can redraw.

import { dataUrl } from "./util.js";

export function createImages(fetchChunk, onReady) {
  const cache = new Map();
  const queue = [];
  let active = 0;

  async function load(sha) {
    const e = cache.get(sha);
    try {
      const first = await fetchChunk(sha, 0);
      const parts = [first.data];
      for (let n = 1; n < first.chunks; n++) parts.push((await fetchChunk(sha, n)).data);
      e.url = dataUrl(first.mime, parts);
      e.w = first.width || 0;
      e.h = first.height || 0;
      if (!e.w || !e.h) await measure(e);
      e.state = "ok";
    } catch (_err) {
      e.state = "error";
    }
    onReady(sha);
  }

  /// A header the plugin could not read stores 0 × 0: take the natural size.
  function measure(e) {
    return new Promise((resolve) => {
      if (typeof Image === "undefined") return resolve();
      const img = new Image();
      img.onload = () => {
        e.w = img.naturalWidth || 0;
        e.h = img.naturalHeight || 0;
        resolve();
      };
      img.onerror = () => resolve();
      img.src = e.url;
    });
  }

  function pump() {
    while (active < 2 && queue.length) {
      const sha = queue.shift();
      active++;
      load(sha).finally(() => {
        active--;
        pump();
      });
    }
  }

  return {
    /// The loaded image { url, w, h } or null (queued, loading or failed).
    get(sha) {
      if (!sha) return null;
      let e = cache.get(sha);
      if (!e) {
        e = { state: "queued", url: null, w: 0, h: 0 };
        cache.set(sha, e);
        queue.push(sha);
        pump();
      }
      return e.state === "ok" ? e : null;
    },
    failed(sha) {
      const e = sha && cache.get(sha);
      return !!e && e.state === "error";
    },
  };
}
