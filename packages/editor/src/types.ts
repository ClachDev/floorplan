// Types of measurements.json (crates/solver/src/model.rs), plan.json (plan.rs) and the check
// report (check.rs).

export type Vec2 = [number, number];

export type SourceKind = "tape" | "site" | "assumed" | "unknown" | "sketch";
export type FaceKind = "exterior" | "party" | "stair" | "interior" | "open";
export type Basis = "observed" | "assumed" | "candidate";
export type OpeningKind = "window" | "door" | "double_door" | "panel" | "open";

export interface Source {
  kind: SourceKind;
  date?: string;
  note?: string;
}

export interface Parameter {
  unit?: "m" | "deg";
  prior?: number;
  sigma?: number;
  initial?: number;
  source: string;
  fixed?: boolean;
  date?: string;
  note?: string;
}

export interface Floor {
  name: string;
  elevation: number;
  height: string;
  origin: { corner: string; sigma?: number };
}

export interface Room {
  name: string;
  floor: string;
  kind: "indoor" | "outdoor";
  area_id: string | null;
  corners: string[];
}

export interface Face {
  from: string;
  to: string;
  room: string;
  thickness: string | null;
  kind: FaceKind;
  note?: string;
}

export type Relation =
  | { kind: "horizontal" | "vertical"; face?: string; points?: [string, string] }
  | { kind: "angle"; face: string; param: string }
  | { kind: "parallel_offset"; faces: [string, string]; thickness: string }
  | { kind: "collinear"; faces: [string, string] }
  | { kind: "point_on_face"; point: string; face: string; offset?: string; offset_scale?: number };

export type RelationKind = Relation["kind"];

export type Constraint = Relation & {
  basis: Basis;
  source: string;
  sigma?: number;
  note?: string;
};

export type DimTarget =
  | { kind: "length"; face: string }
  | { kind: "distance"; from: string; to: string }
  | { kind: "between"; a: string; b: string };

export type Dimension = DimTarget & {
  value: number;
  sigma?: number;
  source: string;
  date?: string;
  note?: string;
};

export interface Field {
  value?: number;
  param?: string;
  source?: string;
  sigma?: number;
  date?: string;
  note?: string;
}

export interface Tag {
  value: string;
  source: string;
}

export interface Opening {
  id: string;
  face: string;
  from: string;
  kind: OpeningKind;
  offset: Field;
  width: Field;
  height?: Field;
  sill?: Field;
  swing?: Tag;
  note?: string;
}

export type OpeningField = "offset" | "width" | "height" | "sill";

export interface ScaleAnchor {
  axis: "x" | "y" | "both";
  from?: string;
  to?: string;
  points?: [Vec2, Vec2];
  m: number;
  note?: string;
}

export interface PlanImage {
  kind: "plan_image";
  image: string;
  frame?: { width: number; height: number; rotate_deg?: number; note?: string };
  sigma: number;
  scale: ScaleAnchor[];
  origin: { corner: string };
  corners: Record<string, Vec2>;
  areas?: Record<string, number>;
  stated_area?: { internal: number; external: number; note?: string };
  note?: string;
}

export interface Segment {
  face: string;
  a: Vec2;
  b: Vec2;
}

export interface OccupancyMap {
  kind: "occupancy_map";
  image: string;
  yaml?: string;
  resolution: number;
  sigma: number;
  initial: { rotation_deg: number; scale: number; origin_at: Vec2; note?: string };
  segments: Segment[];
  note?: string;
}

export type Reference = PlanImage | OccupancyMap;

export interface Measurements {
  units: "m";
  settings: {
    complete_sigma: number;
    sigma?: { direction: number; offset: number; tape: number };
  };
  sources: Record<string, Source>;
  parameters: Record<string, Parameter>;
  floors: Record<string, Floor>;
  sketch: Record<string, Vec2>;
  rooms: Record<string, Room>;
  faces: Record<string, Face>;
  constraints: Constraint[];
  dimensions: Dimension[];
  openings: Opening[];
  references: Record<string, Reference>;
  unresolved?: Record<string, unknown>;
}

