import { describe, expect, it } from "vitest";
import { addRoom, setParameter } from "../src/commands.js";
import { gridLines, gridStep } from "../src/grid.js";
import { ALL_TARGETS, SNAP_KINDS, inferConstraints, snap, snapAngles, type SnapContext, type SnapResult, type SnapTargets } from "../src/snap.js";
import type { Vec2 } from "../src/types.js";
import { EXAMPLES, clearing, direction, example, solved } from "./fixture.js";

const ALPHA = 19.5;
const rad = (d: number) => (d * Math.PI) / 180;

/** Two faces of a room's corner at the origin: north along +x, west along +y; a slant face to
 * the east; an occupancy segment further out. */
function context(over: Partial<SnapContext> = {}): SnapContext {
  return {
    corners: [{ id: "A", p: [0, 0] }],
    faces: [
      { id: "N", a: [0, 0], b: [4, 0] },
      { id: "W", a: [0, 3], b: [0, 0] },
      { id: "S", a: [6, 0], b: [6 + 2 * Math.cos(rad(ALPHA)), 2 * Math.sin(rad(ALPHA))] },
    ],
    angles: [
      { deg: 0, label: "0°" },
      { deg: 90, label: "90°" },
      { deg: ALPHA, label: "slant", param: "slant" },
      { deg: ALPHA + 90, label: "slant+90", param: "slant+90" },
    ],
    segments: [{ a: [10, -1], b: [10, 5] }],
    grid: null,
    anchor: null,
    radius: 0.1,
    targets: { ...ALL_TARGETS },
    ...over,
  };
}

const only = (kind: keyof SnapTargets): SnapTargets => Object.fromEntries(SNAP_KINDS.map((k) => [k, k === kind])) as SnapTargets;

const close = (p: Vec2, q: Vec2, tol = 1e-9) => expect(Math.hypot(p[0] - q[0], p[1] - q[1])).toBeLessThan(tol);

