import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check, initSync, solve } from "@floorplan/solver-wasm";
import { solvedPlan } from "../src/view.js";
import type { CheckReport, Measurements, OccupancyMap, SolvedPlan, Vec2 } from "../src/types.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "../../solver-wasm/pkg");
initSync({ module: readFileSync(resolve(pkg, "floorplan_solver_bg.wasm")) });

const root = resolve(here, "../../../examples");

/** Every example home under `examples/`, by directory name. Tests run on each, so an id that
 * leaks from one home into code fails on the other. */
export const EXAMPLES: string[] = readdirSync(root, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

export function example(name: string): Measurements {
  return JSON.parse(readFileSync(join(root, name, "measurements.json"), "utf8"));
}

/** Solves the document as the editor reads it; throws when the solver rejects it. */
export function solved(doc: Measurements): SolvedPlan {
  return solvedPlan(JSON.parse(solve(JSON.stringify(doc))), doc);
}

export function checked(doc: Measurements): CheckReport {
  return JSON.parse(check(JSON.stringify(doc)));
}

const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

/** Direction of a solved face, degrees in [0, 180). */
export function direction(plan: SolvedPlan, doc: Measurements, face: string): number {
  const f = doc.faces[face];
  const [a, b] = [plan.vertices[f.from], plan.vertices[f.to]];
  return ((deg(Math.atan2(b[1] - a[1], b[0] - a[0])) % 180) + 180) % 180;
}

/** Indoor faces with a wall thickness, longest first. */
export function walledFaces(doc: Measurements, plan: SolvedPlan): string[] {
  return Object.entries(doc.faces)
    .filter(([, f]) => f.thickness && doc.rooms[f.room].kind === "indoor")
    .map(([id]) => id)
    .sort((x, y) => plan.faces[y].length - plan.faces[x].length);
}

/** The room that holds the floor's origin corner, and one that does not. */
export function rooms(doc: Measurements): { origin: string; other: string } {
  const origin = Object.values(doc.floors)[0].origin.corner;
  const ids = Object.keys(doc.rooms).filter((r) => doc.rooms[r].kind === "indoor");
  return { origin: ids.find((r) => doc.rooms[r].corners.includes(origin))!, other: ids.find((r) => !doc.rooms[r].corners.includes(origin))! };
}

/** A point east of everything solved, `gap` metres clear. */
export function clearing(plan: SolvedPlan, gap = 3): Vec2 {
  const pts = Object.values(plan.vertices);
  return [Math.max(...pts.map((p) => p[0])) + gap, Math.min(...pts.map((p) => p[1]))];
}

/** A similarity, plan = scale R(phi) map + t, and its inverse. */
export function similarity(phiDeg: number, scale: number, t: Vec2) {
  const [c, s] = [Math.cos(rad(phiDeg)), Math.sin(rad(phiDeg))];
  return {
    toPlan: (p: Vec2): Vec2 => [scale * (c * p[0] - s * p[1]) + t[0], scale * (s * p[0] + c * p[1]) + t[1]],
    toMap: (p: Vec2): Vec2 => {
      const [x, y] = [(p[0] - t[0]) / scale, (p[1] - t[1]) / scale];
      return [c * x + s * y, -s * x + c * y];
    },
  };
}

/** An occupancy map that saw `faces` through the similarity given: each face's middle 80 % as a
 * segment in map metres. */
export function occupancyMap(doc: Measurements, plan: SolvedPlan, faces: string[], phiDeg: number, scale: number, t: Vec2): OccupancyMap {
  const T = similarity(phiDeg, scale, t);
  const lerp = (a: Vec2, b: Vec2, k: number): Vec2 => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
  return {
    kind: "occupancy_map",
    image: "map.png",
    resolution: 0.05,
    sigma: 0.02,
    initial: { rotation_deg: phiDeg, scale, origin_at: T.toMap([0, 0]) },
    segments: faces.map((face) => {
      const f = doc.faces[face];
      const [a, b] = [plan.vertices[f.from], plan.vertices[f.to]];
      return { face, a: T.toMap(lerp(a, b, 0.1)), b: T.toMap(lerp(a, b, 0.9)) };
    }),
  };
}
