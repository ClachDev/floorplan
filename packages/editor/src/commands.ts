// Edit commands: each takes a document and returns a new one, leaving its input unchanged.

import { dist, projectT, signedArea } from "./geom.js";
import type {
  Constraint,
  DimTarget,
  Dimension,
  Face,
  FaceKind,
  Measurements,
  Opening,
  OpeningField,
  Parameter,
  Reading,
  Reference,
  Room,
  Segment,
  SourceKind,
  Vec2,
} from "./types.js";

export class EditError extends Error {}

function edit(doc: Measurements, fn: (d: Measurements) => void): Measurements {
  const d = structuredClone(doc);
  d.constraints ??= [];
  d.dimensions ??= [];
  d.openings ??= [];
  d.references ??= {};
  fn(d);
  return d;
}

/** `base` when free, else `base` with the first free number appended from 2. */
export function uniqueId(base: string, taken: (id: string) => boolean): string {
  if (!taken(base)) return base;
  for (let i = 2; ; i++) if (!taken(`${base}${i}`)) return `${base}${i}`;
}

/** `prefix` followed by the first free number from 1. */
export function nextId(prefix: string, taken: (id: string) => boolean): string {
  for (let i = 1; ; i++) if (!taken(`${prefix}${i}`)) return `${prefix}${i}`;
}

export function tapeSigma(doc: Measurements): number {
  return doc.settings.sigma?.tape ?? 0.01;
}

const SOURCE_NOTES: Partial<Record<SourceKind, string>> = {
  tape: "read off a tape or laser measure",
  sketch: "inferred by the survey editor from a snap while drawing",
};

/** Adds `sources[id]` of `kind` when it is missing. */
export function withSource(d: Measurements, id: string, kind: SourceKind): void {
  if (!d.sources[id] && !d.references[id]) d.sources[id] = { kind, note: SOURCE_NOTES[kind] };
}

/** Faces and corners a constraint names. */
export function constraintSubjects(c: Constraint): { faces: string[]; corners: string[] } {
  switch (c.kind) {
    case "horizontal":
    case "vertical":
      return { faces: c.face ? [c.face] : [], corners: c.points ? [...c.points] : [] };
    case "angle":
      return { faces: [c.face], corners: [] };
    case "parallel_offset":
    case "collinear":
      return { faces: [...c.faces], corners: [] };
    case "point_on_face":
      return { faces: [c.face], corners: [c.point] };
  }
}

function dimensionSubjects(dim: Dimension, d: Measurements): { faces: string[]; corners: string[] } {
  switch (dim.kind) {
    case "length":
      return { faces: [dim.face], corners: [] };
    case "between":
      return { faces: [], corners: [dim.a, dim.b] };
    case "distance":
      return d.faces[dim.to] ? { faces: [dim.from, dim.to], corners: [] } : { faces: [dim.from], corners: [dim.to] };
  }
}

// Dimensions

export function addDimension(doc: Measurements, dim: Dimension): Measurements {
  return edit(doc, (d) => {
    withSource(d, dim.source, "tape");
    d.dimensions.push(dim);
  });
}

export function removeDimension(doc: Measurements, index: number): Measurements {
  return edit(doc, (d) => {
    d.dimensions.splice(index, 1);
  });
}

/** A timestamped tape reading of `target`, in metres. */
export function tapeDimension(doc: Measurements, target: DimTarget, value: number, date: string): Dimension {
  return { ...target, value, sigma: tapeSigma(doc), source: "tape", date };
}

// Constraints

export function addConstraint(doc: Measurements, c: Constraint): Measurements {
  return addConstraints(doc, [c]);
}

export function addConstraints(doc: Measurements, cs: Constraint[]): Measurements {
  return edit(doc, (d) => {
    for (const c of cs) {
      if (c.source === "sketch") withSource(d, "sketch", "sketch");
      d.constraints.push(c);
    }
  });
}

export function updateConstraint(doc: Measurements, index: number, patch: Partial<Constraint>): Measurements {
  return edit(doc, (d) => {
    const c = { ...d.constraints[index], ...patch } as Constraint & Record<string, unknown>;
    for (const k of Object.keys(c)) if (c[k] === undefined) delete c[k];
    if (c.basis !== "assumed") delete c.sigma;
    if (c.source === "sketch") withSource(d, "sketch", "sketch");
    d.constraints[index] = c;
  });
}

export function removeConstraint(doc: Measurements, index: number): Measurements {
  return edit(doc, (d) => {
    d.constraints.splice(index, 1);
  });
}