describe("snap targets", () => {
  it("snaps to a corner", () => {
    const r = snap([0.05, -0.03], context());
    expect(r.kind).toBe("corner");
    expect(r.corner).toBe("A");
    close(r.point, [0, 0]);
  });

  it("snaps to a face midpoint", () => {
    const r = snap([2.04, 0.06], context());
    expect(r.kind).toBe("midpoint");
    close(r.point, [2, 0]);
  });

  it("snaps to the intersection of two face lines", () => {
    // N runs along y = 0; a face along x = 5 crosses its extension at (5, 0).
    const ctx = context({ faces: [...context().faces, { id: "E", a: [5, 0.5], b: [5, 2] }] });
    const r = snap([5.06, 0.05], ctx);
    expect(r.kind).toBe("intersection");
    expect(r.faces.sort()).toEqual(["E", "N"]);
    close(r.point, [5, 0]);
  });

  it("snaps to the perpendicular foot of the anchor on a face", () => {
    const r = snap([2.97, 0.08], context({ anchor: [3, 1.5] }));
    expect(r.kind).toBe("perpendicular");
    expect(r.faces).toEqual(["N"]);
    close(r.point, [3, 0]);
    expect(r.guides[0]).toEqual([[3, 1.5], [3, 0]]);
  });

  it("snaps onto a face and onto its extension", () => {
    const on = snap([1.3, 0.07], context());
    expect(on.kind).toBe("on_face");
    expect(on.faces).toEqual(["N"]);
    close(on.point, [1.3, 0]);
    const ext = snap([4.6, -0.05], context());
    expect(ext.kind).toBe("on_face");
    close(ext.point, [4.6, 0]);
    expect(ext.guides).toEqual([[[4, 0], [4.6, 0]]]);
    expect(snap([7, 0.05], context({ targets: only("on_face") })).kind).toBeNull();
  });

  it("snaps an edge to 0°, 90° and the angle parameters", () => {
    const anchor: Vec2 = [20, 20];
    const flat = snap([22, 20.06], context({ anchor }));
    expect(flat.kind).toBe("angle");
    expect(flat.angle?.deg).toBe(0);
    close(flat.point, [22, 20]);
    const up = snap([20.05, 17], context({ anchor }));
    expect(up.angle?.deg).toBe(90);
    close(up.point, [20, 17]);
    const slant: Vec2 = [20 + 2 * Math.cos(rad(ALPHA)), 20 + 2 * Math.sin(rad(ALPHA))];
    const r = snap([slant[0] + 0.03, slant[1] - 0.06], context({ anchor }));
    expect(r.kind).toBe("angle");
    expect(r.angle?.param).toBe("slant");
    const dir = (Math.atan2(r.point[1] - anchor[1], r.point[0] - anchor[0]) * 180) / Math.PI;
    expect(dir).toBeCloseTo(ALPHA, 9);
    const perp = snap([20 - 2 * Math.sin(rad(ALPHA)) + 0.05, 20 + 2 * Math.cos(rad(ALPHA))], context({ anchor }));
    expect(perp.angle?.param).toBe("slant+90");
  });

  it("lands an angle snap on a face it crosses", () => {
    const r = snap([1.5, 0.06], context({ anchor: [1.52, 2], targets: { ...only("angle"), on_face: false } }));
    expect(r.kind).toBe("angle");
    expect(r.angle?.deg).toBe(90);
    expect(r.faces).toEqual(["N"]);
    close(r.point, [1.52, 0]);
  });

  it("snaps to an occupancy-map segment", () => {
    const r = snap([10.08, 2], context());
    expect(r.kind).toBe("segment");
    close(r.point, [10, 2]);
  });

  it("snaps to the grid, plain or along a face", () => {
    const g = { origin: [0, 0] as Vec2, angleDeg: 0, step: 0.5, major: 1 };
    close(snap([12.26, 13.7], context({ grid: g })).point, [12.5, 13.5]);
    const faceGrid = { origin: [6, 0] as Vec2, angleDeg: ALPHA, step: 1, major: 5 };
    const r = snap([6 + 3 * Math.cos(rad(ALPHA)) + 0.2, 3 * Math.sin(rad(ALPHA)) + 0.3], context({ grid: faceGrid, targets: only("grid") }));
    close(r.point, [6 + 3 * Math.cos(rad(ALPHA)), 3 * Math.sin(rad(ALPHA))], 1e-9);
  });

  it("snaps nothing outside the radius, or with every target off", () => {
    expect(snap([2, 1.5], context({ targets: { ...ALL_TARGETS, grid: false } })).kind).toBeNull();
    const off = Object.fromEntries(SNAP_KINDS.map((k) => [k, false])) as SnapTargets;
    expect(snap([0.01, 0], context({ targets: off })).kind).toBeNull();
  });
});

describe("snap priority", () => {
  // At (0.04, 0.05) the cursor is within the radius of the corner, the W/N intersection, both
  // faces, the grid, and (with an anchor below) the 90° line.
  const p: Vec2 = [0.04, 0.05];
  const ctx = (targets: SnapTargets) => context({ targets, anchor: [0.03, 2], grid: { origin: [0, 0], angleDeg: 0, step: 0.25, major: 1 } });

  it("takes targets in the order corner, midpoint, intersection, perpendicular, face, angle, segment, grid", () => {
    expect(SNAP_KINDS).toEqual(["corner", "midpoint", "intersection", "perpendicular", "on_face", "angle", "segment", "grid"]);
    const targets = { ...ALL_TARGETS };
    const seen: (string | null)[] = [];
    for (const k of ["corner", "midpoint", "intersection", "perpendicular", "on_face", "angle", "segment"] as const) {
      seen.push(snap(p, ctx(targets)).kind);
      targets[k] = false;
    }
    seen.push(snap(p, ctx(targets)).kind);
    // No midpoint lies near p, so turning corners off falls through to the intersection.
    expect(seen).toEqual(["corner", "intersection", "intersection", "perpendicular", "on_face", "angle", "grid", "grid"]);
  });

  it("prefers a nearer midpoint to a farther corner only when corners are off", () => {
    const c = context({ corners: [{ id: "A", p: [2.08, 0] }] });
    expect(snap([2.01, 0.01], c).kind).toBe("corner");
    expect(snap([2.01, 0.01], { ...c, targets: { ...ALL_TARGETS, corner: false } }).kind).toBe("midpoint");
  });
});