/** A face as `plan.json` reports it. */
export interface PlanFace {
  room: string;
  from: string;
  to: string;
  kind: FaceKind;
  thickness: number | null;
  dir: string;
  angle?: string;
  taped: number | null;
  length: number;
  sigma: number;
  residual: number | null;
  source: string | null;
  evidence: string[];
  photo: number | null;
}

export interface PlanParameter {
  unit: "m" | "deg";
  value: number | null;
  sigma: number | null;
  estimated: boolean;
}

export interface Fit {
  ok: boolean;
  cost: number;
  residuals: number;
  unknowns: number;
  cost_per_dof: number | null;
  limit: number;
  folded: string[];
  worst: { origin: string; sigmas: number }[];
}

/** A fitted occupancy map: plan = scale R(phi) map + t. */
export interface MapTransform {
  kind: "occupancy_map";
  phi_deg: number;
  t: Vec2;
  scale: number;
}

export interface PlanWall {
  a: string;
  b: string;
  thickness: number | null;
  kind: FaceKind;
  faces: string[];
}

export interface PlanRoom {
  name: string;
  area_id: string | null;
  nodes: string[];
  /** The room's corners, solved, in the order the room lists them. */
  inner: Vec2[];
  area: number;
}

export interface PlanFloor {
  id: string;
  name: string;
  elevation: number;
  height: number | null;
  nodes: Record<string, Vec2>;
  walls: Record<string, PlanWall>;
  rooms: Record<string, PlanRoom>;
  openings: unknown[];
  outdoor: { id: string; name: string; points: Vec2[]; area: number }[];
}

/** `plan.json` v0, as the solver writes it. */
export interface PlanJson {
  units: "m";
  floors: PlanFloor[];
  faces: Record<string, PlanFace>;
  solve: {
    parameters: Record<string, PlanParameter>;
    references: Record<string, MapTransform>;
    residuals: unknown[];
    fit: Fit;
  };
}

/** What the editor draws from a solve: corner positions and wall bands, keyed for lookup. */
export interface SolvedPlan {
  /** The solve as the solver wrote it; null for a survey with nothing to solve. */
  raw: PlanJson | null;
  vertices: Record<string, Vec2>;
  faces: Record<string, PlanFace>;
  walls: { id: string; a: Vec2; b: Vec2; thickness: number }[];
  parameters: Record<string, PlanParameter>;
  /** Fitted transform of each occupancy map, by reference id. */
  maps: Record<string, MapTransform>;
  fit: Fit;
}

export type ItemKind = "face_length" | "parameter" | "opening_field";

export interface CheckItem {
  id: string;
  kind: ItemKind;
  target: string;
  field?: string;
  class: "measured" | "derived" | "assumed" | "missing";
  passing: boolean;
  value: number | null;
  sigma: number | null;
  unit: string;
  source?: string;
  param?: string;
  pushes?: string[];
}

export interface Reading {
  kind: ItemKind;
  target: string;
  field?: string;
  sigma: number;
  resolves: string[];
}

export interface Step {
  reading: Reading;
  alternatives: Reading[];
  failing_after: number;
}

export interface RelationRef {
  constraint: number;
  kind: RelationKind;
  subjects: string[];
  basis: Basis;
  source: string;
  note?: string;
}

export interface CheckReport {
  complete: boolean;
  fit: Fit;
  threshold: number;
  counts: { measured: number; derived: number; assumed: number; missing: number; failing: number };
  items: CheckItem[];
  failing: string[];
  readings: Step[];
  unverified: RelationRef[];
  candidates: { stored: RelationRef[]; near_collinear: unknown[] };
  strained: { origin: string; sigmas: number }[];
}
