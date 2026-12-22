// One plugin instance in a thread of its own (test/race.ts), as core runs
// them: its module state is its own, and every host call stops it until the
// test's scheduler answers. Bundled by race.ts, never imported by a test.

import { setHostFunctionsForTesting } from "peckboard-plugin-sdk";
import { dispatch } from "../src/lib";
import { LOCK_MS } from "../src/lock";

// Node's worker API, typed here: the plugin's tsconfig has no Node types.
declare const require: (name: string) => any;
const { parentPort, workerData } = require("node:worker_threads");
const { names, control, bytes, lockMs } = workerData as { names: string[]; control: SharedArrayBuffer; bytes: SharedArrayBuffer; lockMs: Record<string, number> };
Object.assign(LOCK_MS, lockMs);

const flag = new Int32Array(control);
const TextDecoderOf = (globalThis as any).TextDecoder;
const table: Record<string, (input: string) => string> = {};
for (const name of names) {
  table[name] = (input: string) => {
    Atomics.store(flag, 0, 0);
    parentPort.postMessage({ op: name, input });
    (Atomics as any).wait(flag, 0, 0);
    const reply = new TextDecoderOf().decode(new Uint8Array(bytes, 0, flag[1]).slice());
    if (flag[2]) throw new Error(reply);
    return reply;
  };
}
setHostFunctionsForTesting(table);

parentPort.on("message", ({ hook, payload }: { hook: string; payload: unknown }) => {
  let out: unknown;
  try {
    out = JSON.parse(dispatch(hook, payload));
  } catch (e) {
    out = { threw: e instanceof Error ? (e.stack ?? e.message) : String(e) };
  }
  parentPort.postMessage({ done: out });
});
