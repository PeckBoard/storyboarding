// Scratch Peckboard for storyboarding checks. Run it from the Peckboard
// checkout root (as a background task):
//
//   node peck-plugins/storyboarding/scripts/scratch-peckboard.mjs
//
// Env: SB_WASM (default peck-plugins/storyboarding/dist/storyboarding.wasm),
// SB_BIN (default target/verify/peckboard), SB_SCRATCH_DIR (default
// tmp-sb-scratch), SB_FROM_REGISTRY=1 (install storyboarding from the public
// plugin registry after boot instead of copying SB_WASM), SB_PREINSTALL
// (default mock: the provider plugins to preinstall, comma-separated),
// SB_FAKE_ARTIST=grok (a dummy grok account so the write-mode smoke has an
// artist model; see below), SB_COMPONENTS=1 (install into
// plugins/components/ for the component runtime).
//
// Starts its own server (fresh data dir + HOME inside the checkout, NOT in
// /tmp, random high port, PECKBOARD_NO_RESUME=1), installs the plugin by
// copying the component to <data>/plugins/storyboarding.wasm before boot,
// grants every capability it requests, registers a sample story folder (a
// manuscript, a reference and a
// directory of pane images) as a folder, writes connection info (base URL,
// login, token, folder id) to tmp-sb-scratch/info.json, then waits. Create
// the file tmp-sb-scratch/stop to stop ONLY this server and delete its data
// dir and HOME; then remove tmp-sb-scratch/.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// SB_SCRATCH_DIR names the control directory (default tmp-sb-scratch), so two
// workers can run their own scratch servers at the same time.
const root = path.resolve(process.env.SB_SCRATCH_DIR || "tmp-sb-scratch");
const stopFile = path.join(root, "stop");
fs.mkdirSync(root, { recursive: true });
fs.rmSync(stopFile, { force: true });
const D = fs.mkdtempSync(path.resolve("tmp-sb-data-"));
const HOME = fs.mkdtempSync(path.resolve("tmp-sb-home-"));
fs.mkdirSync(path.join(D, "plugins"));
const fromRegistry = process.env.SB_FROM_REGISTRY === "1";
const wasm = process.env.SB_WASM || "peck-plugins/storyboarding/dist/storyboarding.wasm";
// The component runtime (core 0.2.x) loads plugins/components/<id>.wasm and
// moves plugins/*.wasm aside as old-runtime files; SB_COMPONENTS=1 installs
// there instead.
const components = process.env.SB_COMPONENTS === "1";
if (components) fs.mkdirSync(path.join(D, "plugins", "components"));
if (!fromRegistry) {
  fs.copyFileSync(wasm, path.join(D, components ? "plugins/components/storyboarding.wasm" : "plugins/storyboarding.wasm"));
}

// Sample story folder: a manuscript, a character sheet and three pane images.
// The 1×1 PNGs stand in for drawn panes; card 2 ingests real ones.
const story = path.join(HOME, "proj", "chapter4");
fs.mkdirSync(path.join(story, "boards", "ch4"), { recursive: true });
fs.mkdirSync(path.join(story, "refs"), { recursive: true });
fs.mkdirSync(path.join(story, "manuscript"), { recursive: true });
fs.writeFileSync(
  path.join(story, "manuscript", "ch4.md"),
  "# Chapter 4 — Airlock\n\nMARA: Seal it.\nILO: Seal's holding.\n",
);
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);
fs.writeFileSync(path.join(story, "refs", "mara.png"), PNG_1X1);
for (const n of ["S4-01", "S4-02", "S4-03"]) {
  fs.writeFileSync(path.join(story, "boards", "ch4", `${n}.png`), PNG_1X1);
}
// Write mode's chapter source (mcp-smoke.mjs, the write part): the fixture
// chapter as a folder .md file.
fs.copyFileSync(
  path.resolve("peck-plugins/storyboarding/fixtures/sample-chapter/manuscript.md"),
  path.join(story, "chapter.md"),
);
const PORT = 20000 + Math.floor(Math.random() * 10000);
const base = `http://127.0.0.1:${PORT}`;
const USER = "admin";
const PASS = "sb-scratch-pass-123";
const bin = process.env.SB_BIN || "target/verify/peckboard";
// SB_FAKE_ARTIST=grok: the write-mode smoke needs a grok:/codex: artist
// model in the catalog, and core lists grok models only for a signed-in
// account. A grok api_key account with a dummy key is added after boot, and
// every PATH directory holding a `grok` binary is dropped so an artist turn
// fails locally instead of sending anything to xAI (the smoke switches the
// artist session to mock:block at once).
const fakeArtist = process.env.SB_FAKE_ARTIST === "grok";
const srvPath = fakeArtist
  ? (process.env.PATH ?? "")
      .split(path.delimiter)
      .filter((d) => d && !fs.existsSync(path.join(d, "grok")))
      .join(path.delimiter)
  : process.env.PATH;
