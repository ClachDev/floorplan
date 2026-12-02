// What the plan draws, derived from the document, the solve and the check report.

import { add, dist, outwardNormal, scale, sub, unit } from "./geom.js";
import { constraintSubjects } from "./commands.js";
import type { CheckReport, Measurements, OccupancyMap, Opening, PlanImage, PlanJson, SolvedPlan, Vec2 } from "./types.js";

/** black: sigma within complete_sigma; blue: above it, or unknown; red: a residual over 3 sigma. */
export type Tone = "ok" | "uncertain" | "strained";

export const STRAINED_SIGMAS = 3;

/** Faces that a residual label from the fit report names. Labels are written by
 * `crates/solver/src/fit.rs` `origin_label`. */
export function facesOfResidual(doc: Measurements, label: string): string[] {
  let m = /^constraint (\d+):/.exec(label);
  if (m) {
    const c = doc.constraints[Number(m[1])];
    return c ? constraintSubjects(c).faces : [];
  }
  m = /^dimension (\d+):/.exec(label);
  if (m) {
    const d = doc.dimensions[Number(m[1])];
    if (!d) return [];
    if (d.kind === "length") return [d.face];
    if (d.kind === "distance") return [d.from, d.to].filter((f) => doc.faces[f]);
    return Object.entries(doc.faces)
      .filter(([, f]) => [d.a, d.b].includes(f.from) || [d.a, d.b].includes(f.to))
      .map(([id]) => id);
  }
  m = /^\S+: segment \d+ on (\S+)$/.exec(label) ?? /^\S+: length (\S+)$/.exec(label);
  if (m) return [m[1]];
  return [];
}

export interface FaceView {
  id: string;
  a: Vec2;
  b: Vec2;
  tone: Tone;
  /** check()-mode sigma of the length, metres; null when the report has none yet. */
  sigma: number | null;
  measured: boolean;
  length: number;
  thickness: number | null;
}

export function faceViews(doc: Measurements, plan: SolvedPlan, report: CheckReport | null): FaceView[] {
  const items = new Map(report?.items.map((i) => [i.id, i]) ?? []);
  const strained = new Set<string>();
  for (const s of report?.strained ?? []) if (s.sigmas > STRAINED_SIGMAS) for (const f of facesOfResidual(doc, s.origin)) strained.add(f);
  const thr = doc.settings.complete_sigma;
  const out: FaceView[] = [];
  for (const [id, f] of Object.entries(doc.faces)) {
    const a = plan.vertices[f.from];
    const b = plan.vertices[f.to];
    if (!a || !b) continue;
    const item = items.get(`face:${id}`);
    const sigma = item?.sigma ?? null;
    const tone: Tone = strained.has(id) ? "strained" : sigma !== null && sigma <= thr ? "ok" : "uncertain";
    const t = f.thickness ? plan.parameters[f.thickness]?.value ?? doc.parameters[f.thickness]?.prior ?? null : null;
    out.push({ id, a, b, tone, sigma, measured: item?.class === "measured", length: dist(a, b), thickness: t });
  }
  return out;
}

/** Position along its face of an opening's near and far edge, in plan metres. */
export function openingSpan(doc: Measurements, plan: SolvedPlan, o: Opening): { start: Vec2; end: Vec2; normal: Vec2; thickness: number } | null {
  const f = doc.faces[o.face];
  if (!f) return null;
  const a = plan.vertices[f.from];
  const b = plan.vertices[f.to];
  if (!a || !b) return null;
  const width = fieldValue(doc, plan, o.width) ?? 0.8;
  const offset = fieldValue(doc, plan, o.offset) ?? 0;
  const [p, q] = o.from === f.from ? [a, b] : [b, a];
  const u = unit(sub(q, p));
  const t = f.thickness ? plan.parameters[f.thickness]?.value ?? 0.1 : 0.05;
  return { start: add(p, scale(u, offset)), end: add(p, scale(u, offset + width)), normal: outwardNormal(a, b), thickness: t };
}

export function fieldValue(doc: Measurements, plan: SolvedPlan, f: { value?: number; param?: string } | undefined): number | null {
  if (!f) return null;
  if (f.value !== undefined) return f.value;
  if (f.param) return plan.parameters[f.param]?.value ?? doc.parameters[f.param]?.prior ?? null;
  return null;
}

/** SVG matrix [a, b, c, d, e, f] taking image pixels to plan metres, or null when the image has
 * no scale or no placed origin yet. The origin corner's pick lands on its solved position. */
