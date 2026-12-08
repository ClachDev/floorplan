// What the plan draws, derived from the document, the solved plan and the check report. Every
// position here is a solved one.

import { add, dist, left, projectT, scale, selfIntersects, signedArea2, sub, unit } from "./geom.js";
import { floorOf } from "./commands.js";
import type { CheckReport, Corner, Field, Measurements, Opening, Plan, PlanFloor, Transform, Vec2 } from "./types.js";

/** black: sigma within complete_sigma; blue: above it, or not known; red: a residual over 3σ. */
export type Tone = "ok" | "uncertain" | "strained";

export const STRAINED_SIGMAS = 3;
/** A side shorter than this, or reversed by less than its sigma, is a stub the solve cannot tell
 * from zero length, not a fold. */
export const FOLD_TOLERANCE = 0.001;

export interface WallView {
  id: string;
  a: Vec2;
  b: Vec2;
  nodes: [string, string];
  /** Solved thickness, metres; 0 for a virtual wall. */
  t: number;
  virtual: boolean;
}

export interface FaceView {
  room: string;
  wall: string;
  /** The room's corners at the wall's ends, in the room's node order. */
  a: Vec2;
  b: Vec2;
  nodes: [string, string];
  length: number;
  /** Check sigma of the side, or the plan's until the check arrives. */
  sigma: number | null;
  measured: boolean;
  tone: Tone;
}

export interface RoomView {
  id: string;
  name: string;
  kind: "indoor" | "outdoor";
  nodes: string[];
  inner: Vec2[];
  area: number;
  /** The solved outline crosses itself or runs the other way from its sketch: a stub wall has
   * folded it. */
  folded: boolean;
}

export interface CornerView extends Corner {
  p: Vec2;
}

export interface DimensionView {
  id: string;
  a: Vec2;
  b: Vec2;
  value: number;
  residual: number | null;
  sigma: number;
  tone: Tone;
}

export interface Scene {
  floor: PlanFloor;
  nodes: Record<string, Vec2>;
  walls: WallView[];
  rooms: RoomView[];
  corners: CornerView[];
  faces: FaceView[];
  dimensions: DimensionView[];
  /** Fitted transform of each image source, by id. */
  transforms: Record<string, Transform>;
}

export const cornerKey = (c: Corner) => `${c.room}@${c.node}`;
export const faceKey = (f: { room: string; wall: string }) => `${f.room}.${f.wall}`;

/** A reading's sigma: its own, or its source's. */
export function readingSigma(doc: Measurements, r: { sigma?: number; source: string }): number | null {
  return r.sigma ?? doc.sources[r.source]?.sigma ?? null;
}

/** Faces and dimensions that strained evidence names, from the check report's labels (written by
 * `crates/solver/src/fit.rs` `origin_label`). */
function strainedNames(report: CheckReport | null): { dims: Set<string>; faces: Set<string> } {
  const dims = new Set<string>();
  const faces = new Set<string>();
  for (const s of report?.strained ?? []) {
    if (s.sigmas <= STRAINED_SIGMAS) continue;
    let m = /^dimension (\S+?):/.exec(s.origin);
    if (m) dims.add(m[1]);
    m = /: segment \d+ on (\S+)$/.exec(s.origin);
    if (m) faces.add(m[1]);
  }
  return { dims, faces };
}

