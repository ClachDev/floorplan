import { LitElement, html, nothing, svg, type PropertyValues, type TemplateResult } from "lit";

import * as cmd from "./commands.js";
import { CommandError, type PathPoint } from "./commands.js";
import { add, dist, distToSegment, left, lineAngleDeg, mid, pointInPolygon, scale, sub, unit } from "./geom.js";
import { formatStep, gridLines, gridStep, type Grid, type GridMode } from "./grid.js";
import { History } from "./history.js";
import { schemaErrors } from "./schema.js";
import { ALL_TARGETS, SNAP_KINDS, SNAP_RADIUS_PX, inferFromSnap, rectangleInferred, snap, snapAngles, unsnapped, type SnapContext, type SnapResult, type SnapTargets } from "./snap.js";
import { wasmSolver, type Pin, type Solver } from "./solver.js";
import { styles } from "./styles.js";
import type {
  CheckReport,
  Constraint,
  ConstraintList,
  Corner,
  Face,
  Field,
  ImageKind,
  Loop,
  Measurements,
  Opening,
  OpeningField,
  OpeningKind,
  Plan,
  Source,
  Transform,
  Vec2,
  WantReading,
} from "./types.js";
import { OPENING_FIELDS } from "./types.js";
import {
  Labeller,
  buildScene,
  cornerKey,
  faceKey,
  fieldValue,
  formatCm,
  imageMatrix,
  openingSpan,
  pixelToPlan,
  planToPixel,
  readingSigma,
  scaledFromTwoPoints,
  type FaceView,
  type Scene,
  type View,
} from "./view.js";

/** How the host serves the files image sources name: `url` for display, `upload` to store a new
 * one in the home's `references/` and return its path in the home. */
export interface Assets {
  url(path: string): string;
  upload?(file: File): Promise<string>;
}

type Tool = "select" | "wall" | "rect" | "door" | "window" | "scale" | "pick" | "segment";
type Tab = "edit" | "readings" | "parameters" | "images" | "view";

type Sel =
  | { kind: "none" }
  | { kind: "node"; id: string }
  | { kind: "walls"; ids: string[] }
  | { kind: "faces"; faces: Face[] }
  | { kind: "corners"; corners: Corner[] }
  | { kind: "room"; id: string }
  | { kind: "loop"; loop: Loop }
  | { kind: "opening"; id: string }
  | { kind: "constraint"; list: ConstraintList; index: number }
  | { kind: "dimension"; id: string };

const NONE: Sel = { kind: "none" };

type Target =
  | { kind: "node"; id: string }
  | { kind: "corner"; corner: Corner }
  | { kind: "wall"; id: string }
  | { kind: "face"; face: Face }
  | { kind: "opening"; id: string }
  | { kind: "room"; id: string }
  | { kind: "loop"; loop: Loop }
  | { kind: "constraint"; list: ConstraintList; index: number }
  | { kind: "dimension"; id: string }
  | { kind: "reading"; index: number };

/** A wall being drawn: its start, and the snap that placed it. */
interface Anchor extends PathPoint {
  snap: SnapResult | null;
}

/** Image work in progress: the source it acts on (null for an image placed before the home
 * exists) and the pixels clicked so far. */
interface ImageWork {
  source: string;
  points: Vec2[];
}

/** Holds a dragged node at the pointer. Its information (1e8 per m²) outweighs a 2 mm
 * constraint's (2.5e5 per m²). */
const PIN_SIGMA = 1e-4;
/** Zoom of a blank home: a 5 m room spans about 300 px. */
const BLANK_PX_PER_M = 60;
const CHECK_DEBOUNCE_MS = 250;
const CLICK_SLOP_PX = 6;
/** Sigma of a new image source, metres: a drawn plan's or a robot map's typical error. */
const IMAGE_SIGMA = 0.1;
const DEFAULT_WIDTH: Record<"door" | "window", number> = { door: 0.8, window: 1.2 };

const GLYPHS: Record<Constraint["kind"], string> = {
  horizontal: "H",
  vertical: "V",
  angle: "∠",
  collinear: "≡",
  flush: "∥",
};

const BEYOND = ["outside", "ground", "neighbour", "unheated"] as const;

function parseNumber(s: string): number | null {
  const v = Number(s.trim().replace(",", "."));
  return s.trim() !== "" && Number.isFinite(v) ? v : null;
}

function wantKey(r: WantReading | null): string {
  if (!r) return "";
  switch (r.kind) {
    case "dimension":
      return `dimension:${cornerKey(r.from)}|${cornerKey(r.to)}`;
    case "parameter":
      return `parameter:${r.parameter}`;
    case "opening_field":
      return `opening:${r.opening}.${r.field}`;
  }
}

const sameCorner = (a: Corner, b: Corner) => a.room === b.room && a.node === b.node;
const sameFace = (a: Face, b: Face) => a.room === b.room && a.wall === b.wall;

/** `<floorplan-editor>`: edits a home's measurements.json. Set `measurements`, or null for a new
 * home; every edit dispatches `measurements-change` with `detail.measurements`, the new document.
 * The host saves it. */
export class FloorplanEditor extends LitElement {
  static override styles = styles;

  static override properties = {
    measurements: { attribute: false },
    assets: { attribute: false },
    solver: { attribute: false },
    _doc: { state: true },
    _plan: { state: true },
    _report: { state: true },
    _error: { state: true },
    _message: { state: true },
    _view: { state: true },
    _tool: { state: true },
    _tab: { state: true },
    _sel: { state: true },
    _grid: { state: true },
    _gridWall: { state: true },
    _targets: { state: true },
    _auto: { state: true },
    _snapOff: { state: true },
    _snap: { state: true },
    _hoverWalls: { state: true },
    _anchor: { state: true },
    _narrow: { state: true },
    _active: { state: true },
    _hidden: { state: true },
    _copts: { state: true },
    _image: { state: true },
    _pending: { state: true },
    _imageKind: { state: true },
    _cursor: { state: true },
    _size: { state: true },
    _drag: { state: true },
    _angleParam: { state: true },
  };

  declare measurements: Measurements | null;
  declare assets: Assets;
  declare solver: Solver | null;

  private declare _doc: Measurements | null;
  private declare _plan: Plan | null;
  private declare _report: CheckReport | null;
  private declare _error: string | null;
  private declare _message: string | null;
  private declare _view: View;
  private declare _tool: Tool;
  private declare _tab: Tab;
  private declare _sel: Sel;
  private declare _grid: GridMode;
  private declare _gridWall: string | null;
  private declare _targets: SnapTargets;
  private declare _auto: boolean;
  private declare _snapOff: boolean;
  private declare _snap: SnapResult | null;
  private declare _hoverWalls: string[];
  private declare _anchor: Anchor | null;
  private declare _narrow: boolean;
  private declare _active: WantReading | null;
  private declare _hidden: Record<string, boolean>;
  private declare _copts: { source: string; list: ConstraintList };
  private declare _image: ImageWork | null;
  private declare _pending: Record<string, Source>;
  private declare _imageKind: ImageKind;
  private declare _cursor: Vec2 | null;
  private declare _size: Vec2;
  private declare _drag: { node: string; at: Vec2 } | null;
  private declare _angleParam: { parameter: string; plus: number };

  private history: History<Measurements | null> = new History<Measurements | null>(null);
  private scene: Scene | null = null;
  private fitted = false;
  private checkTimer: ReturnType<typeof setTimeout> | null = null;
  private checkSeq = 0;
  private pointers = new Map<number, Vec2>();
  private gesture: {
    kind: "click" | "pan" | "drag" | "pinch";
    start: Vec2;
    target: Target | null;
    view: View;
    node?: string;
    pinch?: { d: number; m: Vec2 };
  } | null = null;
  private dragFrame = 0;
  private touch = false;
  private resizer: ResizeObserver | null = null;
  private messageTimer: ReturnType<typeof setTimeout> | null = null;
  private natural: Record<string, Vec2> = {};

