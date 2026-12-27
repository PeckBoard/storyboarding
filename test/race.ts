// Several plugin instances at once on ONE fake store, interleaved at every
// host call (docs/WRITER.md, Calls at Once). Each instance is a worker thread
// with its own module state that stops at every host call; the scheduler waits
// until every running call has stopped (or is only watching the clock) and
// lets one of them, picked by a seeded generator, go on. So a read and the
// write that follows it are separated by other calls' writes all the time.

import { withExample } from "./example";
import { expect } from "vitest";
import { API } from "../src/http";
import { HOST_FUNCTIONS } from "./fakeHost";
import { getLedger } from "../src/store";
import { getFindings, ledgerRows } from "../src/records";
import { getSweeps } from "../src/sweep";
import { requireRun } from "../src/store";

// The plugin's tsconfig has no Node types.
declare const setImmediate: (fn: () => void) => void;
declare const performance: { now(): number };
const load = (name: string): Promise<any> => import(/* @vite-ignore */ name);
let Worker: any = null;

/// Short enough for a test to wait a dead call's lock out.
export const RACE_LOCK_MS = { ttl: 3_000, renew: 500, lost: 2_200, call: 40_000, page: 20_000, timer: 5_000 };
const REPLY_BYTES = 8 * 1024 * 1024;

let code: Promise<string> | null = null;
function workerCode(): Promise<string> {
  code ??= load("esbuild").then(({ build }) => build({ entryPoints: [new URL("./raceWorker.ts", import.meta.url).pathname], bundle: true, write: false, platform: "node", format: "cjs", target: "node20" })).then((r: any) => r.outputFiles[0].text);
  return code!;
}

export interface Call {
  hook: string;
  payload: unknown;
}
export const toolCall = (tool: string, args: unknown, sessionId: string): Call => ({ hook: "mcp.tool.invoke", payload: { tool, arguments: withExample(tool, args), context: { sessionId } } });
export const endOf = (session_id: string): Call => ({ hook: "session.agent.ended", payload: { session_id, outcome: "completed" } });
export const timerCall: Call = { hook: "timer.tick", payload: {} };
export const getCall = (path: string, query: string): Call => ({ hook: "http.request.authed", payload: { method: "GET", path: `${API}${path}`, query, user: { id: "u1" } } });
export const postCall = (path: string, body: unknown): Call => ({ hook: "http.request.authed", payload: { method: "POST", path: `${API}${path}`, query: "", body: JSON.stringify(body), user: { id: "u1" } } });

function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

interface Instance {
  worker: any;
  flag: Int32Array;
  bytes: Uint8Array;
  waiting: { op: string; input: any } | null;
  finish: ((v: any) => void) | null;
  /// Stops the instance for good at its n-th store write of this call.
  killAt: number;
  writes: number;
}

const WRITES = new Set(["store_put", "store_delete", "store_put_if_absent"]);

export class Race {
  private all: Instance[] = [];
  private free: Instance[] = [];
  private queue: ((i: Instance) => void)[] = [];
  private soon = false;
  private rnd: () => number;
  /// Host calls answered; how many of them changed instance.
  steps = 0;
  switches = 0;
  private last: Instance | null = null;

  private constructor(
    private handlers: Record<string, (input: any) => unknown>,
    seed: number,
    private noLock: boolean,
  ) {
    this.rnd = random(seed);
  }

  static async start(handlers: Record<string, (input: any) => unknown>, instances: number, seed = 1, noLock = false): Promise<Race> {
    Worker ??= (await load("node:worker_threads")).Worker;
    const race = new Race(handlers, seed, noLock);
    for (let i = 0; i < instances; i++) await race.add();
    return race;
  }

  private async add(): Promise<void> {
    const control = new SharedArrayBuffer(12);
    const bytes = new SharedArrayBuffer(REPLY_BYTES);
    const worker = new Worker(await workerCode(), { eval: true, workerData: { names: HOST_FUNCTIONS, control, bytes, lockMs: RACE_LOCK_MS } });
    const inst: Instance = { worker, flag: new Int32Array(control), bytes: new Uint8Array(bytes), waiting: null, finish: null, killAt: 0, writes: 0 };
    worker.on("message", (m: any) => {
      if ("done" in m) {
        const f = inst.finish!;
        inst.finish = null;
        this.give(inst);
        f(m.done);
      } else {
        inst.waiting = { op: m.op, input: JSON.parse(m.input || "{}") };
      }
      this.plan();
    });
    worker.on("error", (e: any) => inst.finish?.({ threw: String(e) }));
    this.all.push(inst);
    this.give(inst);
  }