/** Points every face at the first face's thickness parameter. */
export function sameThickness(doc: Measurements, faces: string[]): Measurements {
  const t = doc.faces[faces[0]]?.thickness;
  if (t === undefined) throw new EditError(`unknown face ${faces[0]}`);
  return edit(doc, (d) => {
    for (const f of faces) d.faces[f].thickness = t;
  });
}

export function updateFace(doc: Measurements, id: string, patch: Partial<Pick<Face, "thickness" | "kind" | "note">>): Measurements {
  return edit(doc, (d) => {
    Object.assign(d.faces[id], patch);
    if (d.faces[id].kind === "open") d.faces[id].thickness = null;
  });
}

// Openings

export function addOpening(doc: Measurements, o: Opening): Measurements {
  return edit(doc, (d) => {
    if (d.openings.some((x) => x.id === o.id)) throw new EditError(`opening ${o.id} exists`);
    d.openings.push(o);
  });
}

export function updateOpening(doc: Measurements, id: string, patch: Partial<Opening>): Measurements {
  return edit(doc, (d) => {
    const i = d.openings.findIndex((o) => o.id === id);
    if (i < 0) throw new EditError(`unknown opening ${id}`);
    const o = { ...d.openings[i], ...patch } as Opening & Record<string, unknown>;
    for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
    d.openings[i] = o;
  });
}

export function removeOpening(doc: Measurements, id: string): Measurements {
  return edit(doc, (d) => {
    d.openings = d.openings.filter((o) => o.id !== id);
  });
}

export function newOpeningId(doc: Measurements, face: string): string {
  const room = doc.faces[face]?.room ?? "opening";
  return nextId(`${room}.o`, (id) => doc.openings.some((o) => o.id === id));
}

// Parameters

export function setParameter(doc: Measurements, name: string, p: Parameter): Measurements {
  return edit(doc, (d) => {
    const clean = { ...p } as Parameter & Record<string, unknown>;
    for (const k of Object.keys(clean)) if (clean[k] === undefined || clean[k] === "") delete clean[k];
    if (!clean.fixed) delete clean.fixed;
    d.parameters[name] = clean;
  });
}

export function removeParameter(doc: Measurements, name: string): Measurements {
  const used =
    Object.values(doc.faces).some((f) => f.thickness === name) ||
    Object.values(doc.floors).some((f) => f.height === name) ||
    doc.constraints.some((c) => JSON.stringify(c).includes(`"${name}`)) ||
    doc.openings.some((o) => JSON.stringify(o).includes(`"param":"${name}"`));
  if (used) throw new EditError(`parameter ${name} is in use`);
  return edit(doc, (d) => {
    delete d.parameters[name];
  });
}

// Corners

export function moveCorner(doc: Measurements, corner: string, at: Vec2): Measurements {
  return edit(doc, (d) => {
    if (!d.sketch[corner]) throw new EditError(`unknown corner ${corner}`);
    d.sketch[corner] = [round(at[0]), round(at[1])];
  });
}

const round = (v: number) => Math.round(v * 1e4) / 1e4;

// Rooms

/** A constraint a snap implied while drawing, by point and edge index. Edge i runs from point i
 * to point i + 1, and the last edge closes back to point 0. */
export type Inferred =
  | { kind: "horizontal" | "vertical"; edge: number }
  | { kind: "angle"; edge: number; param: string }
  | { kind: "point_on_face"; point: number; face: string }
  | { kind: "collinear"; edge: number; face: string };

export interface NewRoom {
  points: Vec2[];
  name?: string;
  thickness?: string | null;
  kind?: FaceKind;
  inferred?: Inferred[];
}

export interface AddedRoom {
  doc: Measurements;
  room: string;
  corners: string[];
  faces: string[];
  /** How far the sketch moved: the first room is shifted to put its first corner, the floor's
   * origin, at (0, 0). */
  shift: Vec2;
}

/** An empty survey: one unit, the default sigmas, nothing drawn. The first room adds the floor. */
export function newSurvey(): Measurements {
  return {
    units: "m",
    settings: { complete_sigma: 0.05, sigma: { direction: 0.002, offset: 0.005, tape: 0.01 } },
    sources: {},
    parameters: {},
    floors: {},
    sketch: {},
    rooms: {},
    faces: {},
    constraints: [],
    dimensions: [],
    openings: [],
    references: {},
  };
}