export function planImageMatrix(r: PlanImage, plan: SolvedPlan): number[] | null {
  let sx: number | null = null;
  let sy: number | null = null;
  for (const a of r.scale) {
    const span = a.points ?? (a.from && a.to && r.corners[a.from] && r.corners[a.to] ? [r.corners[a.from], r.corners[a.to]] : null);
    if (!span) continue;
    const [p, q] = span;
    const k = (a.axis === "x" ? Math.abs(q[0] - p[0]) : a.axis === "y" ? Math.abs(q[1] - p[1]) : dist(p, q)) / a.m;
    if (a.axis !== "y") sx = k;
    if (a.axis !== "x") sy = k;
  }
  const o = r.corners[r.origin.corner];
  const at = plan.vertices[r.origin.corner] ?? [0, 0];
  if (!sx || !sy || !o) return null;
  return [1 / sx, 0, 0, 1 / sy, at[0] - o[0] / sx, at[1] - o[1] / sy];
}

/** The frame the picks are in: the image turned clockwise by `rotate_deg`, then resized. Returns
 * the box to draw the raw image in and the rotation about the frame's centre. */
export function frameLayout(r: PlanImage, natural: Vec2): { w: number; h: number; x: number; y: number; width: number; height: number; rotate: number } {
  const rot = ((r.frame?.rotate_deg ?? 0) % 360 + 360) % 360;
  const quarter = rot === 90 || rot === 270;
  const w = r.frame?.width ?? (quarter ? natural[1] : natural[0]);
  const h = r.frame?.height ?? (quarter ? natural[0] : natural[1]);
  const width = quarter ? h : w;
  const height = quarter ? w : h;
  return { w, h, x: (w - width) / 2, y: (h - height) / 2, width, height, rotate: rot };
}

/** Similarity from occupancy map `id`'s metres to plan metres, plan = s R(phi) map + t, as the
 * solve fitted it; null when the solve has no transform for that map. */
export function mapMatrix(plan: SolvedPlan, id: string): number[] | null {
  const m = plan.maps[id];
  if (!m) return null;
  const phi = (m.phi_deg * Math.PI) / 180;
  const c = Math.cos(phi) * m.scale;
  const n = Math.sin(phi) * m.scale;
  return [c, n, -n, c, m.t[0], m.t[1]];
}

export function applyMatrix(m: number[], p: Vec2): Vec2 {
  return [m[0] * p[0] + m[2] * p[1] + m[4], m[1] * p[0] + m[3] * p[1] + m[5]];
}

export function invertMatrix(m: number[]): number[] {
  const det = m[0] * m[3] - m[1] * m[2];
  const a = m[3] / det;
  const b = -m[1] / det;
  const c = -m[2] / det;
  const d = m[0] / det;
  return [a, b, c, d, -(a * m[4] + c * m[5]), -(b * m[4] + d * m[5])];
}

/** The occupancy maps the document holds, by reference id. */
export function occupancyMaps(doc: Measurements): [string, OccupancyMap][] {
  return Object.entries(doc.references).filter((e): e is [string, OccupancyMap] => e[1].kind === "occupancy_map");
}

export function formatCm(m: number, digits = 1): string {
  return `${(m * 100).toFixed(digits)}`;
}

/** Reads a `plan.json` for drawing: each room's solved corners by corner id, and each wall as a
 * centreline band. */
export function solvedPlan(raw: PlanJson, doc: Measurements): SolvedPlan {
  const vertices: Record<string, Vec2> = {};
  const walls: SolvedPlan["walls"] = [];
  const place = (room: string, points: Vec2[]) => doc.rooms[room]?.corners.forEach((c, i) => points[i] && (vertices[c] = points[i]));
  for (const floor of raw.floors) {
    for (const [id, r] of Object.entries(floor.rooms)) place(id, r.inner);
    for (const o of floor.outdoor) place(o.id, o.points);
    for (const [id, w] of Object.entries(floor.walls))
      if (w.thickness) walls.push({ id, a: floor.nodes[w.a], b: floor.nodes[w.b], thickness: w.thickness });
  }
  const maps = Object.fromEntries(Object.entries(raw.solve.references).filter(([, r]) => r.kind === "occupancy_map"));
  return { raw, vertices, faces: raw.faces, walls, parameters: raw.solve.parameters, maps, fit: raw.solve.fit };
}

const BLANK_FIT = { ok: true, cost: 0, residuals: 0, unknowns: 0, cost_per_dof: null, limit: 3, folded: [], worst: [] };

/** The solve of a survey with no rooms: nothing placed. */
export function blankPlan(): SolvedPlan {
  return { raw: null, vertices: {}, faces: {}, walls: [], parameters: {}, maps: {}, fit: { ...BLANK_FIT } };
}

/** The check of a survey with no rooms: nothing to measure yet. */
export function blankReport(complete_sigma: number): CheckReport {
  return {
    complete: false,
    fit: { ...BLANK_FIT },
    threshold: complete_sigma,
    counts: { measured: 0, derived: 0, assumed: 0, missing: 0, failing: 0 },
    items: [],
    failing: [],
    readings: [],
    unverified: [],
    candidates: { stored: [], near_collinear: [] },
    strained: [],
  };
}