export function buildScene(doc: Measurements, plan: Plan, report: CheckReport | null): Scene {
  const f = floorOf(doc);
  const floor = Object.values(plan.floors)[0];
  const nodes: Record<string, Vec2> = {};
  for (const [id, n] of Object.entries(floor.nodes)) nodes[id] = n.at;
  const thickness = (p?: string) => (p ? (plan.parameters[p]?.value ?? doc.parameters?.[p]?.value ?? doc.parameters?.[p]?.initial ?? 0) : 0);
  const walls: WallView[] = Object.entries(f.walls)
    .filter(([, w]) => nodes[w.nodes[0]] && nodes[w.nodes[1]])
    .map(([id, w]) => ({ id, a: nodes[w.nodes[0]], b: nodes[w.nodes[1]], nodes: w.nodes, t: w.kind === "virtual" ? 0 : thickness(w.thickness), virtual: w.kind === "virtual" }));

  const items = new Map(report?.items.map((i) => [i.id, i]) ?? []);
  const thr = doc.settings.complete_sigma;
  const strained = strainedNames(report);
  const dimensions: DimensionView[] = [];
  const cornerAt = new Map<string, Vec2>();
  const rooms: RoomView[] = [];
  const corners: CornerView[] = [];
  for (const [id, r] of Object.entries(floor.rooms)) {
    r.nodes.forEach((n, k) => {
      if (!r.inner[k]) return;
      cornerAt.set(cornerKey({ room: id, node: n }), r.inner[k]);
      corners.push({ room: id, node: n, p: r.inner[k] });
    });
    const sketch = (f.rooms[id]?.nodes ?? []).map((n) => f.nodes[n]?.at ?? [0, 0]);
    const negative = Object.values(r.sides).some((s) => s.value < -Math.max(s.sigma ?? 0, FOLD_TOLERANCE));
    const turned = Math.sign(signedArea2(sketch)) !== Math.sign(signedArea2(r.inner));
    const distinct = r.inner.filter((p, k) => dist(p, r.inner[(k + 1) % r.inner.length]) > FOLD_TOLERANCE);
    rooms.push({ id, name: r.name, kind: r.kind, nodes: r.nodes, inner: r.inner, area: r.area, folded: negative || turned || selfIntersects(distinct) });
  }

  for (const [id, d] of Object.entries(doc.dimensions ?? {})) {
    const a = cornerAt.get(cornerKey(d.from));
    const b = cornerAt.get(cornerKey(d.to));
    if (!a || !b) continue;
    const residual = plan.dimensions[id]?.residual ?? null;
    const sigma = readingSigma(doc, d) ?? 0.01;
    const over = strained.dims.has(id) || (residual !== null && Math.abs(residual) > STRAINED_SIGMAS * sigma);
    dimensions.push({ id, a, b, value: d.value, residual, sigma, tone: over ? "strained" : "ok" });
  }
  const strainedPairs = new Set(
    dimensions
      .filter((d) => d.tone === "strained")
      .map((d) => {
        const dim = doc.dimensions![d.id];
        return [cornerKey(dim.from), cornerKey(dim.to)].sort().join("|");
      }),
  );

  const faces: FaceView[] = [];
  for (const [id, r] of Object.entries(floor.rooms)) {
    const k = r.nodes.length;
    for (let i = 0; i < k; i++) {
      const [na, nb] = [r.nodes[i], r.nodes[(i + 1) % k]];
      const wall = Object.entries(f.walls).find(([, w]) => (w.nodes[0] === na && w.nodes[1] === nb) || (w.nodes[0] === nb && w.nodes[1] === na))?.[0];
      if (!wall) continue;
      const [a, b] = [r.inner[i], r.inner[(i + 1) % k]];
      if (!a || !b) continue;
      const item = items.get(`side:${id}.${wall}`);
      const side = r.sides[wall];
      const sigma = item?.sigma ?? side?.sigma ?? null;
      const pair = [cornerKey({ room: id, node: na }), cornerKey({ room: id, node: nb })].sort().join("|");
      const red = strained.faces.has(faceKey({ room: id, wall })) || strainedPairs.has(pair);
      const tone: Tone = red ? "strained" : sigma !== null && sigma <= thr ? "ok" : "uncertain";
      faces.push({ room: id, wall, a, b, nodes: [na, nb], length: side?.value ?? dist(a, b), sigma, measured: item?.class === "measured", tone });
    }
  }

  const transforms: Record<string, Transform> = {};
  for (const [id, s] of Object.entries(doc.sources)) {
    const t = plan.sources[id]?.transform ?? s.transform;
    if (t) transforms[id] = t;
  }
  return { floor, nodes, walls, rooms, corners, faces, dimensions, transforms };
}

/** The value a field holds, solved where the plan has it. */
export function fieldValue(doc: Measurements, plan: Plan | null, f: Field | undefined): number | null {
  if (!f) return null;
  if ("parameter" in f) return plan?.parameters[f.parameter]?.value ?? doc.parameters?.[f.parameter]?.value ?? doc.parameters?.[f.parameter]?.initial ?? null;
  return f.value;
}

export interface OpeningSpan {
  /** Along the face of the `from` room, from its corner. */
  start: Vec2;
  end: Vec2;
  /** Across the wall: the centreline cut and the unit normal into the `from` room. */
  cut: [Vec2, Vec2, Vec2, Vec2];
  normal: Vec2;
  wall: WallView;
  /** The node the span starts from, on the centreline. */
  hingeAt: { start: Vec2; end: Vec2 };
}

