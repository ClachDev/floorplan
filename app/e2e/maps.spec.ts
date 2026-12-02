// Runs against `vite` serving a copy of an example survey with no occupancy maps (see
// playwright.config.ts). The test adds two maps, each seeing the walls through a different
// similarity, and checks that the editor draws each one through its own fitted transform.

import { expect, test, type Page } from "@playwright/test";
import type { FloorplanEditor, Measurements, OccupancyMap, PlanJson, Vec2 } from "@floorplan/editor";
import { PORTS } from "../playwright.config.js";

test.use({ baseURL: `http://localhost:${PORTS.maps}` });

const SCANS = [
  { id: "scan_a", phi: 12, scale: 1.02, t: [-3, 4] as Vec2 },
  { id: "scan_b", phi: -95, scale: 0.97, t: [8, -2] as Vec2 },
];

const rad = (d: number) => (d * Math.PI) / 180;

/** plan = scale R(phi) map + t, and its inverse. */
function similarity(phi: number, scale: number, t: Vec2) {
  const [c, s] = [Math.cos(rad(phi)), Math.sin(rad(phi))];
  return {
    toPlan: (p: Vec2): Vec2 => [scale * (c * p[0] - s * p[1]) + t[0], scale * (s * p[0] + c * p[1]) + t[1]],
    toMap: (p: Vec2): Vec2 => {
      const [x, y] = [(p[0] - t[0]) / scale, (p[1] - t[1]) / scale];
      return [c * x + s * y, -s * x + c * y];
    },
  };
}

async function open(page: Page): Promise<void> {
  await page.goto("/");
  await page.waitForFunction(() => {
    const el = document.querySelector("floorplan-editor") as FloorplanEditor | null;
    return !!el?.plan && !!el?.report;
  });
}

const read = (page: Page) =>
  page.evaluate(() => {
    const el = document.querySelector("floorplan-editor") as FloorplanEditor;
    return { doc: el.measurements as Measurements, corners: el.corners, plan: el.plan as PlanJson, view: el.view };
  });

/** The six numbers of an SVG `matrix(...)` transform. */
const matrixOf = (transform: string): number[] => transform.match(/matrix\(([^)]*)\)/)![1].trim().split(/[\s,]+/).map(Number);

test("each occupancy map is drawn through its own fitted transform", async ({ page, request }) => {
  await open(page);
  const { doc, corners } = await read(page);
  expect(Object.values(doc.references).some((r) => r.kind === "occupancy_map")).toBe(false);

  // Each scan sees alternate pairs of walls: neither sees all the walls, and each sees walls in both
  // directions, which a segment needs to fix the translation along it.
  const walled = Object.keys(doc.faces).filter((f) => doc.faces[f].thickness && doc.rooms[doc.faces[f].room].kind === "indoor");
  const lerp = (a: Vec2, b: Vec2, k: number): Vec2 => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
  const maps: Record<string, OccupancyMap> = {};
  SCANS.forEach((s, i) => {
    const T = similarity(s.phi, s.scale, s.t);
    maps[s.id] = {
      kind: "occupancy_map",
      image: "map.png",
      resolution: 0.05,
      sigma: 0.02,
      initial: { rotation_deg: s.phi, scale: s.scale, origin_at: T.toMap([0, 0]) },
      segments: walled
        .filter((_, j) => Math.floor(j / 2) % 2 === i)
        .map((face) => {
          const [a, b] = [corners[doc.faces[face].from], corners[doc.faces[face].to]];
          return { face, a: T.toMap(lerp(a, b, 0.1)), b: T.toMap(lerp(a, b, 0.9)) };
        }),
    };
  });

  const current = await request.get("/api/measurements");
  const put = await request.put("/api/measurements", {
    data: JSON.stringify({ ...doc, references: { ...doc.references, ...maps } }, null, 2),
    headers: { "If-Match": current.headers().etag, "Content-Type": "application/json" },
  });
  expect(put.status()).toBe(200);

  await open(page);
  const { plan, view } = await read(page);
  for (const s of SCANS) {
    const fitted = plan.solve.references[s.id];
    expect(fitted.phi_deg).toBeCloseTo(s.phi, 1);
    expect(fitted.scale).toBeCloseTo(s.scale, 2);
    expect(Math.hypot(fitted.t[0] - s.t[0], fitted.t[1] - s.t[1])).toBeLessThan(0.02);

    // The underlay image sits at view · own transform.
    const [c, n] = [Math.cos(rad(fitted.phi_deg)) * fitted.scale, Math.sin(rad(fitted.phi_deg)) * fitted.scale];
    const expected = [view.k * c, view.k * n, -view.k * n, view.k * c, view.k * fitted.t[0] + view.tx, view.k * fitted.t[1] + view.ty];
    const image = page.locator(`floorplan-editor g[data-underlay=${s.id}] image`);
    await expect(image).toHaveCount(1);
    const drawn = matrixOf((await image.getAttribute("transform"))!);
    drawn.forEach((v, i) => expect(v).toBeCloseTo(expected[i], 3));

    // Each segment lands on the plan where the scan saw it.
    const truth = similarity(s.phi, s.scale, s.t);
    const lines = page.locator(`floorplan-editor g[data-underlay=${s.id}] line`);
    await expect(lines).toHaveCount(maps[s.id].segments.length);
    for (const [i, seg] of maps[s.id].segments.entries()) {
      const line = lines.nth(i);
      const at = await Promise.all(["x1", "y1", "x2", "y2"].map(async (k) => Number(await line.getAttribute(k))));
      const ends = [truth.toPlan(seg.a), truth.toPlan(seg.b)].map((p) => [p[0] * view.k + view.tx, p[1] * view.k + view.ty]);
      expect(Math.hypot(at[0] - ends[0][0], at[1] - ends[0][1])).toBeLessThan(0.05 * view.k);
      expect(Math.hypot(at[2] - ends[1][0], at[3] - ends[1][1])).toBeLessThan(0.05 * view.k);
    }
  }
  const [a, b] = SCANS.map((s) => page.locator(`floorplan-editor g[data-underlay=${s.id}] image`).getAttribute("transform"));
  expect(await a).not.toBe(await b);
});
