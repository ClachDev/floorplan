import { describe, expect, it } from "vitest";
import { addReference } from "../src/commands.js";
import { applyMatrix, mapMatrix } from "../src/view.js";
import type { Measurements, Vec2 } from "../src/types.js";
import { EXAMPLES, example, occupancyMap, similarity, solved, walledFaces } from "./fixture.js";

/** Two scans of the same home, each placed on the plan by a different similarity. */
const SCANS = [
  { id: "scan_a", phi: 12, scale: 1.02, t: [-3, 4] as Vec2 },
  { id: "scan_b", phi: -95, scale: 0.97, t: [8, -2] as Vec2 },
];

const dist = (p: Vec2, q: Vec2) => Math.hypot(p[0] - q[0], p[1] - q[1]);

describe.each(EXAMPLES)("two occupancy maps on %s", (name) => {
  const base = example(name);
  const before = solved(base);
  const walled = walledFaces(base, before);
  // Each scan sees a different half of the walls, so neither transform can stand in for the other.
  const seen = [walled.filter((_, i) => i % 2 === 0), walled.filter((_, i) => i % 2 === 1)];
  let doc: Measurements = base;
  SCANS.forEach((s, i) => (doc = addReference(doc, s.id, occupancyMap(base, before, seen[i], s.phi, s.scale, s.t))));
  const plan = solved(doc);

  it("fits one transform per map", () => {
    for (const s of SCANS) {
      const m = plan.maps[s.id];
      expect(m.phi_deg).toBeCloseTo(s.phi, 1);
      expect(m.scale).toBeCloseTo(s.scale, 2);
      expect(dist(m.t, s.t)).toBeLessThan(0.02);
    }
    expect(mapMatrix(plan, "no_such_map")).toBeNull();
  });

  it("places each map's segments on its own faces, and not through the other map's transform", () => {
    for (const [i, s] of SCANS.entries()) {
      const own = mapMatrix(plan, s.id)!;
      const other = mapMatrix(plan, SCANS[1 - i].id)!;
      const truth = similarity(s.phi, s.scale, s.t);
      const ref = doc.references[s.id];
      const segs = ref.kind === "occupancy_map" ? ref.segments : [];
      expect(segs.length).toBe(seen[i].length);
      for (const seg of segs) {
        for (const p of [seg.a, seg.b]) {
          expect(dist(applyMatrix(own, p), truth.toPlan(p))).toBeLessThan(0.03);
          expect(dist(applyMatrix(other, p), truth.toPlan(p))).toBeGreaterThan(0.5);
        }
      }
    }
  });
});
