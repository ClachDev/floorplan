// Edits to measurements.json. Each command takes a document and returns a new one, leaving its
// input untouched, so History can undo and redo by snapshot. A command that cannot apply throws
// CommandError. The result keeps every reference resolvable: deleting a thing deletes what refers
// to it.

import { angleDiffDeg, dist, lineAngleDeg, projectT, segmentCrossing, signedArea2 } from "./geom.js";
import type {
  Constraint,
  ConstraintList,
  Corner,
  Dimension,
  Face,
  Field,
  Floor,
  ImageKind,
  Measurements,
  Opening,
  OpeningKind,
  Parameter,
  Pick as ImagePick,
  Room,
  Segment,
  Source,
  SourceKind,
  Transform,
  Vec2,
  Wall,
} from "./types.js";

export class CommandError extends Error {}

/** Display positions of nodes, by id: the solved plan, or the sketch before a solve. */
export type Positions = Record<string, Vec2>;

/** Defaults of a new home: the design's 5 cm completeness threshold and 2 mm constraint sigma. */
export const NEW_HOME = {
  settings: { complete_sigma: 0.05, constraint_sigma: 0.002 },
  thickness: { value: 0.1, sigma: 0.05 },
  height: { value: 2.5, sigma: 0.1 },
};

/** Sigma of a source the editor creates, by kind: a tape's centimetre; the solver's 1 m sketch
 * prior for values placed by eye. */
const SOURCE_SIGMA: Partial<Record<SourceKind, number>> = { tape: 0.01, sketch: 1 };

/** Two points closer than this, in metres, are one point. */
export const SAME_POINT = 1e-6;
/** Sketch positions are guesses, not readings; they are written to the millimetre. */
export const mm = (p: Vec2): Vec2 => [Math.round(p[0] * 1000) / 1000 || 0, Math.round(p[1] * 1000) / 1000 || 0];
/** A node within this many metres of a wall's centreline lies on it. */
export const ON_LINE = 1e-4;

const ID = /^[a-z][a-z0-9_]*$/;

const clone = <T>(x: T): T => structuredClone(x);

export function isId(s: string): boolean {
  return ID.test(s);
}

/** `stem` reduced to an id: lower case, letters, digits and underscores, starting with a letter. */
export function slug(stem: string): string {
  const s = stem
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^[^a-z]+/, "")
    .replace(/_+$/, "");
  return s;
}

/** The first of `stem`, `stem2`, `stem3`, … that `taken` refuses; `numbered` starts at `stem1`. */
export function uniqueId(stem: string, taken: (id: string) => boolean, numbered = false): string {
  const base = slug(stem) || "x";
  if (!numbered && !taken(base)) return base;
  for (let i = numbered ? 1 : 2; ; i++) {
    const id = `${base}${i}`;
    if (!taken(id)) return id;
  }
}

export type IdKind = "node" | "wall" | "room" | "opening" | "dimension" | "parameter" | "source" | "floor";

/** Ids in use for one kind, across the home. */
export function idsOf(doc: Measurements, kind: IdKind): Set<string> {
  const floors = Object.values(doc.floors);
  const keys = (r: Record<string, unknown> | undefined) => Object.keys(r ?? {});
  switch (kind) {
    case "node":
      return new Set(floors.flatMap((f) => keys(f.nodes)));
    case "wall":
      return new Set(floors.flatMap((f) => keys(f.walls)));
    case "room":
      return new Set(floors.flatMap((f) => keys(f.rooms)));
    case "opening":
      return new Set(floors.flatMap((f) => keys(f.openings)));
    case "dimension":
      return new Set(keys(doc.dimensions));
    case "parameter":
      return new Set(keys(doc.parameters));
    case "source":
      return new Set(keys(doc.sources));
    case "floor":
      return new Set(keys(doc.floors));
  }
}

const STEMS: Record<"node" | "wall" | "dimension", string> = { node: "n", wall: "w", dimension: "d" };

export function newId(doc: Measurements, kind: "node" | "wall" | "dimension"): string {
  const used = idsOf(doc, kind);
  return uniqueId(STEMS[kind], (x) => used.has(x), true);
}

/** The home's floor. The format holds one until the solver handles several. */
export function floorOf(doc: Measurements): Floor {
  const f = Object.values(doc.floors)[0];
  if (!f) throw new CommandError("the home has no floor");
  return f;
}

export function floorId(doc: Measurements): string {
  return Object.keys(doc.floors)[0];
}

/** Removes keys whose value is undefined, and optional containers left empty. */
export function prune(doc: Measurements): Measurements {
  const strip = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(strip);
    else if (v && typeof v === "object")
      for (const [k, x] of Object.entries(v)) {
        if (x === undefined) delete (v as Record<string, unknown>)[k];
        else strip(x);
      }
  };
  strip(doc);
  const empty = (x: unknown) => x !== undefined && (Array.isArray(x) ? x.length === 0 : Object.keys(x as object).length === 0);
  for (const k of ["constraints", "candidates", "dimensions", "parameters"] as const) if (empty(doc[k])) delete doc[k];
  for (const f of Object.values(doc.floors)) if (empty(f.openings)) delete f.openings;
  for (const s of Object.values(doc.sources)) {
    if (empty(s.picks)) delete s.picks;
    if (empty(s.segments)) delete s.segments;
  }
  return doc;
}

// Sources and parameters

/** A source of `kind`: the one named after the kind, else the first of that kind, else a new one
 * named after the kind. */
