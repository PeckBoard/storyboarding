// Scratch Peckboard for storyboarding checks. Run it from the Peckboard
// checkout root (as a background task):
//
//   node peck-plugins/storyboarding/scripts/scratch-peckboard.mjs
//
// Env: SB_WASM (default peck-plugins/storyboarding/dist/storyboarding.wasm),
// SB_BIN (default target/verify/peckboard), SB_SCRATCH_DIR (default
// tmp-sb-scratch), SB_FROM_REGISTRY=1 (install storyboarding from the public
// plugin registry after boot instead of copying SB_WASM).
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
if (!fromRegistry) fs.copyFileSync(wasm, path.join(D, "plugins/storyboarding.wasm"));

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

const PORT = 20000 + Math.floor(Math.random() * 10000);
const base = `http://127.0.0.1:${PORT}`;
const USER = "admin";
const PASS = "sb-scratch-pass-123";
const bin = process.env.SB_BIN || "target/verify/peckboard";
const srv = spawn(bin, ["--data-dir", D, "--port", String(PORT), "--https-port", String(PORT + 1)], {
  env: {
    ...process.env,
    HOME,
    PECKBOARD_NO_RESUME: "1",
    PECKBOARD_PREINSTALL_PLUGINS: "mock",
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
  // A grant without `grant` gives everything the manifest requests.
  await j("POST", "/api/plugins/storyboarding/grants", { decision: "grant" }, token);
  await new Promise((r) => setTimeout(r, 1500));
  const folder = await j("POST", "/api/folders", { name: "chapter4", path: story }, token);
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
