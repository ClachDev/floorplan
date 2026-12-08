// Snapping: the point a cursor lands on, what it matched, and the constraints the match implies.

import { add, angleDiffDeg, dist, distToSegment, lineAngleDeg, lineIntersection, mid, projectOnLine, projectT, rotate, scale, sub } from "./geom.js";
import { nearestGridPoint, type Grid } from "./grid.js";
import type { Inferred } from "./commands.js";
import type { Constraint, Measurements, Vec2 } from "./types.js";

/** Snap targets in priority order. */
export const SNAP_KINDS = ["node", "midpoint", "intersection", "perpendicular", "on_wall", "angle", "segment", "grid"] as const;
export type SnapKind = (typeof SNAP_KINDS)[number];
export type SnapTargets = Record<SnapKind, boolean>;

export const ALL_TARGETS: SnapTargets = Object.fromEntries(SNAP_KINDS.map((k) => [k, true])) as SnapTargets;

/** Snap radius in screen pixels. */
export const SNAP_RADIUS_PX = { mouse: 8, touch: 20 };

export interface SnapWall {
  id: string;
  a: Vec2;
  b: Vec2;
  nodes: [string, string];
}

/** A direction a wall may snap to: 0 and 90 degrees, and each angle parameter plus 0 and 90. */
export interface SnapAngle {
  deg: number;
  label: string;
  parameter?: string;
  plus_deg?: number;
}

export interface SnapContext {
  nodes: { id: string; p: Vec2 }[];
  walls: SnapWall[];
  angles: SnapAngle[];
  /** Occupancy-map segments in plan metres. */
  segments: { a: Vec2; b: Vec2 }[];
  grid: Grid | null;
  /** The previous point of the wall being drawn. */
  anchor: Vec2 | null;
  /** Snap radius in plan metres. */
  radius: number;
  targets: SnapTargets;
  /** How far past its ends a wall's line still snaps, metres. */
  extension?: number;
}

export interface SnapResult {
  point: Vec2;
  kind: SnapKind | null;
  node?: string;
  /** Walls whose line the point lies on. */
  walls: string[];
  angle?: SnapAngle;
  /** Dashed inference lines to draw, plan metres. */
  guides: [Vec2, Vec2][];
}

export const unsnapped = (p: Vec2): SnapResult => ({ point: p, kind: null, walls: [], guides: [] });

/** The angle options: 0, 90, and each degree parameter at its solved value plus 0 and 90. */
export function snapAngles(doc: Measurements | null, solved?: Record<string, { value?: number }>): SnapAngle[] {
  const out: SnapAngle[] = [
    { deg: 0, label: "0°" },
    { deg: 90, label: "90°" },
  ];
  for (const [id, p] of Object.entries(doc?.parameters ?? {})) {
    if (p.unit !== "deg") continue;
    const v = solved?.[id]?.value ?? p.value ?? p.initial;
    if (v === undefined) continue;
    out.push({ deg: v, label: id, parameter: id }, { deg: v + 90, label: `${id}+90`, parameter: id, plus_deg: 90 });
  }
  return out;
}

function nearLine(p: Vec2, w: SnapWall, ctx: SnapContext): boolean {
  const ext = ctx.extension ?? 1;
  return dist(p, projectOnLine(p, w.a, w.b)) <= ctx.radius && distToSegment(p, w.a, w.b) <= ext + ctx.radius;
}

function nearerEnd(p: Vec2, w: SnapWall): Vec2 {
  return dist(p, w.a) < dist(p, w.b) ? w.a : w.b;
}

type Candidate = SnapResult & { d: number };

function best(cands: Candidate[], r: number): Candidate | null {
  let out: Candidate | null = null;
  for (const c of cands) if (c.d <= r && (!out || c.d < out.d)) out = c;
  return out;
}