  private give(i: Instance): void {
    const next = this.queue.shift();
    if (next) next(i);
    else this.free.push(i);
  }

  private plan(): void {
    const running = this.all.filter((i) => i.finish);
    const stopped = running.filter((i) => i.waiting);
    if (!stopped.length || this.soon) return;
    if (stopped.length === running.length) return this.step(stopped);
    // A call that waits for a lock watches the clock: give the others a moment
    // to reach their next host call, then go on without it.
    this.soon = true;
    const until = performance.now() + 0.3;
    const look = () => {
      const at = this.all.filter((i) => i.finish);
      const ready = at.filter((i) => i.waiting);
      if (ready.length < at.length && performance.now() < until) return void setImmediate(look);
      this.soon = false;
      this.step(ready);
    };
    setImmediate(look);
  }

  private step(stopped: Instance[]): void {
    if (!stopped.length) return;
    const i = stopped[Math.floor(this.rnd() * stopped.length)];
    const { op, input } = i.waiting!;
    this.steps++;
    if (this.last !== i) this.switches++;
    this.last = i;
    let reply: string;
    let failed = 0;
    try {
      reply = JSON.stringify(this.answer(op, input));
    } catch (e) {
      reply = e instanceof Error ? e.message : String(e);
      failed = 1;
    }
    i.waiting = null;
    if (WRITES.has(op) && input.collection !== "lock" && i.killAt && ++i.writes === i.killAt) return this.kill(i);
    const n = new (globalThis as any).TextEncoder().encodeInto(reply, i.bytes).written;
    i.flag[1] = n;
    i.flag[2] = failed;
    Atomics.store(i.flag, 0, 1);
    Atomics.notify(i.flag, 0);
  }

  /// `noLock`: the store says yes to everybody, as if there were no lock.
  private answer(op: string, input: any): unknown {
    if (this.noLock && input.collection === "lock") return op === "store_put_if_absent" ? { acquired: true } : {};
    if (op === "store_put_if_absent" && input.ttl_secs > 0) {
      const cur: any = this.handlers.peckboard_store_get({ collection: input.collection, key: input.key });
      if (cur?.value && Date.now() - cur.value.at < RACE_LOCK_MS.ttl) return { acquired: false };
      this.handlers.peckboard_store_put(input);
      return { acquired: true };
    }
    return this.handlers[`peckboard_${op}`]?.(input) ?? {};
  }

  private kill(i: Instance): void {
    i.worker.terminate();
    this.all = this.all.filter((x) => x !== i);
    const f = i.finish!;
    i.finish = null;
    void this.add().then(() => f({ killed: true }));
    this.plan();
  }

  /// Run one hook call on a free instance. `killAt`: core kills it right
  /// after its n-th write (not counting the lock's own).
  async send(c: Call, killAt = 0): Promise<any> {
    const i = this.free.shift() ?? (await new Promise<Instance>((r) => this.queue.push(r)));
    i.killAt = killAt;
    i.writes = 0;
    const out: any = await new Promise((r) => {
      i.finish = r;
      i.worker.postMessage(c);
    });
    if (out?.threw) throw new Error(out.threw);
    return out?.killed ? out : out?.payload;
  }

  /// A tool call that must be accepted.
  async ok(tool: string, args: unknown, sessionId: string): Promise<any> {
    const r = await this.send(toolCall(tool, args, sessionId));
    expect(r?.error, `${tool}: ${r?.error}`).toBeUndefined();
    return r;
  }

  async stop(): Promise<void> {
    await Promise.all(this.all.map((i) => i.worker.terminate()));
  }
}

/// What a tool answered as saved, to hold against the store.
export interface Told {
  findings: { fid: string; lid: string; role: string; pane: number }[];
  linked: { lid: string; role: string; pane: number }[];
  sweeps: { fid: string; pane: number }[];
  posts: { channel: string; n: number; text: string }[];
}

