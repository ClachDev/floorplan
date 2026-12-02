import { add, rotate, sub } from "./geom.js";
import type { Vec2 } from "./types.js";

export type GridMode = "off" | "plan" | "face";

/** Grid spacings in metres, finest first. */
export const GRID_STEPS = [0.01, 0.05, 0.1, 0.5, 1, 5, 10];

export interface Grid {
  origin: Vec2;
  /** Direction of the grid's x axis, degrees from plan east towards plan south. */
  angleDeg: number;
  step: number;
  major: number;
}

/** The finest spacing whose minor lines sit at least `minPx` apart, and the next as major. */
export function gridStep(pxPerMetre: number, minPx = 12): { step: number; major: number } {
  const i = GRID_STEPS.findIndex((s) => s * pxPerMetre >= minPx);
  const k = i < 0 ? GRID_STEPS.length - 1 : i;
  return { step: GRID_STEPS[k], major: GRID_STEPS[Math.min(k + 1, GRID_STEPS.length - 1)] };
}

export function toGrid(p: Vec2, g: Grid): Vec2 {
  return rotate(sub(p, g.origin), -g.angleDeg);
}

export function fromGrid(q: Vec2, g: Grid): Vec2 {
  return add(g.origin, rotate(q, g.angleDeg));
}

export function nearestGridPoint(p: Vec2, g: Grid): Vec2 {
  const q = toGrid(p, g);
  return fromGrid([Math.round(q[0] / g.step) * g.step, Math.round(q[1] / g.step) * g.step], g);
}

/** Grid lines covering the plan rectangle `[min, max]`, split into minor and major. */
export function gridLines(g: Grid, min: Vec2, max: Vec2): { minor: [Vec2, Vec2][]; major: [Vec2, Vec2][] } {
  const corners = [min, [max[0], min[1]] as Vec2, max, [min[0], max[1]] as Vec2].map((p) => toGrid(p, g));
  const lo: Vec2 = [Math.min(...corners.map((c) => c[0])), Math.min(...corners.map((c) => c[1]))];
  const hi: Vec2 = [Math.max(...corners.map((c) => c[0])), Math.max(...corners.map((c) => c[1]))];
  const minor: [Vec2, Vec2][] = [];
  const major: [Vec2, Vec2][] = [];
  const ratio = Math.round(g.major / g.step);
  for (let axis = 0; axis < 2; axis++) {
    const i0 = Math.ceil(lo[axis] / g.step);
    const i1 = Math.floor(hi[axis] / g.step);
    if (i1 - i0 > 2000) continue;
    for (let i = i0; i <= i1; i++) {
      const v = i * g.step;
      const a: Vec2 = axis === 0 ? [v, lo[1]] : [lo[0], v];
      const b: Vec2 = axis === 0 ? [v, hi[1]] : [hi[0], v];
      (i % ratio === 0 ? major : minor).push([fromGrid(a, g), fromGrid(b, g)]);
    }
  }
  return { minor, major };
}

export function formatStep(m: number): string {
  return m >= 1 ? `${m} m` : `${Math.round(m * 100)} cm`;
}
