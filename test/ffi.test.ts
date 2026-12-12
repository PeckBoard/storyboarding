import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The extism-js compiler only imports host functions declared in
// src/index.d.ts. A host call whose name is missing there compiles fine and
// then throws "not a function" at runtime inside the wasm. Guard the
// declaration list against the calls actually made in src/.

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

function declaredHostFns(): Set<string> {
  const dts = readFileSync(path.join(SRC, "index.d.ts"), "utf8");
  const block = dts.match(/declare module "extism:host"[\s\S]*?\{([\s\S]*)\}/);
  const names = new Set<string>();
  for (const m of (block ? block[1] : "").matchAll(/^\s*([A-Za-z0-9_]+)\s*\(/gm)) {
    names.add(m[1]);
  }
  return names;
}

/// Every .ts file under src/ (recursively, skipping generated code and .d.ts).
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "generated") out.push(...sourceFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

function calledHostFns(): Set<string> {
  const names = new Set<string>();
  for (const file of sourceFiles(SRC)) {
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/hostCall\(\s*"([A-Za-z0-9_]+)"/g)) {
      names.add(m[1]);
    }
  }
  return names;
}

describe("wasm FFI declarations", () => {
  it("declares every host function the plugin calls", () => {
    const declared = declaredHostFns();
    const called = calledHostFns();
    expect(called.size).toBeGreaterThan(0);
    const missing = [...called].filter((n) => !declared.has(n));
    expect(missing, `undeclared in src/index.d.ts: ${missing.join(", ")}`).toEqual([]);
  });

  it("declares no host function the plugin never calls", () => {
    const called = calledHostFns();
    const unused = [...declaredHostFns()].filter((n) => !called.has(n));
    expect(unused, `declared but never called: ${unused.join(", ")}`).toEqual([]);
  });

  it("exports the four wasm entry points the host calls", () => {
    const dts = readFileSync(path.join(SRC, "index.d.ts"), "utf8");
    for (const fn of ["manifest", "init", "shutdown", "handle"]) {
      expect(dts).toContain(`export function ${fn}(): I32;`);
    }
    const index = readFileSync(path.join(SRC, "index.ts"), "utf8");
    for (const fn of ["manifest", "init", "shutdown", "handle"]) {
      expect(index).toContain(`export function ${fn}(): void`);
    }
  });
});
