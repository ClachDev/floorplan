import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check, initSync, solve } from "@floorplan/solver-wasm";
import type { CheckReport, Measurements, PlanJson } from "../src/types.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "../../solver-wasm/pkg");
initSync({ module: readFileSync(resolve(pkg, "floorplan_solver_bg.wasm")) });

/** The real survey, data/measurements.json. */
export function real(): Measurements {
  return JSON.parse(readFileSync(resolve(here, "../../../data/measurements.json"), "utf8"));
}

/** Solves the document; throws when the solver rejects it. */
export function solved(doc: Measurements): PlanJson {
  return JSON.parse(solve(JSON.stringify(doc)));
}

export function checked(doc: Measurements): CheckReport {
  return JSON.parse(check(JSON.stringify(doc)));
}
