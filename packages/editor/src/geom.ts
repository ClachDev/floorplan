import type { Vec2 } from "./types.js";

export const add = (a: Vec2, b: Vec2): Vec2 => [a[0] + b[0], a[1] + b[1]];
export const sub = (a: Vec2, b: Vec2): Vec2 => [a[0] - b[0], a[1] - b[1]];
export const scale = (a: Vec2, k: number): Vec2 => [a[0] * k, a[1] * k];
export const dot = (a: Vec2, b: Vec2): number => a[0] * b[0] + a[1] * b[1];
export const cross = (a: Vec2, b: Vec2): number => a[0] * b[1] - a[1] * b[0];
export const len = (a: Vec2): number => Math.hypot(a[0], a[1]);
export const dist = (a: Vec2, b: Vec2): number => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const mid = (a: Vec2, b: Vec2): Vec2 => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
export const lerp = (a: Vec2, b: Vec2, t: number): Vec2 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

export function unit(a: Vec2): Vec2 {
  const l = len(a);
  return l > 0 ? [a[0] / l, a[1] / l] : [1, 0];
}

/** Twice the signed area; positive for corners clockwise on the plan (x east, y south). */
export function signedArea(poly: Vec2[]): number {
  let s = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i];
    const q = poly[(i + 1) % poly.length];
    s += p[0] * q[1] - p[1] * q[0];
  }
  return s / 2;
}

/** Parameter along the line a→b of the foot of p (0 at a, 1 at b). */
export function projectT(p: Vec2, a: Vec2, b: Vec2): number {
  const d = sub(b, a);
  const l2 = dot(d, d);
  return l2 > 0 ? dot(sub(p, a), d) / l2 : 0;
}

export function projectOnLine(p: Vec2, a: Vec2, b: Vec2): Vec2 {
  return lerp(a, b, projectT(p, a, b));
}

export function distToLine(p: Vec2, a: Vec2, b: Vec2): number {
  return dist(p, projectOnLine(p, a, b));
}

export function distToSegment(p: Vec2, a: Vec2, b: Vec2): number {
  const t = Math.max(0, Math.min(1, projectT(p, a, b)));
  return dist(p, lerp(a, b, t));
}

/** Intersection of the infinite lines a1→a2 and b1→b2; null when parallel. */
export function lineIntersection(a1: Vec2, a2: Vec2, b1: Vec2, b2: Vec2): Vec2 | null {
  const r = sub(a2, a1);
  const s = sub(b2, b1);
  const den = cross(r, s);
  if (Math.abs(den) < 1e-12 * len(r) * len(s)) return null;
  const t = cross(sub(b1, a1), s) / den;
  return add(a1, scale(r, t));
}

/** Direction of a→b in degrees, folded into [0, 180). */
export function lineAngleDeg(a: Vec2, b: Vec2): number {
  const deg = (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;
  return ((deg % 180) + 180) % 180;
}

/** Smallest difference between two line directions in degrees, in [0, 90]. */
export function angleDiffDeg(a: number, b: number): number {
  const d = Math.abs((((a - b) % 180) + 180) % 180);
  return Math.min(d, 180 - d);
}

/** Outward normal of a face walked in room order: rooms run clockwise, so it lies to the left. */
export function outwardNormal(a: Vec2, b: Vec2): Vec2 {
  const u = unit(sub(b, a));
  return [u[1], -u[0]];
}

export function rotate(p: Vec2, deg: number): Vec2 {
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return [c * p[0] - s * p[1], s * p[0] + c * p[1]];
}
