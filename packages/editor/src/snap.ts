// Snapping: the point a cursor lands on, what it matched, and the constraint the match implies.

import { add, angleDiffDeg, dist, distToSegment, lineAngleDeg, lineIntersection, mid, projectOnLine, projectT, rotate, scale, sub } from "./geom.js";
import { nearestGridPoint, type Grid } from "./grid.js";
import type { Inferred } from "./commands.js";
import type { Measurements, Vec2 } from "./types.js";

/** Snap targets in priority order. */
export const SNAP_KINDS = ["corner", "midpoint", "intersection", "perpendicular", "on_face", "angle", "segment", "grid"] as const;
export type SnapKind = (typeof SNAP_KINDS)[number];
export type SnapTargets = Record<SnapKind, boolean>;

export const ALL_TARGETS: SnapTargets = Object.fromEntries(SNAP_KINDS.map((k) => [k, true])) as SnapTargets;

/** Snap radius in screen pixels. */
export const SNAP_RADIUS_PX = { mouse: 8, touch: 20 };

export interface SnapFace {
  id: string;
  a: Vec2;
  b: Vec2;
}

/** A direction an edge may snap to: 0 and 90 degrees become horizontal and vertical, an angle
 * parameter an angle constraint. */
export interface SnapAngle {
  deg: number;
  label: string;
  param?: string;
}

export interface SnapContext {
  corners: { id: string; p: Vec2 }[];
  faces: SnapFace[];
  angles: SnapAngle[];
  /** Occupancy-map wall segments in plan metres. */
  segments: { a: Vec2; b: Vec2 }[];
  grid: Grid | null;
  /** The previous point of the edge being drawn. */
  anchor: Vec2 | null;
  /** Snap radius in plan metres. */
  radius: number;
  targets: SnapTargets;
  /** How far past its ends a face's line still snaps, metres. */
  extension?: number;
}

export interface SnapResult {
  point: Vec2;
  kind: SnapKind | null;
  corner?: string;
  /** Faces the point lies on. */
  faces: string[];
  angle?: SnapAngle;
  /** Dashed inference lines to draw, plan metres. */
  guides: [Vec2, Vec2][];
}

const none = (p: Vec2): SnapResult => ({ point: p, kind: null, faces: [], guides: [] });

/** The angle options for the document: 0, 90, and each degree parameter and its +90. */
export function snapAngles(doc: Measurements, solved?: Record<string, { value: number | null }>): SnapAngle[] {
  const out: SnapAngle[] = [
    { deg: 0, label: "0°" },
    { deg: 90, label: "90°" },
  ];
  for (const [name, p] of Object.entries(doc.parameters)) {
    if (p.unit !== "deg") continue;
    const v = solved?.[name]?.value ?? p.prior ?? p.initial;
    if (v === undefined || v === null) continue;
    out.push({ deg: v, label: name, param: name }, { deg: v + 90, label: `${name}+90`, param: `${name}+90` });
  }
  return out;
}

function nearFaceLine(p: Vec2, f: SnapFace, ctx: SnapContext): boolean {
  const ext = ctx.extension ?? 1;
  return dist(p, projectOnLine(p, f.a, f.b)) <= ctx.radius && distToSegment(p, f.a, f.b) <= ext + ctx.radius;
}

function nearerEnd(p: Vec2, f: SnapFace): Vec2 {
  return dist(p, f.a) < dist(p, f.b) ? f.a : f.b;
}

type Candidate = SnapResult & { d: number };

function best(cands: Candidate[], r: number): Candidate | null {
  let out: Candidate | null = null;
  for (const c of cands) if (c.d <= r && (!out || c.d < out.d)) out = c;
  return out;
}

