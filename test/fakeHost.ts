// A stand-in for the component host boundary, so the tests can drive real
// plugin code paths through the SDK's `hostCall` (installed with
// `setHostFunctionsForTesting`). Importing this module installs the fake; each
// test then declares only the host functions it cares about, by their old
// `peckboard_*` names. A handler may return `{error}` or throw (a denial is
// `throw new Error("denied: …")`): the SDK turns both into a `HostError`.

import { setHostFunctionsForTesting } from "peckboard-plugin-sdk";

/// Every host function the plugin may call (the functions of the capabilities
/// manifest.json requests that src/ uses). A name outside this list is not
/// installed, exactly as the component would not import it.
export const HOST_FUNCTIONS = [
  "store_put",
  "store_get",
  "store_list",
  "store_delete",
  "store_put_if_absent",
  "list_folders",
  "list_models",
  "orchestrate_create_session",
  "orchestrate_send",
  "orchestrate_terminate",
  "read_file_base64",
  "read_file",
  "write_file",
  "list_project_files",
  // The Sessions view (sessionsView.ts): slim event tails and the session list.
  "session_events",
  "list_sessions_brief",
];

/// Every host call the code under test made, in order.
export const hostCalls: { name: string; input: any }[] = [];

let handlers: Record<string, (input: any) => unknown> = {};

function installFake(): void {
  const table: Record<string, (input: string) => string> = {};
  for (const short of HOST_FUNCTIONS) {
    const name = `peckboard_${short}`;
    table[short] = (raw: string) => {
      const input = JSON.parse(raw || "{}");
      hostCalls.push({ name, input });
      // A store that declares no documents has every key free.
      if (short === "store_put_if_absent" && !handlers[name]) return JSON.stringify({ acquired: true });
      return JSON.stringify(handlers[name] ? handlers[name](input) : {});
    };
  }
  setHostFunctionsForTesting(table);
}

installFake();

/// Replace the declared host functions and clear the call log.
export function setHandlers(next: Record<string, (input: any) => unknown>): void {
  installFake();
  handlers = next;
  hostCalls.length = 0;
}

/// Host functions for the plugin document store, backed by a plain object.
/// Keys are `<collection>/<key>`.
export function docStore(seed: Record<string, unknown> = {}): {
  docs: Record<string, unknown>;
  handlers: Record<string, (input: any) => unknown>;
} {
  const docs: Record<string, unknown> = { ...seed };
  return {
    docs,
    handlers: {
      peckboard_store_get: ({ collection, key }: any) => ({
        value: docs[`${collection}/${key}`] ?? null,
      }),
      peckboard_store_put: ({ collection, key, data }: any) => {
        docs[`${collection}/${key}`] = JSON.parse(JSON.stringify(data));
        return {};
      },
      // Core steals a row not written for `ttl_secs`; the lock writes its time.
      peckboard_store_put_if_absent: ({ collection, key, data, ttl_secs }: any) => {
        const cur = docs[`${collection}/${key}`] as any;
        if (cur !== undefined && !(ttl_secs > 0 && Date.now() - cur.at >= ttl_secs * 1000)) return { acquired: false };
        docs[`${collection}/${key}`] = JSON.parse(JSON.stringify(data));
        return { acquired: true };
      },
      peckboard_store_list: ({ collection }: any) => ({
        items: Object.entries(docs)
          .filter(([k]) => k.startsWith(`${collection}/`))
          .map(([k, value]) => ({ key: k.slice(collection.length + 1), value })),
      }),
      peckboard_store_delete: ({ collection, key }: any) => {
        delete docs[`${collection}/${key}`];
        return {};
      },
    },
  };
}

/// A 1×1 PNG, as base64 — the stand-in for a drawn pane. Its IHDR says 1×1,
/// so `imageSize` reads a real size out of it.
export const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

/// The folders, models, files and session host functions a run needs, plus the
/// created sessions and the messages sent to them. `files` holds base64
/// (images), `texts` UTF-8 text (`peckboard_read_file`).
export function runHost(
  seed: Record<string, unknown> = {},
  files: Record<string, string> = {},
  texts: Record<string, string> = {},
): {
  docs: Record<string, unknown>;
  files: Record<string, string>;
  texts: Record<string, string>;
  sessions: { id: string; input: any }[];
  sent: { session_id: string; text: string }[];
  terminated: string[];
  handlers: Record<string, (input: any) => unknown>;
} {
  const store = docStore(seed);
  const sessions: { id: string; input: any }[] = [];
  const sent: { session_id: string; text: string }[] = [];
  const terminated: string[] = [];
  return {
    docs: store.docs,
    files,
    texts,
    sessions,
    sent,
    terminated,
    handlers: {
      ...store.handlers,
      peckboard_read_file: ({ path }: any) => {
        const content = texts[path];
        if (content === undefined) return { error: `path '${path}' is outside the folder or missing` };
        return { content, truncated: false, size: Buffer.byteLength(content, "utf8") };
      },
      peckboard_write_file: ({ path, content }: any) => {
        // Core refuses more than this in one host call, counted as JSON.
        const size = Buffer.byteLength(JSON.stringify({ path, content }), "utf8");
        if (size > 4 * 1024 * 1024) throw new Error(`denied: input of ${size} bytes exceeds the 4194304-byte host-call limit`);
        texts[path] = content;
        return { ok: true };
      },
      peckboard_read_file_base64: ({ path }: any) => {
        const base64 = files[path];
        if (base64 === undefined) return { error: `path '${path}' is outside the folder or missing` };
        return { base64, truncated: false, size: Math.floor((base64.length * 3) / 4) };
      },
      // Core lists the scoped folder; the fake lists the files it was given.
      peckboard_list_project_files: () => ({
        files: Object.entries(files).map(([path, b64]) => ({ path, size: Math.floor((b64.length * 3) / 4) })),
        truncated: false,
      }),
      peckboard_list_folders: () => ({ folders: [{ id: "f1", name: "book", path: "/w/book" }] }),
      peckboard_list_models: () => ({
        models: [
          { id: "claude:claude-opus-5", display_name: "Opus 5", provider: "claude", account_id: null, thinking: true, tier: 4 },
          { id: "claude:claude-sonnet-5-5", display_name: "Sonnet 5.5", provider: "claude", account_id: null, thinking: true, tier: 3 },
          { id: "claude:claude-fable-5-2", display_name: "Fable 5.2", provider: "claude", account_id: null, thinking: true, tier: 4 },
        ],
      }),
      peckboard_orchestrate_create_session: (input: any) => {
        const id = `s${sessions.length + 1}`;
        sessions.push({ id, input });
        return { session: { id } };
      },
      peckboard_orchestrate_send: (input: any) => {
        sent.push(input);
        return {};
      },
      peckboard_orchestrate_terminate: (input: any) => {
        terminated.push(input.session_id);
        return {};
      },
    },
  };
}