describe("grid", () => {
  it("adapts its spacing to the zoom", () => {
    expect(gridStep(2000)).toEqual({ step: 0.01, major: 0.05 });
    expect(gridStep(200)).toEqual({ step: 0.1, major: 0.5 });
    expect(gridStep(40)).toEqual({ step: 0.5, major: 1 });
    expect(gridStep(15)).toEqual({ step: 1, major: 5 });
  });

  it("draws minor and major lines over the view", () => {
    const { minor, major } = gridLines({ origin: [0, 0], angleDeg: 0, step: 0.1, major: 0.5 }, [0, 0], [1, 1]);
    expect(major).toHaveLength(6);
    expect(minor).toHaveLength(16);
  });
});

describe.each(EXAMPLES)("auto-constrain on %s", (name) => {
  // An angle parameter at a direction no example holds, so every example draws the same room.
  const SLANT = 33;
  const base = example(name);
  const doc = setParameter(base, "slant", { unit: "deg", prior: SLANT, sigma: 0.5, source: Object.keys(base.sources)[0] });
  const angles = snapAngles(doc);
  const [x0, y0] = clearing(solved(base), 5);

  function draw(points: Vec2[], anchorSnap: boolean): { points: Vec2[]; snaps: (SnapResult | null)[] } {
    const snaps: (SnapResult | null)[] = [null];
    const out: Vec2[] = [points[0]];
    for (let i = 1; i < points.length; i++) {
      const r = snap(points[i], context({ faces: [], corners: [], segments: [], angles, anchor: out[i - 1], targets: anchorSnap ? { ...ALL_TARGETS } : only("grid") }));
      out.push(r.point);
      snaps.push(r.kind ? r : null);
    }
    return { points: out, snaps };
  }

  // A quadrilateral clear of the plan: a slanted edge, then 90°, then 0° back, closing on 90°.
  const a = rad(SLANT);
  const rough: Vec2[] = [
    [x0, y0],
    [x0 + 3 * Math.cos(a) + 0.02, y0 + 3 * Math.sin(a) - 0.04],
    [x0 + 3 * Math.cos(a) + 0.03, y0 + 2.5],
    [x0, y0 + 2.53],
  ];

  it("creates the constraints the snaps imply, and the room holds them when solved", () => {
    const { points, snaps } = draw(rough, true);
    const inferred = inferConstraints(points, snaps, angles);
    expect(inferred).toEqual([
      { kind: "angle", edge: 0, param: "slant" },
      { kind: "vertical", edge: 1 },
      { kind: "horizontal", edge: 2 },
      { kind: "vertical", edge: 3 },
    ]);
    const added = addRoom(doc, { points, inferred });
    const plan = solved(added.doc);
    const dir = (f: string) => direction(plan, added.doc, f);
    expect(dir(added.faces[0])).toBeCloseTo(plan.parameters.slant.value!, 4);
    expect([dir(added.faces[1]), dir(added.faces[2]), dir(added.faces[3])].map((d) => Math.round(d * 1e4) / 1e4)).toEqual([90, 0, 90]);
    expect(added.doc.constraints.filter((c) => c.source === "sketch")).toHaveLength(4);
  });

  it("creates none with snapping off, and a collinear edge from two points on one face", () => {
    const { points, snaps } = draw(rough, false);
    expect(inferConstraints(points, snaps, angles).filter((c) => c.kind !== "vertical")).toEqual([]);
    const onN = (p: Vec2): SnapResult => ({ point: p, kind: "on_face", faces: ["N"], guides: [] });
    const square: Vec2[] = [
      [1, 0],
      [3, 0],
      [3, -2],
      [1, -2],
    ];
    const inferred = inferConstraints(square, [onN(square[0]), onN(square[1]), null, null], []);
    expect(inferred).toEqual([{ kind: "collinear", edge: 0, face: "N" }]);
  });
});
