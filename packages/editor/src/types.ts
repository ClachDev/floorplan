// Types of measurements.json (measurements.schema.json), the plan (crates/solver/src/plan.rs) and
// the check report (crates/solver/src/check.rs). Optional keys are absent, never null.

export type Vec2 = [number, number];

export type SourceKind = "tape" | "site" | "assumed" | "sketch" | "plan_image" | "occupancy_map";
export type ImageKind = "plan_image" | "occupancy_map";

/** Pixel [column, row from top] to plan: offset + scale · R(rotation_deg) · (column, −row). */
export interface Transform {
  rotation_deg: number;
  scale: number;
  offset: Vec2;
}

export interface Corner {
  room: string;
  node: string;
}

export interface Face {
  room: string;
  wall: string;
}

/** A corner, or a node when `room` is absent. */
export interface PickAt {
  room?: string;
  node: string;
}

export interface Pick {
  at: PickAt;
  px: Vec2;
  note?: string;
}

export interface Segment {
  face: Face;
  a: Vec2;
  b: Vec2;
  note?: string;
}

export interface Source {
  kind: SourceKind;
  date?: string;
  sigma?: number;
  image?: string;
  transform?: Transform;
  picks?: Pick[];
  segments?: Segment[];
  note?: string;
}

export interface Parameter {
  value?: number;
  sigma?: number;
  source?: string;
  initial?: number;
  unit?: "m" | "deg";
  note?: string;
}

export interface Reading {
  value: number;
  sigma?: number;
  source: string;
  note?: string;
}

export type Field = Reading | { parameter: string; note?: string };

export type Beyond = "outside" | "ground" | "neighbour" | "unheated";
export type RoomKind = "indoor" | "outdoor";
export type OpeningKind = "window" | "door" | "panel" | "open";
export type OpeningField = "offset" | "width" | "height" | "sill";
export const OPENING_FIELDS: OpeningField[] = ["offset", "width", "height", "sill"];

export interface Node {
  at: Vec2;
  note?: string;
}

export interface Wall {
  nodes: [string, string];
  thickness?: string;
  kind?: "virtual";
  beyond?: Beyond;
  note?: string;
}

export interface Room {
  name: string;
  kind: RoomKind;
  area_id?: string;
  nodes: string[];
  note?: string;
}

export interface Opening {
  wall: string;
  kind: OpeningKind;
  from: Corner;
  offset?: Field;
  width?: Field;
  height?: Field;
  sill?: Field;
  leaves?: 1 | 2;
  motion?: "hinged" | "sliding";
  into?: string;
  hinge?: string;
  note?: string;
}

export interface Floor {
  name: string;
  floor_id?: string;
  elevation: number;
  height: string;
  nodes: Record<string, Node>;
  walls: Record<string, Wall>;
  rooms: Record<string, Room>;
  openings?: Record<string, Opening>;
  note?: string;
}

interface ConstraintBase {
  source: string;
  sigma?: number;
  note?: string;
}

export type Constraint =
  | (ConstraintBase & { kind: "horizontal" | "vertical"; wall: string })
  | (ConstraintBase & { kind: "angle"; wall: string; parameter: string; plus_deg?: number })
  | (ConstraintBase & { kind: "collinear"; walls: [string, string] })
  | (ConstraintBase & { kind: "flush"; faces: [Face, Face] });

export type ConstraintKind = Constraint["kind"];
export type ConstraintList = "constraints" | "candidates";

export interface Dimension {
  from: Corner;
  to: Corner;
  value: number;
  sigma?: number;
  source: string;
  note?: string;
}

export interface Measurements {
  name: string;
  origin: string;
  settings: { complete_sigma: number; constraint_sigma: number };
  sources: Record<string, Source>;
  parameters?: Record<string, Parameter>;
  floors: Record<string, Floor>;
  constraints?: Constraint[];
  candidates?: Constraint[];
  dimensions?: Record<string, Dimension>;
  note?: string;
}

/** A solved value. */
export interface Solved {
  value: number;
  sigma?: number;
  evidence: string[];
}

export interface PlanWall {
  nodes: [string, string];
  thickness?: string;
  kind?: "virtual";
  rooms: string[];
  beyond?: Beyond;
}

export interface PlanRoom {
  name: string;
  kind: RoomKind;
  area_id?: string;
  nodes: string[];
  /** The room's corners, solved, in the order of `nodes`. */
  inner: Vec2[];
  area: number;
  /** Solved length of each wall's face in the room, by wall id. */
  sides: Record<string, Solved>;
}

export interface PlanOpening {
  wall: string;
  kind: OpeningKind;
  from: Corner;
  offset?: Solved;
  width?: Solved;
  height?: Solved;
  sill?: Solved;
  leaves?: 1 | 2;
  motion?: "hinged" | "sliding";
  into?: string;
  hinge?: string;
}

export interface PlanFloor {
  name: string;
  floor_id?: string;
  elevation: number;
  height: string;
  nodes: Record<string, { at: Vec2; sigma: number }>;
  walls: Record<string, PlanWall>;
  rooms: Record<string, PlanRoom>;
  openings: Record<string, PlanOpening>;
}

/** The solver's result, as `floorplan solve` writes it. */
export interface Plan {
  name: string;
  parameters: Record<string, Partial<Solved> & { evidence: string[]; unit?: "m" | "deg" }>;
  sources: Record<string, { transform: Transform }>;
  floors: Record<string, PlanFloor>;
  dimensions: Record<string, { residual: number }>;
}

export interface Strained {
  origin: string;
  sigmas: number;
}

export interface Fit {
  ok: boolean;
  cost: number;
  residuals: number;
  unknowns: number;
  cost_per_dof?: number;
  limit: number;
  folded: string[];
  worst: Strained[];
}

export type Class = "measured" | "derived" | "assumed" | "missing";
export type ItemKind = "side" | "parameter" | "opening_field";

export interface CheckItem {
  /** `side:<room>.<wall>`, `parameter:<id>` or `opening:<id>.<field>`. */
  id: string;
  kind: ItemKind;
  class: Class;
  passing: boolean;
  value?: number;
  sigma?: number;
  unit: string;
  source?: string;
  parameter?: string;
  pushes?: string[];
}

export type Want =
  | { kind: "dimension"; from: Corner; to: Corner }
  | { kind: "parameter"; parameter: string }
  | { kind: "opening_field"; opening: string; field: OpeningField };

export type WantReading = Want & { sigma: number; resolves: string[] };

export interface Step {
  reading: WantReading;
  alternatives: WantReading[];
  failing_after: number;
}

export interface ConstraintRef {
  index: number;
  kind: ConstraintKind;
  subjects: string[];
  source: string;
  note?: string;
}

/** A closed loop of walls that no room names. */
export interface Loop {
  nodes: string[];
  walls: string[];
  area: number;
}

export interface CheckReport {
  complete: boolean;
  fit: Fit;
  threshold: number;
  counts: { measured: number; derived: number; assumed: number; missing: number; failing: number };
  items: CheckItem[];
  failing: string[];
  readings: Step[];
  unverified: ConstraintRef[];
  candidates: ConstraintRef[];
  unnamed_loops: Loop[];
  strained: Strained[];
}