/** Where an opening sits: measured along its `from` room's face from that room's corner. */
export function openingSpan(doc: Measurements, plan: Plan, scene: Scene, o: Opening): OpeningSpan | null {
  const wall = scene.walls.find((w) => w.id === o.wall);
  const face = scene.faces.find((x) => x.room === o.from.room && x.wall === o.wall);
  if (!wall || !face) return null;
  const [p, q] = face.nodes[0] === o.from.node ? [face.a, face.b] : [face.b, face.a];
  const u = unit(sub(q, p));
  const offset = fieldValue(doc, plan, o.offset) ?? 0;
  const width = fieldValue(doc, plan, o.width) ?? (o.kind === "window" ? 1.2 : 0.8);
  const start = add(p, scale(u, offset));
  const end = add(p, scale(u, offset + width));
  const along = (x: Vec2) => {
    const t = projectT(x, wall.a, wall.b);
    return add(wall.a, scale(sub(wall.b, wall.a), t));
  };
  const [cs, ce] = [along(start), along(end)];
  const n = unit(left(sub(wall.b, wall.a)));
  const inward = Math.sign((p[0] - wall.a[0]) * n[0] + (p[1] - wall.a[1]) * n[1]) || 1;
  const normal = scale(n, inward);
  const h = Math.max(wall.t, 0.02) / 2 + 0.005;
  const cut: [Vec2, Vec2, Vec2, Vec2] = [add(cs, scale(n, h)), add(ce, scale(n, h)), add(ce, scale(n, -h)), add(cs, scale(n, -h))];
  return { start, end, cut, normal, wall, hingeAt: { start: cs, end: ce } };
}

// Image transforms: pixel [column, row from top] to plan, as the solver maps them.

export function pixelToPlan(t: Transform, px: Vec2): Vec2 {
  const r = (t.rotation_deg * Math.PI) / 180;
  const [c, s] = [Math.cos(r), Math.sin(r)];
  const [u, v] = [px[0], -px[1]];
  return [t.offset[0] + t.scale * (c * u - s * v), t.offset[1] + t.scale * (s * u + c * v)];
}

export function planToPixel(t: Transform, p: Vec2): Vec2 {
  const r = (t.rotation_deg * Math.PI) / 180;
  const [c, s] = [Math.cos(r), Math.sin(r)];
  const [x, y] = [(p[0] - t.offset[0]) / t.scale, (p[1] - t.offset[1]) / t.scale];
  return [c * x + s * y, -(-s * x + c * y)];
}

/** The transform after scaling about `fixed` so that pixels `a` and `b` lie `metres` apart. */
export function scaledFromTwoPoints(t: Transform, a: Vec2, b: Vec2, metres: number, fixed: Vec2 = a): Transform {
  const px = dist(a, b);
  if (!(px > 0) || !(metres > 0)) return t;
  const at = pixelToPlan(t, fixed);
  const next: Transform = { rotation_deg: t.rotation_deg, scale: metres / px, offset: [0, 0] };
  const moved = pixelToPlan(next, fixed);
  next.offset = [at[0] - moved[0], at[1] - moved[1]];
  return next;
}

/** A plan view: plan (x, y) lands at screen (x·k + tx, −y·k + ty). */
export interface View {
  k: number;
  tx: number;
  ty: number;
}

/** SVG `matrix(a b c d e f)` drawing an image's pixels on screen through its transform. */
export function imageMatrix(t: Transform, v: View): number[] {
  const r = (t.rotation_deg * Math.PI) / 180;
  const ks = v.k * t.scale;
  return [ks * Math.cos(r), -ks * Math.sin(r), ks * Math.sin(r), ks * Math.cos(r), v.k * t.offset[0] + v.tx, -v.k * t.offset[1] + v.ty];
}

export function formatCm(m: number, digits = 1): string {
  return (m * 100).toFixed(digits);
}

/** Greedy label placement: a label is drawn only where it overlaps none drawn before it. */
export class Labeller {
  private boxes: [number, number, number, number][] = [];

  /** Reserves a screen box centred on `c`; false when it would overlap one already placed. */
  place(c: Vec2, w: number, h: number): boolean {
    const box: [number, number, number, number] = [c[0] - w / 2, c[1] - h / 2, c[0] + w / 2, c[1] + h / 2];
    for (const b of this.boxes) if (box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1]) return false;
    this.boxes.push(box);
    return true;
  }
}