/** A survey with no rooms has nothing to solve. */
export const isBlank = (doc: Measurements): boolean => Object.keys(doc.rooms).length === 0;

/** The document with the collections the solver defaults when absent (constraints, dimensions,
 * openings, references) filled in empty; the same object when none is missing. */
export function withDefaults(doc: Measurements): Measurements {
  const { constraints = [], dimensions = [], openings = [], references = {} } = doc as Partial<Measurements>;
  if (doc.constraints && doc.dimensions && doc.openings && doc.references) return doc;
  return { ...doc, constraints, dimensions, openings, references };
}

/** Priors for what a first room needs and nothing has measured yet, metres. */
const NEW_WALL = { prior: 0.1, sigma: 0.05 };
const NEW_HEIGHT = { prior: 2.4, sigma: 0.1 };
const ASSUMED = "assumed";

/** The thickness parameter the most faces use, preferring interior faces; null when no face has
 * one. */
export function defaultThickness(doc: Measurements): string | null {
  const count = (interior: boolean) => {
    const n = new Map<string, number>();
    for (const f of Object.values(doc.faces))
      if (f.thickness && doc.parameters[f.thickness] && (!interior || f.kind === "interior")) n.set(f.thickness, (n.get(f.thickness) ?? 0) + 1);
    return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  };
  return count(true) ?? count(false);
}

/** Adds an assumed length parameter `prefix<n>` and returns its id. */
function assumeLength(d: Measurements, prefix: string, value: { prior: number; sigma: number }, note: string): string {
  withSource(d, ASSUMED, "assumed");
  const id = nextId(prefix, (x) => !!d.parameters[x]);
  d.parameters[id] = { unit: "m", ...value, source: ASSUMED, note };
  return id;
}

export function addRoom(doc: Measurements, spec: NewRoom): AddedRoom {
  const n = spec.points.length;
  if (n < 3) throw new EditError("a room needs at least 3 corners");
  const floor = Object.keys(doc.floors)[0] ?? nextId("f", (id) => !!doc.floors[id]);
  const room = nextId("r", (id) => !!doc.rooms[id]);
  const taken = (id: string) => !!doc.sketch[id] || !!doc.faces[id];
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = uniqueId(`${room}_c${i + 1}`, (x) => taken(x) || ids.includes(x));
    ids.push(id);
  }
  // Rooms run clockwise on the plan; reverse a room drawn the other way.
  const order = [...Array(n).keys()];
  if (signedArea(spec.points) < 0) order.reverse();
  const corners = order.map((i) => ids[i]);
  const kind = spec.kind ?? "interior";
  const first = spec.points[order[0]];
  const shift: Vec2 = doc.floors[floor] ? [0, 0] : [-first[0], -first[1]];
  const faces: string[] = [];
  const faceOf = new Map<string, string>();
  const next = edit(doc, (d) => {
    let thickness = spec.thickness === undefined ? defaultThickness(d) : spec.thickness;
    if (thickness === null && spec.thickness === undefined && kind !== "open")
      thickness = assumeLength(d, "t", NEW_WALL, "wall thickness assumed by the editor; tape one at a reveal");
    if (!d.floors[floor]) {
      const height = assumeLength(d, "h", NEW_HEIGHT, "room height assumed by the editor; tape it");
      d.floors[floor] = { name: "Floor 1", elevation: 0, height, origin: { corner: corners[0] } };
    }
    d.rooms[room] = { name: spec.name ?? `Room ${room.slice(1)}`, floor, kind: "indoor", area_id: null, corners };
    order.forEach((i) => (d.sketch[ids[i]] = [round(spec.points[i][0] + shift[0]), round(spec.points[i][1] + shift[1])]));
    for (let k = 0; k < n; k++) {
      const from = corners[k];
      const to = corners[(k + 1) % n];
      const id = uniqueId(`${room}_f${k + 1}`, (x) => taken(x) || faces.includes(x));
      faces.push(id);
      d.faces[id] = { from, to, room, thickness: kind === "open" ? null : thickness, kind };
      faceOf.set(`${from}|${to}`, id);
      faceOf.set(`${to}|${from}`, id);
    }
    const edgeFace = (e: number) => faceOf.get(`${ids[e]}|${ids[(e + 1) % n]}`)!;
    const sketch = { basis: "observed" as const, source: "sketch" };
    const inferred = spec.inferred ?? [];
    if (inferred.length) withSource(d, "sketch", "sketch");
    for (const inf of inferred) {
      switch (inf.kind) {
        case "horizontal":
        case "vertical":
          d.constraints.push({ kind: inf.kind, face: edgeFace(inf.edge), ...sketch });
          break;
        case "angle":
          d.constraints.push({ kind: "angle", face: edgeFace(inf.edge), param: inf.param, ...sketch });
          break;
        case "collinear":
          d.constraints.push({ kind: "collinear", faces: [inf.face, edgeFace(inf.edge)], ...sketch });
          break;
        case "point_on_face":
          d.constraints.push({ kind: "point_on_face", point: ids[inf.point], face: inf.face, ...sketch });
          break;
      }
    }
  });
  return { doc: next, room, corners, faces, shift };
}

