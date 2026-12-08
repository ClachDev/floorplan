// The homes the end-to-end tests edit: a copy of every example under examples/, and a blank
// home, made once per run in a temporary directory that the Playwright workers inherit.

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

export const repo = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
export const shots = join(repo, "docs", "screenshots");

export const EXAMPLES: string[] = readdirSync(join(repo, "examples"), { withFileTypes: true })
  .filter((e) => e.isDirectory() && readdirSync(join(repo, "examples", e.name)).includes("measurements.json"))
  .map((e) => e.name)
  .sort();

/** The example the README's screenshots show. */
export const SHOWCASE = "tenement-flat";

export const BLANK_PORT = 5199;
export const portOf = (example: string) => 5200 + EXAMPLES.indexOf(example);

export function e2eRoot(): string {
  if (!process.env.FLOORPLAN_E2E_ROOT) {
    const root = mkdtempSync(join(tmpdir(), "floorplan-e2e-"));
    for (const name of EXAMPLES) cpSync(join(repo, "examples", name), join(root, name), { recursive: true });
    mkdirSync(join(root, "blank"));
    process.env.FLOORPLAN_E2E_ROOT = root;
  }
  return process.env.FLOORPLAN_E2E_ROOT;
}

export const homeDir = (name: string) => join(e2eRoot(), name);
export const measurementsOf = (name: string) => JSON.parse(readFileSync(join(homeDir(name), "measurements.json"), "utf8"));

const ajv = new Ajv2020({ allErrors: true, strict: false });
const validate = ajv.compile(JSON.parse(readFileSync(join(repo, "measurements.schema.json"), "utf8")));

/** Schema errors in a document, as `path message` lines; empty when it is valid. */
export function schemaErrors(doc: unknown): string[] {
  return validate(doc) ? [] : (validate.errors ?? []).map((e) => `${e.instancePath} ${e.message}`);
}

/** Solves a home's measurements.json with the native CLI; throws when the solve fails. */
export function solveHome(name: string): void {
  const dir = homeDir(name);
  execFileSync("cargo", ["run", "--release", "-q", "-p", "floorplan-cli", "--", "solve", "-q", "--out", join(dir, "plan.json"), join(dir, "measurements.json")], { cwd: repo, encoding: "utf8" });
}

/** Any image in the examples' references/, for upload tests. */
export function anyImage(): string {
  for (const name of EXAMPLES) {
    let files: string[] = [];
    try {
      files = readdirSync(join(repo, "examples", name, "references"));
    } catch {
      continue;
    }
    const img = files.find((f) => /\.(png|jpe?g)$/i.test(f));
    if (img) return join(repo, "examples", name, "references", img);
  }
  throw new Error("no example has an image in references/");
}
