import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check, initSync, solve } from "@floorplan/solver-wasm";
import { expect } from "vitest";
import { schemaErrors } from "../src/schema.js";
import type { CheckReport, Measurements, Plan } from "../src/types.js";

const here = fileURLToPath(new URL(".", import.meta.url));
initSync({ module: readFileSync(resolve(here, "../../solver-wasm/pkg/floorplan_solver_bg.wasm")) });

const root = resolve(here, "../../../examples");

/** Every example home, by directory name. Tests run on each, so code that assumes one home's
 * ids fails on another. */
export const EXAMPLES: string[] = readdirSync(root, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

export function example(name: string): Measurements {
  return JSON.parse(readFileSync(join(root, name, "measurements.json"), "utf8"));
}

export const solved = (doc: Measurements): Plan => JSON.parse(solve(JSON.stringify(doc)));
export const checked = (doc: Measurements): CheckReport => JSON.parse(check(JSON.stringify(doc)));

/** Asserts the document matches the schema and solves, and returns it. */
export function valid(doc: Measurements): Measurements {
  expect(schemaErrors(doc)).toEqual([]);
  expect(() => solved(doc)).not.toThrow();
  return doc;
}