const finders: Record<SnapKind, (p: Vec2, ctx: SnapContext) => Candidate | null> = {
  node: (p, ctx) =>
    best(
      ctx.nodes.map((n) => ({ point: n.p, kind: "node", node: n.id, walls: [], guides: [], d: dist(p, n.p) })),
      ctx.radius,
    ),
  midpoint: (p, ctx) =>
    best(
      ctx.walls.map((w) => {
        const m = mid(w.a, w.b);
        return { point: m, kind: "midpoint", walls: [w.id], guides: [[w.a, w.b]], d: dist(p, m) };
      }),
      ctx.radius,
    ),
  intersection: (p, ctx) => {
    const near = ctx.walls.filter((w) => nearLine(p, w, ctx));
    const cands: Candidate[] = [];
    for (let i = 0; i < near.length; i++)
      for (let j = i + 1; j < near.length; j++) {
        const [f, g] = [near[i], near[j]];
        if (f.nodes.some((n) => g.nodes.includes(n))) continue;
        const x = lineIntersection(f.a, f.b, g.a, g.b);
        if (!x) continue;
        cands.push({ point: x, kind: "intersection", walls: [f.id, g.id], guides: [[nearerEnd(x, f), x], [nearerEnd(x, g), x]], d: dist(p, x) });
      }
    return best(cands, ctx.radius);
  },
  perpendicular: (p, ctx) => {
    const anchor = ctx.anchor;
    if (!anchor) return null;
    const cands: Candidate[] = [];
    for (const w of ctx.walls) {
      const foot = projectOnLine(anchor, w.a, w.b);
      if (dist(anchor, foot) <= ctx.radius || distToSegment(foot, w.a, w.b) > (ctx.extension ?? 1)) continue;
      cands.push({ point: foot, kind: "perpendicular", walls: [w.id], guides: [[anchor, foot], [nearerEnd(foot, w), foot]], d: dist(p, foot) });
    }
    return best(cands, ctx.radius);
  },
  on_wall: (p, ctx) =>
    best(
      ctx.walls
        .filter((w) => nearLine(p, w, ctx))
        .map((w) => {
          const q = projectOnLine(p, w.a, w.b);
          const t = projectT(q, w.a, w.b);
          const guides: [Vec2, Vec2][] = t < 0 || t > 1 ? [[nearerEnd(q, w), q]] : [];
          return { point: q, kind: "on_wall", walls: [w.id], guides, d: dist(p, q) };
        }),
      ctx.radius,
    ),
  angle: (p, ctx) => {
    const anchor = ctx.anchor;
    if (!anchor || dist(p, anchor) < ctx.radius) return null;
    const cands: Candidate[] = ctx.angles.map((a) => {
      const u = rotate([1, 0], a.deg);
      const q = add(anchor, scale(u, (p[0] - anchor[0]) * u[0] + (p[1] - anchor[1]) * u[1]));
      return { point: q, kind: "angle", walls: [], angle: a, guides: [[anchor, add(q, scale(sub(q, anchor), 0.25))]], d: dist(p, q) };
    });
    const hit = best(cands, ctx.radius);
    if (!hit) return null;
    for (const w of ctx.walls) {
      if (!nearLine(p, w, ctx)) continue;
      const x = lineIntersection(anchor, hit.point, w.a, w.b);
      if (x && dist(p, x) <= ctx.radius) return { ...hit, point: x, walls: [w.id], guides: [...hit.guides, [nearerEnd(x, w), x]], d: dist(p, x) };
    }
    return hit;
  },
  segment: (p, ctx) =>
    best(
      ctx.segments.map((s) => {
        const t = Math.max(0, Math.min(1, projectT(p, s.a, s.b)));
        const q: Vec2 = [s.a[0] + (s.b[0] - s.a[0]) * t, s.a[1] + (s.b[1] - s.a[1]) * t];
        return { point: q, kind: "segment", walls: [], guides: [[s.a, s.b]], d: dist(p, q) };
      }),
      ctx.radius,
    ),
  grid: (p, ctx) => {
    if (!ctx.grid) return null;
    const q = nearestGridPoint(p, ctx.grid);
    return { point: q, kind: "grid", walls: [], guides: [], d: 0 };
  },
};

/** Snaps `p` to the first enabled target, in priority order, within the radius. */
export function snap(p: Vec2, ctx: SnapContext): SnapResult {
  for (const kind of SNAP_KINDS) {
    if (!ctx.targets[kind]) continue;
    const hit = finders[kind](p, ctx);
    if (hit) {
      const { d: _d, ...result } = hit;
      return result;
    }
  }
  return unsnapped(p);
}

/** Within this many degrees a drawn wall counts as horizontal or vertical. */
export const LEVEL_TOL_DEG = 1e-6;

/** The direction constraint a wall's own constraints give it, as an angle option. */
function directionOf(doc: Measurements, wall: string): SnapAngle | null {
  const c = (doc.constraints ?? []).find((x): x is Extract<Constraint, { wall: string }> => "wall" in x && x.wall === wall);
  if (!c) return null;
  if (c.kind === "horizontal") return { deg: 0, label: "0°" };
  if (c.kind === "vertical") return { deg: 90, label: "90°" };
  if (c.kind === "angle") return { deg: 0, label: c.parameter, parameter: c.parameter, plus_deg: c.plus_deg ?? 0 };
  return null;
}

function fromAngle(edge: number, a: SnapAngle): Inferred {
  if (!a.parameter) {
    const deg = ((a.deg % 180) + 180) % 180;
    return { edge, kind: deg === 0 ? "horizontal" : "vertical" };
  }
  return { edge, kind: "angle", parameter: a.parameter, plus_deg: a.plus_deg ?? 0 };
}

/** The constraints a snap implies for the edge `edge` that it ends, drawn from `from` (a node id
 * when the edge starts at one) to the snapped point. The format states a direction, so an angle
 * snap gives horizontal, vertical or angle; a perpendicular foot gives the direction square to
 * the wall's own; and a point on a wall's extension from one of its end nodes gives collinear.
 * Points on a wall split it, which needs no snap constraint. */
export function inferFromSnap(doc: Measurements, edge: number, from: { node?: string; at: Vec2 }, s: SnapResult, walls: Record<string, [string, string]>): Inferred[] {
  if (s.kind === "angle" && s.angle) return [fromAngle(edge, s.angle)];
  const dir = lineAngleDeg(from.at, s.point);
  if (s.kind === "perpendicular" && s.walls[0]) {
    if (angleDiffDeg(dir, 0) <= LEVEL_TOL_DEG) return [{ edge, kind: "horizontal" }];
    if (angleDiffDeg(dir, 90) <= LEVEL_TOL_DEG) return [{ edge, kind: "vertical" }];
    const own = directionOf(doc, s.walls[0]);
    if (!own) return [];
    if (!own.parameter) return [{ edge, kind: own.deg === 0 ? "vertical" : "horizontal" }];
    return [{ edge, kind: "angle", parameter: own.parameter, plus_deg: ((own.plus_deg ?? 0) + 90) % 360 }];
  }
  if (s.kind === "on_wall" && from.node && s.walls[0] && walls[s.walls[0]]?.includes(from.node)) return [{ edge, kind: "collinear", wall: s.walls[0] }];
  return [];
}

/** Sketch constraints of an axis-aligned rectangle drawn p0 → p1 → p2 → p3. */
export function rectangleInferred(): Inferred[] {
  return [
    { edge: 0, kind: "horizontal" },
    { edge: 1, kind: "vertical" },
    { edge: 2, kind: "horizontal" },
    { edge: 3, kind: "vertical" },
  ];
}