const srv = spawn(bin, ["--data-dir", D, "--port", String(PORT), "--https-port", String(PORT + 1)], {
  env: {
    ...process.env,
    PATH: srvPath,
    HOME,
    PECKBOARD_NO_RESUME: "1",
    PECKBOARD_PREINSTALL_PLUGINS: process.env.SB_PREINSTALL || (fakeArtist ? "mock,grok" : "mock"),
    PECKBOARD_BOOTSTRAP_USERNAME: USER,
    PECKBOARD_BOOTSTRAP_PASSWORD: PASS,
    PECKBOARD_CLAUDE_MODEL_DISCOVERY: "0",
    PECKBOARD_TTS_DOWNLOAD: "0",
  },
});
const logPath = path.join(root, "server.log");
const logStream = fs.createWriteStream(logPath);
srv.stdout.pipe(logStream);
srv.stderr.pipe(logStream);
console.log("server pid", srv.pid, "port", PORT, "data", D);

let stopping = false;
async function stop(code) {
  if (stopping) return;
  stopping = true;
  if (srv.exitCode === null) {
    srv.kill("SIGTERM");
    await new Promise((r) => {
      const t = setTimeout(() => {
        srv.kill("SIGKILL");
        r();
      }, 10000);
      srv.on("exit", () => {
        clearTimeout(t);
        r();
      });
    });
  }
  fs.rmSync(D, { recursive: true, force: true });
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.rmSync(path.join(root, "info.json"), { force: true });
  console.log("stopped; removed", D, HOME);
  process.exit(code);
}
process.on("SIGTERM", () => stop(0));
process.on("SIGINT", () => stop(0));
srv.on("exit", (c) => {
  if (!stopping) {
    console.error("server exited early", c);
    stop(1);
  }
});

const j = async (method, p, body, tok) => {
  const r = await fetch(base + p, {
    method,
    headers: { "content-type": "application/json", ...(tok ? { authorization: "Bearer " + tok } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${p} ${r.status}: ${t.slice(0, 300)}`);
  return t ? JSON.parse(t) : null;
};

try {
  let token = null;
  for (let i = 0; i < 120 && !token; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      ({ token } = await j("POST", "/api/auth/login", { username: USER, password: PASS }));
    } catch (_e) {}
  }
  if (!token) throw new Error("login never succeeded");
  await j("POST", "/api/settings/setup/complete", null, token).catch((e) => console.log("setup:", e.message));
  if (fromRegistry) {
    const inst = await j("POST", "/api/plugins/registry/install", { id: "storyboarding" }, token);
    console.log("registry install:", JSON.stringify(inst));
  }
  // A grant without `grant` gives everything the manifest requests. The
  // component runtime also wants the sha256 of the component being granted
  // (from GET /api/plugins; the copied file's own hash when it is not listed).
  const listed = await j("GET", "/api/plugins", null, token).catch(() => null);
  const entry = [...(listed?.wasm_plugins ?? []), ...(listed?.plugins ?? [])].find((p) => (p.id ?? p.name) === "storyboarding");
  const sha256 =
    entry?.sha256 ?? (fromRegistry ? undefined : createHash("sha256").update(fs.readFileSync(wasm)).digest("hex"));
  await j("POST", "/api/plugins/storyboarding/grants", { decision: "grant", ...(sha256 ? { sha256 } : {}) }, token);
  await new Promise((r) => setTimeout(r, 1500));
  const folder = await j("POST", "/api/folders", { name: "chapter4", path: story }, token);
  if (fakeArtist) {
    const acct = await j("POST", "/api/grok-accounts", { name: "scratch-artist", kind: "api_key", credential: "xai-scratch-not-a-real-key" }, token);
    console.log("fake grok account", acct?.id ?? acct?.account?.id ?? JSON.stringify(acct).slice(0, 200));
  }
  const info = {
    base,
    port: PORT,
    user: USER,
    pass: PASS,
    token,
    data: D,
    home: HOME,
    story,
    folder_id: folder.id,
    pid: srv.pid,
    page: `${base}/plugin-api/v1/storyboarding`,
  };
  fs.writeFileSync(path.join(root, "info.json"), JSON.stringify(info, null, 2));
  console.log("ready", base);
} catch (e) {
  console.error("FAIL", e.message);
  await stop(1);
}

const poll = setInterval(() => {
  if (fs.existsSync(stopFile)) {
    clearInterval(poll);
    fs.rmSync(stopFile, { force: true });
    stop(0);
  }
}, 1000);
