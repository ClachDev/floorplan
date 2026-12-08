import { describe, expect, it } from "vitest";
import { buildScene, cornerKey, pixelToPlan, planToPixel, scaledFromTwoPoints } from "../src/view.js";
import { dist } from "../src/geom.js";
import type { Transform, Vec2 } from "../src/types.js";
import { EXAMPLES, checked, example, solved } from "./fixture.js";

describe("pixel transform", () => {
  it("maps [column, row from top] by offset + scale·R(rotation)·(column, −row)", () => {
    const t: Transform = { rotation_deg: 0, scale: 0.01, offset: [1, 2] };
    expect(pixelToPlan(t, [100, 0])).toEqual([2, 2]);
    expect(pixelToPlan(t, [0, 100])).toEqual([1, 1]);
    const r: Transform = { rotation_deg: 90, scale: 0.01, offset: [1, 2] };
    const p = pixelToPlan(r, [100, 0]);
    expect(p[0]).toBeCloseTo(1);
    expect(p[1]).toBeCloseTo(3);
    const q = pixelToPlan(r, [0, 100]);
    expect(q[0]).toBeCloseTo(2);
    expect(q[1]).toBeCloseTo(2);
  });

  it("inverts", () => {
    const t: Transform = { rotation_deg: 17.5, scale: 0.023, offset: [-3.2, 4.1] };
    for (const px of [[0, 0], [640, 480], [12.5, -7]] as Vec2[]) {
      const back = planToPixel(t, pixelToPlan(t, px));
      expect(back[0]).toBeCloseTo(px[0], 9);
      expect(back[1]).toBeCloseTo(px[1], 9);
    }
  });

  it("scales from two points, keeping the first where it was", () => {
    const t: Transform = { rotation_deg: 30, scale: 0.02, offset: [1, 1] };
    const [a, b]: Vec2[] = [[100, 200], [400, 600]];
    const s = scaledFromTwoPoints(t, a, b, 3.5);
    expect(dist(pixelToPlan(s, a), pixelToPlan(s, b))).toBeCloseTo(3.5, 9);
    expect(pixelToPlan(s, a)[0]).toBeCloseTo(pixelToPlan(t, a)[0], 9);
    expect(pixelToPlan(s, a)[1]).toBeCloseTo(pixelToPlan(t, a)[1], 9);
    expect(s.rotation_deg).toBe(30);
  });
});

describe.each(EXAMPLES)("scene of %s", (name) => {
  const doc = example(name);
  const plan = solved(doc);
  const scene = buildScene(doc, plan, checked(doc));

  it("puts each room corner at the plan's solved inner corner", () => {
    for (const [id, r] of Object.entries(plan.floors[Object.keys(plan.floors)[0]].rooms))
      r.nodes.forEach((node, k) => {
        const c = scene.corners.find((x) => cornerKey(x) === cornerKey({ room: id, node }));
        expect(c?.p).toEqual(r.inner[k]);
      });
  });

  it("draws taped dimensions between their corners and leaves no room folded", () => {
    expect(scene.dimensions).toHaveLength(Object.keys(doc.dimensions ?? {}).length);
    expect(scene.rooms.filter((r) => r.folded)).toEqual([]);
  });

  it("maps each image pick near the node it names, by the solved transform", () => {
    for (const [id, s] of Object.entries(doc.sources)) {
      const t = plan.sources?.[id]?.transform;
      if (!t || !s.picks) continue;
      for (const p of s.picks) {
        if ("room" in p.at) continue;
        const node = scene.nodes[p.at.node];
        expect(dist(pixelToPlan(t, p.px), node)).toBeLessThan(5 * (s.sigma ?? 0.1));
      }
    }
  });
});
