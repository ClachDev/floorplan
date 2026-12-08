import { describe, expect, it } from "vitest";
import * as cmd from "../src/commands.js";
import { ALL_TARGETS, SNAP_KINDS, inferFromSnap, snap, snapAngles, type SnapContext, type SnapTargets } from "../src/snap.js";
import type { Vec2 } from "../src/types.js";
import { EXAMPLES, example } from "./fixture.js";

/** Two walls meeting at a corner: (0,0)-(4,0) and (4,0)-(4,3); a free node at (0,3). */
function ctx(over: Partial<SnapContext> = {}): SnapContext {
  return {
    nodes: [
      { id: "a", p: [0, 0] },
      { id: "b", p: [4, 0] },
      { id: "c", p: [4, 3] },
      { id: "d", p: [0, 3] },
    ],
    walls: [
      { id: "w1", a: [0, 0], b: [4, 0], nodes: ["a", "b"] },
      { id: "w2", a: [4, 0], b: [4, 3], nodes: ["b", "c"] },
    ],
    angles: snapAngles(null),
    segments: [],
    grid: { origin: [0, 0], angleDeg: 0, step: 0.5, major: 2 },
    anchor: null,
    radius: 0.2,
    targets: { ...ALL_TARGETS },
    ...over,
  };
}

const only = (...kinds: (keyof SnapTargets)[]): SnapTargets => Object.fromEntries(SNAP_KINDS.map((k) => [k, kinds.includes(k)])) as SnapTargets;

describe("snap priority", () => {
  it("follows node, midpoint, intersection, perpendicular, on wall, angle, segment, grid", () => {
    expect(SNAP_KINDS).toEqual(["node", "midpoint", "intersection", "perpendicular", "on_wall", "angle", "segment", "grid"]);
  });

  it("takes a node over the wall it ends", () => {
    expect(snap([3.9, 0.05], ctx())).toMatchObject({ kind: "node", node: "b", point: [4, 0] });
  });

  it("takes a midpoint over the wall line it lies on", () => {
    expect(snap([2.1, 0.05], ctx())).toMatchObject({ kind: "midpoint", walls: ["w1"], point: [2, 0] });
  });

  it("takes a wall line over the grid", () => {
    const hit = snap([1.3, 0.05], ctx());
    expect(hit.kind).toBe("on_wall");
    expect(hit.point[1]).toBeCloseTo(0);
    expect(hit.point[0]).toBeCloseTo(1.3);
  });

  it("takes the perpendicular foot from the anchor over a plain wall point", () => {
    const hit = snap([3.95, 2.25], ctx({ anchor: [1, 2.2] }));
    expect(hit.kind).toBe("perpendicular");
    expect(hit.point[0]).toBeCloseTo(4);
    expect(hit.point[1]).toBeCloseTo(2.2);
  });

  it("takes an angle from the anchor over the grid, and the grid when nothing else is near", () => {
    const angled = snap([1.27, 2.08], ctx({ anchor: [0, 2], targets: only("angle", "grid") }));
    expect(angled.kind).toBe("angle");
    expect(angled.point[1]).toBeCloseTo(2);
    expect(snap([1.27, 2.3], ctx({ targets: only("grid") }))).toMatchObject({ kind: "grid", point: [1.5, 2.5] });
  });

  it("skips targets that are switched off", () => {
    expect(snap([3.9, 0.05], ctx({ targets: { ...ALL_TARGETS, node: false } })).kind).toBe("on_wall");
    expect(snap([10, 10], ctx({ targets: only() })).kind).toBeNull();
  });
});

describe("constraints a snap implies", () => {
  const home = cmd.newHome();
  const walls: Record<string, [string, string]> = {};

  it("level angle snaps give horizontal or vertical", () => {
    const from = { at: [0, 2] as Vec2 };
    const h = snap([1.27, 2.08], ctx({ anchor: from.at, targets: only("angle") }));
    expect(inferFromSnap(home, 0, from, h, walls)).toEqual([{ edge: 0, kind: "horizontal" }]);
    const v = snap([0.08, 3.5], ctx({ anchor: from.at, targets: only("angle") }));
    expect(inferFromSnap(home, 0, from, v, walls)).toEqual([{ edge: 0, kind: "vertical" }]);
  });

  it("a grid or intersection snap gives none: the format has no point-on-line constraint", () => {
    const from = { at: [0.3, 0.3] as Vec2 };
    const g = snap([1.27, 2.3], ctx({ targets: only("grid") }));
    expect(inferFromSnap(home, 0, from, g, walls)).toEqual([]);
  });
});

describe.each(EXAMPLES)("angle snaps on %s", (name) => {
  it("offer each degree parameter and its square", () => {
    const doc = example(name);
    const deg = Object.entries(doc.parameters ?? {}).filter(([, p]) => p.unit === "deg");
    const angles = snapAngles(doc);
    expect(angles.filter((a) => a.parameter)).toHaveLength(2 * deg.filter(([, p]) => (p.value ?? p.initial) !== undefined).length);
  });
});
