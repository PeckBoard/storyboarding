// Shared response helpers: verdict envelopes and small HTTP wrappers. Pure,
// safe to import under vitest without an Extism runtime. Same shapes as the
// other first-party plugins (see release-testing/src/verdict.ts).

/// A `Verdict::Skip`: this plugin has no opinion, pass through unchanged.
export function skip(): string {
  return JSON.stringify({ verdict: "skip" });
}

/// A `Verdict::Allow` carrying an MCP tool result value.
export function allow(value: unknown): string {
  return JSON.stringify({ verdict: "allow", payload: value });
}

/// A `Verdict::Cancel` with a reason (an MCP tool error / refusal).
export function cancel(reason: string): string {
  return JSON.stringify({ verdict: "cancel", reason });
}

/// Wrap a JSON value as a `Verdict::Allow` HTTP response.
export function jsonResponse(status: number, value: unknown): string {
  return JSON.stringify({
    verdict: "allow",
    payload: {
      status,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(value),
    },
  });
}

/// Wrap an HTML body as a `Verdict::Allow` HTTP response.
///
/// No `Content-Security-Policy` header: core stamps none on `/plugin-api/*`
/// (`src/security.rs`, `security_headers`), so the page runs with no policy
/// and `data:` images load (PLAN.md, References). Adding a CSP here would
/// have to list `img-src data:` explicitly.
export function htmlResponse(status: number, body: string): string {
  return JSON.stringify({
    verdict: "allow",
    payload: {
      status,
      headers: { "content-type": "text/html; charset=utf-8" },
      body,
    },
  });
}

/// Stringify a caught error to a message string.
export function errMsg(e: unknown): string {
  if (e instanceof Error) {
    return e.message;
  }
  return String(e);
}