export const nothingTold = (): Told => ({ findings: [], linked: [], sweeps: [], posts: [] });

/// Every way an answer and the store can disagree; empty when nothing is lost.
export function losses(runId: string, reviewId: string, told: Told, docs: Record<string, any>): string[] {
  const out: string[] = [];
  const rows = ledgerRows(runId);
  const entries = getLedger(runId).entries;
  const findings = new Map(getFindings(runId, reviewId).map((f) => [f.id, f]));
  const sweeps = new Map(getSweeps(runId, reviewId).items.map((i) => [i.finding_id, i]));
  const twice = (what: string, xs: string[]) => {
    for (const x of new Set(xs.filter((y, i) => xs.indexOf(y) !== i))) out.push(`${what} ${x} given twice`);
  };
  twice("display id", rows.map((r) => r.id));
  twice("uid", rows.map((r) => r.uid));
  twice("answered id", [...told.findings.map((f) => f.lid), ...told.linked.map((l) => l.lid)]);
  twice("post number", told.posts.map((p) => `${p.channel}#${p.n}`));
  for (const f of told.findings) {
    const rec = findings.get(f.fid);
    if (!rec) out.push(`finding ${f.fid} is not in the review`);
    const e = entries[f.lid];
    if (!e || e.role !== f.role || e.pane !== f.pane) out.push(`${f.lid} is not ${f.role} pane ${f.pane}'s`);
    else if (rec && rec.ledger_uid !== e.uid) out.push(`finding ${f.fid} is bound to ${rec.ledger_uid}, not ${e.uid}`);
  }
  for (const l of told.linked) {
    const e = entries[l.lid];
    if (!e || e.role !== l.role || e.pane !== l.pane) out.push(`linked ${l.lid} is not ${l.role} pane ${l.pane}'s`);
  }
  for (const s of told.sweeps) if (!sweeps.get(s.fid)?.answers[String(s.pane)]) out.push(`sweep answer ${s.fid} pane ${s.pane} is gone`);
  for (const r of rows) if (!docs[`ledger/${runId}/${r.uid}`]) out.push(`row ${r.id} has no entry`);
  for (const k of Object.keys(docs)) {
    if (k.startsWith(`ledger/${runId}/`) && !rows.some((r) => k.endsWith(`/${r.uid}`))) out.push(`entry ${k} has no row`);
    if (k.startsWith(`findings/${runId}/`) && !findings.has(k.slice(`findings/${runId}/`.length))) out.push(`finding ${k} has no row`);
    if (k.startsWith("intent/") || k.startsWith("lock/")) out.push(`${k} was left behind`);
  }
  const room = docs[`room/${runId}`]?.counts ?? {};
  for (const p of told.posts) {
    const key = p.channel === "general" ? "general" : entries[p.channel]?.uid;
    const doc = docs[`room/${runId}:${key}`];
    if (doc?.posts.find((x: any) => x.n === p.n)?.text !== p.text) out.push(`post ${p.channel}#${p.n} is gone`);
    if (room[key!] !== doc?.posts[doc.posts.length - 1].n) out.push(`channel ${p.channel} counts ${room[key!]}`);
  }
  const review = docs[`reviews/${runId}:${reviewId}`];
  for (const role of Object.values(review.roles) as any[]) {
    const n = [...findings.values()].filter((f) => f.role === role.role).length;
    if (role.findings !== n) out.push(`${role.role} counts ${role.findings} findings, has ${n}`);
  }
  const open = Object.values(entries).filter((e) => e.status === "open" || e.status === "needs-decision").length;
  if (requireRun(runId).open_findings !== open) out.push(`the run counts ${requireRun(runId).open_findings} open findings, has ${open}`);
  for (const [k, d] of Object.entries(docs)) {
    if (!k.startsWith(`digest/${runId}:ledger:`)) continue;
    for (const [uid, row] of Object.entries(d.rows as Record<string, any>)) if (row.status !== docs[`ledger/${runId}/${uid}`]?.status) out.push(`digest row ${uid} is stale`);
  }
  return out;
}
