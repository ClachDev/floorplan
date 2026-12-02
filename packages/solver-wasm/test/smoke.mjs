// Loads the wasm package in Node, solves each measurements file given (by default every example
// under examples/), and compares the result with the native CLI's output to 1e-9. Also times the
// wasm solve.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

import { check, initSync, solve } from "../pkg/floorplan_solver.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const examples = join(root, "examples");
const paths = process.argv.length > 2
  ? process.argv.slice(2)
  : readdirSync(examples)
      .sort()
      .map((d) => join(examples, d, "measurements.json"))
      .filter((p) => existsSync(p));
const TOL = 1e-9;
let maxDiff = 0;
const BUDGET_MS = 50;

initSync({ module: readFileSync(join(here, "../pkg/floorplan_solver_bg.wasm")) });

function native(command, measurementsPath, outFile) {
  const args = ["run", "--release", "-q", "-p", "floorplan-cli", "--", command, measurementsPath];
  if (outFile) args.push("--out", outFile, "-q");
  else args.push("--json");
  try {
    return execFileSync("cargo", args, { cwd: root, encoding: "utf8" });
  } catch (e) {
    if (command === "check" && e.status === 1) return e.stdout;
    throw e;
  }
}

function compare(a, b, path, errors) {
  if (typeof a === "number" && typeof b === "number") {
    maxDiff = Math.max(maxDiff, Math.abs(a - b));
    if (!(Math.abs(a - b) <= TOL)) errors.push(`${path}: native ${a}, wasm ${b}`);
  } else if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) errors.push(`${path}: length ${a.length} vs ${b.length}`);
    a.forEach((x, i) => compare(x, b[i], `${path}[${i}]`, errors));
  } else if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) compare(a[k], b[k], `${path}.${k}`, errors);
  } else if (a !== b) {
    errors.push(`${path}: native ${JSON.stringify(a)}, wasm ${JSON.stringify(b)}`);
  }
}

function time(fn, runs = 30) {
  const t = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    t.push(performance.now() - t0);
  }
  t.sort((x, y) => x - y);
  return { median: t[runs >> 1], max: t[runs - 1] };
}

let failed = false;
for (const measurementsPath of paths) {
  console.log(measurementsPath.replace(root + "/", ""));
  const measurements = readFileSync(measurementsPath, "utf8");
  maxDiff = 0;
  const outFile = join(mkdtempSync(join(tmpdir(), "floorplan-")), "plan.json");
  native("solve", measurementsPath, outFile);
  const errors = [];
  compare(JSON.parse(readFileSync(outFile, "utf8")), JSON.parse(solve(measurements)), "plan", errors);
  const t = time(() => solve(measurements));
  console.log(`  solve: ${errors.length} differences over ${TOL}, largest ${maxDiff.toExponential(1)}; median ${t.median.toFixed(2)} ms, max ${t.max.toFixed(2)} ms`);
  if (errors.length) {
    console.log(errors.slice(0, 20).join("\n"));
    failed = true;
  }
  if (t.median > BUDGET_MS) {
    console.log(`  solve takes ${t.median.toFixed(1)} ms, over the ${BUDGET_MS} ms budget`);
    failed = true;
  }

  maxDiff = 0;
  const checkErrors = [];
  const report = JSON.parse(check(measurements));
  compare(JSON.parse(native("check", measurementsPath)), report, "check", checkErrors);
  const tc = time(() => check(measurements), 10);
  console.log(
    `  check: ${checkErrors.length} differences over ${TOL}, largest ${maxDiff.toExponential(1)}; ` +
      `${report.counts.failing} failing, ${report.readings.length} readings; median ${tc.median.toFixed(2)} ms`,
  );
  if (checkErrors.length) {
    console.log(checkErrors.slice(0, 20).join("\n"));
    failed = true;
  }
}
process.exit(failed ? 1 : 0);
