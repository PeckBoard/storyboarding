// The served Storyboards page: a static HTML shell that mounts the bundle of
// page/main.js (scripts/bundle-page.mjs; the bundle arrives as a JSON-escaped
// string constant, so page source may use backticks freely).

import { PAGE_JS, PAGE_JS_SHA256 } from "./generated/pageBundle";

export const PAGE: string =
  "<!doctype html>\n" +
  '<html lang="en"><head><meta charset="utf-8"/>' +
  '<meta name="viewport" content="width=device-width, initial-scale=1"/>' +
  "<title>Storyboards</title></head>" +
  '<body><div id="app"></div>' +
  "<script>" +
  PAGE_JS +
  "</script></body></html>\n";

/// The page's Content-Security-Policy (PLAN.md, Page → Security). The page
/// shows text agents wrote, so the plugin sends its own policy: only the one
/// inlined bundle runs (by its sha256), styles may be inline (the bundle
/// injects its stylesheet), images only as `data:` URLs (pane images arrive
/// through the bridge as base64), and the page may not fetch, post forms, load
/// fonts, frames or a <base>. All data goes through the parent's postMessage
/// bridge, which a CSP does not govern. Core appends its own plugin-page policy
/// (`connect-src 'self'; img-src 'self' data: blob:; …`) as a second header;
/// the browser enforces both, so this one stays the stricter of the two.
export const PAGE_CSP: string = [
  "default-src 'none'",
  `script-src 'sha256-${PAGE_JS_SHA256}'`,
  "style-src 'unsafe-inline'",
  "img-src data:",
  "connect-src 'none'",
  "font-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");
