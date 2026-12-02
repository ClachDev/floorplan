import { LitElement, html, nothing, svg, type PropertyValues, type TemplateResult } from "lit";

import * as cmd from "./commands.js";
import { angleDiffDeg, dist, lineAngleDeg, mid, outwardNormal, projectT, sub, unit, add, scale } from "./geom.js";
import { formatStep, gridLines, gridStep, type Grid, type GridMode } from "./grid.js";
import { History } from "./history.js";
import { ALL_TARGETS, SNAP_KINDS, SNAP_RADIUS_PX, inferConstraints, snap, snapAngles, type SnapContext, type SnapResult, type SnapTargets } from "./snap.js";
import { wasmSolver, type Pin, type Solver } from "./solver.js";
import { styles } from "./styles.js";
import type { Basis, CheckReport, Constraint, Measurements, Opening, OpeningKind, PlanImage, PlanJson, Reading, SolvedPlan, Vec2 } from "./types.js";
import {
  applyMatrix,
  blankPlan,
  blankReport,
  faceViews,
  fieldValue,
  formatCm,
  frameLayout,
  invertMatrix,
  mapMatrix,
  occupancyMaps,
  openingSpan,
  planImageMatrix,
  solvedPlan,
  type FaceView,
} from "./view.js";

/** How the host serves the files references name: `url` for display, `upload` to store a new one
 * and return its path. */
export interface Assets {
  url(path: string): string;
  upload?(file: File): Promise<string>;
}

type Tool = "select" | "room" | "split" | "opening" | "scale" | "pick" | "segment";
type Tab = "selection" | "readings" | "parameters" | "references" | "view";

interface Selection {
  faces: string[];
  corners: string[];
  opening: string | null;
  room: string | null;
  constraint: number | null;
}

const NOTHING: Selection = { faces: [], corners: [], opening: null, room: null, constraint: null };

interface Draft {
  path: string;
  url: string;
  natural: Vec2;
  /** Plan position of image pixel (0, 0) until a corner is picked. */
  origin: Vec2;
  pxPerM: number;
  /** The scale anchor once set: two image pixels and the metres between them. */
  anchor: { points: [Vec2, Vec2]; m: number } | null;
}

type Target = { kind: "corner" | "face" | "opening" | "room" | "glyph" | "reading"; id: string } | null;

const PIN_SIGMA = 1e-4;
/** Zoom of a blank survey: a 5 m room spans about 300 px. */
const BLANK_PX_PER_M = 60;
const CHECK_DEBOUNCE_MS = 250;
const CLICK_SLOP_PX = 6;

const GLYPHS: Record<Constraint["kind"], string> = {
  horizontal: "H",
  vertical: "V",
  angle: "∠",
  parallel_offset: "∥",
  collinear: "≡",
  point_on_face: "⊙",
};

const now = () => new Date().toISOString();

function parseNumber(s: string): number | null {
  const v = Number(s.trim().replace(",", "."));
  return s.trim() !== "" && Number.isFinite(v) ? v : null;
}

function readingKey(r: Pick<Reading, "kind" | "target" | "field">): string {
  return `${r.kind}:${r.target}${r.field ? `.${r.field}` : ""}`;
}