  constructor() {
    super();
    this.measurements = null;
    this.assets = { url: (p) => p };
    this.solver = null;
    this._doc = null;
    this._plan = null;
    this._report = null;
    this._error = null;
    this._message = null;
    this._view = { k: BLANK_PX_PER_M, tx: 0, ty: 0 };
    this._tool = "select";
    this._tab = "edit";
    this._sel = NONE;
    this._grid = "off";
    this._gridWall = null;
    this._targets = { ...ALL_TARGETS, grid: true };
    this._auto = true;
    this._snapOff = false;
    this._snap = null;
    this._hoverWalls = [];
    this._anchor = null;
    this._narrow = false;
    this._active = null;
    this._hidden = {};
    this._copts = { source: "", list: "constraints" };
    this._image = null;
    this._pending = {};
    this._imageKind = "plan_image";
    this._cursor = null;
    this._size = [800, 600];
    this._drag = null;
    this._angleParam = { parameter: "", plus: 0 };
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.resizer = new ResizeObserver(() => this.measure());
    this.resizer.observe(this);
    window.addEventListener("keydown", this.onKey);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.resizer?.disconnect();
    window.removeEventListener("keydown", this.onKey);
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.has("measurements") && this.measurements !== this._doc) this.load(this.measurements);
  }

  protected override async firstUpdated(): Promise<void> {
    this.measure();
    if (!this.solver) {
      try {
        this.solver = await wasmSolver();
      } catch (e) {
        this._error = `solver: ${(e as Error).message}`;
        return;
      }
    }
    this.load(this._doc);
  }

  private measure(): void {
    const plan = this.renderRoot.querySelector(".plan") as HTMLElement | null;
    const narrow = this.clientWidth < 700;
    if (narrow !== this._narrow) {
      this._narrow = narrow;
      this.fitted = false;
      this.updateComplete.then(() => this.measure());
    }
    if (plan) this._size = [plan.clientWidth, plan.clientHeight];
    if (!this.fitted) this.fit();
  }

  // Document

  private load(doc: Measurements | null): void {
    this._doc = doc;
    this.measurements = doc;
    this.history = new History(doc);
    this._sel = NONE;
    this._active = null;
    this.fitted = false;
    if (!this.solver) return;
    this.solveCurrent();
    this.scheduleCheck(0);
    this.updateComplete.then(() => this.fit());
  }

  private solveCurrent(): void {
    try {
      this.setPlan(this._doc ? this.solveDoc(this._doc) : null);
      this._error = null;
    } catch (e) {
      this._error = (e as Error).message;
    }
  }

  private solveDoc(doc: Measurements, pins?: Pin[]): Plan {
    return this.solver!.solve(JSON.stringify(doc), pins);
  }

  private setPlan(plan: Plan | null): void {
    this._plan = plan;
    this.scene = plan && this._doc ? buildScene(this._doc, plan, this._report) : null;
  }

  private scheduleCheck(delay = CHECK_DEBOUNCE_MS): void {
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = setTimeout(() => {
      const doc = this._doc;
      if (!this.solver) return;
      const seq = ++this.checkSeq;
      if (!doc) {
        this._report = null;
        return;
      }
      this.solver.check(JSON.stringify(doc)).then(
        (r) => {
          if (seq !== this.checkSeq) return;
          this._report = r;
          if (this._plan && this._doc) this.scene = buildScene(this._doc, this._plan, r);
        },
        (e: Error) => {
          if (seq === this.checkSeq) this.flash(`check: ${e.message}`);
        },
      );
    }, delay);
  }

  /** Applies an edit. It is refused, with a message, when the result breaks the schema or the
   * solver rejects it, so the document always saves and solves. */
  private commit(next: () => Measurements | null): boolean {
    if (!this.solver) return false;
    let doc: Measurements | null;
    let plan: Plan | null = null;
    try {
      doc = next();
      if (doc) {
        const errors = schemaErrors(doc);
        if (errors.length) throw new CommandError(`not valid: ${errors.slice(0, 3).join("; ")}`);
        plan = this.solveDoc(doc);
      }
    } catch (e) {
      this.flash((e as Error).message);
      return false;
    }
    this.history.push(doc);
    this.setDoc(doc, plan);
    return true;
  }

  private setDoc(doc: Measurements | null, plan?: Plan | null): void {
    this._doc = doc;
    this.measurements = doc;
    if (plan !== undefined) {
      this.setPlan(plan);
      this._error = null;
    } else this.solveCurrent();
    if (doc) this.dispatchEvent(new CustomEvent("measurements-change", { detail: { measurements: doc }, bubbles: true, composed: true }));
    this.scheduleCheck();
  }

  /** The latest plan; null before the first solve and for a blank home. */
  get plan(): Plan | null {
    return this._plan;
  }

  /** The latest check() report. */
  get report(): CheckReport | null {
    return this._report;
  }

  /** Solved node positions, by id. */
  get nodes(): Record<string, Vec2> {
    return this.scene?.nodes ?? {};
  }

  /** Solved corner positions, by `room@node`. */
  get corners(): Record<string, Vec2> {
    return Object.fromEntries((this.scene?.corners ?? []).map((c) => [cornerKey(c), c.p]));
  }

  /** Plan (x, y) lands at (x·k + tx, −y·k + ty) pixels in the plan's SVG. */
  get view(): View {
    return this._view;
  }

  /** Rooms whose solved outline crosses itself. */
  get folded(): string[] {
    return (this.scene?.rooms ?? []).filter((r) => r.folded).map((r) => r.id);
  }

  undo(): void {
    if (!this.history.canUndo) return;
    this.setDoc(this.history.undo()!);
    this._sel = NONE;
    this.endTool();
  }

  redo(): void {
    if (!this.history.canRedo) return;
    this.setDoc(this.history.redo()!);
    this._sel = NONE;
  }

  private flash(msg: string): void {
    this._message = msg;
    if (this.messageTimer) clearTimeout(this.messageTimer);
    this.messageTimer = setTimeout(() => (this._message = null), 5000);
  }

  // View transform

  private toScreen = (p: Vec2): Vec2 => [p[0] * this._view.k + this._view.tx, -p[1] * this._view.k + this._view.ty];
  private toPlan = (s: Vec2): Vec2 => [(s[0] - this._view.tx) / this._view.k, -(s[1] - this._view.ty) / this._view.k];

  /** Fits the plan, or a blank home's images, into the view. */
  fit(): void {
    const [w, h] = this._size;
    if (w < 10 || h < 10) return;
    const pts: Vec2[] = Object.values(this.scene?.nodes ?? {});
    if (!pts.length) {
      this._view = { k: BLANK_PX_PER_M, tx: w / 2, ty: h / 2 };
      this.fitted = !!this.solver;
      return;
    }
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const k = Math.min(w / (x1 - x0 + 1.2), h / (y1 - y0 + 1.2), 400);
    this._view = { k, tx: w / 2 - ((x0 + x1) / 2) * k, ty: h / 2 + ((y0 + y1) / 2) * k };
    this.fitted = true;
  }

  private zoomAt(s: Vec2, factor: number, base = this._view): void {
    const k = Math.min(5000, Math.max(5, base.k * factor));
    const p: Vec2 = [(s[0] - base.tx) / base.k, -(s[1] - base.ty) / base.k];
    this._view = { k, tx: s[0] - p[0] * k, ty: s[1] + p[1] * k };
  }

  /** Moves the view so the plan keeps its place on screen after the sketch moved by `shift`. */
  private followShift(shift: Vec2): void {
    const v = this._view;
    this._view = { k: v.k, tx: v.tx - shift[0] * v.k, ty: v.ty + shift[1] * v.k };
  }

  private get radiusPx(): number {
    return this.touch ? SNAP_RADIUS_PX.touch : SNAP_RADIUS_PX.mouse;
  }

  private get gridDef(): Grid | null {
    if (this._grid === "off") return null;
    const { step, major } = gridStep(this._view.k);
    const w = this._grid === "wall" && this._gridWall ? this.scene?.walls.find((x) => x.id === this._gridWall) : null;
    if (w) return { origin: w.a, angleDeg: (Math.atan2(w.b[1] - w.a[1], w.b[0] - w.a[0]) * 180) / Math.PI, step, major };
    return { origin: [0, 0], angleDeg: 0, step, major };
  }

  private snapContext(anchor: Vec2 | null, exclude?: string): SnapContext {
    const scene = this.scene;
    const nodes = Object.entries(scene?.nodes ?? {})
      .filter(([id]) => id !== exclude)
      .map(([id, p]) => ({ id, p }));
    const walls = (scene?.walls ?? []).filter((w) => !exclude || !w.nodes.includes(exclude)).map((w) => ({ id: w.id, a: w.a, b: w.b, nodes: w.nodes }));
    const segments: { a: Vec2; b: Vec2 }[] = [];
    for (const [id, s] of Object.entries(this._doc?.sources ?? {})) {
      const t = scene?.transforms[id];
      if (s.kind !== "occupancy_map" || !t || this._hidden[id]) continue;
      for (const seg of s.segments ?? []) segments.push({ a: pixelToPlan(t, seg.a), b: pixelToPlan(t, seg.b) });
    }
    return {
      nodes,
      walls,
      angles: snapAngles(this._doc, this._plan?.parameters),
      segments,
      grid: this.gridDef,
      anchor,
      radius: this.radiusPx / this._view.k,
      targets: this._targets,
    };
  }

  private snapAt(s: Vec2, alt: boolean, anchor: Vec2 | null, exclude?: string): SnapResult {
    const p = this.toPlan(s);
    if (alt || this._snapOff) return unsnapped(p);
    return snap(p, this.snapContext(anchor, exclude));
  }

  // Hit testing, in screen pixels

  private hit(s: Vec2): Target | null {
    const scene = this.scene;
    if (!scene) return null;
    const r = this.radiusPx;
    const S = this.toScreen;
    let best: Target | null = null;
    let bd = r;
    for (const c of scene.corners) {
      const d = dist(S(c.p), s);
      if (d <= bd) [best, bd] = [{ kind: "corner", corner: { room: c.room, node: c.node } }, d];
    }
    for (const [id, p] of Object.entries(scene.nodes)) {
      const d = dist(S(p), s);
      if (d < bd) [best, bd] = [{ kind: "node", id }, d];
    }
    if (best) return best;
    const p = this.toPlan(s);
    for (const [id, o] of Object.entries(cmd.floorOf(this._doc!).openings ?? {})) {
      const span = openingSpan(this._doc!, this._plan!, scene, o);
      if (span && pointInPolygon(p, span.cut)) return { kind: "opening", id };
    }
    for (const w of scene.walls) {
      const half = Math.max((w.t * this._view.k) / 2, 4);
      if (distToSegment(s, S(w.a), S(w.b)) <= half) return { kind: "wall", id: w.id };
    }
    let face: FaceView | null = null;
    let fd = r;
    for (const f of scene.faces) {
      const room = scene.rooms.find((x) => x.id === f.room);
      if (!room || !pointInPolygon(p, room.inner)) continue;
      const d = distToSegment(s, S(f.a), S(f.b));
      if (d <= fd) [face, fd] = [f, d];
    }
    if (face) return { kind: "face", face: { room: face.room, wall: face.wall } };
    for (const room of scene.rooms) if (pointInPolygon(p, room.inner)) return { kind: "room", id: room.id };
    for (const loop of this._report?.unnamed_loops ?? []) {
      const poly = loop.nodes.map((n) => scene.nodes[n]).filter(Boolean);
      if (poly.length === loop.nodes.length && pointInPolygon(p, poly)) return { kind: "loop", loop };
    }
    return null;
  }

  /** A target named by a data attribute on the element under the pointer: glyphs, dimension
   * labels and reading markers. */
  private domTarget(e: Event): Target | null {
    for (const el of e.composedPath()) {
      if (!(el instanceof Element)) continue;
      const d = (el as SVGElement).dataset;
      if (d?.glyph) {
        const [list, index] = d.glyph.split(":");
        return { kind: "constraint", list: list as ConstraintList, index: Number(index) };
      }
      if (d?.dimension) return { kind: "dimension", id: d.dimension };
      if (el.tagName === "svg") break;
    }
    return null;
  }

  // Pointer input

  private screenPoint(e: PointerEvent | WheelEvent): Vec2 {
    const r = (e.currentTarget as Element).getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  private onPointerDown = (e: PointerEvent): void => {
    this.touch = e.pointerType === "touch";
    const s = this.screenPoint(e);
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    this.pointers.set(e.pointerId, s);
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.gesture = { kind: "pinch", start: s, target: null, view: this._view, pinch: { d: dist(a, b), m: mid(a, b) } };
      return;
    }
    const target = this.domTarget(e) ?? this.hit(s);
    const draggable = this._tool === "select" && !this._narrow && e.button === 0 && target?.kind === "node";
    this.gesture = draggable ? { kind: "drag", start: s, target, view: this._view, node: target.id } : { kind: "click", start: s, target, view: this._view };
  };

  private onPointerMove = (e: PointerEvent): void => {
    const s = this.screenPoint(e);
    this._cursor = this.toPlan(s);
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, s);
    const g = this.gesture;
    if (g?.kind === "pinch" && this.pointers.size === 2 && g.pinch) {
      const [a, b] = [...this.pointers.values()];
      const m = mid(a, b);
      this.zoomAt(m, dist(a, b) / g.pinch.d, { ...g.view, tx: g.view.tx + m[0] - g.pinch.m[0], ty: g.view.ty + m[1] - g.pinch.m[1] });
      return;
    }
    if (g && (g.kind === "click" || g.kind === "pan") && dist(s, g.start) > CLICK_SLOP_PX) {
      g.kind = "pan";
      this._view = { ...g.view, tx: g.view.tx + s[0] - g.start[0], ty: g.view.ty + s[1] - g.start[1] };
      return;
    }
    if (g?.kind === "drag" && g.node) {
      if (dist(s, g.start) <= CLICK_SLOP_PX && !this._drag) return;
      const hit = this.snapAt(s, e.altKey, null, g.node);
      this._drag = { node: g.node, at: hit.point };
      this._snap = hit;
      if (!this.dragFrame) this.dragFrame = requestAnimationFrame(() => this.dragSolve());
      return;
    }
    if (this._tool === "wall" || this._tool === "rect") this._snap = this.snapAt(s, e.altKey, this._anchor?.at ?? null);
    else if (this._tool === "segment" || this._tool === "scale" || this._tool === "pick") this._snap = unsnapped(this.toPlan(s));
    else {
      if (this._snap) this._snap = null;
      const t = this.hit(s);
      const walls = t?.kind === "wall" ? [t.id] : t?.kind === "face" ? [t.face.wall] : [];
      if (walls.join() !== this._hoverWalls.join()) this._hoverWalls = walls;
    }
  };

  /** Solves with the dragged node held at the pointer. The origin is held at [0, 0], so dragging
   * it moves the rest of the sketch instead, and its preview is the pointer alone. */
  private dragSolve(): void {
    this.dragFrame = 0;
    const d = this._drag;
    if (!d || !this._doc || !this.solver || d.node === this._doc.origin) return;
    try {
      this.setPlan(this.solveDoc(this._doc, [{ node: d.node, at: d.at, sigma: PIN_SIGMA }]));
    } catch (e) {
      this._error = (e as Error).message;
    }
  }

  private onPointerUp = (e: PointerEvent): void => {
    const s = this.screenPoint(e);
    this.pointers.delete(e.pointerId);
    const g = this.gesture;
    if (this.pointers.size > 0) {
      if (g?.kind === "pinch") this.gesture = null;
      return;
    }
    this.gesture = null;
    if (!g) return;
    if (g.kind === "drag" && g.node) {
      if (this.dragFrame) cancelAnimationFrame(this.dragFrame), (this.dragFrame = 0);
      const drag = this._drag;
      this._drag = null;
      this._snap = null;
      if (drag) {
        let shift: Vec2 = [0, 0];
        const ok = this.commit(() => {
          const r = cmd.moveNode(this._doc!, drag.node, drag.at);
          shift = r.shift;
          return r.doc;
        });
        if (ok) this.followShift(shift);
        else this.solveCurrent();
        return;
      }
    }
    if (g.kind === "click" || g.kind === "drag") this.handleClick(s, g.target, e);
  };

  private onPointerCancel = (e: PointerEvent): void => {
    this.pointers.delete(e.pointerId);
    if (this._drag) {
      this._drag = null;
      this.solveCurrent();
    }
    this.gesture = null;
  };

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    this.zoomAt(this.screenPoint(e), Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015)));
  };

  private handleClick(s: Vec2, target: Target | null, e: PointerEvent): void {
    switch (this._tool) {
      case "select":
        return this.select(target, e.shiftKey);
      case "wall":
        return this.wallClick(this.snapAt(s, e.altKey, this._anchor?.at ?? null));
      case "rect":
        return this.rectClick(this.snapAt(s, e.altKey, this._anchor?.at ?? null));
      case "door":
      case "window":
        return this.placeOpening(this._tool, this.toPlan(s), target);
      case "scale":
      case "pick":
      case "segment":
        return this.imageClick(this.toPlan(s));
    }
  }

  private select(target: Target | null, extend: boolean): void {
    const s = this._sel;
    if (!target) {
      this._sel = NONE;
      return;
    }
    switch (target.kind) {
      case "wall":
        this._sel = extend && s.kind === "walls" ? { kind: "walls", ids: s.ids.includes(target.id) ? s.ids.filter((x) => x !== target.id) : [...s.ids, target.id] } : { kind: "walls", ids: [target.id] };
        break;
      case "face":
        this._sel =
          extend && s.kind === "faces"
            ? { kind: "faces", faces: s.faces.some((f) => sameFace(f, target.face)) ? s.faces.filter((f) => !sameFace(f, target.face)) : [...s.faces, target.face] }
            : { kind: "faces", faces: [target.face] };
        break;
      case "corner": {
        const held = s.kind === "corners" && s.corners.length === 1 && !sameCorner(s.corners[0], target.corner) ? s.corners : [];
        this._sel = { kind: "corners", corners: [...held, target.corner] };
        break;
      }
      case "node":
        this._sel = { kind: "node", id: target.id };
        break;
      case "room":
        this._sel = { kind: "room", id: target.id };
        break;
      case "loop":
        this._sel = { kind: "loop", loop: target.loop };
        break;
      case "opening":
        this._sel = { kind: "opening", id: target.id };
        break;
      case "constraint":
        this._sel = { kind: "constraint", list: target.list, index: target.index };
        break;
      case "dimension":
        this._sel = { kind: "dimension", id: target.id };
        break;
      case "reading":
        break;
    }
    if (!this._narrow) this._tab = "edit";
  }

  // Sketching

  private pointOf(h: SnapResult): Anchor {
    return { ...(h.kind === "node" && h.node ? { node: h.node } : {}), at: h.point, snap: h.kind ? h : null };
  }

  /** Starts a home whose origin is `first`: the plan moves so `first` sits at [0, 0], with the
   * images placed before it, and the view follows. */
  private startHome(first: Vec2): { doc: Measurements; shift: Vec2 } {
    const shift: Vec2 = [-first[0], -first[1]];
    const sources: Record<string, Source> = {};
    for (const [id, s] of Object.entries(this._pending)) sources[id] = { ...s, transform: { ...s.transform!, offset: add(s.transform!.offset, shift) } };
    return { doc: cmd.newHome({ sources }), shift };
  }

  private wallClick(h: SnapResult): void {
    const anchor = this._anchor;
    const p = this.pointOf(h);
    if (!anchor) {
      this._anchor = p;
      return;
    }
    if (dist(anchor.at, p.at) < 1e-6) return;
    const inferred = this._auto && this._doc && h.kind ? inferFromSnap(this._doc, 0, anchor, h, this.wallNodes()) : [];
    let end: string | null = null;
    let shift: Vec2 = [0, 0];
    const ok = this.commit(() => {
      if (!this._doc) {
        const home = this.startHome(anchor.at);
        shift = home.shift;
        const r = cmd.addPath(home.doc, {}, [{ node: home.doc.origin, at: [0, 0] }, { at: add(p.at, shift) }], { inferred: this._auto ? inferFromSnapless(anchor, p) : [] });
        end = r.nodes[1];
        return r.doc;
      }
      const r = cmd.addPath(this._doc, this.scene?.nodes ?? {}, [anchor, p], { inferred });
      end = r.nodes[1];
      return r.doc;
    });
    if (!ok) return;
    if (shift[0] || shift[1]) {
      this.followShift(shift);
      this._pending = {};
    }
    const joined = h.kind === "node" || h.walls.length > 0;
    this._anchor = joined || !end ? null : { node: end, at: this.scene?.nodes[end] ?? p.at, snap: null };
  }

  private rectClick(h: SnapResult): void {
    const a = this._anchor;
    if (!a) {
      this._anchor = this.pointOf(h);
      return;
    }
    const b = this.pointOf(h);
    if (Math.abs(a.at[0] - b.at[0]) < 1e-3 || Math.abs(a.at[1] - b.at[1]) < 1e-3) return this.flash("a rectangle needs width and depth");
    const corners: PathPoint[] = [a, { at: [b.at[0], a.at[1]] }, b, { at: [a.at[0], b.at[1]] }];
    const inferred = this._auto ? rectangleInferred() : [];
    let shift: Vec2 = [0, 0];
    let walls: string[] = [];
    const ok = this.commit(() => {
      let doc = this._doc;
      let points = corners;
      let positions = this.scene?.nodes ?? {};
      if (!doc) {
        const home = this.startHome(a.at);
        shift = home.shift;
        doc = home.doc;
        positions = {};
        points = corners.map((c, i) => (i === 0 ? { node: doc!.origin, at: [0, 0] as Vec2 } : { at: add(c.at, shift) }));
      }
      const r = cmd.addPath(doc, positions, points, { closed: true, inferred });
      walls = r.walls;
      return r.doc;
    });
    if (!ok) return;
    if (shift[0] || shift[1]) {
      this.followShift(shift);
      this._pending = {};
    }
    this._anchor = null;
    this.flash(`${walls.length} walls drawn; click inside them to name the room`);
  }

  private wallNodes(): Record<string, [string, string]> {
    return Object.fromEntries(Object.entries(this._doc ? cmd.floorOf(this._doc).walls : {}).map(([id, w]) => [id, w.nodes]));
  }

  private placeOpening(kind: "door" | "window", p: Vec2, target: Target | null): void {
    const doc = this._doc;
    const scene = this.scene;
    if (!doc || !scene) return;
    let face: FaceView | undefined;
    if (target?.kind === "face") face = scene.faces.find((f) => sameFace(f, target.face));
    else if (target?.kind === "wall") {
      const options = scene.faces.filter((f) => f.wall === target.id);
      face = options.sort((x, y) => distToSegment(p, x.a, x.b) - distToSegment(p, y.a, y.b))[0];
      if (!face) return this.flash("an opening is measured from a room's corner: name a room on this wall first");
    } else return this.flash("click a wall, or a wall's face from inside a room");
    if (!face) return;
    const f = face;
    const fromStart = dist(p, f.a) <= dist(p, f.b);
    const [corner, other] = fromStart ? [f.a, f.b] : [f.b, f.a];
    const fromNode = fromStart ? f.nodes[0] : f.nodes[1];
    const width = DEFAULT_WIDTH[kind];
    const along = dist(corner, other);
    const at = Math.max(0, Math.min(along - width, ((p[0] - corner[0]) * (other[0] - corner[0]) + (p[1] - corner[1]) * (other[1] - corner[1])) / Math.max(along, 1e-9) - width / 2));
    let id = "";
    const ok = this.commit(() => {
      const d = structuredClone(doc);
      const source = cmd.ensureSource(d, "sketch");
      const round = (v: number) => Math.round(v * 1000) / 1000;
      const o: Opening = { wall: f.wall, kind, from: { room: f.room, node: fromNode }, offset: { value: round(at), source }, width: { value: width, source } };
      if (kind === "door") Object.assign(o, { leaves: 1, motion: "hinged", into: f.room, hinge: fromNode });
      const r = cmd.addOpening(d, o);
      id = r.id;
      return r.doc;
    });
    if (ok) {
      this._tool = "select";
      this._sel = { kind: "opening", id };
      this._tab = "edit";
    }
  }

  // Image sources

  /** The image source an image tool acts on, from the document or placed before the home. */
  private imageSource(id: string): Source | null {
    return this._doc?.sources[id] ?? this._pending[id] ?? null;
  }

  private transformOf(id: string): Transform | null {
    return this.scene?.transforms[id] ?? this.imageSource(id)?.transform ?? null;
  }

  private async addImage(file: File, kind: ImageKind): Promise<void> {
    if (!this.assets.upload) return this.flash("this host cannot store files");
    let path: string;
    try {
      path = await this.assets.upload(file);
    } catch (e) {
      return this.flash(`upload: ${(e as Error).message}`);
    }
    const natural = await this.naturalSize(path);
    const [w, h] = this._size;
    const metres = Math.min((w * 0.8) / this._view.k / natural[0], (h * 0.8) / this._view.k / natural[1]);
    const topLeft = this.toPlan([w * 0.1, h * 0.1]);
    const transform: Transform = { rotation_deg: 0, scale: metres, offset: topLeft };
    const date = new Date().toISOString().slice(0, 10);
    if (this._doc) {
      let id = "";
      const ok = this.commit(() => {
        const r = cmd.addImageSource(this._doc!, { kind, image: path, sigma: IMAGE_SIGMA, transform, date });
        id = r.id;
        return r.doc;
      });
      if (ok) this.startImageTool("scale", id);
    } else {
      const stem = cmd.slug(path.split("/").pop()!.replace(/\.[^.]+$/, "")) || kind;
      const id = cmd.uniqueId(stem, (x) => !!this._pending[x] || ["tape", "site", "assumed", "sketch"].includes(x));
      this._pending = { ...this._pending, [id]: { kind, date, image: path, sigma: IMAGE_SIGMA, transform } };
      this.startImageTool("scale", id);
    }
    this._tab = "images";
  }

  private async naturalSize(path: string): Promise<Vec2> {
    const url = this.assets.url(path);
    if (this.natural[url]) return this.natural[url];
    const img = new Image();
    img.src = url;
    await img.decode().catch(() => undefined);
    const size: Vec2 = [img.naturalWidth || 1000, img.naturalHeight || 1000];
    this.natural = { ...this.natural, [url]: size };
    return size;
  }

  private startImageTool(tool: "scale" | "pick" | "segment", source: string): void {
    this.endTool();
    this._tool = tool;
    this._image = { source, points: [] };
  }

  private imageClick(p: Vec2): void {
    const work = this._image;
    const t = work && this.transformOf(work.source);
    if (!work || !t) return;
    const px = planToPixel(t, p).map((v) => Math.round(v * 10) / 10) as Vec2;
    if (this._tool === "scale") {
      this._image = { ...work, points: work.points.length >= 2 ? [px] : [...work.points, px] };
      return;
    }
    if (this._tool === "pick") {
      const s = this._sel;
      const at = s.kind === "node" ? { node: s.id } : s.kind === "corners" ? { room: s.corners[0].room, node: s.corners[0].node } : null;
      if (!at) return this.flash("select a node or a corner, then click where it is on the image");
      this.commit(() => cmd.addPick(this._doc!, work.source, { at, px }));
      return;
    }
    const s = this._sel;
    if (s.kind !== "faces" || s.faces.length !== 1) return this.flash("select the wall face the segment lies on, from inside its room");
    if (!work.points.length) {
      this._image = { ...work, points: [px] };
      return;
    }
    const seg = { face: s.faces[0], a: work.points[0], b: px };
    if (this.commit(() => cmd.addSegment(this._doc!, work.source, seg))) this._image = { ...work, points: [] };
  }

  /** Scales the image so the two clicked pixels lie `metres` apart, keeping the first in place. */
  private applyScale(metres: number): void {
    const work = this._image;
    if (!work || work.points.length !== 2 || !(metres > 0)) return;
    const src = this.imageSource(work.source);
    const t = this.transformOf(work.source);
    if (!src || !t) return;
    const next = scaledFromTwoPoints(t, work.points[0], work.points[1], metres);
    if (this._doc?.sources[work.source]) this.commit(() => cmd.setTransform(this._doc!, work.source, next));
    else this._pending = { ...this._pending, [work.source]: { ...src, transform: next } };
    this._image = { ...work, points: [] };
    this._tool = "select";
    this.flash("scaled; trace the walls over it");
  }

  // Constraints

  private constraintSource(d: Measurements): string {
    return this._copts.source && d.sources[this._copts.source] ? this._copts.source : cmd.ensureSource(d, "site");
  }

  private constrain(kind: Constraint["kind"]): void {
    const doc = this._doc;
    const s = this._sel;
    if (!doc) return;
    const list = this._copts.list;
    this.commit(() => {
      let d = structuredClone(doc);
      const source = this.constraintSource(d);
      const cs: Constraint[] = [];
      if (kind === "flush") {
        if (s.kind !== "faces" || s.faces.length !== 2) throw new CommandError("select two wall faces, from inside their rooms");
        cs.push({ kind, faces: [s.faces[0], s.faces[1]], source });
      } else {
        const walls = s.kind === "walls" ? s.ids : s.kind === "faces" ? s.faces.map((f) => f.wall) : [];
        if (!walls.length) throw new CommandError("select walls first");
        if (kind === "collinear") {
          if (walls.length !== 2) throw new CommandError("select two walls");
          cs.push({ kind, walls: [walls[0], walls[1]], source });
        } else if (kind === "angle") {
          let parameter = this._angleParam.parameter;
          if (!d.parameters?.[parameter] || d.parameters[parameter].unit !== "deg") {
            const w = this.scene!.walls.find((x) => x.id === walls[0])!;
            const r = cmd.addParameter(d, "angle", { unit: "deg", initial: Math.round(((Math.atan2(w.b[1] - w.a[1], w.b[0] - w.a[0]) * 180) / Math.PI - this._angleParam.plus) * 100) / 100 });
            d = r.doc;
            parameter = r.id;
          }
          for (const wall of walls) cs.push({ kind, wall, parameter, ...(this._angleParam.plus ? { plus_deg: this._angleParam.plus } : {}), source });
        } else for (const wall of walls) cs.push({ kind, wall, source });
      }
      for (const c of cs) d = cmd.addConstraint(d, c, list);
      return d;
    });
  }

  // Readings

  private enterReading(r: WantReading, text: string): void {
    const doc = this._doc;
    const v = parseNumber(text);
    if (!doc) return;
    if (v === null) return this.flash("enter a number");
    const deg = r.kind === "parameter" && doc.parameters?.[r.parameter]?.unit === "deg";
    const value = deg ? v : v / 100;
    const ok = this.commit(() => {
      const d = structuredClone(doc);
      const source = cmd.tapeSourceFor(d, new Date());
      switch (r.kind) {
        case "dimension":
          return cmd.addDimension(d, { from: r.from, to: r.to, value, source }).doc;
        case "parameter":
          return cmd.readParameter(d, r.parameter, value, source);
        case "opening_field":
          return cmd.readOpeningField(d, r.opening, r.field, value, source);
      }
    });
    if (ok) this._active = null;
  }

  private tapeDimension(from: Corner, to: Corner, metres: number): void {
    const doc = this._doc;
    if (!doc) return;
    this.commit(() => {
      const d = structuredClone(doc);
      return cmd.addDimension(d, { from, to, value: metres, source: cmd.tapeSourceFor(d, new Date()) }).doc;
    });
  }

  private cornerLabel(c: Corner): string {
    const room = this._doc ? cmd.floorOf(this._doc).rooms[c.room] : undefined;
    return `${room?.name ?? c.room} at ${c.node}`;
  }

  private readingLabel(r: WantReading): string {
    switch (r.kind) {
      case "dimension": {
        const same = r.from.room === r.to.room;
        return same ? `${this.cornerLabel(r.from).split(" at ")[0]}: ${r.from.node} to ${r.to.node}` : `${this.cornerLabel(r.from)} to ${this.cornerLabel(r.to)}`;
      }
      case "parameter":
        return `Parameter ${r.parameter}`;
      case "opening_field":
        return `Opening ${r.opening}: ${r.field}`;
    }
  }

  /** The current value of what a reading measures, and its unit. */
  private readingNow(r: WantReading): { value: number | null; unit: "cm" | "°" } {
    const doc = this._doc!;
    switch (r.kind) {
      case "dimension": {
        const c = this.corners;
        const [a, b] = [c[cornerKey(r.from)], c[cornerKey(r.to)]];
        return { value: a && b ? dist(a, b) : null, unit: "cm" };
      }
      case "parameter": {
        const deg = doc.parameters?.[r.parameter]?.unit === "deg";
        return { value: this._plan?.parameters[r.parameter]?.value ?? null, unit: deg ? "°" : "cm" };
      }
      case "opening_field": {
        const o = cmd.floorOf(doc).openings?.[r.opening];
        return { value: fieldValue(doc, this._plan, o?.[r.field]), unit: "cm" };
      }
    }
  }

  /** Corners a reading highlights: a dimension's two; an opening's `from` corner. */
  private activeCorners(): Corner[] {
    const r = this._active;
    if (!r || !this._doc) return [];
    if (r.kind === "dimension") return [r.from, r.to];
    if (r.kind === "opening_field") {
      const o = cmd.floorOf(this._doc).openings?.[r.opening];
      return o ? [o.from] : [];
    }
    return [];
  }

  private activate(r: WantReading): void {
    this._active = r;
    const corners = this.activeCorners().map((c) => this.corners[cornerKey(c)]).filter(Boolean);
    const [w, h] = this._size;
    if (corners.some((p) => {
      const s = this.toScreen(p);
      return s[0] < 0 || s[1] < 0 || s[0] > w || s[1] > h;
    })) {
      const m = corners.reduce((x, y) => add(x, scale(y, 1 / corners.length)), [0, 0] as Vec2);
      this._view = { ...this._view, tx: w / 2 - m[0] * this._view.k, ty: h / 2 + m[1] * this._view.k };
    }
    this.updateComplete.then(() => (this.renderRoot.querySelector(".sheet input") as HTMLInputElement | null)?.focus());
  }

  // Keyboard and tools

  private onKey = (e: KeyboardEvent): void => {
    const path = e.composedPath();
    if (path.some((el) => el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)) return;
    if (!path.includes(this) && document.activeElement !== document.body) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      e.shiftKey ? this.redo() : this.undo();
    } else if (mod && e.key.toLowerCase() === "y") {
      e.preventDefault();
      this.redo();
    } else if (e.key === "Escape" || e.key === "Enter") {
      this.endTool();
    } else if (e.key === "Delete" || e.key === "Backspace") {
      this.deleteSelection();
    }
  };

  private endTool(): void {
    this._anchor = null;
    this._snap = null;
    if (this._image) this._image = { ...this._image, points: [] };
    if (this._tool !== "select" && this._tool !== "wall" && this._tool !== "rect") this._tool = "select";
  }

  private setTool(t: Tool): void {
    this.endTool();
    this._tool = t;
  }

  private deleteSelection(): void {
    const doc = this._doc;
    const s = this._sel;
    if (!doc) return;
    const positions = this.scene?.nodes ?? {};
    const run = (f: () => Measurements) => this.commit(f) && (this._sel = NONE);
    switch (s.kind) {
      case "node":
        return void run(() => cmd.deleteNode(doc, s.id, positions));
      case "walls":
        return void run(() => s.ids.reduce((d, id) => (cmd.floorOf(d).walls[id] ? cmd.deleteWall(d, id) : d), doc));
      case "room":
        return void run(() => cmd.deleteRoom(doc, s.id));
      case "opening":
        return void run(() => cmd.deleteOpening(doc, s.id));
      case "constraint":
        return void run(() => cmd.removeConstraint(doc, s.list, s.index));
      case "dimension":
        return void run(() => cmd.deleteDimension(doc, s.id));
    }
  }

  // Rendering

  protected override render(): TemplateResult {
    const narrow = this._narrow;
    return html`
      <div class="root ${narrow ? "narrow" : ""}">
        ${narrow ? this.renderNarrowHead() : this.renderToolbar()}
        <div class="plan">
          ${this._message ? html`<div class="message" role="alert">${this._message}</div>` : nothing}
          <svg
            class="canvas"
            @pointerdown=${this.onPointerDown}
            @pointermove=${this.onPointerMove}
            @pointerup=${this.onPointerUp}
            @pointercancel=${this.onPointerCancel}
            @wheel=${this.onWheel}
          >
            ${this.renderUnderlays()} ${this.renderGrid()} ${this._doc && this.scene ? this.renderPlan(this._doc, this.scene) : nothing} ${this.renderDrawing()}
          </svg>
        </div>
        <div class="side">${narrow ? this.renderReadings() : this.renderSide()}</div>
        ${this.renderStatus()}
      </div>
    `;
  }

  private renderNarrowHead(): TemplateResult {
    return html`<div class="narrow-head">
      <button title="Undo" aria-label="Undo" ?disabled=${!this.history.canUndo} @click=${() => this.undo()}>↶</button>
      <button title="Redo" aria-label="Redo" ?disabled=${!this.history.canRedo} @click=${() => this.redo()}>↷</button>
      <button title="Fit the plan" @click=${() => this.fit()}>Fit</button>
      <span class="grow">${this.summary()}</span>
    </div>`;
  }

  private summary(): string {
    const r = this._report;
    if (this._error) return this._error;
    if (!this._doc) return "a new home";
    if (!r) return "checking…";
    return r.complete ? "survey complete" : `${r.counts.failing} unmeasured · ${r.readings.length} readings`;
  }

  private renderToolbar(): TemplateResult {
    const tool = (t: Tool, label: string, title: string) =>
      html`<button class=${this._tool === t ? "on" : ""} title=${title} data-tool=${t} @click=${() => this.setTool(t)}>${label}</button>`;
    const s = this._sel;
    const walls = s.kind === "walls" ? s.ids.length : s.kind === "faces" ? s.faces.length : 0;
    const faces = s.kind === "faces" ? s.faces.length : 0;
    const con = (kind: Constraint["kind"], title: string, ok: boolean) =>
      html`<button title=${title} data-constrain=${kind} ?disabled=${!ok || !this._doc} @click=${() => this.constrain(kind)}>${GLYPHS[kind]}</button>`;
    const sources = Object.keys(this._doc?.sources ?? {});
    return html`<div class="toolbar">
      <button title="Undo (Ctrl+Z)" aria-label="Undo" ?disabled=${!this.history.canUndo} @click=${() => this.undo()}>↶</button>
      <button title="Redo (Ctrl+Shift+Z)" aria-label="Redo" ?disabled=${!this.history.canRedo} @click=${() => this.redo()}>↷</button>
      <span class="sep"></span>
      ${tool("select", "Select", "Select; drag a node")} ${tool("wall", "Wall", "Draw walls node to node; Esc ends")}
      ${tool("rect", "Rectangle", "Draw four walls from two corners")} ${tool("door", "Door", "Place a door on a wall")}
      ${tool("window", "Window", "Place a window on a wall")}
      <span class="sep"></span>
      ${con("horizontal", "Horizontal", walls >= 1)} ${con("vertical", "Vertical", walls >= 1)} ${con("angle", "Angle to a parameter", walls >= 1)}
      ${con("collinear", "Collinear: two walls on one centreline", walls === 2 && faces === 0)} ${con("flush", "Flush: two faces in one plane", faces === 2)}
      <select title="Source of new constraints" data-constraint-source @change=${(e: Event) => (this._copts = { ...this._copts, source: (e.target as HTMLSelectElement).value })}>
        <option value="" ?selected=${!this._copts.source}>site</option>
        ${sources.filter((x) => x !== "site").map((x) => html`<option ?selected=${this._copts.source === x}>${x}</option>`)}
      </select>
      <label class="check" title="Store new constraints as candidates, not applied"><input type="checkbox" data-candidate .checked=${this._copts.list === "candidates"}
        @change=${(e: Event) => (this._copts = { ...this._copts, list: (e.target as HTMLInputElement).checked ? "candidates" : "constraints" })} />candidate</label>
      <span class="sep"></span>
      <button class=${this._auto ? "on" : ""} title="Snaps create constraints from the sketch" data-auto @click=${() => (this._auto = !this._auto)}>Sketch constraints</button>
      <button class=${this._snapOff ? "on" : ""} title="Snap nothing (or hold Alt)" @click=${() => (this._snapOff = !this._snapOff)}>No snap</button>
      <select title="Grid" data-grid @change=${(e: Event) => this.setGrid((e.target as HTMLSelectElement).value as GridMode)}>
        ${(["off", "plan", "wall"] as GridMode[]).map((g) => html`<option value=${g} ?selected=${this._grid === g}>Grid: ${g}</option>`)}
      </select>
      <button title="Fit the plan to the view" @click=${() => this.fit()}>Fit</button>
    </div>`;
  }

  private setGrid(g: GridMode): void {
    if (g === "wall") {
      const s = this._sel;
      const w = s.kind === "walls" ? s.ids[0] : s.kind === "faces" ? s.faces[0].wall : this._gridWall;
      if (!w) {
        this.flash("select a wall to align the grid to");
        this.requestUpdate();
        return;
      }
      this._gridWall = w;
    }
    this._grid = g;
  }

  private renderStatus(): TemplateResult {
    const hints: Record<Tool, string> = {
      select: !this._doc
        ? this._narrow
          ? "a new home: draw its walls on a wider screen first"
          : "a new home: choose Rectangle or Wall and draw the first room, or add a plan image under Images"
        : this._narrow
          ? "tap a reading to enter it; pinch to zoom"
          : "click to select, shift-click to add; drag a node; click inside walls to name a room",
      wall: this._anchor ? "click the wall's end; ending on a wall splits it; Esc ends" : "click where the wall starts",
      rect: this._anchor ? "click the opposite corner" : "click the first corner",
      door: "click a wall, or a face from inside its room",
      window: "click a wall, or a face from inside its room",
      scale: `click two points on the image (${this._image?.points.length ?? 0}/2), then type their distance`,
      pick: "click where the selected node or corner is on the image",
      segment: this._image?.points.length ? "click the segment's end" : "click the segment's start on the image",
    };
    const fit = this._report?.fit ?? null;
    const folded = this.folded;
    const grid = this.gridDef;
    return html`<div class="status">
      <span>${hints[this._tool]}</span>
      ${folded.length ? html`<span class="error" data-folded>solved outline crosses itself: ${folded.join(", ")}</span>` : nothing}
      ${grid ? html`<span data-grid-step>grid ${formatStep(grid.step)}</span>` : nothing}
      ${this._cursor ? html`<span>${this._cursor[0].toFixed(3)}, ${this._cursor[1].toFixed(3)} m</span>` : nothing}
      ${this._snap?.kind ? html`<span>snap: ${this._snap.kind}${this._snap.angle ? ` ${this._snap.angle.label}` : ""}</span>` : nothing}
      ${fit ? html`<span class=${fit.ok ? "" : "error"}>fit ${fit.cost_per_dof?.toFixed(2) ?? "–"}/dof</span>` : nothing}
      ${this._narrow ? nothing : html`<span class=${this._error ? "error" : ""}>${this.summary()}</span>`}
    </div>`;
  }

  private renderUnderlays(): TemplateResult[] {
    const out: TemplateResult[] = [];
    const all: [string, Source][] = [...Object.entries(this._doc?.sources ?? {}), ...Object.entries(this._pending)];
    for (const [id, s] of all) {
      if (!s.image || this._hidden[id]) continue;
      const t = this.transformOf(id);
      if (!t) continue;
      const url = this.assets.url(s.image);
      const size = this.natural[url];
      if (!size) {
        void this.naturalSize(s.image).then(() => this.requestUpdate());
        continue;
      }
      const M = imageMatrix(t, this._view);
      const segs = (s.segments ?? []).map((g) => [this.toScreen(pixelToPlan(t, g.a)), this.toScreen(pixelToPlan(t, g.b))]);
      const picks = (s.picks ?? []).map((p) => ({ s: this.toScreen(pixelToPlan(t, p.px)), at: p.at }));
      const working = this._image?.source === id;
      out.push(svg`<g data-underlay=${id} pointer-events="none">
        <image href=${url} width=${size[0]} height=${size[1]} transform="matrix(${M.join(" ")})" opacity=${s.kind === "occupancy_map" ? 0.35 : 0.45}
          preserveAspectRatio="none" style=${s.kind === "occupancy_map" ? "image-rendering:pixelated" : ""} />
        ${segs.map(([a, b]) => svg`<line class="segment" x1=${a[0]} y1=${a[1]} x2=${b[0]} y2=${b[1]} stroke="var(--fe-segment)" stroke-width="2" stroke-opacity="0.8" />`)}
        ${working || this._tab === "images"
          ? picks.map((p) => svg`<path d="M${p.s[0] - 5},${p.s[1]}h10M${p.s[0]},${p.s[1] - 5}v10" stroke="var(--fe-select)" stroke-width="1.5" />`)
          : nothing}
        ${working ? (this._image?.points ?? []).map((px) => {
          const q = this.toScreen(pixelToPlan(t, px));
          return svg`<circle cx=${q[0]} cy=${q[1]} r="5" fill="none" stroke="var(--fe-select)" stroke-width="2" />`;
        }) : nothing}
      </g>`);
    }
    return out;
  }

  private renderGrid(): TemplateResult | typeof nothing {
    const g = this.gridDef;
    if (!g) return nothing;
    const [w, h] = this._size;
    const a = this.toPlan([0, h]);
    const b = this.toPlan([w, 0]);
    const { minor, major } = gridLines(g, a, b);
    const line = ([p0, p1]: [Vec2, Vec2], op: number) => {
      const [p, q] = [this.toScreen(p0), this.toScreen(p1)];
      return svg`<line x1=${p[0]} y1=${p[1]} x2=${q[0]} y2=${q[1]} stroke="var(--fe-muted)" stroke-opacity=${op} stroke-width="1" />`;
    };
    return svg`<g pointer-events="none" data-grid-lines>${minor.map((l) => line(l, 0.12))}${major.map((l) => line(l, 0.3))}</g>`;
  }

  private renderPlan(doc: Measurements, scene: Scene): TemplateResult {
    const S = this.toScreen;
    const k = this._view.k;
    const sel = this._sel;
    const pts = (ps: Vec2[]) => ps.map((p) => S(p).map((v) => v.toFixed(1)).join(",")).join(" ");
    const f = cmd.floorOf(doc);
    const selWalls = new Set(sel.kind === "walls" ? sel.ids : sel.kind === "faces" ? sel.faces.map((x) => x.wall) : []);
    const labels = new Labeller();
    const active = this.activeCorners();
    const loops = this._report?.unnamed_loops ?? [];
    return svg`
      <g data-walls>${scene.walls.map((w) => {
        const [a, b] = [S(w.a), S(w.b)];
        const on = selWalls.has(w.id) && sel.kind === "walls";
        if (w.virtual)
          return svg`<line data-wall=${w.id} x1=${a[0]} y1=${a[1]} x2=${b[0]} y2=${b[1]} stroke=${on ? "var(--fe-select)" : "var(--fe-muted)"} stroke-width="1.5" stroke-dasharray="6 4" />`;
        return svg`<line data-wall=${w.id} x1=${a[0]} y1=${a[1]} x2=${b[0]} y2=${b[1]} stroke=${on ? "var(--fe-select-wall)" : "var(--fe-wall)"}
          stroke-width=${Math.max(w.t * k, 1.5)} stroke-linecap="square" />`;
      })}</g>
      ${loops.map((loop) => {
        const poly = loop.nodes.map((n) => scene.nodes[n]).filter(Boolean);
        const on = sel.kind === "loop" && sel.loop.nodes.join() === loop.nodes.join();
        return svg`<polygon class="loop" data-loop=${loop.nodes.join(" ")} points=${pts(poly)} fill="var(--fe-loop)" fill-opacity=${on ? 0.5 : 0.25}
          stroke=${on ? "var(--fe-select)" : "none"} stroke-width="2" stroke-dasharray="5 4" />`;
      })}
      ${scene.rooms.map((r) => {
        const on = sel.kind === "room" && sel.id === r.id;
        return svg`<polygon data-room=${r.id} points=${pts(r.inner)} fill=${r.kind === "indoor" ? "var(--fe-room)" : "transparent"}
          stroke=${r.folded ? "var(--fe-strained)" : on ? "var(--fe-select)" : "none"} stroke-width="2" stroke-dasharray=${r.kind === "outdoor" || r.folded ? "6 4" : "none"} />`;
      })}
      ${scene.faces.map((x) => {
        const [a, b] = [S(x.a), S(x.b)];
        const on = sel.kind === "faces" && sel.faces.some((y) => sameFace(y, x));
        return svg`<line class="face" data-face=${faceKey(x)} data-tone=${x.tone} x1=${a[0]} y1=${a[1]} x2=${b[0]} y2=${b[1]}
          stroke=${on ? "var(--fe-select)" : `var(--fe-${x.tone})`} stroke-width=${on ? 3.5 : 1.6} />`;
      })}
      ${Object.entries(f.openings ?? {}).map(([id, o]) => this.renderOpening(doc, scene, id, o))}
      ${this.renderLabels(doc, scene, labels)}
      ${this._narrow ? nothing : this.renderGlyphs(doc, scene, labels)}
      ${this._narrow
        ? nothing
        : Object.entries(scene.nodes).map(([id, p]) => {
            const s = S(p);
            const on = sel.kind === "node" && sel.id === id;
            const origin = id === doc.origin;
            return svg`<circle data-node=${id} cx=${s[0]} cy=${s[1]} r=${on ? 5 : 3} fill=${on ? "var(--fe-select)" : origin ? "var(--fe-text)" : "var(--fe-panel)"}
              stroke="var(--fe-text)" stroke-width="1" />`;
          })}
      ${scene.corners.map((c) => {
        const s = S(c.p);
        const picked = sel.kind === "corners" && sel.corners.some((x) => sameCorner(x, c));
        const hot = active.some((x) => sameCorner(x, c));
        if (!picked && !hot && this._narrow) return nothing;
        const r = picked || hot ? 5 : 2.5;
        return svg`<rect data-corner=${cornerKey(c)} x=${s[0] - r} y=${s[1] - r} width=${2 * r} height=${2 * r}
          fill=${picked || hot ? "var(--fe-select)" : "var(--fe-panel)"} stroke=${picked || hot ? "var(--fe-select)" : "var(--fe-muted)"} stroke-width="1" />`;
      })}
      ${active.length === 2 ? (() => {
        const [a, b] = active.map((c) => this.corners[cornerKey(c)]).filter(Boolean).map(S);
        return a && b ? svg`<line class="active-reading" x1=${a[0]} y1=${a[1]} x2=${b[0]} y2=${b[1]} stroke="var(--fe-select)" stroke-width="2" stroke-dasharray="6 4" pointer-events="none" />` : nothing;
      })() : nothing}
      ${this._drag && this._drag.node === doc.origin ? (() => {
        const s = S(this._drag.at);
        return svg`<circle cx=${s[0]} cy=${s[1]} r="6" fill="none" stroke="var(--fe-select)" stroke-width="2" />`;
      })() : nothing}
    `;
  }

  private renderOpening(doc: Measurements, scene: Scene, id: string, o: Opening): TemplateResult | typeof nothing {
    const span = openingSpan(doc, this._plan!, scene, o);
    if (!span) return nothing;
    const S = this.toScreen;
    const items = new Map(this._report?.items.map((i) => [i.id, i]) ?? []);
    const failing = OPENING_FIELDS.some((x) => items.get(`opening:${id}.${x}`)?.passing === false);
    const stroke = this._sel.kind === "opening" && this._sel.id === id ? "var(--fe-select)" : failing ? "var(--fe-uncertain)" : "var(--fe-ok)";
    const cut = span.cut.map(S);
    const parts: TemplateResult[] = [];
    const { start, end } = span.hingeAt;
    if (o.kind === "window" || o.kind === "panel") {
      const n = scale(unit(left(sub(span.wall.b, span.wall.a))), span.wall.t / 4);
      for (const k of [-1, 1]) {
        const [a, b] = [S(add(start, scale(n, k))), S(add(end, scale(n, k)))];
        parts.push(svg`<line x1=${a[0]} y1=${a[1]} x2=${b[0]} y2=${b[1]} stroke=${stroke} stroke-width="1" />`);
      }
    } else if (o.kind === "door") {
      const into = o.into === o.from.room ? span.normal : scale(span.normal, -1);
      const w = dist(start, end);
      const atStart = !o.hinge || o.hinge === o.from.node;
      const hinges: [Vec2, Vec2, number][] = o.leaves === 2 ? [[start, end, w / 2], [end, start, w / 2]] : atStart ? [[start, end, w]] : [[end, start, w]];
      for (const [h, toward, r] of hinges) {
        if (o.motion === "sliding") {
          const [a, b] = [S(add(h, scale(into, 0.03))), S(add(add(h, scale(unit(sub(toward, h)), r)), scale(into, 0.03)))];
          parts.push(svg`<line x1=${a[0]} y1=${a[1]} x2=${b[0]} y2=${b[1]} stroke=${stroke} stroke-width="1.5" />`);
          continue;
        }
        const tip = add(h, scale(into, r));
        const close = add(h, scale(unit(sub(toward, h)), r));
        const [hs, ts, cs] = [S(h), S(tip), S(close)];
        const rs = r * this._view.k;
        const sweep = (ts[0] - hs[0]) * (cs[1] - hs[1]) - (ts[1] - hs[1]) * (cs[0] - hs[0]) > 0 ? 1 : 0;
        parts.push(svg`<line x1=${hs[0]} y1=${hs[1]} x2=${ts[0]} y2=${ts[1]} stroke=${stroke} stroke-width="1.5" />
          <path d="M${ts[0]},${ts[1]} A${rs},${rs} 0 0 ${sweep} ${cs[0]},${cs[1]}" fill="none" stroke=${stroke} stroke-width="1" stroke-dasharray="3 3" />`);
      }
    }
    return svg`<g data-opening=${id} data-kind=${o.kind}>
      <polygon points=${cut.map((p) => p.join(",")).join(" ")} fill="var(--fe-bg)" stroke=${stroke} stroke-width="1" />
      ${parts}
    </g>`;
  }

  /** Room names, taped dimensions and reference dimensions, most important first; a label that
   * would overlap one already drawn is left out. */
  private renderLabels(doc: Measurements, scene: Scene, labels: Labeller): TemplateResult[] {
    const S = this.toScreen;
    const out: TemplateResult[] = [];
    const text = (p: Vec2, s: string, attrs: { size?: number; fill?: string; angle?: number; data?: string; weight?: number }) => {
      const size = attrs.size ?? 10;
      const w = s.length * size * 0.56 + 4;
      const ang = attrs.angle ?? 0;
      const box = Math.abs(Math.cos((ang * Math.PI) / 180)) > 0.7 ? [w, size + 3] : [size + 3, w];
      if (!labels.place(p, box[0], box[1])) return;
      out.push(svg`<text x=${p[0]} y=${p[1]} transform="rotate(${ang} ${p[0]} ${p[1]})" text-anchor="middle" dominant-baseline="middle" font-size=${size}
        font-weight=${attrs.weight ?? 400} fill=${attrs.fill ?? "var(--fe-muted)"} data-dimension=${attrs.data ?? nothing} pointer-events=${attrs.data ? "auto" : "none"}>${s}</text>`);
    };
    const screenAngle = (a: Vec2, b: Vec2) => {
      const [p, q] = [S(a), S(b)];
      let ang = (Math.atan2(q[1] - p[1], q[0] - p[0]) * 180) / Math.PI;
      if (ang > 90) ang -= 180;
      if (ang < -90) ang += 180;
      return ang;
    };
    const inward = (a: Vec2, b: Vec2, room: Vec2[], px: number): Vec2 => {
      const m = S(mid(a, b));
      const [p, q] = [S(a), S(b)];
      const n = unit([q[1] - p[1], -(q[0] - p[0])]);
      const probe = this.toPlan(add(m, scale(n, 4)));
      const sign = pointInPolygon(probe, room) ? 1 : -1;
      return add(m, scale(n, sign * px));
    };
    const sel = this._sel;
    const selectedDim = sel.kind === "dimension" ? sel.id : null;
    const dims = [...scene.dimensions].sort((a, b) => Number(b.id === selectedDim) - Number(a.id === selectedDim));
    for (const r of scene.rooms) {
      const c = r.inner.reduce((s, p) => add(s, scale(p, 1 / r.inner.length)), [0, 0] as Vec2);
      text(S(c), r.name, { size: 11, fill: "var(--fe-text)", weight: 600 });
    }
    for (const d of dims) {
      if (dist(S(d.a), S(d.b)) < 30) continue;
      const room = scene.rooms.find((r) => r.id === doc.dimensions![d.id].from.room);
      const at = room ? inward(d.a, d.b, room.inner, 22) : S(mid(d.a, d.b));
      text(at, formatCm(d.value), { fill: `var(--fe-${d.tone})`, angle: screenAngle(d.a, d.b), data: d.id, weight: selectedDim === d.id ? 700 : 400 });
    }
    const unmeasured = scene.faces.filter((x) => !x.measured && x.sigma !== null).sort((a, b) => (b.sigma ?? 0) - (a.sigma ?? 0));
    for (const x of unmeasured) {
      if (dist(S(x.a), S(x.b)) < 40) continue;
      const room = scene.rooms.find((r) => r.id === x.room)!;
      text(inward(x.a, x.b, room.inner, 11), `(${formatCm(x.length)} ±${formatCm(x.sigma!)})`, { size: 9, fill: `var(--fe-${x.tone})`, angle: screenAngle(x.a, x.b) });
    }
    return out;
  }

  /** Constraint glyphs: for the selected or hovered walls always, and for others only where the
   * wall is long enough on screen to hold them clear of each other. */
  private renderGlyphs(doc: Measurements, scene: Scene, labels: Labeller): TemplateResult[] {
    const shown = new Set([...this._hoverWalls, ...(this._sel.kind === "walls" ? this._sel.ids : []), ...(this._sel.kind === "faces" ? this._sel.faces.map((x) => x.wall) : [])]);
    const perWall = new Map<string, { list: ConstraintList; index: number; c: Constraint }[]>();
    for (const list of ["constraints", "candidates"] as const)
      (doc[list] ?? []).forEach((c, index) => {
        const wall = c.kind === "flush" ? c.faces[0].wall : c.kind === "collinear" ? c.walls[1] : c.wall;
        if (!perWall.has(wall)) perWall.set(wall, []);
        perWall.get(wall)!.push({ list, index, c });
      });
    const out: TemplateResult[] = [];
    const selected = this._sel.kind === "constraint" ? this._sel : null;
    const ordered = [...perWall].sort(([a], [b]) => Number(shown.has(b)) - Number(shown.has(a)));
    for (const [wall, list] of ordered) {
      const w = scene.walls.find((x) => x.id === wall);
      if (!w) continue;
      const [sa, sb] = [this.toScreen(w.a), this.toScreen(w.b)];
      const length = dist(sa, sb);
      const fits = length >= list.length * 16 + 24;
      if (!shown.has(wall) && !fits) continue;
      const u = unit(sub(sb, sa));
      const n: Vec2 = [-u[1], u[0]];
      const m = mid(sa, sb);
      const off = (w.t * this._view.k) / 2 + 11;
      list.forEach((g, i) => {
        const along = (i - (list.length - 1) / 2) * 16;
        const p: Vec2 = [m[0] + u[0] * along + n[0] * off, m[1] + u[1] * along + n[1] * off];
        if (!labels.place(p, 15, 15) && !shown.has(wall)) return;
        out.push(this.glyph(g.list, g.index, g.c, p, selected?.list === g.list && selected.index === g.index));
      });
    }
    return out;
  }

  private glyph(list: ConstraintList, index: number, c: Constraint, p: Vec2, selected: boolean): TemplateResult {
    const sketch = this._doc?.sources[c.source]?.kind === "sketch";
    const candidate = list === "candidates";
    const fill = selected ? "var(--fe-select)" : sketch ? "var(--fe-sketch)" : candidate ? "transparent" : "var(--fe-panel)";
    const text = selected || sketch ? "#fff" : "var(--fe-text)";
    return svg`<g data-glyph=${`${list}:${index}`} data-kind=${c.kind} data-source=${c.source} class="glyph ${sketch ? "sketch" : ""}" style="cursor:pointer">
      <rect x=${p[0] - 7} y=${p[1] - 7} width="14" height="14" rx=${sketch ? 7 : 2} fill=${fill}
        stroke=${sketch ? "var(--fe-sketch)" : "var(--fe-muted)"} stroke-dasharray=${candidate ? "2 2" : "none"} />
      <text x=${p[0]} y=${p[1] + 0.5} text-anchor="middle" dominant-baseline="middle" font-size="9" fill=${text} pointer-events="none">${GLYPHS[c.kind]}</text>
    </g>`;
  }

  private renderDrawing(): TemplateResult {
    const S = this.toScreen;
    const h = this._snap;
    const a = this._anchor;
    const cur = h ? S(h.point) : null;
    const parts: TemplateResult[] = [];
    if (a && cur && this._tool === "wall") {
      const s = S(a.at);
      parts.push(svg`<line x1=${s[0]} y1=${s[1]} x2=${cur[0]} y2=${cur[1]} stroke="var(--fe-select)" stroke-width="2" />`);
    }
    if (a && h && this._tool === "rect") {
      const q = [a.at, [h.point[0], a.at[1]], h.point, [a.at[0], h.point[1]]].map((p) => S(p as Vec2));
      parts.push(svg`<polygon points=${q.map((p) => p.join(",")).join(" ")} fill="none" stroke="var(--fe-select)" stroke-width="2" />`);
    }
    if (a) {
      const s = S(a.at);
      parts.push(svg`<circle cx=${s[0]} cy=${s[1]} r="3" fill="var(--fe-select)" />`);
    }
    const work = this._image;
    if (work && this._tool === "segment" && work.points.length && cur) {
      const t = this.transformOf(work.source);
      if (t) {
        const s = S(pixelToPlan(t, work.points[0]));
        parts.push(svg`<line x1=${s[0]} y1=${s[1]} x2=${cur[0]} y2=${cur[1]} stroke="var(--fe-segment)" stroke-width="2" />`);
      }
    }
    for (const [p0, p1] of h?.guides ?? []) {
      const [p, q] = [S(p0), S(p1)];
      parts.push(svg`<line class="guide" x1=${p[0]} y1=${p[1]} x2=${q[0]} y2=${q[1]} stroke="var(--fe-accent)" stroke-width="1" stroke-dasharray="4 3" />`);
    }
    if (cur && h?.kind) parts.push(this.snapGlyph(h, cur));
    return svg`<g pointer-events="none">${parts}</g>`;
  }

  private snapGlyph(h: SnapResult, p: Vec2): TemplateResult {
    const [x, y] = p;
    const c = "var(--fe-accent)";
    const shapes: Record<string, TemplateResult> = {
      node: svg`<rect x=${x - 6} y=${y - 6} width="12" height="12" fill="none" stroke=${c} stroke-width="2" />`,
      midpoint: svg`<path d="M${x},${y - 7}L${x + 7},${y + 5}L${x - 7},${y + 5}Z" fill="none" stroke=${c} stroke-width="2" />`,
      intersection: svg`<path d="M${x - 6},${y - 6}L${x + 6},${y + 6}M${x + 6},${y - 6}L${x - 6},${y + 6}" stroke=${c} stroke-width="2" />`,
      perpendicular: svg`<path d="M${x - 6},${y + 6}H${x + 6}M${x},${y + 6}V${y - 6}" stroke=${c} stroke-width="2" fill="none" />`,
      on_wall: svg`<circle cx=${x} cy=${y} r="5" fill="none" stroke=${c} stroke-width="2" />`,
      angle: svg`<path d="M${x - 7},${y + 5}H${x + 7}M${x - 7},${y + 5}L${x + 3},${y - 6}" stroke=${c} stroke-width="2" fill="none" />`,
      segment: svg`<circle cx=${x} cy=${y} r="5" fill="none" stroke="var(--fe-segment)" stroke-width="2" />`,
      grid: svg`<path d="M${x - 5},${y}H${x + 5}M${x},${y - 5}V${y + 5}" stroke=${c} stroke-width="1.5" />`,
    };
    return svg`<g data-snap=${h.kind ?? ""}>${shapes[h.kind!] ?? nothing}${h.angle ? svg`<text x=${x + 9} y=${y - 9} font-size="10" fill=${c}>${h.angle.label}</text>` : nothing}</g>`;
  }

  // Side panels

  private renderSide(): TemplateResult {
    const tab = (t: Tab, label: string) => html`<button class=${this._tab === t ? "on" : ""} data-tab=${t} @click=${() => (this._tab = t)}>${label}</button>`;
    const body: Record<Tab, () => TemplateResult> = {
      edit: () => this.renderSelection(),
      readings: () => this.renderReadings(),
      parameters: () => this.renderParameters(),
      images: () => this.renderImages(),
      view: () => this.renderViewPanel(),
    };
    return html`<div class="tabs">
        ${tab("edit", "Edit")} ${tab("readings", "Readings")} ${tab("parameters", "Parameters")} ${tab("images", "Images")} ${tab("view", "View")}
      </div>
      ${body[this._tab]()}`;
  }

  private cmInput(label: string, name: string, onEnter: (metres: number) => void, now?: number | null): TemplateResult {
    const submit = (input: HTMLInputElement) => {
      const v = parseNumber(input.value);
      if (v === null) return this.flash("enter a number of centimetres");
      onEnter(v / 100);
      input.value = "";
    };
    return html`<div class="row">
      <label>${label}</label>
      <input class="num" inputmode="decimal" name=${name} placeholder=${now != null ? formatCm(now) : "cm"}
        @keydown=${(e: KeyboardEvent) => e.key === "Enter" && submit(e.target as HTMLInputElement)} />
      <button data-submit=${name} @click=${(e: Event) => submit((e.target as HTMLElement).previousElementSibling as HTMLInputElement)}>Add</button>
    </div>`;
  }

  private sourceSelect(value: string, onChange: (v: string) => void, name = "source"): TemplateResult {
    const ids = Object.keys(this._doc?.sources ?? {});
    return html`<select name=${name} @change=${(e: Event) => onChange((e.target as HTMLSelectElement).value)}>
      ${ids.map((x) => html`<option ?selected=${x === value}>${x}</option>`)}
    </select>`;
  }

  private renderSelection(): TemplateResult {
    const doc = this._doc;
    const scene = this.scene;
    if (!doc || !scene) return html`<div class="panel muted">${this._error ?? "A new home. Draw its first room with Rectangle or Wall, or add a plan image under Images to trace."}</div>`;
    const s = this._sel;
    switch (s.kind) {
      case "node":
        return this.renderNode(doc, s.id);
      case "walls":
        return this.renderWalls(doc, s.ids);
      case "faces":
        return this.renderFaces(doc, s.faces);
      case "corners":
        return this.renderCorners(doc, s.corners);
      case "room":
        return this.renderRoom(doc, s.id);
      case "loop":
        return this.renderLoop(s.loop);
      case "opening":
        return this.renderOpeningForm(doc, s.id);
      case "constraint":
        return this.renderConstraintForm(doc, s.list, s.index);
      case "dimension":
        return this.renderDimension(doc, s.id);
      case "none":
        return this.renderOverview(doc);
    }
  }

  private renderOverview(doc: Measurements): TemplateResult {
    const loops = this._report?.unnamed_loops ?? [];
    const f = cmd.floorOf(doc);
    return html`<div class="panel">
      <div class="muted">${Object.keys(f.walls).length} walls, ${Object.keys(f.rooms).length} rooms. Select a wall, a face from inside a room, a corner, a node, an opening or a glyph.
        Shift-click adds walls or faces; two corners take a dimension.</div>
      ${loops.length
        ? html`<h3>Closed loops with no room</h3>
            ${loops.map((l, i) => html`<div class="row"><button data-loop-index=${i} @click=${() => (this._sel = { kind: "loop", loop: l })}>Loop ${i + 1}</button>
              <span class="muted">${l.walls.length} walls, ${l.area.toFixed(2)} m²</span></div>`)}`
        : nothing}
    </div>`;
  }

  private renderNode(doc: Measurements, id: string): TemplateResult {
    const n = cmd.floorOf(doc).nodes[id];
    const solved = this.scene?.floor.nodes[id];
    if (!n) return html``;
    return html`<div class="panel"><h3>Node ${id}${id === doc.origin ? " (origin)" : ""}</h3>
      <div>sketch ${n.at.map((v) => v.toFixed(3)).join(", ")} m</div>
      <div>solved ${solved?.at.map((v) => v.toFixed(3)).join(", ")} m ±${formatCm(solved?.sigma ?? 0)} cm</div>
      <div class="muted">walls: ${cmd.wallsAt(cmd.floorOf(doc), id).join(", ") || "none"}</div>
      <button data-delete @click=${() => this.deleteSelection()}>Delete node</button></div>`;
  }

  private constraintsOn(doc: Measurements, wall: string): TemplateResult {
    const rows: TemplateResult[] = [];
    for (const list of ["constraints", "candidates"] as const)
      (doc[list] ?? []).forEach((c, i) => {
        const walls = c.kind === "flush" ? c.faces.map((x) => x.wall) : c.kind === "collinear" ? c.walls : [c.wall];
        if (!walls.includes(wall)) return;
        rows.push(html`<div class="row"><button data-constraint=${`${list}:${i}`} @click=${() => (this._sel = { kind: "constraint", list, index: i })}>${GLYPHS[c.kind]} ${c.kind}</button>
          <span class="muted">${c.source}${list === "candidates" ? " · candidate" : ""}</span></div>`);
      });
    return html`${rows}`;
  }

  private renderWalls(doc: Measurements, ids: string[]): TemplateResult {
    const f = cmd.floorOf(doc);
    if (ids.length !== 1) return html`<div class="panel"><h3>${ids.length} walls</h3>${this.renderAngleForm(doc)}
      <button data-delete @click=${() => this.deleteSelection()}>Delete walls</button></div>`;
    const id = ids[0];
    const w = f.walls[id];
    if (!w) return html``;
    const thick = Object.entries(doc.parameters ?? {}).filter(([, p]) => (p.unit ?? "m") === "m");
    const rooms = cmd.roomsOf(f, id);
    const set = (p: Parameters<typeof cmd.updateWall>[2]) => this.commit(() => cmd.updateWall(doc, id, p));
    return html`<div class="panel"><h3>Wall ${id}</h3>
      <div class="muted">${w.nodes.join(" → ")} · ${rooms.length ? `borders ${rooms.map((r) => f.rooms[r].name).join(", ")}` : "borders no room"}</div>
      <div class="row"><label>Thickness</label>
        <select name="thickness" ?disabled=${w.kind === "virtual"} @change=${(e: Event) => set({ thickness: (e.target as HTMLSelectElement).value })}>
          ${thick.map(([p]) => html`<option ?selected=${w.thickness === p}>${p}</option>`)}
        </select></div>
      <label class="row"><input type="checkbox" name="virtual" .checked=${w.kind === "virtual"} @change=${(e: Event) => set({ virtual: (e.target as HTMLInputElement).checked })} />virtual: a boundary with no wall</label>
      <div class="row"><label>Beyond</label>
        <select name="beyond" @change=${(e: Event) => set({ beyond: ((e.target as HTMLSelectElement).value || null) as Parameters<typeof cmd.updateWall>[2]["beyond"] })}>
          <option value="" ?selected=${!w.beyond}>a room, or nothing stated</option>
          ${BEYOND.map((b) => html`<option ?selected=${w.beyond === b}>${b}</option>`)}
        </select></div>
      ${rooms.length ? html`<div class="row">${rooms.map((r) => html`<button data-face-of=${r} @click=${() => (this._sel = { kind: "faces", faces: [{ room: r, wall: id }] })}>Face in ${f.rooms[r].name}</button>`)}</div>` : nothing}
      ${this.renderAngleForm(doc)}
      ${this.constraintsOn(doc, id)}
      <button data-delete @click=${() => this.deleteSelection()}>Delete wall</button></div>`;
  }

  private renderAngleForm(doc: Measurements): TemplateResult {
    const angles = Object.entries(doc.parameters ?? {}).filter(([, p]) => p.unit === "deg");
    const a = this._angleParam;
    return html`<div class="row" data-angle-form><label>Angle ∠</label>
      <select name="angle-parameter" @change=${(e: Event) => (this._angleParam = { ...a, parameter: (e.target as HTMLSelectElement).value })}>
        <option value="" ?selected=${!doc.parameters?.[a.parameter]}>new angle parameter</option>
        ${angles.map(([p]) => html`<option ?selected=${a.parameter === p}>${p}</option>`)}
      </select>
      <span class="muted">+</span>
      <input class="num" name="plus-deg" inputmode="decimal" .value=${String(a.plus)} @change=${(e: Event) => (this._angleParam = { ...a, plus: parseNumber((e.target as HTMLInputElement).value) ?? 0 })} />
      <span class="muted">°</span></div>`;
  }

  private renderFaces(doc: Measurements, faces: Face[]): TemplateResult {
    const scene = this.scene!;
    if (faces.length !== 1)
      return html`<div class="panel"><h3>${faces.length} faces</h3><div class="muted">${faces.map(faceKey).join(", ")}</div>
        <div class="muted">Flush (∥) holds two faces in one plane.</div></div>`;
    const face = faces[0];
    const v = scene.faces.find((x) => sameFace(x, face));
    const f = cmd.floorOf(doc);
    if (!v) return html``;
    const [from, to] = v.nodes.map((node) => ({ room: face.room, node }));
    const item = this._report?.items.find((i) => i.id === `side:${face.room}.${face.wall}`);
    const dims = Object.entries(doc.dimensions ?? {}).filter(([, d]) => (sameCorner(d.from, from) && sameCorner(d.to, to)) || (sameCorner(d.from, to) && sameCorner(d.to, from)));
    return html`<div class="panel"><h3>Face of ${face.wall} in ${f.rooms[face.room]?.name}</h3>
      <div>solved ${formatCm(v.length)} cm${v.sigma !== null ? ` ±${formatCm(v.sigma)}` : ""} · ${item?.class ?? "…"}</div>
      ${this.cmInput("Taped", "face-length", (m) => this.tapeDimension(from, to, m), v.length)}
      ${dims.map(([id, d]) => html`<div class="row"><button @click=${() => (this._sel = { kind: "dimension", id })}>${id}</button><span>${formatCm(d.value)} cm · ${d.source}</span></div>`)}
      <div class="row"><button @click=${() => (this._sel = { kind: "walls", ids: [face.wall] })}>Select the wall</button></div>
      ${this.constraintsOn(doc, face.wall)}</div>`;
  }

  private renderCorners(doc: Measurements, corners: Corner[]): TemplateResult {
    const c = this.corners;
    if (corners.length === 1) {
      const p = c[cornerKey(corners[0])];
      return html`<div class="panel"><h3>Corner of ${this.cornerLabel(corners[0])}</h3>
        <div>solved ${p?.map((v) => v.toFixed(3)).join(", ")} m</div>
        <div class="muted">Select a second corner to tape the distance between them.</div></div>`;
    }
    const [a, b] = corners;
    const [pa, pb] = [c[cornerKey(a)], c[cornerKey(b)]];
    const dims = Object.entries(doc.dimensions ?? {}).filter(([, d]) => (sameCorner(d.from, a) && sameCorner(d.to, b)) || (sameCorner(d.from, b) && sameCorner(d.to, a)));
    return html`<div class="panel"><h3>Two corners</h3>
      <div class="muted">${this.cornerLabel(a)} to ${this.cornerLabel(b)}</div>
      ${this.cmInput("Taped", "corner-distance", (m) => this.tapeDimension(a, b, m), pa && pb ? dist(pa, pb) : null)}
      ${dims.map(([id, d]) => html`<div class="row"><button @click=${() => (this._sel = { kind: "dimension", id })}>${id}</button><span>${formatCm(d.value)} cm · ${d.source}</span></div>`)}
    </div>`;
  }

  private renderRoom(doc: Measurements, id: string): TemplateResult {
    const r = cmd.floorOf(doc).rooms[id];
    if (!r) return html``;
    const set = (p: Parameters<typeof cmd.updateRoom>[2]) => this.commit(() => cmd.updateRoom(doc, id, p));
    const view = this.scene?.rooms.find((x) => x.id === id);
    return html`<div class="panel"><h3>Room ${id}</h3>
      <div class="row"><label>Name</label><input name="room-name" .value=${r.name} @change=${(e: Event) => set({ name: (e.target as HTMLInputElement).value })} /></div>
      <div class="row"><label>Kind</label>
        <select name="room-kind" @change=${(e: Event) => set({ kind: (e.target as HTMLSelectElement).value as "indoor" | "outdoor" })}>
          ${["indoor", "outdoor"].map((k) => html`<option ?selected=${r.kind === k}>${k}</option>`)}
        </select></div>
      <div class="row"><label>HA area</label><input name="area-id" .value=${r.area_id ?? ""} @change=${(e: Event) => set({ area_id: (e.target as HTMLInputElement).value || null })} /></div>
      <div class="muted">${r.nodes.join(" → ")}${view ? ` · ${view.area.toFixed(2)} m²` : ""}</div>
      ${view?.folded ? html`<div class="error">The solved outline crosses itself: a short wall has folded it.</div>` : nothing}
      <button data-delete @click=${() => this.deleteSelection()}>Delete room</button></div>`;
  }

  private renderLoop(loop: Loop): TemplateResult {
    const doc = this._doc!;
    const n = Object.keys(cmd.floorOf(doc).rooms).length + 1;
    const submit = (panel: HTMLElement) => {
      const name = (panel.querySelector("[name=room-name]") as HTMLInputElement).value.trim() || `Room ${n}`;
      const kind = (panel.querySelector("[name=room-kind]") as HTMLSelectElement).value as "indoor" | "outdoor";
      const area = (panel.querySelector("[name=area-id]") as HTMLInputElement).value.trim();
      let id = "";
      const ok = this.commit(() => {
        const r = cmd.addRoom(doc, loop.nodes, { name, kind, ...(area ? { area_id: area } : {}) });
        id = r.id;
        return r.doc;
      });
      if (ok) this._sel = { kind: "room", id };
    };
    return html`<div class="panel" data-name-room><h3>Name this loop as a room</h3>
      <div class="muted">${loop.walls.length} walls, ${loop.area.toFixed(2)} m²</div>
      <div class="row"><label>Name</label><input name="room-name" placeholder=${`Room ${n}`}
        @keydown=${(e: KeyboardEvent) => e.key === "Enter" && submit((e.target as HTMLElement).closest(".panel") as HTMLElement)} /></div>
      <div class="row"><label>Kind</label><select name="room-kind"><option>indoor</option><option>outdoor</option></select></div>
      <div class="row"><label>HA area</label><input name="area-id" placeholder="area_id" /></div>
      <button class="on" data-name-room-submit @click=${(e: Event) => submit((e.target as HTMLElement).closest(".panel") as HTMLElement)}>Name room</button></div>`;
  }

  private fieldRow(doc: Measurements, id: string, o: Opening, name: OpeningField): TemplateResult {
    const v = o[name];
    const shown = fieldValue(doc, this._plan, v);
    const lengths = Object.entries(doc.parameters ?? {}).filter(([, p]) => (p.unit ?? "m") === "m");
    const set = (x: Field | null) => this.commit(() => cmd.updateOpening(doc, id, { [name]: x }));
    const isParam = !!v && "parameter" in v;
    const source = v && "source" in v ? v.source : "";
    return html`<div class="row" data-opening-field=${name}><label>${name}</label>
      ${isParam
        ? nothing
        : html`<input class="num" inputmode="decimal" name=${name} .value=${shown != null ? formatCm(shown) : ""} placeholder="cm"
            @change=${(e: Event) => {
              const t = (e.target as HTMLInputElement).value;
              if (t.trim() === "") return set(null);
              const n = parseNumber(t);
              if (n === null) return this.flash("enter a number of centimetres");
              const d = structuredClone(doc);
              const src = source && source !== "sketch" && d.sources[source]?.kind !== "sketch" ? source : cmd.tapeSourceFor(d, new Date());
              this.commit(() => cmd.updateOpening(d, id, { [name]: { value: n / 100, source: src } }));
            }} />
          ${v && "source" in v ? this.sourceSelect(v.source, (x) => set({ ...v, source: x }), `${name}-source`) : nothing}`}
      <select name=${`${name}-parameter`} @change=${(e: Event) => {
        const p = (e.target as HTMLSelectElement).value;
        set(p ? { parameter: p } : null);
      }}>
        <option value="" ?selected=${!isParam}>${isParam ? "a reading" : "or a parameter…"}</option>
        ${lengths.map(([p]) => html`<option ?selected=${isParam && (v as { parameter: string }).parameter === p}>${p}</option>`)}
      </select></div>`;
  }

  private renderOpeningForm(doc: Measurements, id: string): TemplateResult {
    const f = cmd.floorOf(doc);
    const o = f.openings?.[id];
    if (!o) return html``;
    const w = f.walls[o.wall];
    const rooms = cmd.roomsOf(f, o.wall);
    const set = (p: cmd.OpeningPatch) => this.commit(() => cmd.updateOpening(doc, id, p));
    const corners = rooms.flatMap((room) => w.nodes.map((node) => ({ room, node })));
    return html`<div class="panel"><h3>Opening ${id}</h3>
      <div class="muted">on ${o.wall}, measured from ${this.cornerLabel(o.from)}</div>
      <div class="row"><label>Kind</label>
        <select name="opening-kind" @change=${(e: Event) => {
          const kind = (e.target as HTMLSelectElement).value as OpeningKind;
          set(kind === "door" ? { kind, leaves: o.leaves ?? 1, motion: o.motion ?? "hinged", into: o.into ?? o.from.room, hinge: o.hinge ?? o.from.node } : { kind });
        }}>
          ${["window", "door", "panel", "open"].map((k) => html`<option ?selected=${o.kind === k}>${k}</option>`)}
        </select></div>
      <div class="row"><label>From</label>
        <select name="opening-from" @change=${(e: Event) => set({ from: corners[Number((e.target as HTMLSelectElement).value)] })}>
          ${corners.map((c, i) => html`<option value=${i} ?selected=${sameCorner(c, o.from)}>${this.cornerLabel(c)}</option>`)}
        </select></div>
      ${OPENING_FIELDS.map((x) => this.fieldRow(doc, id, o, x))}
      ${o.kind === "door"
        ? html`<div class="row"><label>Leaves</label>
              <select name="leaves" @change=${(e: Event) => set({ leaves: Number((e.target as HTMLSelectElement).value) as 1 | 2 })}>
                ${[1, 2].map((n) => html`<option ?selected=${o.leaves === n}>${n}</option>`)}</select></div>
            <div class="row"><label>Motion</label>
              <select name="motion" @change=${(e: Event) => set({ motion: (e.target as HTMLSelectElement).value as "hinged" | "sliding" })}>
                ${["hinged", "sliding"].map((m) => html`<option ?selected=${o.motion === m}>${m}</option>`)}</select></div>
            <div class="row"><label>Into</label>
              <select name="into" @change=${(e: Event) => set({ into: (e.target as HTMLSelectElement).value || null })}>
                <option value="" ?selected=${!o.into}>not stated</option>
                ${rooms.map((r) => html`<option value=${r} ?selected=${o.into === r}>${f.rooms[r].name}</option>`)}</select></div>
            <div class="row"><label>Hinge</label>
              <select name="hinge" @change=${(e: Event) => set({ hinge: (e.target as HTMLSelectElement).value || null })}>
                <option value="" ?selected=${!o.hinge}>not stated</option>
                ${w.nodes.map((n) => html`<option ?selected=${o.hinge === n}>${n}</option>`)}</select></div>`
        : nothing}
      <button data-delete @click=${() => this.deleteSelection()}>Delete opening</button></div>`;
  }

  private renderConstraintForm(doc: Measurements, list: ConstraintList, index: number): TemplateResult {
    const c = doc[list]?.[index];
    if (!c) return html``;
    const patch = (p: Parameters<typeof cmd.updateConstraint>[3]) => this.commit(() => cmd.updateConstraint(doc, list, index, p));
    const subjects = c.kind === "flush" ? c.faces.map(faceKey) : c.kind === "collinear" ? c.walls : [c.wall];
    const angles = Object.entries(doc.parameters ?? {}).filter(([, p]) => p.unit === "deg");
    return html`<div class="panel"><h3>${GLYPHS[c.kind]} ${c.kind}${list === "candidates" ? " (candidate)" : ""}</h3>
      <div class="muted">${subjects.join(", ")}</div>
      ${c.kind === "angle"
        ? html`<div class="row"><label>Parameter</label>
              <select @change=${(e: Event) => patch({ parameter: (e.target as HTMLSelectElement).value })}>${angles.map(([p]) => html`<option ?selected=${c.parameter === p}>${p}</option>`)}</select></div>
            <div class="row"><label>plus °</label><input class="num" .value=${String(c.plus_deg ?? 0)} @change=${(e: Event) => patch({ plus_deg: parseNumber((e.target as HTMLInputElement).value) })} /></div>`
        : nothing}
      <div class="row"><label>Source</label>${this.sourceSelect(c.source, (x) => patch({ source: x }), "constraint-source")}</div>
      <div class="row"><label>σ (mm)</label><input class="num" name="constraint-sigma" placeholder=${(doc.settings.constraint_sigma * 1000).toFixed(1)} .value=${c.sigma ? String(c.sigma * 1000) : ""}
        @change=${(e: Event) => {
          const v = parseNumber((e.target as HTMLInputElement).value);
          patch({ sigma: v && v > 0 ? v / 1000 : null });
        }} /></div>
      <div class="row"><label>Note</label><input .value=${c.note ?? ""} @change=${(e: Event) => patch({ note: (e.target as HTMLInputElement).value || null })} /></div>
      <div class="row"><button data-move-constraint @click=${() => this.commit(() => cmd.moveConstraint(doc, list, index)) && (this._sel = NONE)}>${list === "candidates" ? "Apply it" : "Make it a candidate"}</button>
        <button data-delete @click=${() => this.deleteSelection()}>Delete</button></div></div>`;
  }

  private renderDimension(doc: Measurements, id: string): TemplateResult {
    const d = doc.dimensions?.[id];
    if (!d) return html``;
    const res = this._plan?.dimensions[id]?.residual;
    const sigma = readingSigma(doc, d);
    return html`<div class="panel"><h3>Dimension ${id}</h3>
      <div class="muted">${this.cornerLabel(d.from)} to ${this.cornerLabel(d.to)}</div>
      <div class="row"><label>Value (cm)</label><input class="num" name="dimension-value" .value=${formatCm(d.value)}
        @change=${(e: Event) => {
          const v = parseNumber((e.target as HTMLInputElement).value);
          if (v !== null) this.commit(() => cmd.updateDimension(doc, id, { value: v / 100 }));
        }} /></div>
      <div class="row"><label>Source</label>${this.sourceSelect(d.source, (x) => this.commit(() => cmd.updateDimension(doc, id, { source: x })))}</div>
      <div>σ ${sigma !== null ? formatCm(sigma) : "–"} cm${res !== undefined ? ` · residual ${formatCm(res)} cm` : ""}</div>
      <button data-delete @click=${() => this.deleteSelection()}>Delete dimension</button></div>`;
  }

  private renderParameters(): TemplateResult {
    const doc = this._doc;
    if (!doc) return html`<div class="panel muted">No parameters until the first wall.</div>`;
    const solved = this._plan?.parameters ?? {};
    const read = (id: string, input: HTMLInputElement, source: string) => {
      const n = parseNumber(input.value);
      const deg = doc.parameters?.[id]?.unit === "deg";
      if (n === null) return this.flash("enter a number");
      this.commit(() => cmd.readParameter(doc, id, deg ? n : n / 100, source));
    };
    return html`<div class="panel">
      <table>
        <tr><th>id</th><th>reading</th><th>source</th><th>solved</th></tr>
        ${Object.entries(doc.parameters ?? {}).map(([id, p]) => {
          const deg = p.unit === "deg";
          const k = deg ? 1 : 100;
          const s = solved[id];
          const fmt = (v: number) => (v * k).toFixed(deg ? 2 : 1);
          return html`<tr data-parameter=${id}>
            <td title=${p.note ?? ""}>${id}<br /><span class="muted">${deg ? "deg" : "cm"}${p.initial !== undefined ? ` · from ${fmt(p.initial)}` : ""}</span></td>
            <td><input class="num" name=${`${id}.value`} inputmode="decimal" .value=${p.value !== undefined ? fmt(p.value) : ""}
              @change=${(e: Event) => read(id, e.target as HTMLInputElement, p.source ?? cmd.tapeSourceFor(structuredClone(doc), new Date()))} /></td>
            <td>${p.source ? this.sourceSelect(p.source, (x) => this.commit(() => cmd.setParameter(doc, id, { ...p, source: x })), `${id}.source`) : html`<span class="muted">none</span>`}</td>
            <td>${s?.value !== undefined ? `${fmt(s.value)}${s.sigma !== undefined ? ` ±${fmt(s.sigma)}` : ""}` : "–"}</td>
          </tr>`;
        })}
      </table>
      <div class="row">
        <button data-add-parameter="m" @click=${() => this.commit(() => cmd.addParameter(doc, "thickness", { value: cmd.NEW_HOME.thickness.value, sigma: cmd.NEW_HOME.thickness.sigma, source: cmd.ensureSource(doc, "assumed") }).doc)}>Add thickness</button>
        <button data-add-parameter="deg" @click=${() => this.commit(() => cmd.addParameter(doc, "angle", { unit: "deg", initial: 0 }).doc)}>Add angle</button>
      </div>
    </div>`;
  }

  private renderImages(): TemplateResult {
    const doc = this._doc;
    const all: [string, Source, boolean][] = [
      ...Object.entries(doc?.sources ?? {}).filter(([, s]) => s.image).map(([id, s]) => [id, s, true] as [string, Source, boolean]),
      ...Object.entries(this._pending).map(([id, s]) => [id, s, false] as [string, Source, boolean]),
    ];
    const work = this._image;
    const tool = (t: "scale" | "pick" | "segment", id: string, label: string, ok = true) =>
      html`<button class=${this._tool === t && work?.source === id ? "on" : ""} data-image-tool=${t} ?disabled=${!ok} @click=${() => this.startImageTool(t, id)}>${label}</button>`;
    return html`<div class="panel">
      ${all.map(([id, s, placed]) => html`<div class="image" data-image=${id}>
        <div class="row">
          <label class="check"><input type="checkbox" data-show=${id} .checked=${!this._hidden[id]}
            @change=${(e: Event) => (this._hidden = { ...this._hidden, [id]: !(e.target as HTMLInputElement).checked })} /> ${id}</label>
          <span class="muted">${s.kind} · ${(s.picks ?? []).length} picks · ${(s.segments ?? []).length} segments · σ ${formatCm(s.sigma ?? 0, 0)} cm</span>
        </div>
        <div class="row">
          ${tool("scale", id, "Scale from two points")}
          ${tool("pick", id, "Pick", placed)} ${tool("segment", id, "Segment", placed)}
          ${placed ? html`<button @click=${() => this.commit(() => cmd.removeSource(doc!, id))}>Remove</button>` : html`<button @click=${() => {
            const { [id]: _gone, ...rest } = this._pending;
            this._pending = rest;
          }}>Remove</button>`}
        </div>
        ${work?.source === id && this._tool === "scale" && work.points.length === 2
          ? html`<div class="row"><label>Distance</label>
              <input class="num" inputmode="decimal" name="scale-distance" placeholder="cm"
                @keydown=${(e: KeyboardEvent) => {
                  if (e.key !== "Enter") return;
                  const v = parseNumber((e.target as HTMLInputElement).value);
                  if (v !== null) this.applyScale(v / 100);
                }} />
              <button data-apply-scale @click=${(e: Event) => {
                const v = parseNumber(((e.target as HTMLElement).previousElementSibling as HTMLInputElement).value);
                if (v !== null) this.applyScale(v / 100);
              }}>Set scale</button></div>`
          : nothing}
      </div>`)}
      <h3>Add an image</h3>
      <div class="row"><select name="image-kind" @change=${(e: Event) => (this._imageKind = (e.target as HTMLSelectElement).value as ImageKind)}>
        <option value="plan_image" ?selected=${this._imageKind === "plan_image"}>plan image</option>
        <option value="occupancy_map" ?selected=${this._imageKind === "occupancy_map"}>occupancy map</option>
      </select>
      <input type="file" accept="image/*" name="image-file" ?disabled=${!this.assets.upload}
        @change=${(e: Event) => {
          const file = (e.target as HTMLInputElement).files?.[0];
          if (file) void this.addImage(file, this._imageKind);
          (e.target as HTMLInputElement).value = "";
        }} /></div>
      <div class="muted">Pixels are [column, row from top]; each image draws by its solved transform. Pick needs a node or corner selected; Segment needs a face selected.</div>
    </div>`;
  }

  private renderViewPanel(): TemplateResult {
    const labels: Record<string, string> = {
      node: "Nodes",
      midpoint: "Wall midpoints",
      intersection: "Wall-line intersections",
      perpendicular: "Perpendicular foot",
      on_wall: "On a wall or its extension",
      angle: "Angle: 0°, 90°, angle parameters",
      segment: "Occupancy-map segments",
      grid: "Grid points",
    };
    const doc = this._doc;
    return html`<div class="panel">
      ${doc
        ? html`<div class="row"><label>Home</label><input name="home-name" .value=${doc.name} @change=${(e: Event) => this.commit(() => cmd.setHome(doc, { name: (e.target as HTMLInputElement).value }))} /></div>
            <div class="row"><label>Complete σ</label><input class="num" name="complete-sigma" .value=${formatCm(doc.settings.complete_sigma)}
              @change=${(e: Event) => {
                const v = parseNumber((e.target as HTMLInputElement).value);
                if (v && v > 0) this.commit(() => cmd.setHome(doc, { complete_sigma: v / 100 }));
              }} /><span class="muted">cm</span></div>`
        : nothing}
      <h3>Snap targets, in priority order</h3>
      ${SNAP_KINDS.map(
        (k) => html`<label class="row"><input type="checkbox" data-snap-target=${k} .checked=${this._targets[k]}
          @change=${(e: Event) => (this._targets = { ...this._targets, [k]: (e.target as HTMLInputElement).checked })} />${labels[k]}</label>`,
      )}
      <h3>Wall grid</h3>
      <div class="muted">${this._gridWall ? `aligned to ${this._gridWall}` : "select a wall, then choose Grid: wall"}</div>
    </div>`;
  }

  private renderReadings(): TemplateResult {
    const r = this._report;
    const doc = this._doc;
    if (!doc) return html`<div class="panel muted">Nothing to measure yet. Draw the walls and name the rooms first.</div>`;
    if (!r) return html`<div class="panel muted">checking…</div>`;
    const active = this._active;
    const sheet = (reading: WantReading, alternatives: WantReading[]) => {
      const now = this.readingNow(reading);
      const submit = (input: HTMLInputElement) => this.enterReading(reading, input.value);
      const fmt = (v: number) => (now.unit === "°" ? v.toFixed(2) : formatCm(v));
      return html`<div class="sheet" data-sheet=${wantKey(reading)}>
        <div><b>${this.readingLabel(reading)}</b> <span class="muted">now ${now.value !== null ? fmt(now.value) : "?"} ${now.unit}</span></div>
        <input inputmode="decimal" name="reading" placeholder=${now.unit === "°" ? "degrees" : "cm"}
          @keydown=${(e: KeyboardEvent) => e.key === "Enter" && submit(e.target as HTMLInputElement)} />
        <div class="row">
          <button class="on" data-enter @click=${(e: Event) => submit(((e.target as HTMLElement).closest(".sheet") as HTMLElement).querySelector("input")!)}>Enter</button>
          <button @click=${() => (this._active = null)}>Cancel</button>
        </div>
        ${alternatives.length
          ? html`<div class="muted">or take instead:</div>
              <div class="chips">${alternatives.map((a) => html`<button data-alternative=${wantKey(a)} @click=${() => this.activate(a)}>${this.readingLabel(a)}</button>`)}</div>`
          : nothing}
      </div>`;
    };
    return html`<div class="panel">
      <div class="muted">${r.complete ? "The survey is complete." : `${r.counts.failing} items over ${formatCm(r.threshold, 0)} cm. Next readings:`}</div>
      <ul class="readings">
        ${r.readings.map((step) => {
          const key = wantKey(step.reading);
          const all = [step.reading, ...step.alternatives];
          const mine = active && all.some((a) => wantKey(a) === wantKey(active));
          return html`<li>
            ${mine
              ? sheet(active!, all.filter((a) => wantKey(a) !== wantKey(active)))
              : html`<button class="reading" data-reading=${key} @click=${() => this.activate(step.reading)}>
                  <span class="what">${this.readingLabel(step.reading)}</span>
                  <span class="muted">resolves ${step.reading.resolves.length}${step.alternatives.length ? ` · ${step.alternatives.length} alternatives` : ""}</span>
                </button>`}
          </li>`;
        })}
      </ul>
      ${r.unverified.length ? html`<div class="muted">${r.unverified.length} constraints rest on a plan image or the sketch only.</div>` : nothing}
      ${r.candidates.length ? html`<div class="muted">${r.candidates.length} candidate constraints are stored, not applied.</div>` : nothing}
    </div>`;
  }
}

/** For the first wall of a new home, drawn before any wall exists to snap to: the direction an
 * angle snap gave it. */
function inferFromSnapless(anchor: Anchor, p: Anchor): ReturnType<typeof inferFromSnap> {
  const a = p.snap?.angle;
  if (p.snap?.kind !== "angle" || !a || a.parameter) return [];
  const deg = lineAngleDeg(anchor.at, p.at);
  return [{ edge: 0, kind: Math.abs(deg) < 45 || Math.abs(deg - 180) < 45 ? "horizontal" : "vertical" }];
}

if (!customElements.get("floorplan-editor")) customElements.define("floorplan-editor", FloorplanEditor);

declare global {
  interface HTMLElementTagNameMap {
    "floorplan-editor": FloorplanEditor;
  }
}