export function updateRoom(doc: Measurements, id: string, patch: Partial<Pick<Room, "name" | "area_id" | "kind">>): Measurements {
  return edit(doc, (d) => {
    Object.assign(d.rooms[id], patch);
    if (d.rooms[id].kind === "outdoor")
      for (const f of Object.values(d.faces)) if (f.room === id) Object.assign(f, { kind: "open", thickness: null });
  });
}

/** Removes everything that names one of `faces` or `corners`. */
function prune(d: Measurements, faces: Set<string>, corners: Set<string>): void {
  const hits = (s: { faces: string[]; corners: string[] }) => s.faces.some((f) => faces.has(f)) || s.corners.some((c) => corners.has(c));
  d.constraints = d.constraints.filter((c) => !hits(constraintSubjects(c)));
  d.dimensions = d.dimensions.filter((dim) => !hits(dimensionSubjects(dim, d)));
  d.openings = d.openings.filter((o) => !faces.has(o.face));
  for (const r of Object.values(d.references)) {
    if (r.kind === "occupancy_map") r.segments = r.segments.filter((s) => !faces.has(s.face));
    else {
      const keep = new Set([r.origin.corner, ...r.scale.flatMap((a) => [a.from, a.to])]);
      for (const c of corners) if (!keep.has(c)) delete r.corners[c];
    }
  }
  for (const f of faces) delete d.faces[f];
  for (const c of corners) delete d.sketch[c];
}

export function removeRoom(doc: Measurements, id: string): Measurements {
  const room = doc.rooms[id];
  if (!room) throw new EditError(`unknown room ${id}`);
  for (const [fid, f] of Object.entries(doc.floors))
    if (room.corners.includes(f.origin.corner)) throw new EditError(`room ${id} holds the origin of floor ${fid}`);
  return edit(doc, (d) => {
    const faces = new Set(Object.entries(d.faces).filter(([, f]) => f.room === id).map(([fid]) => fid));
    prune(d, faces, new Set(room.corners));
    delete d.rooms[id];
  });
}

export interface SplitFace {
  doc: Measurements;
  corner: string;
  face: string;
}

/** Splits a face at the point nearest `at`: the face keeps its first half, a new face takes the
 * rest. Direction constraints carry over to the new face; otherwise the halves are held collinear
 * by a sketch constraint. A taped length of the whole face becomes a corner-to-corner reading. */