/** `<floorplan-editor>`: edits a measurements.json document. Set `measurements`; every edit
 * dispatches `measurements-change` with `detail.measurements`, the new document. The host saves. */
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
    _gridFace: { state: true },
    _targets: { state: true },
    _auto: { state: true },
    _snapOff: { state: true },
    _hover: { state: true },
    _points: { state: true },
    _narrow: { state: true },
    _active: { state: true },
    _hidden: { state: true },
    _popover: { state: true },
    _copts: { state: true },
    _draft: { state: true },
    _scalePts: { state: true },
    _pickRef: { state: true },
    _pickCorner: { state: true },
    _segRef: { state: true },
    _segStart: { state: true },
    _openingKind: { state: true },
    _cursor: { state: true },
    _size: { state: true },
  };

  declare measurements: Measurements | null;
  declare assets: Assets;
  declare solver: Solver | null;

  private declare _doc: Measurements | null;
  private declare _plan: SolvedPlan | null;
  private declare _report: CheckReport | null;
  private declare _error: string | null;
  private declare _message: string | null;
  private declare _view: { k: number; tx: number; ty: number };
  private declare _tool: Tool;
  private declare _tab: Tab;
  private declare _sel: Selection;
  private declare _grid: GridMode;
  private declare _gridFace: string | null;
  private declare _targets: SnapTargets;
  private declare _auto: boolean;
  private declare _snapOff: boolean;
  private declare _hover: SnapResult | null;
  private declare _points: { p: Vec2; snap: SnapResult | null }[];
  private declare _narrow: boolean;
  private declare _active: Pick<Reading, "kind" | "target" | "field"> | null;
  private declare _hidden: Record<string, boolean>;
  private declare _popover: boolean;
  private declare _copts: { basis: Basis; source: string; sigma: number; thickness: string };
  private declare _draft: Draft | null;
  private declare _scalePts: Vec2[];
  private declare _pickRef: string | null;
  private declare _pickCorner: string;
  private declare _segRef: string | null;
  private declare _segStart: Vec2 | null;
  private declare _openingKind: OpeningKind;
  private declare _cursor: Vec2 | null;
  private declare _size: Vec2;

  private history: History<Measurements> | null = null;
  private fitted = false;
  private checkTimer: ReturnType<typeof setTimeout> | null = null;
  private checkSeq = 0;
  private pointers = new Map<number, Vec2>();
  private gesture: {
    kind: "click" | "pan" | "drag" | "pinch";
    start: Vec2;
    target: Target;
    view: { k: number; tx: number; ty: number };
    corner?: string;
    at?: Vec2;
    pinch?: { d: number; m: Vec2 };
  } | null = null;
  private dragFrame = 0;
  private touch = false;
  private resizer: ResizeObserver | null = null;
  private messageTimer: ReturnType<typeof setTimeout> | null = null;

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
    this._view = { k: 60, tx: 0, ty: 0 };
    this._tool = "select";
    this._tab = "selection";
    this._sel = NOTHING;
    this._grid = "off";
    this._gridFace = null;
    this._targets = { ...ALL_TARGETS, grid: true };
    this._auto = true;
    this._snapOff = false;
    this._hover = null;
    this._points = [];
    this._narrow = false;
    this._active = null;
    this._hidden = {};
    this._popover = false;
    this._copts = { basis: "observed", source: "site", sigma: 0.01, thickness: "" };
    this._draft = null;
    this._scalePts = [];
    this._pickRef = null;
    this._pickCorner = "";
    this._segRef = null;
    this._segStart = null;
    this._openingKind = "door";
    this._cursor = null;
    this._size = [800, 600];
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
    if (changed.has("measurements") && this.measurements && this.measurements !== this._doc) this.load(this.measurements);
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
    if (this._doc) this.load(this._doc);
  }

  private measure(): void {
    const plan = this.renderRoot.querySelector(".plan") as HTMLElement | null;
    this._narrow = this.clientWidth < 700;
    if (plan) this._size = [plan.clientWidth, plan.clientHeight];
  }

  // Document

  private load(given: Measurements): void {
    const doc = cmd.withDefaults(given);
    this._doc = doc;
    this.measurements = doc;
    this.history = new History(doc);
    if (!this.solver) return;
    this.solveCurrent();
    this.scheduleCheck(0);
  }

  private get json(): string {
    return JSON.stringify(this._doc);
  }

  private solveCurrent(): void {
    if (!this.solver || !this._doc) return;
    try {
      this._plan = this.solveDoc(this._doc);
      this._error = null;
      if (!this.fitted) this.updateComplete.then(() => this.fit());
    } catch (e) {
      this._error = (e as Error).message;
    }
  }

  /** Solves `doc`; a survey with no rooms solves to an empty plan. */
  private solveDoc(doc: Measurements, pins?: Pin[]): SolvedPlan {
    return cmd.isBlank(doc) ? blankPlan() : solvedPlan(this.solver!.solve(JSON.stringify(doc), pins), doc);
  }

  private scheduleCheck(delay = CHECK_DEBOUNCE_MS): void {
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = setTimeout(() => {
      if (!this.solver || !this._doc) return;
      const seq = ++this.checkSeq;
      if (cmd.isBlank(this._doc)) {
        this._report = blankReport(this._doc.settings.complete_sigma);
        return;
      }
      this.solver.check(this.json).then(
        (r) => {
          if (seq === this.checkSeq) this._report = r;
        },
        (e: Error) => {
          if (seq === this.checkSeq) this.flash(`check: ${e.message}`);
        },
      );
    }, delay);
  }

  /** Applies an edit: refused when the solver rejects the result, so the document always loads. */
  private commit(next: Measurements | (() => Measurements)): boolean {
    if (!this.history || !this.solver) return false;
    let doc: Measurements;
    let plan: SolvedPlan;
    try {
      doc = typeof next === "function" ? next() : next;
      plan = this.solveDoc(doc);
    } catch (e) {
      this.flash((e as Error).message);
      return false;
    }
    this.history.push(doc);
    this.setDoc(doc, plan);
    return true;
  }

  private setDoc(doc: Measurements, plan?: SolvedPlan): void {
    this._doc = doc;
    this.measurements = doc;
    if (plan) {
      this._plan = plan;
      this._error = null;
    } else this.solveCurrent();
    this.dispatchEvent(new CustomEvent("measurements-change", { detail: { measurements: doc }, bubbles: true, composed: true }));
    this.scheduleCheck();
  }

  /** The latest solve, as plan.json; null before the first solve and for a survey with no rooms. */
  get plan(): PlanJson | null {
    return this._plan?.raw ?? null;
  }

  /** Every room corner's solved position, by corner id. */
  get corners(): Record<string, Vec2> {
    return this._plan?.vertices ?? {};
  }

  /** The latest check() report. */
  get report(): CheckReport | null {
    return this._report;
  }

  /** The view: a plan point p lands at `p * k + [tx, ty]` pixels in the plan's SVG. */
  get view(): { k: number; tx: number; ty: number } {
    return this._view;
  }

  undo(): void {
    const d = this.history?.undo();
    if (d) {
      this._sel = NOTHING;
      this.setDoc(d);
    }
  }

  redo(): void {
    const d = this.history?.redo();
    if (d) {
      this._sel = NOTHING;
      this.setDoc(d);
    }
  }

  private flash(msg: string): void {
    this._message = msg;
    if (this.messageTimer) clearTimeout(this.messageTimer);
    this.messageTimer = setTimeout(() => (this._message = null), 5000);
  }

  // View transform

  private toScreen = (p: Vec2): Vec2 => [p[0] * this._view.k + this._view.tx, p[1] * this._view.k + this._view.ty];
  private toPlan = (s: Vec2): Vec2 => [(s[0] - this._view.tx) / this._view.k, (s[1] - this._view.ty) / this._view.k];

  fit(): void {
    const pts = Object.values(this._plan?.vertices ?? {});
    const [w, h] = this._size;
    if (w < 10 || h < 10 || !this._plan) return;
    if (!pts.length) {
      this._view = { k: BLANK_PX_PER_M, tx: w / 2, ty: h / 2 };
      this.fitted = true;
      return;
    }
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const k = Math.min(w / (x1 - x0 + 1.2), h / (y1 - y0 + 1.2));
    this._view = { k, tx: w / 2 - ((x0 + x1) / 2) * k, ty: h / 2 - ((y0 + y1) / 2) * k };
    this.fitted = true;
  }

  private zoomAt(s: Vec2, factor: number, base = this._view): void {
    const k = Math.min(5000, Math.max(5, base.k * factor));
    const p: Vec2 = [(s[0] - base.tx) / base.k, (s[1] - base.ty) / base.k];
    this._view = { k, tx: s[0] - p[0] * k, ty: s[1] - p[1] * k };
  }

  private get radiusPx(): number {
    return this.touch ? SNAP_RADIUS_PX.touch : SNAP_RADIUS_PX.mouse;
  }

  private get gridDef(): Grid | null {
    if (this._grid === "off") return null;
    const { step, major } = gridStep(this._view.k);
    if (this._grid === "face" && this._gridFace && this._plan && this._doc?.faces[this._gridFace]) {
      const f = this._doc.faces[this._gridFace];
      const a = this._plan.vertices[f.from];
      const b = this._plan.vertices[f.to];
      return { origin: a, angleDeg: (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI, step, major };
    }
    return { origin: [0, 0], angleDeg: 0, step, major };
  }

  private snapContext(anchor: Vec2 | null, exclude?: string): SnapContext {
    const plan = this._plan!;
    const doc = this._doc!;
    const corners = Object.entries(plan.vertices)
      .filter(([id]) => id !== exclude)
      .map(([id, p]) => ({ id, p }));
    this._points.forEach((pt, i) => corners.push({ id: `__draw${i}`, p: pt.p }));
    const faces = Object.entries(doc.faces)
      .filter(([, f]) => f.from !== exclude && f.to !== exclude)
      .map(([id, f]) => ({ id, a: plan.vertices[f.from], b: plan.vertices[f.to] }))
      .filter((f) => f.a && f.b);
    const segments = occupancyMaps(doc).flatMap(([id, r]) => {
      const m = mapMatrix(plan, id);
      return m && !this._hidden[id] ? r.segments.map((s) => ({ a: applyMatrix(m, s.a), b: applyMatrix(m, s.b) })) : [];
    });
    return {
      corners,
      faces,
      angles: snapAngles(doc, plan.parameters),
      segments,
      grid: this.gridDef,
      anchor,
      radius: this.radiusPx / this._view.k,
      targets: this._targets,
    };
  }

  private snapAt(s: Vec2, alt: boolean, anchor: Vec2 | null, exclude?: string): SnapResult {
    const p = this.toPlan(s);
    if (alt || this._snapOff || !this._plan || !this._doc) return { point: p, kind: null, faces: [], guides: [] };
    return snap(p, this.snapContext(anchor, exclude));
  }

  // Pointer input

  private screenPoint(e: PointerEvent | WheelEvent): Vec2 {
    const r = (e.currentTarget as Element).getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  private targetOf(e: Event): Target {
    for (const el of e.composedPath()) {
      if (!(el instanceof Element)) continue;
      const d = (el as HTMLElement | SVGElement).dataset;
      if (!d) continue;
      if (d.corner) return { kind: "corner", id: d.corner };
      if (d.glyph) return { kind: "glyph", id: d.glyph };
      if (d.opening) return { kind: "opening", id: d.opening };
      if (d.face) return { kind: "face", id: d.face };
      if (d.room) return { kind: "room", id: d.room };
      if (el.tagName === "svg") break;
    }
    return null;
  }

  private nearestCorner(s: Vec2): string | null {
    let best: string | null = null;
    let bd = this.radiusPx;
    for (const [id, p] of Object.entries(this._plan?.vertices ?? {})) {
      const d = dist(this.toScreen(p), s);
      if (d <= bd) [best, bd] = [id, d];
    }
    return best;
  }

  private nearestFace(p: Vec2): string | null {
    let best: string | null = null;
    let bd = this.radiusPx / this._view.k;
    for (const [id, f] of Object.entries(this._doc?.faces ?? {})) {
      const a = this._plan!.vertices[f.from];
      const b = this._plan!.vertices[f.to];
      const t = projectT(p, a, b);
      if (t < 0 || t > 1) continue;
      const d = dist(p, add(a, scale(sub(b, a), t)));
      if (d <= bd) [best, bd] = [id, d];
    }
    return best;
  }

  private onPointerDown = (e: PointerEvent): void => {
    if (!this._plan) return;
    this.touch = e.pointerType === "touch";
    const s = this.screenPoint(e);
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, s);
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.gesture = { kind: "pinch", start: s, target: null, view: this._view, pinch: { d: dist(a, b), m: mid(a, b) } };
      return;
    }
    const target = this.targetOf(e);
    const corner = this._tool === "select" && e.button === 0 ? this.nearestCorner(s) : null;
    this.gesture = corner
      ? { kind: "drag", start: s, target, view: this._view, corner }
      : { kind: "click", start: s, target, view: this._view };
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (!this._plan) return;
    const s = this.screenPoint(e);
    this._cursor = this.toPlan(s);
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, s);
    const g = this.gesture;
    if (g?.kind === "pinch" && this.pointers.size === 2 && g.pinch) {
      const [a, b] = [...this.pointers.values()];
      const m = mid(a, b);
      const v = { ...g.view, tx: g.view.tx + m[0] - g.pinch.m[0], ty: g.view.ty + m[1] - g.pinch.m[1] };
      this.zoomAt(m, dist(a, b) / g.pinch.d, v);
      return;
    }
    if (g && (g.kind === "click" || g.kind === "pan") && dist(s, g.start) > CLICK_SLOP_PX) {
      g.kind = "pan";
      this._view = { ...g.view, tx: g.view.tx + s[0] - g.start[0], ty: g.view.ty + s[1] - g.start[1] };
      return;
    }
    if (g?.kind === "drag" && g.corner) {
      if (dist(s, g.start) <= CLICK_SLOP_PX && !g.at) return;
      const hit = this.snapAt(s, e.altKey, null, g.corner);
      g.at = hit.point;
      this._hover = hit;
      if (!this.dragFrame) this.dragFrame = requestAnimationFrame(() => this.dragSolve());
      return;
    }
    if (["room", "scale", "segment", "split", "opening", "pick"].includes(this._tool)) {
      const anchor = this._tool === "room" ? (this._points.at(-1)?.p ?? null) : null;
      this._hover = this._tool === "room" || this._tool === "segment" ? this.snapAt(s, e.altKey, anchor) : { point: this.toPlan(s), kind: null, faces: [], guides: [] };
    } else if (this._hover) this._hover = null;
  };

  private dragSolve(): void {
    this.dragFrame = 0;
    const g = this.gesture;
    if (g?.kind !== "drag" || !g.corner || !g.at || !this.solver) return;
    try {
      this._plan = this.solveDoc(this._doc!, [{ corner: g.corner, at: g.at, sigma: PIN_SIGMA }]);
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
    if (!g || !this._plan || !this._doc) return;
    if (g.kind === "drag" && g.corner) {
      if (this.dragFrame) cancelAnimationFrame(this.dragFrame), (this.dragFrame = 0);
      this._hover = null;
      if (g.at) {
        const corner = g.corner;
        const at = g.at;
        if (!this.commit(() => cmd.moveCorner(this._doc!, corner, at))) this.solveCurrent();
        return;
      }
      this.handleClick(s, g.target ?? { kind: "corner", id: g.corner }, e);
      return;
    }
    if (g.kind === "click") this.handleClick(s, g.target, e);
  };

  private onPointerCancel = (e: PointerEvent): void => {
    this.pointers.delete(e.pointerId);
    if (this.gesture?.kind === "drag") this.solveCurrent();
    this.gesture = null;
  };

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    this.zoomAt(this.screenPoint(e), Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015)));
  };

  private handleClick(s: Vec2, target: Target, e: PointerEvent): void {
    const doc = this._doc!;
    const plan = this._plan!;
    switch (this._tool) {
      case "select": {
        // The two faces of a thin wall share pixels: take the one nearest the pointer.
        const nearest = target?.kind === "face" ? this.nearestFace(this.toPlan(s)) : null;
        return this.select(nearest ? { kind: "face", id: nearest } : target, e.shiftKey);
      }
      case "room": {
        const anchor = this._points.at(-1)?.p ?? null;
        const hit = this.snapAt(s, e.altKey, anchor);
        if (hit.kind === "corner" && hit.corner === "__draw0" && this._points.length >= 3) return this.closeRoom();
        if (hit.kind === "corner" && hit.corner?.startsWith("__draw")) return;
        this._points = [...this._points, { p: hit.point, snap: hit.kind ? hit : null }];
        return;
      }
      case "split": {
        const p = this.toPlan(s);
        const face = target?.kind === "face" ? target.id : this.nearestFace(p);
        if (!face) return;
        this.commit(() => cmd.splitFace(doc, face, p, (c) => plan.vertices[c]).doc);
        return;
      }
      case "opening": {
        const p = this.toPlan(s);
        const face = target?.kind === "face" ? target.id : this.nearestFace(p);
        if (!face) return;
        this.placeOpening(face, p);
        return;
      }
      case "scale":
        return this.scaleClick(this.toPlan(s));
      case "pick":
        return this.pickClick(s);
      case "segment":
        return this.segmentClick(this.snapAt(s, e.altKey, this._segStart).point);
    }
  }

  private select(target: Target, add: boolean): void {
    if (!target) {
      this._sel = NOTHING;
      return;
    }
    const toggle = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
    const s = add ? { ...this._sel, opening: null, room: null, constraint: null } : { ...NOTHING };
    switch (target.kind) {
      case "face":
        s.faces = add ? toggle(s.faces, target.id) : [target.id];
        break;
      case "corner":
        s.corners = add ? toggle(s.corners, target.id) : [target.id];
        break;
      case "opening":
        Object.assign(s, NOTHING, { opening: target.id });
        break;
      case "room":
        Object.assign(s, NOTHING, { room: target.id });
        break;
      case "glyph":
        Object.assign(s, NOTHING, { constraint: Number(target.id) });
        break;
    }
    this._sel = s;
    if (!this._narrow) this._tab = "selection";
  }

  private closeRoom(): void {
    const points = this._points.map((p) => p.p);
    const snaps = this._points.map((p) => p.snap);
    const angles = snapAngles(this._doc!, this._plan!.parameters);
    const inferred = this._auto ? inferConstraints(points, snaps, angles) : [];
    let room = "";
    let shift: Vec2 = [0, 0];
    const ok = this.commit(() => {
      const r = cmd.addRoom(this._doc!, { points, inferred });
      room = r.room;
      shift = r.shift;
      return r.doc;
    });
    if (ok) {
      // The first room moves to the origin; move the view with it so it stays under the pointer.
      const v = this._view;
      this._view = { k: v.k, tx: v.tx - shift[0] * v.k, ty: v.ty - shift[1] * v.k };
      this._points = [];
      this._hover = null;
      this._tool = "select";
      this._sel = { ...NOTHING, room };
    }
  }

  private placeOpening(face: string, p: Vec2): void {
    const doc = this._doc!;
    const f = doc.faces[face];
    const a = this._plan!.vertices[f.from];
    const b = this._plan!.vertices[f.to];
    const kind = this._openingKind;
    const width = kind === "window" ? 1.2 : kind === "double_door" ? 1.4 : 0.8;
    const offset = Math.max(0, Math.min(dist(a, b) - width, projectT(p, a, b) * dist(a, b) - width / 2));
    const id = cmd.newOpeningId(doc, face);
    const sketch = (value: number) => ({ value: Math.round(value * 1000) / 1000, source: "sketch" });
    const o: Opening = { id, face, from: f.from, kind, offset: sketch(offset), width: sketch(width) };
    if (kind === "door" || kind === "double_door") o.swing = { value: "in", source: "sketch" };
    if (
      this.commit(() => {
        const next = cmd.addOpening(doc, o);
        cmd.withSource(next, "sketch", "sketch");
        return next;
      })
    ) {
      this._tool = "select";
      this._sel = { ...NOTHING, opening: id };
      this._tab = "selection";
    }
  }

  // References

  private imageMatrix(ref: string | null): number[] | null {
    if (ref === null && this._draft) {
      const k = 1 / this._draft.pxPerM;
      return [k, 0, 0, k, this._draft.origin[0], this._draft.origin[1]];
    }
    const r = ref ? this._doc?.references[ref] : null;
    return r?.kind === "plan_image" && this._plan ? planImageMatrix(r, this._plan) : null;
  }

  private async addPlanImage(file: File): Promise<void> {
    if (!this.assets.upload) return this.flash("this host cannot store files");
    let path: string;
    try {
      path = await this.assets.upload(file);
    } catch (e) {
      return this.flash(`upload: ${(e as Error).message}`);
    }
    const url = this.assets.url(path);
    const img = new Image();
    img.src = url;
    await img.decode().catch(() => undefined);
    const natural: Vec2 = [img.naturalWidth || 1000, img.naturalHeight || 1000];
    const [w, h] = this._size;
    const pxPerM = Math.max(natural[0] / ((w * 0.8) / this._view.k), natural[1] / ((h * 0.8) / this._view.k));
    const origin = this.toPlan([w * 0.1, h * 0.1]);
    this._draft = { path, url, natural, origin, pxPerM, anchor: null };
    this._pickRef = null;
    this._scalePts = [];
    this._tool = "scale";
    this._tab = "references";
  }

  /** The reference the scale and pick tools act on: the draft, or a chosen plan image. */
  private get imageRef(): string | null {
    return this._draft ? null : this._pickRef;
  }

  private scaleClick(p: Vec2): void {
    const m = this.imageMatrix(this.imageRef);
    if (!m) return;
    const px = applyMatrix(invertMatrix(m), p);
    this._scalePts = this._scalePts.length >= 2 ? [px] : [...this._scalePts, px];
  }

  private applyScale(metres: number): void {
    if (this._scalePts.length !== 2 || !(metres > 0)) return;
    const [a, b] = this._scalePts;
    const span = dist(a, b);
    if (span === 0) return;
    if (this._draft) {
      this._draft = { ...this._draft, pxPerM: span / metres, anchor: { points: [a, b], m: metres } };
    } else if (this._pickRef) {
      const ref = this._pickRef;
      const anchor = { axis: "both" as const, points: [a, b] as [Vec2, Vec2], m: metres };
      this.commit(() =>
        cmd.updateReference(this._doc!, ref, (r) => {
          if (r.kind === "plan_image") r.scale = [anchor];
        }),
      );
    }
    this._scalePts = [];
    this._tool = "pick";
  }

  private pickClick(s: Vec2): void {
    if (!this._pickCorner) {
      const c = this.nearestCorner(s);
      if (c) this._pickCorner = c;
      return;
    }
    const m = this.imageMatrix(this.imageRef);
    if (!m) return this.flash("scale the image first");
    const px = applyMatrix(invertMatrix(m), this.toPlan(s));
    const corner = this._pickCorner;
    const draft = this._draft;
    if (draft) {
      if (!draft.anchor) return this.flash("scale the image first");
      const doc = this._doc!;
      const stem = draft.path.split("/").pop()!.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9_]/g, "_");
      const id = cmd.uniqueId(stem || "plan_image", (x) => !!doc.references[x] || !!doc.sources[x]);
      const r: PlanImage = {
        kind: "plan_image",
        image: draft.path,
        sigma: 0.12,
        scale: [{ axis: "both", ...draft.anchor }],
        origin: { corner },
        corners: { [corner]: [Math.round(px[0] * 10) / 10, Math.round(px[1] * 10) / 10] },
      };
      if (this.commit(() => cmd.addReference(doc, id, r))) {
        this._draft = null;
        this._pickRef = id;
      }
    } else if (this._pickRef) {
      const ref = this._pickRef;
      this.commit(() => cmd.pickCorner(this._doc!, ref, corner, px));
    }
    this._pickCorner = "";
  }


  private segmentClick(p: Vec2): void {
    const face = this._sel.faces[0];
    const ref = this._segRef;
    const m = ref ? mapMatrix(this._plan!, ref) : null;
    if (!face || !ref || !m) return this.flash("select a face to assign the segment to");
    if (!this._segStart) {
      this._segStart = p;
      return;
    }
    const inv = invertMatrix(m);
    const seg = { face, a: applyMatrix(inv, this._segStart), b: applyMatrix(inv, p) };
    this._segStart = null;
    this.commit(() => cmd.addSegment(this._doc!, ref, seg));
  }

  // Constraints

  private constrain(kind: "horizontal" | "vertical" | "angle" | "parallel_offset" | "collinear" | "same_thickness"): void {
    const doc = this._doc!;
    const faces = this._sel.faces;
    const { basis, source, sigma } = this._copts;
    const meta = { basis, source, ...(basis === "assumed" ? { sigma } : {}) };
    const plan = this._plan!;
    let cs: Constraint[] = [];
    switch (kind) {
      case "horizontal":
      case "vertical":
        cs = faces.map((face) => ({ kind, face, ...meta }));
        break;
      case "angle": {
        const options = snapAngles(doc, plan.parameters).filter((a) => a.param);
        if (!options.length) return this.flash("no angle parameter (unit deg) to constrain to");
        cs = faces.map((face) => {
          const f = doc.faces[face];
          const dir = lineAngleDeg(plan.vertices[f.from], plan.vertices[f.to]);
          const best = options.reduce((x, y) => (angleDiffDeg(dir, y.deg) < angleDiffDeg(dir, x.deg) ? y : x));
          return { kind: "angle", face, param: best.param!, ...meta };
        });
        break;
      }
      case "parallel_offset": {
        const thickness = this._copts.thickness || doc.faces[faces[0]].thickness || cmd.defaultThickness(doc);
        if (!thickness) return this.flash("choose a thickness parameter in the popover");
        cs = [{ kind, faces: [faces[0], faces[1]], thickness, ...meta }];
        break;
      }
      case "collinear":
        cs = [{ kind, faces: [faces[0], faces[1]], ...meta }];
        break;
      case "same_thickness":
        this.commit(() => cmd.sameThickness(doc, faces));
        return;
    }
    this.commit(() => cmd.addConstraints(doc, cs));
  }

  // Readings

  private enterReading(r: Pick<Reading, "kind" | "target" | "field">, text: string): void {
    const v = parseNumber(text);
    if (v === null) return this.flash("enter a number");
    const unit = this.readingUnit(r);
    const value = unit === "deg" ? v : v / 100;
    if (this.commit(() => cmd.recordReading(this._doc!, r, value, now()))) this._active = null;
  }

  private readingUnit(r: Pick<Reading, "kind" | "target">): "m" | "deg" {
    return r.kind === "parameter" && this._doc?.parameters[r.target]?.unit === "deg" ? "deg" : "m";
  }

  private readingLabel(r: Pick<Reading, "kind" | "target" | "field">): string {
    switch (r.kind) {
      case "face_length":
        return `Length of ${r.target}`;
      case "parameter":
        return r.target.startsWith("t_") ? `Wall thickness ${r.target}` : `Parameter ${r.target}`;
      case "opening_field":
        return `${r.target}: ${r.field}`;
    }
  }

  private highlightFaces(): string[] {
    const r = this._active;
    const doc = this._doc;
    if (!r || !doc) return [];
    if (r.kind === "face_length") return [r.target];
    if (r.kind === "opening_field") return [doc.openings.find((o) => o.id === r.target)?.face ?? ""];
    return Object.entries(doc.faces)
      .filter(([, f]) => f.thickness === r.target)
      .map(([id]) => id);
  }

  // Keyboard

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
    } else if (e.key === "Escape") {
      this.cancelTool();
    } else if (e.key === "Enter" && this._tool === "room" && this._points.length >= 3) {
      this.closeRoom();
    } else if (e.key === "Delete" || e.key === "Backspace") {
      this.deleteSelection();
    }
  };

  private cancelTool(): void {
    this._tool = "select";
    this._points = [];
    this._hover = null;
    this._segStart = null;
    this._scalePts = [];
    this._popover = false;
  }

  private setTool(t: Tool): void {
    this.cancelTool();
    this._tool = t;
  }

  private deleteSelection(): void {
    const doc = this._doc!;
    const s = this._sel;
    if (s.constraint !== null) {
      const i = s.constraint;
      if (this.commit(() => cmd.removeConstraint(doc, i))) this._sel = NOTHING;
    } else if (s.opening) {
      const id = s.opening;
      if (this.commit(() => cmd.removeOpening(doc, id))) this._sel = NOTHING;
    } else if (s.room) {
      const id = s.room;
      if (this.commit(() => cmd.removeRoom(doc, id))) this._sel = NOTHING;
    }
  }

  // Rendering

  protected override render(): TemplateResult {
    const doc = this._doc;
    const narrow = this._narrow;
    return html`
      <div class="root ${narrow ? "narrow" : ""}">
        ${narrow ? this.renderNarrowHead() : this.renderToolbar()}
        <div class="plan">
          ${this._message ? html`<div class="message" role="alert">${this._message}</div>` : nothing}
          ${this._popover && !narrow ? this.renderConstraintPopover() : nothing}
          <svg
            class="canvas"
            @pointerdown=${this.onPointerDown}
            @pointermove=${this.onPointerMove}
            @pointerup=${this.onPointerUp}
            @pointercancel=${this.onPointerCancel}
            @wheel=${this.onWheel}
          >
            ${doc && this._plan ? this.renderPlan(doc, this._plan) : nothing}
          </svg>
        </div>
        ${narrow ? html`<div class="side">${this.renderReadings()}</div>` : html`<div class="side">${this.renderSide()}</div>`}
        ${this.renderStatus()}
      </div>
    `;
  }

  private renderNarrowHead(): TemplateResult {
    return html`<div class="narrow-head">
      <button title="Undo" aria-label="Undo" ?disabled=${!this.history?.canUndo} @click=${() => this.undo()}>↶</button>
      <button title="Redo" aria-label="Redo" ?disabled=${!this.history?.canRedo} @click=${() => this.redo()}>↷</button>
      <button title="Fit the plan" @click=${() => this.fit()}>Fit</button>
      <button class=${this._snapOff ? "on" : ""} title="Snap nothing" @click=${() => (this._snapOff = !this._snapOff)}>No snap</button>
      <span class="grow">${this.summary()}</span>
    </div>`;
  }

  private summary(): string {
    const r = this._report;
    if (this._error) return this._error;
    if (!r) return "checking…";
    return r.complete ? "survey complete" : `${r.counts.failing} unmeasured · ${r.readings.length} readings`;
  }

  private renderToolbar(): TemplateResult {
    const sel = this._sel;
    const nf = sel.faces.length;
    const tool = (t: Tool, label: string, title: string) =>
      html`<button class=${this._tool === t ? "on" : ""} title=${title} data-tool=${t} @click=${() => this.setTool(t)}>${label}</button>`;
    const con = (kind: Parameters<FloorplanEditor["constrain"]>[0], label: string, title: string, ok: boolean) =>
      html`<button title=${title} data-constrain=${kind} ?disabled=${!ok} @click=${() => this.constrain(kind)}>${label}</button>`;
    return html`<div class="toolbar">
      <button title="Undo (Ctrl+Z)" aria-label="Undo" ?disabled=${!this.history?.canUndo} @click=${() => this.undo()}>↶</button>
      <button title="Redo (Ctrl+Shift+Z)" aria-label="Redo" ?disabled=${!this.history?.canRedo} @click=${() => this.redo()}>↷</button>
      <span class="sep"></span>
      ${tool("select", "Select", "Select and drag corners")} ${tool("room", "Room", "Add a room: click corners, close on the first")}
      ${tool("split", "Split", "Split a face at a click")} ${tool("opening", "Opening", "Place an opening on a face")}
      <span class="sep"></span>
      ${con("horizontal", "H", "Horizontal", nf >= 1)} ${con("vertical", "V", "Vertical", nf >= 1)} ${con("angle", "∠", "Angle to a parameter", nf >= 1)}
      ${con("parallel_offset", "∥", "Parallel, a thickness apart", nf === 2)} ${con("collinear", "≡", "Collinear", nf === 2)}
      ${con("same_thickness", "=t", "Same thickness", nf >= 2)}
      <button class=${this._popover ? "on" : ""} title="Basis and source of new constraints" data-popover @click=${() => (this._popover = !this._popover)}>
        ${this._copts.basis} · ${this._copts.source} ▾
      </button>
      <span class="sep"></span>
      <select title="Grid" data-grid @change=${(e: Event) => this.setGrid((e.target as HTMLSelectElement).value as GridMode)}>
        ${(["off", "plan", "face"] as GridMode[]).map((g) => html`<option value=${g} ?selected=${this._grid === g}>Grid: ${g}</option>`)}
      </select>
      <button class=${this._auto ? "on" : ""} title="Create constraints from snaps while drawing" data-auto @click=${() => (this._auto = !this._auto)}>
        Auto-constrain
      </button>
      <button class=${this._snapOff ? "on" : ""} title="Snap nothing (or hold Alt)" @click=${() => (this._snapOff = !this._snapOff)}>No snap</button>
      <button title="Fit the plan to the view" @click=${() => this.fit()}>Fit</button>
    </div>`;
  }

  private setGrid(g: GridMode): void {
    if (g === "face") {
      const f = this._sel.faces[0] ?? this._gridFace;
      if (!f) {
        this.flash("select a face for the face grid");
        this._grid = this._grid;
        this.requestUpdate();
        return;
      }
      this._gridFace = f;
    }
    this._grid = g;
  }

  private renderConstraintPopover(): TemplateResult {
    const doc = this._doc;
    if (!doc) return html``;
    const sources = [...Object.keys(doc.sources), ...Object.keys(doc.references)];
    const thick = Object.entries(doc.parameters).filter(([, p]) => (p.unit ?? "m") === "m");
    const o = this._copts;
    return html`<div class="popover" data-constraint-options>
      <div class="row"><label>Basis</label>
        <select @change=${(e: Event) => (this._copts = { ...o, basis: (e.target as HTMLSelectElement).value as Basis })}>
          ${(["observed", "assumed", "candidate"] as Basis[]).map((b) => html`<option ?selected=${o.basis === b}>${b}</option>`)}
        </select>
      </div>
      <div class="row"><label>Source</label>
        <select @change=${(e: Event) => (this._copts = { ...o, source: (e.target as HTMLSelectElement).value })}>
          ${sources.map((s) => html`<option ?selected=${o.source === s}>${s}</option>`)}
        </select>
      </div>
      ${o.basis === "assumed"
        ? html`<div class="row"><label>σ (cm)</label>
            <input class="num" inputmode="decimal" .value=${String(o.sigma * 100)}
              @change=${(e: Event) => (this._copts = { ...o, sigma: (parseNumber((e.target as HTMLInputElement).value) ?? 1) / 100 })} /></div>`
        : nothing}
      <div class="row"><label>Offset t</label>
        <select @change=${(e: Event) => (this._copts = { ...o, thickness: (e.target as HTMLSelectElement).value })}>
          <option value="" ?selected=${!o.thickness}>first face's</option>
          ${thick.map(([n]) => html`<option ?selected=${o.thickness === n}>${n}</option>`)}
        </select>
      </div>
      <button @click=${() => (this._popover = false)}>Done</button>
    </div>`;
  }

  private renderStatus(): TemplateResult {
    const plan = this._plan;
    const grid = this.gridDef;
    const hints: Record<Tool, string> = {
      select: this._doc && cmd.isBlank(this._doc)
        ? this._narrow
          ? "a new survey: draw its rooms on a wider screen first"
          : "a new survey: choose Room and click the corners of the first room"
        : this._narrow
          ? "tap a reading to enter it; pinch to zoom"
          : "click to select, shift-click to add; drag a corner; wheel or pinch to zoom",
      room: this._points.length ? `${this._points.length} corners: click the first to close, Enter to close, Esc to cancel` : "click the first corner",
      split: "click a face where it splits",
      opening: "click a face to place the opening",
      scale: `click two points on the image (${this._scalePts.length}/2), then type their distance`,
      pick: this._pickCorner ? `click where ${this._pickCorner} is on the image` : "choose a corner, then click it on the image",
      segment: this._segStart ? "click the segment's end" : "click the segment's start",
    };
    return html`<div class="status">
      <span>${hints[this._tool]}</span>
      ${grid ? html`<span data-grid-step>grid ${formatStep(grid.step)}</span>` : nothing}
      ${this._cursor ? html`<span>${this._cursor[0].toFixed(3)}, ${this._cursor[1].toFixed(3)} m</span>` : nothing}
      ${this._hover?.kind ? html`<span>snap: ${this._hover.kind}${this._hover.angle ? ` ${this._hover.angle.label}` : ""}</span>` : nothing}
      ${plan ? html`<span class=${plan.fit.ok ? "" : "error"}>fit ${plan.fit.cost_per_dof?.toFixed(2) ?? "–"}/dof</span>` : nothing}
      <span class=${this._error ? "error" : ""}>${this.summary()}</span>
    </div>`;
  }

  private renderPlan(doc: Measurements, plan: SolvedPlan): TemplateResult {
    const S = this.toScreen;
    const faces = faceViews(doc, plan, this._report);
    const sel = this._sel;
    const highlight = new Set(this.highlightFaces());
    const items = new Map(this._report?.items.map((i) => [i.id, i]) ?? []);
    const pts = (ps: Vec2[]) => ps.map((p) => S(p).map((v) => v.toFixed(1)).join(",")).join(" ");
    const toneVar = (f: FaceView) => `var(--fe-${f.tone})`;
    return svg`
      ${this.renderUnderlays(doc, plan)}
      ${this.renderGrid()}
      <g data-walls>${plan.walls.map((w) => {
        const [a, b] = [S(w.a), S(w.b)];
        return svg`<line data-wall=${w.id} x1=${a[0]} y1=${a[1]} x2=${b[0]} y2=${b[1]} stroke="var(--fe-wall)" stroke-width=${w.thickness * this._view.k} stroke-linecap="square" />`;
      })}</g>
      ${Object.entries(doc.rooms).map(([id, r]) => {
        const inner = r.corners.map((c) => plan.vertices[c]).filter(Boolean);
        const selected = sel.room === id;
        return svg`
          <polygon data-room=${id} points=${pts(inner)} fill=${r.kind === "indoor" ? "var(--fe-room)" : "transparent"} fill-opacity=${r.kind === "indoor" ? 0.85 : 1}
            stroke=${selected ? "var(--fe-select)" : "none"} stroke-width="2" stroke-dasharray=${r.kind === "outdoor" ? "6 4" : "none"} />`;
      })}
      ${faces.map((f) => {
        const [a, b] = [S(f.a), S(f.b)];
        const on = sel.faces.includes(f.id);
        return svg`
          ${highlight.has(f.id) ? svg`<line x1=${a[0]} y1=${a[1]} x2=${b[0]} y2=${b[1]} stroke="var(--fe-select)" stroke-opacity="0.45" stroke-width="12" stroke-linecap="round" />` : nothing}
          <line class="face" x1=${a[0]} y1=${a[1]} x2=${b[0]} y2=${b[1]} stroke=${on ? "var(--fe-select)" : toneVar(f)} stroke-width=${on ? 3.5 : 2} data-tone=${f.tone} />
          <line data-face=${f.id} x1=${a[0]} y1=${a[1]} x2=${b[0]} y2=${b[1]} stroke="transparent" stroke-width="14" style="cursor:pointer" />`;
      })}
      ${doc.openings.map((o) => this.renderOpening(doc, plan, o, items))}
      ${faces.map((f) => this.renderRefDim(f))}
      ${this._narrow ? nothing : this.renderGlyphs(doc, plan)}
      ${Object.entries(doc.rooms).map(([, r]) => {
        const inner = r.corners.map((c) => plan.vertices[c]).filter(Boolean);
        if (!inner.length) return nothing;
        const c = S([inner.reduce((s, p) => s + p[0], 0) / inner.length, inner.reduce((s, p) => s + p[1], 0) / inner.length]);
        return svg`<text x=${c[0]} y=${c[1]} text-anchor="middle" font-size="11" fill="var(--fe-muted)" pointer-events="none">${r.name}</text>`;
      })}
      ${Object.entries(plan.vertices).map(([id, p]) => {
        const s = S(p);
        const on = sel.corners.includes(id) || this._pickCorner === id;
        const r = on ? 5 : 3;
        return svg`<rect data-corner=${id} x=${s[0] - r} y=${s[1] - r} width=${2 * r} height=${2 * r}
          fill=${on ? "var(--fe-select)" : "var(--fe-panel)"} stroke="var(--fe-ok)" stroke-width="1" />`;
      })}
      ${this.renderDrawing()}
    `;
  }

  private renderUnderlays(doc: Measurements, plan: SolvedPlan): TemplateResult[] {
    const v = this._view;
    const V = [v.k, 0, 0, v.k, v.tx, v.ty];
    const mul = (a: number[], b: number[]) => [
      a[0] * b[0] + a[2] * b[1],
      a[1] * b[0] + a[3] * b[1],
      a[0] * b[2] + a[2] * b[3],
      a[1] * b[2] + a[3] * b[3],
      a[0] * b[4] + a[2] * b[5] + a[4],
      a[1] * b[4] + a[3] * b[5] + a[5],
    ];
    const out: TemplateResult[] = [];
    for (const [id, r] of Object.entries(doc.references)) {
      if (this._hidden[id]) continue;
      if (r.kind === "occupancy_map") {
        const m = mapMatrix(plan, id);
        if (!m) continue;
        const M = mul(V, m);
        const segs = r.segments.map((s) => [this.toScreen(applyMatrix(m, s.a)), this.toScreen(applyMatrix(m, s.b))]);
        out.push(svg`<g data-underlay=${id} pointer-events="none">
          <image href=${this.assets.url(r.image)} transform="matrix(${M.join(" ")}) scale(${r.resolution})" opacity="0.35" style="image-rendering:pixelated" />
          ${segs.map(([a, b]) => svg`<line x1=${a[0]} y1=${a[1]} x2=${b[0]} y2=${b[1]} stroke="#16a34a" stroke-width="2" stroke-opacity="0.8" />`)}
        </g>`);
      } else {
        const m = planImageMatrix(r, plan);
        if (!m) continue;
        out.push(this.imageLayer(id, this.assets.url(r.image), r, mul(V, m)));
      }
    }
    const d = this._draft;
    if (d) {
      const k = 1 / d.pxPerM;
      const M = mul(V, [k, 0, 0, k, d.origin[0], d.origin[1]]);
      out.push(svg`<g data-underlay="draft" pointer-events="none" transform="matrix(${M.join(" ")})">
        <image href=${d.url} width=${d.natural[0]} height=${d.natural[1]} opacity="0.6" />
      </g>`);
    }
    const ref = this.imageRef;
    const m = this._tool === "scale" || this._tool === "pick" ? this.imageMatrix(ref) : null;
    if (m) {
      for (const px of this._scalePts) {
        const s = this.toScreen(applyMatrix(m, px));
        out.push(svg`<circle cx=${s[0]} cy=${s[1]} r="5" fill="none" stroke="var(--fe-select)" stroke-width="2" pointer-events="none" />`);
      }
      const r = ref ? doc.references[ref] : null;
      if (r?.kind === "plan_image")
        for (const [c, px] of Object.entries(r.corners)) {
          const s = this.toScreen(applyMatrix(m, px));
          out.push(svg`<g pointer-events="none"><path d="M${s[0] - 5},${s[1]}h10M${s[0]},${s[1] - 5}v10" stroke="var(--fe-select)" stroke-width="1.5" />
            <text x=${s[0] + 6} y=${s[1] - 6} font-size="10" fill="var(--fe-select)">${c}</text></g>`);
        }
    }
    return out;
  }

  private imageLayer(id: string, url: string, r: PlanImage, M: number[]): TemplateResult {
    const natural = this.naturalSizes[url];
    if (!natural) {
      const img = new Image();
      img.onload = () => {
        this.naturalSizes = { ...this.naturalSizes, [url]: [img.naturalWidth, img.naturalHeight] };
        this.requestUpdate();
      };
      img.src = url;
      return svg``;
    }
    const f = frameLayout(r, natural);
    return svg`<g data-underlay=${id} pointer-events="none" transform="matrix(${M.join(" ")})">
      <image href=${url} x=${f.x} y=${f.y} width=${f.width} height=${f.height} preserveAspectRatio="none" opacity="0.45"
        transform="rotate(${f.rotate} ${f.w / 2} ${f.h / 2})" />
    </g>`;
  }

  private naturalSizes: Record<string, Vec2> = {};

  private renderGrid(): TemplateResult | typeof nothing {
    const g = this.gridDef;
    if (!g) return nothing;
    const [w, h] = this._size;
    const { minor, major } = gridLines(g, this.toPlan([0, 0]), this.toPlan([w, h]));
    const line = ([a, b]: [Vec2, Vec2], op: number) => {
      const [p, q] = [this.toScreen(a), this.toScreen(b)];
      return svg`<line x1=${p[0]} y1=${p[1]} x2=${q[0]} y2=${q[1]} stroke="var(--fe-muted)" stroke-opacity=${op} stroke-width="1" />`;
    };
    return svg`<g pointer-events="none" data-grid-lines>${minor.map((l) => line(l, 0.12))}${major.map((l) => line(l, 0.3))}</g>`;
  }

  private renderOpening(doc: Measurements, plan: SolvedPlan, o: Opening, items: Map<string, { passing: boolean }>): TemplateResult | typeof nothing {
    const span = openingSpan(doc, plan, o);
    if (!span) return nothing;
    const S = this.toScreen;
    const { start, end, normal, thickness } = span;
    const out = scale(normal, thickness);
    const quad = [start, end, add(end, out), add(start, out)].map(S);
    const failing = ["offset", "width", "height", "sill"].some((f) => items.get(`opening:${o.id}.${f}`)?.passing === false);
    const stroke = this._sel.opening === o.id ? "var(--fe-select)" : failing ? "var(--fe-uncertain)" : "var(--fe-ok)";
    const leaves: TemplateResult[] = [];
    const w = dist(start, end);
    const swing = o.swing?.value;
    if ((o.kind === "door" || o.kind === "double_door") && (swing === "in" || swing === "out")) {
      const dir = swing === "in" ? scale(normal, -1) : normal;
      const hinges: [Vec2, Vec2, number][] = o.kind === "door" ? [[start, end, w]] : [[start, mid(start, end), w / 2], [end, mid(start, end), w / 2]];
      for (const [h, toward, r] of hinges) {
        const tip = add(h, scale(dir, r));
        const [hs, ts, cs] = [S(h), S(tip), S(toward)];
        const rs = r * this._view.k;
        const sweep = (ts[0] - hs[0]) * (cs[1] - hs[1]) - (ts[1] - hs[1]) * (cs[0] - hs[0]) > 0 ? 1 : 0;
        leaves.push(svg`<line x1=${hs[0]} y1=${hs[1]} x2=${ts[0]} y2=${ts[1]} stroke=${stroke} stroke-width="1.5" />
          <path d="M${ts[0]},${ts[1]} A${rs},${rs} 0 0 ${sweep} ${cs[0]},${cs[1]}" fill="none" stroke=${stroke} stroke-width="1" stroke-dasharray="3 3" />`);
      }
    }
    const [a, b] = [S(start), S(end)];
    const mo = S(add(mid(start, end), scale(out, 0.5)));
    return svg`<g data-opening=${o.id} style="cursor:pointer">
      <polygon points=${quad.map((p) => p.join(",")).join(" ")} fill="var(--fe-bg)" stroke=${stroke} stroke-width="1" />
      ${o.kind === "window" || o.kind === "panel" ? svg`<line x1=${a[0]} y1=${a[1]} x2=${b[0]} y2=${b[1]} stroke=${stroke} stroke-width="1" /><line x1=${S(add(start, out))[0]} y1=${S(add(start, out))[1]} x2=${S(add(end, out))[0]} y2=${S(add(end, out))[1]} stroke=${stroke} stroke-width="1" /><circle cx=${mo[0]} cy=${mo[1]} r="0" />` : nothing}
      ${leaves}
    </g>`;
  }

  /** A reference dimension for a length no reading fixes: solved length and its sigma, in cm. */
  private renderRefDim(f: FaceView): TemplateResult | typeof nothing {
    if (f.measured || f.sigma === null) return nothing;
    const [a, b] = [this.toScreen(f.a), this.toScreen(f.b)];
    if (dist(a, b) < 50) return nothing;
    const n = outwardNormal(f.a, f.b);
    const m = mid(a, b);
    const p = [m[0] - n[0] * 13, m[1] - n[1] * 13];
    let ang = (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;
    if (ang > 90) ang -= 180;
    if (ang < -90) ang += 180;
    return svg`<text data-refdim=${f.id} x=${p[0]} y=${p[1]} transform="rotate(${ang} ${p[0]} ${p[1]})" text-anchor="middle" dominant-baseline="middle"
      font-size="10" fill="var(--fe-${f.tone})" pointer-events="none">(${formatCm(f.length)} ±${formatCm(f.sigma)})</text>`;
  }

  private renderGlyphs(doc: Measurements, plan: SolvedPlan): TemplateResult[] {
    const perFace = new Map<string, number[]>();
    doc.constraints.forEach((c, i) => {
      const f = cmd.constraintSubjects(c).faces.at(-1) ?? "";
      if (!perFace.has(f)) perFace.set(f, []);
      perFace.get(f)!.push(i);
    });
    const out: TemplateResult[] = [];
    for (const [face, list] of perFace) {
      let a: Vec2, b: Vec2;
      if (face && doc.faces[face]) {
        a = plan.vertices[doc.faces[face].from];
        b = plan.vertices[doc.faces[face].to];
      } else {
        // A two-point horizontal or vertical: between its corners.
        list.forEach((i) => {
          const c = doc.constraints[i];
          const [p, q] = "points" in c && c.points ? c.points.map((x) => plan.vertices[x]) : [[0, 0] as Vec2, [0, 0] as Vec2];
          if (p && q) out.push(this.glyph(i, c, this.toScreen(mid(p, q))));
        });
        continue;
      }
      if (!a || !b) continue;
      const [sa, sb] = [this.toScreen(a), this.toScreen(b)];
      const u = unit(sub(sb, sa));
      const n = outwardNormal(a, b);
      const m = mid(sa, sb);
      list.forEach((i, k) => {
        const along = (k - (list.length - 1) / 2) * 15;
        const p: Vec2 = [m[0] + u[0] * along - n[0] * 26, m[1] + u[1] * along - n[1] * 26];
        out.push(this.glyph(i, doc.constraints[i], p));
      });
    }
    return out;
  }

  private glyph(i: number, c: Constraint, p: Vec2): TemplateResult {
    const sketch = this._doc?.sources[c.source]?.kind === "sketch";
    const selected = this._sel.constraint === i;
    const fill = selected ? "var(--fe-select)" : sketch ? "var(--fe-sketch)" : c.basis === "candidate" ? "transparent" : "var(--fe-panel)";
    const text = selected || sketch ? "#fff" : "var(--fe-text)";
    return svg`<g data-glyph=${i} data-kind=${c.kind} data-source=${c.source} class="glyph ${sketch ? "sketch" : ""}" style="cursor:pointer">
      <rect x=${p[0] - 7} y=${p[1] - 7} width="14" height="14" rx=${sketch ? 7 : 2} fill=${fill}
        stroke=${sketch ? "var(--fe-sketch)" : "var(--fe-muted)"} stroke-dasharray=${c.basis === "candidate" ? "2 2" : "none"} />
      <text x=${p[0]} y=${p[1] + 0.5} text-anchor="middle" dominant-baseline="middle" font-size="9" fill=${text}
        font-style=${c.basis === "assumed" ? "italic" : "normal"} pointer-events="none">${GLYPHS[c.kind]}</text>
    </g>`;
  }

  private renderDrawing(): TemplateResult {
    const S = this.toScreen;
    const h = this._hover;
    const pts = this._points.map((p) => S(p.p));
    const cur = h ? S(h.point) : null;
    const seg = this._segStart ? S(this._segStart) : null;
    return svg`<g pointer-events="none">
      ${pts.length ? svg`<polyline points=${[...pts, ...(cur && this._tool === "room" ? [cur] : [])].map((p) => p.join(",")).join(" ")} fill="none" stroke="var(--fe-select)" stroke-width="1.5" />` : nothing}
      ${pts.map((p) => svg`<circle cx=${p[0]} cy=${p[1]} r="3" fill="var(--fe-select)" />`)}
      ${seg && cur ? svg`<line x1=${seg[0]} y1=${seg[1]} x2=${cur[0]} y2=${cur[1]} stroke="#16a34a" stroke-width="2" />` : nothing}
      ${h?.guides.map(([a, b]) => {
        const [p, q] = [S(a), S(b)];
        return svg`<line class="guide" x1=${p[0]} y1=${p[1]} x2=${q[0]} y2=${q[1]} stroke="var(--fe-accent)" stroke-width="1" stroke-dasharray="4 3" />`;
      }) ?? nothing}
      ${cur && h?.kind ? this.snapGlyph(h, cur) : nothing}
    </g>`;
  }

  private snapGlyph(h: SnapResult, p: Vec2): TemplateResult {
    const [x, y] = p;
    const c = "var(--fe-accent)";
    const shapes: Record<string, TemplateResult> = {
      corner: svg`<rect x=${x - 6} y=${y - 6} width="12" height="12" fill="none" stroke=${c} stroke-width="2" />`,
      midpoint: svg`<path d="M${x},${y - 7}L${x + 7},${y + 5}L${x - 7},${y + 5}Z" fill="none" stroke=${c} stroke-width="2" />`,
      intersection: svg`<path d="M${x - 6},${y - 6}L${x + 6},${y + 6}M${x + 6},${y - 6}L${x - 6},${y + 6}" stroke=${c} stroke-width="2" />`,
      perpendicular: svg`<path d="M${x - 6},${y + 6}H${x + 6}M${x},${y + 6}V${y - 6}" stroke=${c} stroke-width="2" fill="none" />`,
      on_face: svg`<circle cx=${x} cy=${y} r="5" fill="none" stroke=${c} stroke-width="2" />`,
      angle: svg`<path d="M${x - 7},${y + 5}H${x + 7}M${x - 7},${y + 5}L${x + 3},${y - 6}" stroke=${c} stroke-width="2" fill="none" />`,
      segment: svg`<circle cx=${x} cy=${y} r="5" fill="none" stroke="#16a34a" stroke-width="2" />`,
      grid: svg`<path d="M${x - 5},${y}H${x + 5}M${x},${y - 5}V${y + 5}" stroke=${c} stroke-width="1.5" />`,
    };
    return svg`<g data-snap=${h.kind ?? ""}>${shapes[h.kind!] ?? nothing}${h.angle ? svg`<text x=${x + 9} y=${y - 9} font-size="10" fill=${c}>${h.angle.label}</text>` : nothing}</g>`;
  }

  // Side panels

  private renderSide(): TemplateResult {
    const tab = (t: Tab, label: string) => html`<button class=${this._tab === t ? "on" : ""} data-tab=${t} @click=${() => (this._tab = t)}>${label}</button>`;
    const body: Record<Tab, () => TemplateResult> = {
      selection: () => this.renderSelection(),
      readings: () => this.renderReadings(),
      parameters: () => this.renderParameters(),
      references: () => this.renderReferences(),
      view: () => this.renderViewPanel(),
    };
    return html`<div class="tabs">
        ${tab("selection", "Edit")} ${tab("readings", "Readings")} ${tab("parameters", "Parameters")} ${tab("references", "References")} ${tab("view", "View")}
      </div>
      ${body[this._tab]()}`;
  }

  private cmInput(label: string, onEnter: (metres: number) => void, attrs: { name: string; value?: number | null }): TemplateResult {
    const submit = (input: HTMLInputElement) => {
      const v = parseNumber(input.value);
      if (v === null) return;
      onEnter(v / 100);
      input.value = "";
    };
    return html`<div class="row">
      <label>${label}</label>
      <input class="num" inputmode="decimal" name=${attrs.name} placeholder=${attrs.value != null ? formatCm(attrs.value) : "cm"}
        @keydown=${(e: KeyboardEvent) => e.key === "Enter" && submit(e.target as HTMLInputElement)} />
      <button @click=${(e: Event) => submit((e.target as HTMLElement).previousElementSibling as HTMLInputElement)}>Add</button>
    </div>`;
  }

  private renderSelection(): TemplateResult {
    const doc = this._doc;
    const plan = this._plan;
    if (!doc || !plan) return html`<div class="panel muted">${this._error ?? "loading…"}</div>`;
    const s = this._sel;
    const items = new Map(this._report?.items.map((i) => [i.id, i]) ?? []);
    const parts: TemplateResult[] = [];
    if (s.faces.length === 1) {
      const id = s.faces[0];
      const f = doc.faces[id];
      const e = plan.faces[id];
      const item = items.get(`face:${id}`);
      const thick = Object.entries(doc.parameters).filter(([, p]) => (p.unit ?? "m") === "m");
      parts.push(html`<h3>Face ${id}</h3>
        <div class="muted">${doc.rooms[f.room]?.name} · ${f.from} → ${f.to}</div>
        <div>Solved ${formatCm(e.length)} cm ±${formatCm(e.sigma)}; check ${item?.sigma != null ? `±${formatCm(item.sigma)}` : "–"} cm (${item?.class ?? "…"})</div>
        <div class="row"><label>Kind</label>
          <select @change=${(ev: Event) => this.commit(() => cmd.updateFace(doc, id, { kind: (ev.target as HTMLSelectElement).value as typeof f.kind }))}>
            ${["exterior", "party", "stair", "interior", "open"].map((k) => html`<option ?selected=${f.kind === k}>${k}</option>`)}
          </select></div>
        <div class="row"><label>Thickness</label>
          <select @change=${(ev: Event) => this.commit(() => cmd.updateFace(doc, id, { thickness: (ev.target as HTMLSelectElement).value || null }))}>
            <option value="" ?selected=${!f.thickness}>none</option>
            ${thick.map(([n]) => html`<option ?selected=${f.thickness === n}>${n}</option>`)}
          </select></div>
        ${this.cmInput("Tape length", (v) => this.commit(() => cmd.addDimension(doc, cmd.tapeDimension(doc, { kind: "length", face: id }, v, now()))), { name: "length", value: e.length })}
        ${this.renderReadingsOn((d) => (d.kind === "length" && d.face === id) || (d.kind === "distance" && (d.from === id || d.to === id)))}
        ${this.renderConstraintsOn(id)}`);
    } else if (s.faces.length === 2) {
      const [a, b] = s.faces;
      parts.push(html`<h3>Faces ${a}, ${b}</h3>
        ${this.cmInput("Distance", (v) => this.commit(() => cmd.addDimension(doc, cmd.tapeDimension(doc, { kind: "distance", from: a, to: b }, v, now()))), { name: "distance" })}
        <div class="muted">from ${a}'s line to ${b}'s midpoint</div>`);
    } else if (s.faces.length > 2) parts.push(html`<h3>${s.faces.length} faces</h3>`);
    if (s.corners.length === 1) {
      const c = s.corners[0];
      const sk = doc.sketch[c];
      const p = plan.vertices[c];
      parts.push(html`<h3>Corner ${c}</h3><div>sketch ${sk?.map((v) => v.toFixed(3)).join(", ")} m</div><div>solved ${p?.map((v) => v.toFixed(3)).join(", ")} m</div>`);
    } else if (s.corners.length === 2) {
      const [a, b] = s.corners;
      parts.push(html`<h3>Corners ${a}, ${b}</h3>
        ${this.cmInput("Between", (v) => this.commit(() => cmd.addDimension(doc, cmd.tapeDimension(doc, { kind: "between", a, b }, v, now()))), { name: "between", value: dist(plan.vertices[a], plan.vertices[b]) })}`);
    }
    if (s.opening) parts.push(this.renderOpeningForm(doc, s.opening));
    if (s.room) parts.push(this.renderRoomForm(doc, s.room));
    if (s.constraint !== null && doc.constraints[s.constraint]) parts.push(this.renderConstraintForm(doc, s.constraint));
    if (!parts.length)
      parts.push(html`<div class="muted">Select a face, corner, opening, room or constraint glyph. Shift-click adds to the selection.</div>
        <div class="row"><label>New opening</label>
          <select @change=${(e: Event) => (this._openingKind = (e.target as HTMLSelectElement).value as OpeningKind)}>
            ${["door", "double_door", "window", "panel", "open"].map((k) => html`<option ?selected=${this._openingKind === k}>${k}</option>`)}
          </select></div>`);
    return html`<div class="panel">${parts}</div>`;
  }

  private renderReadingsOn(match: (d: Measurements["dimensions"][number]) => boolean): TemplateResult {
    const doc = this._doc!;
    const list = doc.dimensions.map((d, i) => [d, i] as const).filter(([d]) => match(d));
    if (!list.length) return html``;
    return html`<div>${list.map(
      ([d, i]) => html`<div class="row" data-dimension=${i}>
        <span>${d.kind} ${formatCm(d.value)} cm ±${formatCm(d.sigma ?? cmd.tapeSigma(doc))} · ${d.source}${d.date ? ` · ${d.date.slice(0, 10)}` : ""}</span>
        <button title="Delete reading" @click=${() => this.commit(() => cmd.removeDimension(doc, i))}>✕</button>
      </div>`,
    )}</div>`;
  }

  private renderConstraintsOn(face: string): TemplateResult {
    const doc = this._doc!;
    const list = doc.constraints.map((c, i) => [c, i] as const).filter(([c]) => cmd.constraintSubjects(c).faces.includes(face));
    return html`<div>${list.map(
      ([c, i]) => html`<div class="row">
        <button title="Edit constraint" @click=${() => (this._sel = { ...NOTHING, constraint: i })}>${GLYPHS[c.kind]} ${c.kind}</button>
        <span class="muted">${c.basis} · ${c.source}</span>
      </div>`,
    )}</div>`;
  }

  private renderConstraintForm(doc: Measurements, i: number): TemplateResult {
    const c = doc.constraints[i];
    const sources = [...Object.keys(doc.sources), ...Object.keys(doc.references)];
    const patch = (p: Partial<Constraint>) => this.commit(() => cmd.updateConstraint(doc, i, p));
    return html`<h3>Constraint ${i}: ${c.kind}</h3>
      <div class="muted">${cmd.constraintSubjects(c).faces.concat(cmd.constraintSubjects(c).corners).join(", ")}
        ${c.kind === "angle" ? ` · ${c.param}` : ""}${c.kind === "parallel_offset" ? ` · ${c.thickness}` : ""}</div>
      <div class="row"><label>Basis</label>
        <select data-field="basis" @change=${(e: Event) => {
          const basis = (e.target as HTMLSelectElement).value as Basis;
          patch(basis === "assumed" ? { basis, sigma: c.sigma ?? 0.01 } : { basis });
        }}>
          ${(["observed", "assumed", "candidate"] as Basis[]).map((b) => html`<option ?selected=${c.basis === b}>${b}</option>`)}
        </select></div>
      <div class="row"><label>Source</label>
        <select data-field="source" @change=${(e: Event) => patch({ source: (e.target as HTMLSelectElement).value })}>
          ${sources.map((s) => html`<option ?selected=${c.source === s}>${s}</option>`)}
        </select></div>
      ${c.basis === "assumed"
        ? html`<div class="row"><label>σ (cm)</label><input class="num" inputmode="decimal" .value=${formatCm(c.sigma ?? 0.01)}
            @change=${(e: Event) => {
              const v = parseNumber((e.target as HTMLInputElement).value);
              if (v !== null && v > 0) patch({ sigma: v / 100 });
            }} /></div>`
        : nothing}
      <div class="row"><label>Note</label><input .value=${c.note ?? ""} @change=${(e: Event) => patch({ note: (e.target as HTMLInputElement).value || undefined })} /></div>
      <button data-delete-constraint @click=${() => this.deleteSelection()}>Delete constraint</button>`;
  }

  private renderOpeningForm(doc: Measurements, id: string): TemplateResult {
    const o = doc.openings.find((x) => x.id === id);
    if (!o) return html``;
    const f = doc.faces[o.face];
    const set = (p: Partial<Opening>) => this.commit(() => cmd.updateOpening(doc, id, p));
    const field = (name: "offset" | "width" | "height" | "sill") => {
      const v = o[name];
      const shown = fieldValue(doc, this._plan!, v);
      return html`<div class="row" data-opening-field=${name}><label>${name}</label>
        <input class="num" inputmode="decimal" name=${name} .value=${shown != null ? formatCm(shown) : ""} placeholder=${v?.param ?? "cm"}
          @change=${(e: Event) => {
            const t = (e.target as HTMLInputElement).value;
            const n = parseNumber(t);
            if (t.trim() === "" && (name === "height" || name === "sill")) return set({ [name]: undefined });
            if (n !== null) set({ [name]: { value: n / 100, source: "tape", date: now() } });
          }} />
        <span class="muted">${v?.source ?? (v?.param ? `= ${v.param}` : "")}</span></div>`;
    };
    return html`<h3>Opening ${id}</h3>
      <div class="muted">on ${o.face}</div>
      <div class="row"><label>Kind</label>
        <select @change=${(e: Event) => set({ kind: (e.target as HTMLSelectElement).value as OpeningKind })}>
          ${["window", "door", "double_door", "panel", "open"].map((k) => html`<option ?selected=${o.kind === k}>${k}</option>`)}
        </select></div>
      <div class="row"><label>From</label>
        <select @change=${(e: Event) => set({ from: (e.target as HTMLSelectElement).value })}>
          ${[f.from, f.to].map((c) => html`<option ?selected=${o.from === c}>${c}</option>`)}
        </select></div>
      ${field("offset")} ${field("width")} ${field("height")} ${field("sill")}
      <div class="row"><label>Swing</label>
        <select @change=${(e: Event) => {
          const v = (e.target as HTMLSelectElement).value;
          set({ swing: v ? { value: v, source: "site" } : undefined });
        }}>
          ${["", "in", "out"].map((v) => html`<option value=${v} ?selected=${(o.swing?.value ?? "") === v}>${v || "none"}</option>`)}
        </select></div>
      <button @click=${() => this.deleteSelection()}>Delete opening</button>`;
  }

  private renderRoomForm(doc: Measurements, id: string): TemplateResult {
    const r = doc.rooms[id];
    const set = (p: Parameters<typeof cmd.updateRoom>[2]) => this.commit(() => cmd.updateRoom(doc, id, p));
    return html`<h3>Room ${id}</h3>
      <div class="row"><label>Name</label><input name="room-name" .value=${r.name} @change=${(e: Event) => set({ name: (e.target as HTMLInputElement).value })} /></div>
      <div class="row"><label>HA area</label><input .value=${r.area_id ?? ""} @change=${(e: Event) => set({ area_id: (e.target as HTMLInputElement).value || null })} /></div>
      <div class="row"><label>Kind</label>
        <select @change=${(e: Event) => set({ kind: (e.target as HTMLSelectElement).value as "indoor" | "outdoor" })}>
          ${["indoor", "outdoor"].map((k) => html`<option ?selected=${r.kind === k}>${k}</option>`)}
        </select></div>
      <div class="muted">${r.corners.join(" → ")}</div>
      <button data-delete-room @click=${() => this.deleteSelection()}>Delete room</button>`;
  }

  private renderParameters(): TemplateResult {
    const doc = this._doc;
    if (!doc) return html``;
    const sources = [...Object.keys(doc.sources), ...Object.keys(doc.references)];
    const solved = this._plan?.parameters ?? {};
    const num = (name: string, key: "prior" | "sigma", scaleBy: number) => {
      const p = doc.parameters[name];
      const v = p[key];
      return html`<input class="num" inputmode="decimal" name="${name}.${key}" .value=${v != null ? String(Math.round(v * scaleBy * 1000) / 1000) : ""}
        @change=${(e: Event) => {
          const t = (e.target as HTMLInputElement).value;
          const n = parseNumber(t);
          this.commit(() => cmd.setParameter(doc, name, { ...p, [key]: t.trim() === "" ? undefined : n !== null ? n / scaleBy : v }));
        }} />`;
    };
    return html`<div class="panel">
      <table>
        <tr><th>name</th><th>prior</th><th>σ</th><th>source</th><th>solved</th></tr>
        ${Object.entries(doc.parameters).map(([name, p]) => {
          const k = p.unit === "deg" ? 1 : 100;
          const s = solved[name];
          return html`<tr data-parameter=${name}>
            <td title=${p.note ?? ""}>${name}<br /><span class="muted">${p.unit === "deg" ? "deg" : "cm"}${p.fixed ? " · fixed" : ""}</span></td>
            <td>${num(name, "prior", k)}</td>
            <td>${num(name, "sigma", k)}</td>
            <td><select @change=${(e: Event) => this.commit(() => cmd.setParameter(doc, name, { ...p, source: (e.target as HTMLSelectElement).value }))}>
              ${sources.map((x) => html`<option ?selected=${p.source === x}>${x}</option>`)}
            </select>
            <label><input type="checkbox" .checked=${!!p.fixed} @change=${(e: Event) => this.commit(() => cmd.setParameter(doc, name, { ...p, fixed: (e.target as HTMLInputElement).checked }))} />fixed</label></td>
            <td>${s?.value != null ? `${(s.value * k).toFixed(p.unit === "deg" ? 2 : 1)}${s.sigma != null ? ` ±${(s.sigma * k).toFixed(p.unit === "deg" ? 2 : 1)}` : ""}` : "–"}</td>
          </tr>`;
        })}
      </table>
      <div class="row">
        <input name="new-parameter" placeholder="new parameter" />
        <select name="new-parameter-unit"><option>m</option><option>deg</option></select>
        <button @click=${(e: Event) => {
          const row = (e.target as HTMLElement).parentElement!;
          const name = (row.querySelector("input") as HTMLInputElement).value.trim();
          const unit = (row.querySelector("select") as HTMLSelectElement).value as "m" | "deg";
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || doc.parameters[name]) return this.flash("a new parameter needs a new name of letters, digits and _");
          this.commit(() => cmd.setParameter(doc, name, { ...(unit === "deg" ? { unit } : {}), source: "unknown" }));
        }}>Add</button>
      </div>
    </div>`;
  }

  private renderReferences(): TemplateResult {
    const doc = this._doc;
    if (!doc) return html``;
    const corners = Object.keys(doc.sketch);
    const draft = this._draft;
    const scaling = html`
      <div class="row"><button class=${this._tool === "scale" ? "on" : ""} data-scale-tool @click=${() => this.setTool("scale")}>Scale: click two points</button>
        <span class="muted">${this._scalePts.length}/2</span></div>
      ${this._scalePts.length === 2
        ? html`<div class="row"><label>Distance</label>
            <input class="num" inputmode="decimal" name="scale-distance" placeholder="cm"
              @keydown=${(e: KeyboardEvent) => {
                if (e.key !== "Enter") return;
                const v = parseNumber((e.target as HTMLInputElement).value);
                if (v !== null) this.applyScale(v / 100);
              }} />
            <button @click=${(e: Event) => {
              const v = parseNumber(((e.target as HTMLElement).previousElementSibling as HTMLInputElement).value);
              if (v !== null) this.applyScale(v / 100);
            }}>Set scale</button></div>`
        : nothing}`;
    const picking = html`<div class="row"><label>Pick corner</label>
        <select name="pick-corner" @change=${(e: Event) => {
          this._pickCorner = (e.target as HTMLSelectElement).value;
          this._tool = "pick";
        }}>
          <option value="" ?selected=${!this._pickCorner}>choose…</option>
          ${corners.map((c) => html`<option ?selected=${this._pickCorner === c}>${c}</option>`)}
        </select>
        <button class=${this._tool === "pick" ? "on" : ""} data-pick-tool @click=${() => (this._tool = "pick")}>Pick</button></div>`;
    return html`<div class="panel">
      ${Object.entries(doc.references).map(
        ([id, r]) => html`<div data-reference=${id}>
          <div class="row">
            <label><input type="checkbox" .checked=${!this._hidden[id]} @change=${(e: Event) => (this._hidden = { ...this._hidden, [id]: !(e.target as HTMLInputElement).checked })} /> ${id}</label>
            <span class="muted">${r.kind === "plan_image" ? `${Object.keys(r.corners).length} picks` : `${r.segments.length} segments`} · σ ${formatCm(r.sigma, 0)} cm</span>
          </div>
          ${r.kind === "plan_image"
            ? html`<div class="row"><button @click=${() => {
                  this._pickRef = this._pickRef === id ? null : id;
                  this._draft = null;
                }}>${this._pickRef === id ? "Done" : "Edit picks"}</button>
                <button @click=${() => this.commit(() => cmd.removeReference(doc, id))}>Remove</button></div>
                ${this._pickRef === id ? html`${scaling}${picking}` : nothing}`
            : html`<div class="row">
                <button class=${this._tool === "segment" ? "on" : ""} ?disabled=${!this._plan?.maps[id]} @click=${() => {
                  this.setTool("segment");
                  this._segRef = id;
                }}>Draw segment for ${this._sel.faces[0] ?? "the selected face"}</button></div>`}
        </div>`,
      )}
      <h3>Add a plan image</h3>
      <input type="file" accept="image/*" name="plan-image" ?disabled=${!this.assets.upload}
        @change=${(e: Event) => {
          const f = (e.target as HTMLInputElement).files?.[0];
          if (f) this.addPlanImage(f);
          (e.target as HTMLInputElement).value = "";
        }} />
      ${draft ? html`<div class="muted">${draft.path}: ${draft.anchor ? "scaled; pick a corner to place it" : "scale it from two points"}</div>${scaling}${draft.anchor ? picking : nothing}
          <button @click=${() => (this._draft = null)}>Discard</button>` : nothing}
    </div>`;
  }

  private renderViewPanel(): TemplateResult {
    const labels: Record<string, string> = {
      corner: "Corners",
      midpoint: "Face midpoints",
      intersection: "Face-line intersections",
      perpendicular: "Perpendicular foot",
      on_face: "On a face or its extension",
      angle: "Angle: 0°, 90°, angle parameters",
      segment: "Occupancy-map segments",
      grid: "Grid points",
    };
    return html`<div class="panel">
      <h3>Snap targets, in priority order</h3>
      ${SNAP_KINDS.map(
        (k) => html`<label class="row"><input type="checkbox" data-snap-target=${k} .checked=${this._targets[k]}
          @change=${(e: Event) => (this._targets = { ...this._targets, [k]: (e.target as HTMLInputElement).checked })} />${labels[k]}</label>`,
      )}
      <h3>Face grid</h3>
      <div class="muted">${this._gridFace ? `aligned to ${this._gridFace}` : "select a face, then choose Grid: face"}</div>
      ${this._sel.faces[0] && this._sel.faces[0] !== this._gridFace
        ? html`<button data-align-grid @click=${() => this.setGrid("face")}>Align to ${this._sel.faces[0]}</button>`
        : nothing}
    </div>`;
  }

  private renderReadings(): TemplateResult {
    const r = this._report;
    const doc = this._doc;
    if (!doc) return html`<div class="panel muted">${this._error ?? "loading…"}</div>`;
    if (cmd.isBlank(doc)) return html`<div class="panel muted">Nothing to measure yet. Draw the rooms first; their readings then appear here.</div>`;
    if (!r) return html`<div class="panel muted">checking…</div>`;
    const items = new Map(r.items.map((i) => [i.id, i]));
    const active = this._active;
    const sheet = (reading: Pick<Reading, "kind" | "target" | "field">, alternatives: Reading[]) => {
      const unit = this.readingUnit(reading);
      const id = reading.kind === "face_length" ? `face:${reading.target}` : reading.kind === "parameter" ? `parameter:${reading.target}` : `opening:${reading.target}.${reading.field}`;
      const item = items.get(id);
      const submit = (input: HTMLInputElement) => this.enterReading(reading, input.value);
      return html`<div class="sheet" data-sheet=${readingKey(reading)}>
        <div><b>${this.readingLabel(reading)}</b>
          <span class="muted">now ${item?.value != null ? (unit === "deg" ? item.value.toFixed(2) : formatCm(item.value)) : "?"}${item?.sigma != null ? ` ±${unit === "deg" ? item.sigma.toFixed(2) : formatCm(item.sigma)}` : ""} ${unit === "deg" ? "°" : "cm"}</span></div>
        <input inputmode="decimal" name="reading" placeholder=${unit === "deg" ? "degrees" : "cm"} autofocus
          @keydown=${(e: KeyboardEvent) => e.key === "Enter" && submit(e.target as HTMLInputElement)} />
        <div class="row">
          <button class="on" data-enter @click=${(e: Event) => submit(((e.target as HTMLElement).closest(".sheet") as HTMLElement).querySelector("input")!)}>Enter</button>
          <button @click=${() => (this._active = null)}>Cancel</button>
        </div>
        ${alternatives.length
          ? html`<div class="muted">or take instead:</div>
              <div class="chips">${alternatives.map((a) => html`<button data-alternative=${readingKey(a)} @click=${() => (this._active = a)}>${this.readingLabel(a)}</button>`)}</div>`
          : nothing}
      </div>`;
    };
    return html`<div class="panel">
      <div class="muted">${r.complete ? "The survey is complete." : `${r.counts.failing} items over ${formatCm(r.threshold, 0)} cm. Next readings:`}</div>
      <ul class="readings">
        ${r.readings.map((step) => {
          const key = readingKey(step.reading);
          const isActive = active && (readingKey(active) === key || step.alternatives.some((a) => readingKey(a) === readingKey(active)));
          return html`<li>
            ${isActive
              ? sheet(active!, [step.reading, ...step.alternatives].filter((a) => readingKey(a) !== readingKey(active!)))
              : html`<button class="reading" data-reading=${key} @click=${() => (this._active = step.reading)}>
                  <span class="what">${this.readingLabel(step.reading)}</span>
                  <span class="muted">resolves ${step.reading.resolves.length}${step.alternatives.length ? ` · ${step.alternatives.length} alternatives` : ""}</span>
                </button>`}
          </li>`;
        })}
      </ul>
      ${r.unverified.length ? html`<div class="muted">${r.unverified.length} relations rest on the plan image or the sketch only.</div>` : nothing}
    </div>`;
  }
}

if (!customElements.get("floorplan-editor")) customElements.define("floorplan-editor", FloorplanEditor);

declare global {
  interface HTMLElementTagNameMap {
    "floorplan-editor": FloorplanEditor;
  }
}