export function ensureSource(doc: Measurements, kind: SourceKind): string {
  if (doc.sources[kind]?.kind === kind) return kind;
  const found = Object.entries(doc.sources).find(([, s]) => s.kind === kind);
  if (found) return found[0];
  const id = uniqueId(kind, (x) => !!doc.sources[x]);
  const s: Source = { kind };
  if (SOURCE_SIGMA[kind] !== undefined) s.sigma = SOURCE_SIGMA[kind];
  doc.sources[id] = s;
  return id;
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** The tape source for readings taken on `day`: a tape source dated that day, else a new one with
 * that date and the sigma of the latest tape source. */
export function tapeSourceFor(doc: Measurements, day: Date): string {
  const iso = isoDay(day);
  const tapes = Object.entries(doc.sources).filter(([, s]) => s.kind === "tape");
  const today = tapes.find(([, s]) => s.date?.slice(0, 10) === iso);
  if (today) return today[0];
  const latest = tapes.filter(([, s]) => s.sigma !== undefined).sort((a, b) => (a[1].date ?? "").localeCompare(b[1].date ?? "")).at(-1);
  const stem = tapes.length || doc.sources.tape ? `tape_${iso.replace(/-/g, "_")}` : "tape";
  const id = uniqueId(stem, (x) => !!doc.sources[x]);
  doc.sources[id] = { kind: "tape", date: iso, sigma: latest?.[1].sigma ?? SOURCE_SIGMA.tape };
  return id;
}

/** The thickness most walls use; null when no wall has one. */
export function commonThickness(doc: Measurements): string | null {
  const count = new Map<string, number>();
  for (const w of Object.values(floorOf(doc).walls)) if (w.thickness) count.set(w.thickness, (count.get(w.thickness) ?? 0) + 1);
  let best: string | null = null;
  for (const [t, n] of count) if (best === null || n > count.get(best)!) best = t;
  return best;
}

/** The thickness for a new wall: the one most walls use, else a new assumed parameter. */
function thicknessFor(doc: Measurements): string {
  const t = commonThickness(doc);
  if (t) return t;
  const source = ensureSource(doc, "assumed");
  const id = uniqueId("thickness", (x) => !!doc.parameters?.[x], true);
  doc.parameters = { ...doc.parameters, [id]: { ...NEW_HOME.thickness, source } };
  return id;
}

export function setParameter(doc: Measurements, id: string, p: Parameter): Measurements {
  const d = clone(doc);
  if (!isId(id)) throw new CommandError(`parameter id ${id} must match ${ID.source}`);
  d.parameters = { ...d.parameters, [id]: p };
  return prune(d);
}

/** Adds a parameter under a new id from `stem`; returns the document and the id. */
export function addParameter(doc: Measurements, stem: string, p: Parameter): { doc: Measurements; id: string } {
  const id = uniqueId(stem, (x) => !!doc.parameters?.[x]);
  return { doc: setParameter(doc, id, p), id };
}

/** Records a reading of a parameter, taken with `source`. */
export function readParameter(doc: Measurements, id: string, value: number, source: string, sigma?: number): Measurements {
  const p = doc.parameters?.[id];
  if (!p) throw new CommandError(`unknown parameter ${id}`);
  const { initial, unit, note } = p;
  return setParameter(doc, id, { value, ...(sigma !== undefined ? { sigma } : {}), source, initial, unit, note });
}

// Home

/** A new home: one floor, its origin node at [0, 0], an assumed height parameter, and the image
 * sources placed before it existed. Its first wall adds an assumed thickness. */
export function newHome(opts: { name?: string; sources?: Record<string, Source> } = {}): Measurements {
  const doc: Measurements = {
    name: opts.name ?? "New home",
    origin: "n1",
    settings: { ...NEW_HOME.settings },
    sources: { ...clone(opts.sources ?? {}) },
    parameters: {},
    floors: {},
  };
  const assumed = ensureSource(doc, "assumed");
  const height = uniqueId("height", (x) => !!doc.parameters![x], true);
  doc.parameters![height] = { ...NEW_HOME.height, source: assumed };
  doc.floors.floor1 = { name: "Floor 1", elevation: 0, height, nodes: { n1: { at: [0, 0] } }, walls: {}, rooms: {} };
  return doc;
}

export function setHome(doc: Measurements, patch: { name?: string; complete_sigma?: number; constraint_sigma?: number }): Measurements {
  const d = clone(doc);
  if (patch.name !== undefined) d.name = patch.name;
  if (patch.complete_sigma !== undefined) d.settings.complete_sigma = patch.complete_sigma;
  if (patch.constraint_sigma !== undefined) d.settings.constraint_sigma = patch.constraint_sigma;
  return d;
}

/** Moves every node and every image transform by `delta`. */
function translate(d: Measurements, delta: Vec2): void {
  for (const f of Object.values(d.floors)) for (const n of Object.values(f.nodes)) n.at = mm([n.at[0] + delta[0], n.at[1] + delta[1]]);
  for (const s of Object.values(d.sources)) if (s.transform) s.transform.offset = [s.transform.offset[0] + delta[0], s.transform.offset[1] + delta[1]];
}

/** Makes `node` the origin, moving the sketch and the image transforms so it sits at [0, 0]. */
function reorigin(d: Measurements, node: string): Vec2 {
  const at = floorOf(d).nodes[node].at;
  const delta: Vec2 = [-at[0], -at[1]];
  d.origin = node;
  translate(d, delta);
  floorOf(d).nodes[node].at = [0, 0];
  return delta;
}

/** Sets a node's sketch position. Moving the origin moves the rest of the sketch the other way,
 * since the origin is held at [0, 0]; `shift` is that move. */
export function moveNode(doc: Measurements, node: string, at: Vec2): { doc: Measurements; shift: Vec2 } {
  const d = clone(doc);
  const f = floorOf(d);
  if (!f.nodes[node]) throw new CommandError(`unknown node ${node}`);
  if (node !== d.origin) {
    f.nodes[node].at = mm(at);
    return { doc: d, shift: [0, 0] };
  }
  const shift: Vec2 = [-at[0], -at[1]];
  translate(d, shift);
  f.nodes[node].at = [0, 0];
  return { doc: d, shift };
}

// Walls

/** The wall joining two nodes. */
export function wallBetween(f: Floor, a: string, b: string): string | null {
  for (const [id, w] of Object.entries(f.walls)) if ((w.nodes[0] === a && w.nodes[1] === b) || (w.nodes[0] === b && w.nodes[1] === a)) return id;
  return null;
}

/** Walls ending at a node. */
export function wallsAt(f: Floor, node: string): string[] {
  return Object.entries(f.walls)
    .filter(([, w]) => w.nodes.includes(node))
    .map(([id]) => id);
}

/** Whether a wall joins two consecutive nodes of a room. */
export function borders(r: Room, w: Wall): boolean {
  const k = r.nodes.length;
  for (let i = 0; i < k; i++) {
    const [a, b] = [r.nodes[i], r.nodes[(i + 1) % k]];
    if ((w.nodes[0] === a && w.nodes[1] === b) || (w.nodes[0] === b && w.nodes[1] === a)) return true;
  }
  return false;
}

/** The rooms a wall borders. */
export function roomsOf(f: Floor, wall: string): string[] {
  const w = f.walls[wall];
  return Object.entries(f.rooms)
    .filter(([, r]) => w && borders(r, w))
    .map(([id]) => id);
}

const sketchSource = (d: Measurements) => ensureSource(d, "sketch");

function addConstraintTo(d: Measurements, list: ConstraintList, c: Constraint): void {
  const why = constraintConflict(d[list] ?? [], c);
  if (why) throw new CommandError(why);
  d[list] = [...(d[list] ?? []), c];
}

/** Splits `wall` at `node`, which lies on it. The half at the wall's first node keeps the id; the
 * other half is a new wall with the same thickness, kind and beyond, held in line by a collinear
 * constraint from the sketch. Rooms take the node into their loop, and an opening follows the
 * half that holds its `from` node. Returns the new wall. */
export function splitWallAt(d: Measurements, wall: string, node: string): string {
  const f = floorOf(d);
  const w = f.walls[wall];
  if (!w) throw new CommandError(`unknown wall ${wall}`);
  const [a, b] = w.nodes;
  if (node === a || node === b) throw new CommandError(`node ${node} is an end of wall ${wall}`);
  const other = newId(d, "wall");
  const half: Wall = { nodes: [node, b] };
  if (w.thickness) half.thickness = w.thickness;
  if (w.kind) half.kind = w.kind;
  if (w.beyond) half.beyond = w.beyond;
  f.walls[wall] = { ...w, nodes: [a, node] };
  f.walls[other] = half;
  for (const r of Object.values(f.rooms)) {
    const k = r.nodes.length;
    for (let i = 0; i < k; i++) {
      const [p, q] = [r.nodes[i], r.nodes[(i + 1) % k]];
      if ((p === a && q === b) || (p === b && q === a)) {
        r.nodes.splice(i + 1, 0, node);
        break;
      }
    }
  }
  for (const o of Object.values(f.openings ?? {})) {
    if (o.wall !== wall) continue;
    if (o.from.node === b) o.wall = other;
    if (o.hinge === (o.wall === wall ? b : a)) o.hinge = node;
  }
  addConstraintTo(d, "constraints", { kind: "collinear", walls: [wall, other], source: sketchSource(d) });
  return other;
}

/** Splits `wall` at a new node at `at`; returns the document, the node and the new wall. */
export function splitWall(doc: Measurements, wall: string, at: Vec2): { doc: Measurements; node: string; wall: string } {
  const d = clone(doc);
  const node = newId(d, "node");
  floorOf(d).nodes[node] = { at: mm(at) };
  const other = splitWallAt(d, wall, node);
  return { doc: prune(d), node, wall: other };
}

/** A point of a drawn path: an existing node, or a position. */
export interface PathPoint {
  node?: string;
  at: Vec2;
}

/** A constraint a snap implies for the drawn edge that ends at the point it placed. */
export type Inferred =
  | { edge: number; kind: "horizontal" | "vertical" }
  | { edge: number; kind: "angle"; parameter: string; plus_deg: number }
  | { edge: number; kind: "collinear"; wall: string };

/** Adds walls along a path, node to node, closing it back to the first point when `closed`.
 * Points that land on an existing node take it. A point on an existing wall splits that wall.
 * An edge that passes through existing nodes or crosses existing walls is split there, sharing
 * existing walls where it runs along them; its new pieces are held collinear. New walls take the
 * thickness most walls use. `inferred` constraints come from the sketch and go on the first new
 * piece of their edge. `positions` are where the user sees the nodes. */
export function addPath(
  doc: Measurements,
  positions: Positions,
  points: PathPoint[],
  opts: { closed?: boolean; inferred?: Inferred[] } = {},
): { doc: Measurements; nodes: string[]; walls: string[] } {
  if (points.length < 2) throw new CommandError("a wall needs two points");
  const d = clone(doc);
  const f = floorOf(d);
  const pos: Positions = { ...positions };
  for (const [id, n] of Object.entries(f.nodes)) pos[id] ??= n.at;
  let thick: string | null = null;
  const thickness = () => (thick ??= thicknessFor(d));

  const nodeAt = (p: PathPoint): string => {
    if (p.node && f.nodes[p.node]) return p.node;
    for (const [id, q] of Object.entries(pos)) if (f.nodes[id] && dist(q, p.at) < SAME_POINT) return id;
    const id = newId(d, "node");
    f.nodes[id] = { at: mm(p.at) };
    pos[id] = p.at;
    for (const [wid, w] of Object.entries(f.walls)) {
      const [a, b] = [pos[w.nodes[0]], pos[w.nodes[1]]];
      const t = projectT(p.at, a, b);
      const along = dist(a, b);
      if (t * along > SAME_POINT && (1 - t) * along > SAME_POINT && distToLineAt(p.at, a, b, t) < ON_LINE) splitWallAt(d, wid, id);
    }
    return id;
  };

  const ends = points.map(nodeAt);
  const created: string[] = [];
  const firstNew = new Map<number, string>();
  const edges = opts.closed ? ends.length : ends.length - 1;
  for (let e = 0; e < edges; e++) {
    const [a, b] = [ends[e], ends[(e + 1) % ends.length]];
    if (a === b) continue;
    const [pa, pb] = [pos[a], pos[b]];
    const length = dist(pa, pb);
    const stops: { t: number; node: string }[] = [];
    for (const [id, q] of Object.entries(pos)) {
      if (id === a || id === b || !f.nodes[id]) continue;
      const t = projectT(q, pa, pb);
      if (t * length > SAME_POINT && (1 - t) * length > SAME_POINT && distToLineAt(q, pa, pb, t) < ON_LINE) stops.push({ t, node: id });
    }
    for (const [wid, w] of Object.entries(f.walls)) {
      if (w.nodes.includes(a) || w.nodes.includes(b) || stops.some((s) => w.nodes.includes(s.node))) continue;
      const x = segmentCrossing(pa, pb, pos[w.nodes[0]], pos[w.nodes[1]]);
      if (!x) continue;
      const wl = dist(pos[w.nodes[0]], pos[w.nodes[1]]);
      if (x.t * length <= SAME_POINT || (1 - x.t) * length <= SAME_POINT || x.u * wl <= SAME_POINT || (1 - x.u) * wl <= SAME_POINT) continue;
      const id = newId(d, "node");
      f.nodes[id] = { at: mm(x.at) };
      pos[id] = x.at;
      splitWallAt(d, wid, id);
      stops.push({ t: x.t, node: id });
    }
    stops.sort((x, y) => x.t - y.t);
    const chain = [a, ...stops.map((s) => s.node), b];
    let previousNew: string | null = null;
    for (let i = 0; i + 1 < chain.length; i++) {
      const [p, q] = [chain[i], chain[i + 1]];
      if (wallBetween(f, p, q)) {
        previousNew = null;
        continue;
      }
      const id = newId(d, "wall");
      f.walls[id] = { nodes: [p, q], thickness: thickness() };
      created.push(id);
      if (!firstNew.has(e)) firstNew.set(e, id);
      if (previousNew) addConstraintTo(d, "constraints", { kind: "collinear", walls: [previousNew, id], source: sketchSource(d) });
      previousNew = id;
    }
  }

  for (const inf of opts.inferred ?? []) {
    const wall = firstNew.get(inf.edge);
    if (!wall) continue;
    const source = sketchSource(d);
    const c: Constraint =
      inf.kind === "collinear"
        ? { kind: "collinear", walls: [inf.wall, wall], source }
        : inf.kind === "angle"
          ? { kind: "angle", wall, parameter: inf.parameter, ...(inf.plus_deg ? { plus_deg: inf.plus_deg } : {}), source }
          : { kind: inf.kind, wall, source };
    if (inf.kind === "collinear" && f.walls[inf.wall]?.thickness !== f.walls[wall].thickness) continue;
    if (!constraintConflict(d.constraints ?? [], c)) d.constraints = [...(d.constraints ?? []), c];
  }
  return { doc: prune(d), nodes: ends, walls: created };
}

function distToLineAt(p: Vec2, a: Vec2, b: Vec2, t: number): number {
  return dist(p, [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
}

export function updateWall(doc: Measurements, id: string, patch: { thickness?: string; virtual?: boolean; beyond?: Wall["beyond"] | null; note?: string | null }): Measurements {
  const d = clone(doc);
  const w = floorOf(d).walls[id];
  if (!w) throw new CommandError(`unknown wall ${id}`);
  if (patch.virtual === true) {
    w.kind = "virtual";
    delete w.thickness;
  } else if (patch.virtual === false) {
    delete w.kind;
    w.thickness ??= patch.thickness ?? thicknessFor(d);
  }
  if (patch.thickness !== undefined && w.kind !== "virtual") w.thickness = patch.thickness;
  if (patch.beyond === null) delete w.beyond;
  else if (patch.beyond !== undefined) w.beyond = patch.beyond;
  if (patch.note === null || patch.note === "") delete w.note;
  else if (patch.note !== undefined) w.note = patch.note;
  return prune(d);
}

// Deletion

const sameCorner = (a: Corner, b: Corner) => a.room === b.room && a.node === b.node;
const sameFace = (a: Face, b: Face) => a.room === b.room && a.wall === b.wall;

function constraintWalls(c: Constraint): string[] {
  switch (c.kind) {
    case "horizontal":
    case "vertical":
    case "angle":
      return [c.wall];
    case "collinear":
      return [...c.walls];
    case "flush":
      return c.faces.map((x) => x.wall);
  }
}

function constraintRooms(c: Constraint): string[] {
  return c.kind === "flush" ? c.faces.map((x) => x.room) : [];
}

function dropConstraints(d: Measurements, drop: (c: Constraint) => boolean): void {
  for (const list of ["constraints", "candidates"] as const) if (d[list]) d[list] = d[list]!.filter((c) => !drop(c));
}

function removeRooms(d: Measurements, ids: Set<string>): void {
  if (!ids.size) return;
  const f = floorOf(d);
  for (const id of ids) delete f.rooms[id];
  for (const [id, dim] of Object.entries(d.dimensions ?? {})) if (ids.has(dim.from.room) || ids.has(dim.to.room)) delete d.dimensions![id];
  for (const [id, o] of Object.entries(f.openings ?? {})) {
    if (ids.has(o.from.room)) delete f.openings![id];
    else if (o.into && ids.has(o.into)) delete o.into;
  }
  dropConstraints(d, (c) => constraintRooms(c).some((r) => ids.has(r)));
  for (const s of Object.values(d.sources)) {
    if (s.picks) s.picks = s.picks.filter((p) => !(p.at.room && ids.has(p.at.room)));
    if (s.segments) s.segments = s.segments.filter((x) => !ids.has(x.face.room));
  }
}

function removeWalls(d: Measurements, ids: Set<string>): void {
  if (!ids.size) return;
  const f = floorOf(d);
  const rooms = new Set(Object.entries(f.rooms).filter(([, r]) => [...ids].some((w) => borders(r, f.walls[w]))).map(([id]) => id));
  removeRooms(d, rooms);
  for (const id of ids) delete f.walls[id];
  for (const [id, o] of Object.entries(f.openings ?? {})) if (ids.has(o.wall)) delete f.openings![id];
  dropConstraints(d, (c) => constraintWalls(c).some((w) => ids.has(w)));
  for (const s of Object.values(d.sources)) if (s.segments) s.segments = s.segments.filter((x) => !ids.has(x.face.wall));
}

/** Removes a node, with what refers to it. The origin passes to the first node left. */
function removeNode(d: Measurements, node: string): void {
  const f = floorOf(d);
  delete f.nodes[node];
  for (const [id, dim] of Object.entries(d.dimensions ?? {})) if (dim.from.node === node || dim.to.node === node) delete d.dimensions![id];
  for (const s of Object.values(d.sources)) if (s.picks) s.picks = s.picks.filter((p) => p.at.node !== node);
  if (d.origin === node) {
    const next = Object.keys(f.nodes)[0];
    if (!next) throw new CommandError("a home keeps at least one node, its origin");
    reorigin(d, next);
  }
}

/** Removes nodes no wall ends at, except the origin. */
function removeLoose(d: Measurements, candidates: Iterable<string>): void {
  const f = floorOf(d);
  for (const n of candidates) if (f.nodes[n] && n !== d.origin && wallsAt(f, n).length === 0) removeNode(d, n);
}

export function deleteWall(doc: Measurements, id: string): Measurements {
  const d = clone(doc);
  const f = floorOf(d);
  const w = f.walls[id];
  if (!w) throw new CommandError(`unknown wall ${id}`);
  removeWalls(d, new Set([id]));
  removeLoose(d, w.nodes);
  return prune(d);
}

/** Two walls at a node that are halves of one wall: one thickness and kind, and in line, by a
 * collinear constraint between them or within 1 degree at `positions`. */
function inLinePair(d: Measurements, node: string, positions: Positions): [string, string] | null {
  const f = floorOf(d);
  const at = wallsAt(f, node);
  if (at.length !== 2) return null;
  const [w1, w2] = at.map((w) => f.walls[w]);
  if (w1.thickness !== w2.thickness || w1.kind !== w2.kind) return null;
  const held = (d.constraints ?? []).some((c) => c.kind === "collinear" && c.walls.includes(at[0]) && c.walls.includes(at[1]));
  const far = (w: Wall) => (w.nodes[0] === node ? w.nodes[1] : w.nodes[0]);
  if (wallBetween(f, far(w1), far(w2))) return null;
  const p = positions[node] ?? f.nodes[node].at;
  const q1 = positions[far(w1)] ?? f.nodes[far(w1)].at;
  const q2 = positions[far(w2)] ?? f.nodes[far(w2)].at;
  const straight = angleDiffDeg(lineAngleDeg(q1, p), lineAngleDeg(p, q2)) <= 1;
  return held || straight ? [at[0], at[1]] : null;
}

/** Deletes a node. Where it joins two halves of one wall, the halves merge back into one: the
 * wall first in the file keeps its id and what refers to it, and the other's references move to
 * it where they still apply. Otherwise the node's walls go with it. */
export function deleteNode(doc: Measurements, node: string, positions: Positions = {}): Measurements {
  const d = clone(doc);
  const f = floorOf(d);
  if (!f.nodes[node]) throw new CommandError(`unknown node ${node}`);
  const pair = inLinePair(d, node, positions);
  if (!pair) {
    const walls = wallsAt(f, node);
    const ends = walls.flatMap((w) => f.walls[w].nodes);
    removeWalls(d, new Set(walls));
    if (node === d.origin && Object.keys(f.nodes).length === 1) throw new CommandError("a home keeps at least one node, its origin");
    removeNode(d, node);
    removeLoose(d, ends);
    return prune(d);
  }
  const [keep, gone] = pair;
  const wk = f.walls[keep];
  const wg = f.walls[gone];
  const far = wg.nodes[0] === node ? wg.nodes[1] : wg.nodes[0];
  wk.nodes = wk.nodes[0] === node ? [far, wk.nodes[1]] : [wk.nodes[0], far];
  for (const r of Object.values(f.rooms)) r.nodes = r.nodes.filter((n) => n !== node);
  for (const [id, o] of Object.entries(f.openings ?? {})) {
    if (o.wall !== keep && o.wall !== gone) continue;
    if (o.from.node === node) delete f.openings![id];
    else {
      o.wall = keep;
      if (o.hinge === node) delete o.hinge;
    }
  }
  for (const list of ["constraints", "candidates"] as const) {
    const out: Constraint[] = [];
    for (const c of d[list] ?? []) {
      if (c.kind === "collinear" && c.walls.includes(keep) && c.walls.includes(gone)) continue;
      const moved = retarget(c, gone, keep);
      if (constraintWalls(moved).filter((w) => w === keep).length > 1) continue;
      if (!constraintConflict(out, moved)) out.push(moved);
    }
    d[list] = out;
  }
  for (const s of Object.values(d.sources))
    for (const seg of s.segments ?? []) if (seg.face.wall === gone) seg.face = { ...seg.face, wall: keep };
  delete f.walls[gone];
  removeNode(d, node);
  return prune(d);
}

function retarget(c: Constraint, from: string, to: string): Constraint {
  const r = (w: string) => (w === from ? to : w);
  switch (c.kind) {
    case "horizontal":
    case "vertical":
    case "angle":
      return { ...c, wall: r(c.wall) };
    case "collinear":
      return { ...c, walls: [r(c.walls[0]), r(c.walls[1])] };
    case "flush":
      return { ...c, faces: [{ ...c.faces[0], wall: r(c.faces[0].wall) }, { ...c.faces[1], wall: r(c.faces[1].wall) }] };
  }
}

// Rooms

/** Whether consecutive nodes of `loop` are each joined by a wall. */
export function closesOverWalls(f: Floor, loop: string[]): boolean {
  return loop.length >= 3 && loop.every((n, i) => !!wallBetween(f, n, loop[(i + 1) % loop.length]));
}

/** Names a closed loop of walls as a room. The id comes from the name. */
export function addRoom(doc: Measurements, loop: string[], room: { name: string; kind?: Room["kind"]; area_id?: string }): { doc: Measurements; id: string } {
  const d = clone(doc);
  const f = floorOf(d);
  if (!closesOverWalls(f, loop)) throw new CommandError("a room is a closed loop of walls");
  if (new Set(loop).size !== loop.length) throw new CommandError("a room's loop passes a node twice");
  const poly = loop.map((n) => f.nodes[n].at);
  if (signedArea2(poly) === 0) throw new CommandError("the loop's sketch has no area");
  const used = idsOf(d, "room");
  const id = uniqueId(room.name || "room", (x) => used.has(x));
  const r: Room = { name: room.name || id, kind: room.kind ?? "indoor", nodes: [...loop] };
  if (room.area_id) r.area_id = room.area_id;
  f.rooms[id] = r;
  return { doc: prune(d), id };
}

export function updateRoom(doc: Measurements, id: string, patch: { name?: string; kind?: Room["kind"]; area_id?: string | null }): Measurements {
  const d = clone(doc);
  const r = floorOf(d).rooms[id];
  if (!r) throw new CommandError(`unknown room ${id}`);
  if (patch.name !== undefined) r.name = patch.name;
  if (patch.kind !== undefined) r.kind = patch.kind;
  if (patch.area_id === null || patch.area_id === "") delete r.area_id;
  else if (patch.area_id !== undefined) r.area_id = patch.area_id;
  return prune(d);
}

export function deleteRoom(doc: Measurements, id: string): Measurements {
  const d = clone(doc);
  if (!floorOf(d).rooms[id]) throw new CommandError(`unknown room ${id}`);
  removeRooms(d, new Set([id]));
  return prune(d);
}

// Dimensions

function needCorner(f: Floor, c: Corner): void {
  const r = f.rooms[c.room];
  if (!r) throw new CommandError(`unknown room ${c.room}`);
  if (!r.nodes.includes(c.node)) throw new CommandError(`node ${c.node} is not a corner of room ${c.room}`);
}

/** Records a taped distance between two corners. */
export function addDimension(doc: Measurements, dim: Dimension): { doc: Measurements; id: string } {
  const d = clone(doc);
  const f = floorOf(d);
  needCorner(f, dim.from);
  needCorner(f, dim.to);
  if (sameCorner(dim.from, dim.to)) throw new CommandError("a dimension runs between two different corners");
  if (!(dim.value > 0)) throw new CommandError("a taped distance is positive");
  if (!d.sources[dim.source]) throw new CommandError(`unknown source ${dim.source}`);
  const id = newId(d, "dimension");
  d.dimensions = { ...d.dimensions, [id]: { ...dim, from: { ...dim.from }, to: { ...dim.to } } };
  return { doc: prune(d), id };
}

export function updateDimension(doc: Measurements, id: string, patch: Partial<Pick<Dimension, "value" | "sigma" | "source" | "note">>): Measurements {
  const d = clone(doc);
  const dim = d.dimensions?.[id];
  if (!dim) throw new CommandError(`unknown dimension ${id}`);
  Object.assign(dim, patch);
  if (!(dim.value > 0)) throw new CommandError("a taped distance is positive");
  return prune(d);
}

export function deleteDimension(doc: Measurements, id: string): Measurements {
  const d = clone(doc);
  if (!d.dimensions?.[id]) throw new CommandError(`unknown dimension ${id}`);
  delete d.dimensions[id];
  return prune(d);
}

// Constraints

/** The wall whose direction a constraint sets. */
function directionOf(c: Constraint): string | null {
  return c.kind === "horizontal" || c.kind === "vertical" || c.kind === "angle" ? c.wall : null;
}

const faceKey = (x: Face) => `${x.room}.${x.wall}`;

/** The unordered pair a two-subject constraint relates. */
function pairOf(c: Constraint): string | null {
  const p = c.kind === "collinear" ? [...c.walls] : c.kind === "flush" ? c.faces.map(faceKey) : null;
  return p ? `${c.kind}:${p.sort().join("|")}` : null;
}

/** Why `c` cannot join `list`, by the solver's rules: a wall carries at most one of horizontal,
 * vertical and angle, and a pair of walls or faces carries each kind once. Null when it can. */
export function constraintConflict(list: Constraint[], c: Constraint): string | null {
  if (c.kind === "collinear" && c.walls[0] === c.walls[1]) return `collinear names wall ${c.walls[0]} twice`;
  if (c.kind === "flush" && sameFace(c.faces[0], c.faces[1])) return `flush names face ${faceKey(c.faces[0])} twice`;
  const dir = directionOf(c);
  const pair = pairOf(c);
  for (const e of list) {
    if (dir && directionOf(e) === dir) return `wall ${dir} already has a direction (${e.kind})`;
    if (pair && pairOf(e) === pair) {
      const names = c.kind === "collinear" ? c.walls : c.kind === "flush" ? c.faces.map(faceKey) : [];
      return `${names.join(" and ")} already carry ${c.kind}`;
    }
  }
  return null;
}

export function addConstraint(doc: Measurements, c: Constraint, list: ConstraintList = "constraints"): Measurements {
  const d = clone(doc);
  if (!d.sources[c.source]) throw new CommandError(`unknown source ${c.source}`);
  addConstraintTo(d, list, clone(c));
  return prune(d);
}

export function removeConstraint(doc: Measurements, list: ConstraintList, index: number): Measurements {
  const d = clone(doc);
  if (!d[list]?.[index]) throw new CommandError(`no ${list}[${index}]`);
  d[list] = d[list]!.filter((_, i) => i !== index);
  return prune(d);
}

export function updateConstraint(doc: Measurements, list: ConstraintList, index: number, patch: Partial<{ source: string; sigma: number | null; note: string | null; plus_deg: number | null; parameter: string }>): Measurements {
  const d = clone(doc);
  const c = d[list]?.[index] as (Constraint & { plus_deg?: number; parameter?: string }) | undefined;
  if (!c) throw new CommandError(`no ${list}[${index}]`);
  if (patch.source !== undefined) c.source = patch.source;
  if (patch.sigma === null) delete c.sigma;
  else if (patch.sigma !== undefined) c.sigma = patch.sigma;
  if (patch.note === null || patch.note === "") delete c.note;
  else if (patch.note !== undefined) c.note = patch.note;
  if (c.kind === "angle") {
    if (patch.plus_deg === null || patch.plus_deg === 0) delete c.plus_deg;
    else if (patch.plus_deg !== undefined) c.plus_deg = patch.plus_deg;
    if (patch.parameter !== undefined) c.parameter = patch.parameter;
  }
  return prune(d);
}

/** Moves a constraint between the applied list and the candidates. */
export function moveConstraint(doc: Measurements, list: ConstraintList, index: number): Measurements {
  const d = clone(doc);
  const c = d[list]?.[index];
  if (!c) throw new CommandError(`no ${list}[${index}]`);
  const to: ConstraintList = list === "constraints" ? "candidates" : "constraints";
  d[list] = d[list]!.filter((_, i) => i !== index);
  addConstraintTo(d, to, c);
  return prune(d);
}

// Openings

/** Places an opening; `stem` defaults to its kind. */
export function addOpening(doc: Measurements, o: Opening): { doc: Measurements; id: string } {
  const d = clone(doc);
  const f = floorOf(d);
  const w = f.walls[o.wall];
  if (!w) throw new CommandError(`unknown wall ${o.wall}`);
  needCorner(f, o.from);
  if (!w.nodes.includes(o.from.node)) throw new CommandError(`node ${o.from.node} is not an end of wall ${o.wall}`);
  const used = idsOf(d, "opening");
  const id = uniqueId(o.kind, (x) => used.has(x), true);
  f.openings = { ...f.openings, [id]: clone(o) };
  return { doc: prune(d), id };
}

const DOOR_KEYS = ["leaves", "motion", "into", "hinge"] as const;

export type OpeningPatch = {
  kind?: OpeningKind;
  from?: Corner;
  leaves?: 1 | 2 | null;
  motion?: "hinged" | "sliding" | null;
  into?: string | null;
  hinge?: string | null;
  note?: string | null;
} & Partial<Record<"offset" | "width" | "height" | "sill", Field | null>>;

export function updateOpening(doc: Measurements, id: string, patch: OpeningPatch): Measurements {
  const d = clone(doc);
  const o = floorOf(d).openings?.[id] as (Opening & Record<string, unknown>) | undefined;
  if (!o) throw new CommandError(`unknown opening ${id}`);
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === null || v === "") delete o[k];
    else o[k] = clone(v);
  }
  if (o.kind !== "door") for (const k of DOOR_KEYS) delete o[k];
  return prune(d);
}

export function deleteOpening(doc: Measurements, id: string): Measurements {
  const d = clone(doc);
  const f = floorOf(d);
  if (!f.openings?.[id]) throw new CommandError(`unknown opening ${id}`);
  delete f.openings[id];
  return prune(d);
}

// Image sources

/** Adds an image source at `transform`; its id comes from the file name. */
export function addImageSource(doc: Measurements, src: { kind: ImageKind; image: string; sigma: number; transform: Transform; date?: string }): { doc: Measurements; id: string } {
  const d = clone(doc);
  const stem = src.image.split("/").pop()!.replace(/\.[^.]+$/, "");
  const id = uniqueId(stem || src.kind, (x) => !!d.sources[x]);
  d.sources[id] = { kind: src.kind, ...(src.date ? { date: src.date } : {}), image: src.image, sigma: src.sigma, transform: clone(src.transform) };
  return { doc: d, id };
}

function imageSource(d: Measurements, id: string): Source {
  const s = d.sources[id];
  if (!s?.transform) throw new CommandError(`${id} is not an image source`);
  return s;
}

export function setTransform(doc: Measurements, id: string, t: Transform): Measurements {
  const d = clone(doc);
  imageSource(d, id).transform = clone(t);
  return d;
}

/** Records where a node, or a room's corner at it, lies on the image. One pick per node or corner:
 * a new pick replaces the old. */
export function addPick(doc: Measurements, id: string, pick: ImagePick): Measurements {
  const d = clone(doc);
  const s = imageSource(d, id);
  const f = floorOf(d);
  if (!f.nodes[pick.at.node]) throw new CommandError(`unknown node ${pick.at.node}`);
  if (pick.at.room) needCorner(f, { room: pick.at.room, node: pick.at.node });
  const same = (p: ImagePick) => p.at.node === pick.at.node && p.at.room === pick.at.room;
  s.picks = [...(s.picks ?? []).filter((p) => !same(p)), clone(pick)];
  return prune(d);
}

export function addSegment(doc: Measurements, id: string, seg: Segment): Measurements {
  const d = clone(doc);
  const s = imageSource(d, id);
  const f = floorOf(d);
  const r = f.rooms[seg.face.room];
  const w = f.walls[seg.face.wall];
  if (!r || !w || !borders(r, w)) throw new CommandError(`wall ${seg.face.wall} does not border room ${seg.face.room}`);
  if (seg.a[0] === seg.b[0] && seg.a[1] === seg.b[1]) throw new CommandError("a segment joins two different pixels");
  s.segments = [...(s.segments ?? []), clone(seg)];
  return prune(d);
}

export function removeImageItem(doc: Measurements, id: string, what: "picks" | "segments", index: number): Measurements {
  const d = clone(doc);
  const s = imageSource(d, id);
  if (!s[what]?.[index]) throw new CommandError(`no ${what}[${index}] in ${id}`);
  s[what] = (s[what] as unknown[]).filter((_, i) => i !== index) as never;
  return prune(d);
}

/** Every place a source id is named. */
function sourceUses(d: Measurements, id: string): number {
  let n = 0;
  for (const p of Object.values(d.parameters ?? {})) if (p.source === id) n++;
  for (const c of [...(d.constraints ?? []), ...(d.candidates ?? [])]) if (c.source === id) n++;
  for (const dim of Object.values(d.dimensions ?? {})) if (dim.source === id) n++;
  for (const f of Object.values(d.floors))
    for (const o of Object.values(f.openings ?? {})) for (const k of ["offset", "width", "height", "sill"] as const) if (o[k] && "source" in o[k]! && o[k]!.source === id) n++;
  return n;
}

export function removeSource(doc: Measurements, id: string): Measurements {
  const d = clone(doc);
  if (!d.sources[id]) throw new CommandError(`unknown source ${id}`);
  const uses = sourceUses(d, id);
  if (uses) throw new CommandError(`source ${id} is named by ${uses} readings or constraints`);
  delete d.sources[id];
  return d;
}

export function updateSource(doc: Measurements, id: string, patch: { sigma?: number | null; date?: string | null; note?: string | null }): Measurements {
  const d = clone(doc);
  const s = d.sources[id] as (Source & Record<string, unknown>) | undefined;
  if (!s) throw new CommandError(`unknown source ${id}`);
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === null || v === "") delete s[k];
    else s[k] = v;
  }
  return d;
}

// Readings from the next-reading list

/** Records an opening field as read. */
export function readOpeningField(doc: Measurements, id: string, field: "offset" | "width" | "height" | "sill", value: number, source: string): Measurements {
  return updateOpening(doc, id, { [field]: { value, source } });
}