export function splitFace(doc: Measurements, faceId: string, at: Vec2, sketchAt?: (c: string) => Vec2): SplitFace {
  const f = doc.faces[faceId];
  if (!f) throw new EditError(`unknown face ${faceId}`);
  const pos = sketchAt ?? ((c: string) => doc.sketch[c]);
  const a = pos(f.from);
  const b = pos(f.to);
  const t = projectT(at, a, b);
  if (t <= 0.01 || t >= 0.99) throw new EditError("split point is at a corner");
  const room = doc.rooms[f.room];
  const corner = uniqueId(`${f.room}_c${room.corners.length + 1}`, (x) => !!doc.sketch[x]);
  const face = uniqueId(`${faceId}_2`, (x) => !!doc.faces[x]);
  const split = dist(a, b) * t;
  const next = edit(doc, (d) => {
    const sa = d.sketch[f.from];
    const sb = d.sketch[f.to];
    d.sketch[corner] = [round(sa[0] + (sb[0] - sa[0]) * t), round(sa[1] + (sb[1] - sa[1]) * t)];
    const cs = d.rooms[f.room].corners;
    const ia = cs.indexOf(f.from);
    const ib = cs.indexOf(f.to);
    cs.splice((ia + 1) % cs.length === ib ? ia + 1 : ib + 1, 0, corner);
    d.faces[faceId] = { ...f, to: corner };
    const { note: _note, ...plain } = f;
    d.faces[face] = { ...plain, from: corner };
    let direction = false;
    for (const c of [...d.constraints]) {
      if ((c.kind === "horizontal" || c.kind === "vertical" || c.kind === "angle") && c.face === faceId) {
        d.constraints.push({ ...c, face });
        direction = true;
      }
    }
    if (!direction) {
      withSource(d, "sketch", "sketch");
      d.constraints.push({ kind: "collinear", faces: [faceId, face], basis: "observed", source: "sketch" });
    }
    d.dimensions = d.dimensions.map((dim): Dimension => {
      if (dim.kind !== "length" || dim.face !== faceId) return dim;
      const { kind: _kind, face: _face, ...reading } = dim;
      return { kind: "between", a: f.from, b: f.to, ...reading };
    });
    // An opening moves to the half that holds its centre, still measured from its corner where
    // that corner bounds the half, else from the new corner.
    const whole = dist(a, b);
    for (const o of d.openings) {
      if (o.face !== faceId) continue;
      const offset = o.offset.value;
      if (offset === undefined) {
        if (o.from === f.to) o.face = face;
        continue;
      }
      const w = o.width.value ?? 0;
      const s0 = o.from === f.from ? offset : whole - offset - w;
      const s1 = s0 + w;
      if ((s0 + s1) / 2 < split) {
        if (o.from === f.to) Object.assign(o, { from: corner, offset: { ...o.offset, value: round(Math.max(0, split - s1)) } });
      } else {
        o.face = face;
        if (o.from === f.from) Object.assign(o, { from: corner, offset: { ...o.offset, value: round(Math.max(0, s0 - split)) } });
      }
    }
  });
  return { doc: next, corner, face };
}

// References

export function addReference(doc: Measurements, id: string, r: Reference): Measurements {
  return edit(doc, (d) => {
    if (d.references[id] || d.sources[id]) throw new EditError(`${id} already names a source`);
    d.references[id] = r;
  });
}

export function updateReference(doc: Measurements, id: string, fn: (r: Reference) => void): Measurements {
  return edit(doc, (d) => fn(d.references[id]));
}

export function removeReference(doc: Measurements, id: string): Measurements {
  const cites = JSON.stringify({ ...doc, references: {} }).includes(`"source":"${id}"`);
  if (cites) throw new EditError(`readings cite ${id}; change their source first`);
  return edit(doc, (d) => {
    delete d.references[id];
  });
}

/** Records where `corner` appears on a plan image, in image pixels. */
export function pickCorner(doc: Measurements, ref: string, corner: string, px: Vec2): Measurements {
  return updateReference(doc, ref, (r) => {
    if (r.kind !== "plan_image") throw new EditError(`${ref} is not a plan image`);
    r.corners[corner] = [Math.round(px[0] * 10) / 10, Math.round(px[1] * 10) / 10];
  });
}

export function addSegment(doc: Measurements, ref: string, seg: Segment): Measurements {
  return updateReference(doc, ref, (r) => {
    if (r.kind !== "occupancy_map") throw new EditError(`${ref} is not an occupancy map`);
    r.segments.push({ face: seg.face, a: seg.a.map(round3) as Vec2, b: seg.b.map(round3) as Vec2 });
  });
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;

// Survey readings

/** Enters a check() reading: a taped face length, a parameter, or an opening field. `value` is in
 * the item's unit (metres, or degrees for an angle parameter). */
export function recordReading(doc: Measurements, r: Pick<Reading, "kind" | "target" | "field">, value: number, date: string): Measurements {
  const sigma = tapeSigma(doc);
  switch (r.kind) {
    case "face_length":
      return addDimension(doc, { kind: "length", face: r.target, value, sigma, source: "tape", date });
    case "parameter": {
      const p = doc.parameters[r.target];
      if (!p) throw new EditError(`unknown parameter ${r.target}`);
      return edit(doc, (d) => {
        withSource(d, "tape", "tape");
        const deg = p.unit === "deg";
        const { initial: _initial, ...rest } = p;
        d.parameters[r.target] = { ...rest, prior: value, sigma: deg ? 0.5 : sigma, source: "tape", date };
      });
    }
    case "opening_field": {
      const field = r.field as OpeningField;
      return edit(doc, (d) => {
        const o = d.openings.find((x) => x.id === r.target);
        if (!o) throw new EditError(`unknown opening ${r.target}`);
        withSource(d, "tape", "tape");
        o[field] = { value, source: "tape", date };
      });
    }
  }
}