const finders: Record<SnapKind, (p: Vec2, ctx: SnapContext) => Candidate | null> = {
  corner: (p, ctx) =>
    best(
      ctx.corners.map((c) => ({ point: c.p, kind: "corner", corner: c.id, faces: [], guides: [], d: dist(p, c.p) })),
      ctx.radius,
    ),
  midpoint: (p, ctx) =>
    best(
      ctx.faces.map((f) => {
        const m = mid(f.a, f.b);
        return { point: m, kind: "midpoint", faces: [], guides: [[f.a, f.b]], d: dist(p, m) };
      }),
      ctx.radius,
    ),
  intersection: (p, ctx) => {
    const near = ctx.faces.filter((f) => nearFaceLine(p, f, ctx));
    const cands: Candidate[] = [];
    for (let i = 0; i < near.length; i++)
      for (let j = i + 1; j < near.length; j++) {
        const [f, g] = [near[i], near[j]];
        const x = lineIntersection(f.a, f.b, g.a, g.b);
        if (!x) continue;
        cands.push({ point: x, kind: "intersection", faces: [f.id, g.id], guides: [[nearerEnd(x, f), x], [nearerEnd(x, g), x]], d: dist(p, x) });
      }
    return best(cands, ctx.radius);
  },
  perpendicular: (p, ctx) => {
    const anchor = ctx.anchor;
    if (!anchor) return null;
    const cands: Candidate[] = [];
    for (const f of ctx.faces) {
      const foot = projectOnLine(anchor, f.a, f.b);
      if (dist(anchor, foot) <= ctx.radius || distToSegment(foot, f.a, f.b) > (ctx.extension ?? 1)) continue;
      cands.push({ point: foot, kind: "perpendicular", faces: [f.id], guides: [[anchor, foot], [nearerEnd(foot, f), foot]], d: dist(p, foot) });
    }
    return best(cands, ctx.radius);
  },
  on_face: (p, ctx) =>
    best(
      ctx.faces
        .filter((f) => nearFaceLine(p, f, ctx))
        .map((f) => {
          const q = projectOnLine(p, f.a, f.b);
          const t = projectT(q, f.a, f.b);
          const guides: [Vec2, Vec2][] = t < 0 || t > 1 ? [[nearerEnd(q, f), q]] : [];
          return { point: q, kind: "on_face", faces: [f.id], guides, d: dist(p, q) };
        }),
      ctx.radius,
    ),
  angle: (p, ctx) => {
    const anchor = ctx.anchor;
    if (!anchor || dist(p, anchor) < ctx.radius) return null;
    const cands: Candidate[] = ctx.angles.map((a) => {
      const u = rotate([1, 0], a.deg);
      const q = add(anchor, scale(u, (p[0] - anchor[0]) * u[0] + (p[1] - anchor[1]) * u[1]));
      return { point: q, kind: "angle", faces: [], angle: a, guides: [[anchor, add(q, scale(sub(q, anchor), 0.25))]], d: dist(p, q) };
    });
    const hit = best(cands, ctx.radius);
    if (!hit) return null;
    // Where the angle line crosses a nearby face, land on the face too.
    for (const f of ctx.faces) {
      if (!nearFaceLine(p, f, ctx)) continue;
      const x = lineIntersection(anchor, hit.point, f.a, f.b);
      if (x && dist(p, x) <= ctx.radius) return { ...hit, point: x, faces: [f.id], guides: [...hit.guides, [nearerEnd(x, f), x]], d: dist(p, x) };
    }
    return hit;
  },
  segment: (p, ctx) =>
    best(
      ctx.segments.map((s) => {
        const t = Math.max(0, Math.min(1, projectT(p, s.a, s.b)));
        const q: Vec2 = [s.a[0] + (s.b[0] - s.a[0]) * t, s.a[1] + (s.b[1] - s.a[1]) * t];
        return { point: q, kind: "segment", faces: [], guides: [[s.a, s.b]], d: dist(p, q) };
      }),
      ctx.radius,
    ),
  grid: (p, ctx) => {
    if (!ctx.grid) return null;
    const q = nearestGridPoint(p, ctx.grid);
    return { point: q, kind: "grid", faces: [], guides: [], d: 0 };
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
  return none(p);
}

/** Tolerance, in degrees, within which an unsnapped closing edge still takes an angle. */
export const CLOSE_ANGLE_TOL = 0.5;

/** The constraints a drawn room's snaps imply. `snaps[i]` is the snap that placed point i; edge
 * i runs from point i to point i + 1 and its angle came from the snap that placed point i + 1. A
 * closing edge that runs within `CLOSE_ANGLE_TOL` of an angle option takes it as well. Two points
 * of one edge on one face become a collinear constraint instead of two point-on-face ones. */
export function inferConstraints(points: Vec2[], snaps: (SnapResult | null)[], angles: SnapAngle[]): Inferred[] {
  const n = points.length;
  const out: Inferred[] = [];
  const angleInferred = (edge: number, a: SnapAngle): Inferred => {
    const deg = ((a.deg % 180) + 180) % 180;
    if (!a.param && deg === 0) return { kind: "horizontal", edge };
    if (!a.param && deg === 90) return { kind: "vertical", edge };
    return { kind: "angle", edge, param: a.param! };
  };
  for (let i = 1; i < n; i++) {
    const a = snaps[i]?.angle;
    if (snaps[i]?.kind === "angle" && a) out.push(angleInferred(i - 1, a));
  }
  const closing = lineAngleDeg(points[n - 1], points[0]);
  const fit = angles.find((a) => angleDiffDeg(closing, a.deg) <= CLOSE_ANGLE_TOL);
  if (fit) out.push(angleInferred(n - 1, fit));

  const onFace = points.map((_, i) => {
    const s = snaps[i];
    return s && s.kind !== "corner" && s.kind !== "midpoint" ? s.faces : [];
  });
  const paired = new Set<string>();
  for (let e = 0; e < n; e++) {
    const j = (e + 1) % n;
    for (const f of onFace[e]) {
      if (onFace[j].includes(f)) {
        out.push({ kind: "collinear", edge: e, face: f });
        paired.add(`${e}|${f}`).add(`${j}|${f}`);
      }
    }
  }
  onFace.forEach((faces, i) => {
    for (const f of faces) if (!paired.has(`${i}|${f}`)) out.push({ kind: "point_on_face", point: i, face: f });
  });
  return out;
}
