// The geometry engine (PLAN.md, Geometry Engine): pure TypeScript, no host
// calls and no store access, so every check is unit-tested on plain data.
//
//   vec.ts      vectors and the map → world bridge (`W3`)
//   plan.ts     the 2D plan: wall crossings, rooms, which side of a line
//   camera.ts   `lookAt`, `proj`, `charBox`, the shot-size thresholds
//   checks.ts   the checks themselves, as FACTS (ok or not)
//
// `src/geo.ts` is the only module that joins this to the store: it reads the
// environment revision and the role reports, runs `runGeometry`, and turns
// the facts that are not `ok` into computed findings.

export * from "./vec";
export * from "./plan";
export * from "./camera";
export * from "./checks";
