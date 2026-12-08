// Runs on a copy of every example home. Each test reads walls, rooms and readings from the
// document, so none depends on one home.

import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { Measurements, Vec2 } from "@floorplan/editor";
import { EXAMPLES, SHOWCASE, anyImage, measurementsOf, portOf, schemaErrors, shots, solveHome } from "./homes.js";
import { clickPlan, corners, doc, floorOf, nodes, open, report, saved, screen, underlaysDrawn } from "./page.js";

const dist = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** The file on disk matches the schema and solves. */
async function savedAndValid(page: Page, name: string): Promise<Measurements> {
  await saved(page);
  const file = measurementsOf(name);
  expect(schemaErrors(file)).toEqual([]);
  expect(() => solveHome(name)).not.toThrow();
  return file;
}

/** The longest real wall that borders a room, as solved. */
async function longestRoomWall(page: Page): Promise<{ id: string; a: Vec2; b: Vec2 }> {
  const d = (await doc(page))!;
  const n = await nodes(page);
  const f = floorOf(d);
  const bordered = new Set(Object.values(f.rooms).flatMap((r) => r.nodes.map((x, i) => [x, r.nodes[(i + 1) % r.nodes.length]].sort().join())));
  const walls = Object.entries(f.walls)
    .filter(([, w]) => w.kind !== "virtual" && bordered.has([...w.nodes].sort().join()))
    .map(([id, w]) => ({ id, a: n[w.nodes[0]], b: n[w.nodes[1]] }));
  return walls.sort((x, y) => dist(y.a, y.b) - dist(x.a, x.b))[0];
}

for (const name of EXAMPLES) {
  test.describe(name, () => {
    test.describe.configure({ mode: "serial" });
    const port = portOf(name);

    if (name === SHOWCASE)
      test("screenshots from a clean load", async ({ page }) => {
        await open(page, port);
        await underlaysDrawn(page);
        await page.screenshot({ path: join(shots, "editor-1440x900.png") });
        await page.setViewportSize({ width: 390, height: 844 });
        await open(page, port);
        await underlaysDrawn(page);
        await page.screenshot({ path: join(shots, "editor-390x844.png") });
      });

    test("splits a wall by ending a new one on it", async ({ page }) => {
      await open(page, port);
      const before = (await doc(page))!;
      const wall = await longestRoomWall(page);
      const m: Vec2 = [(wall.a[0] + wall.b[0]) / 2, (wall.a[1] + wall.b[1]) / 2];
      const u = [(wall.b[0] - wall.a[0]) / dist(wall.a, wall.b), (wall.b[1] - wall.a[1]) / dist(wall.a, wall.b)];
      const box = (await page.locator("svg.canvas").boundingBox())!;
      const sides: Vec2[] = [1, -1].map((k) => [m[0] - u[1] * 0.6 * k, m[1] + u[0] * 0.6 * k]);
      const onCanvas = async (p: Vec2) => {
        const [x, y] = await screen(page, p);
        return x > box.x + 40 && x < box.x + box.width - 40 && y > box.y + 40 && y < box.y + box.height - 40;
      };
      const start = (await onCanvas(sides[0])) ? sides[0] : sides[1];
      await page.locator("[data-tool=wall]").click();
      await clickPlan(page, start, ["Alt"]);
      await clickPlan(page, m);
      await expect.poll(async () => Object.keys(floorOf((await doc(page))!).walls).length).toBe(Object.keys(floorOf(before).walls).length + 2);
      const after = (await doc(page))!;
      const f = floorOf(after);
      const half = Object.keys(f.walls).find((w) => !floorOf(before).walls[w] && f.walls[w].nodes.some((x) => f.walls[wall.id].nodes.includes(x)) && f.walls[w].thickness === f.walls[wall.id].thickness);
      expect(half).toBeDefined();
      const collinear = after.constraints!.find((c) => c.kind === "collinear" && c.walls.includes(wall.id) && c.walls.includes(half!));
      expect(collinear && after.sources[collinear.source].kind).toBe("sketch");
      await savedAndValid(page, name);
    });

    test("adds an image source, scales it from two points and traces a segment", async ({ page }) => {
      await open(page, port);
      const before = (await doc(page))!;
      await page.locator("[data-tab=images]").click();
      await page.locator("[name=image-file]").setInputFiles(anyImage());
      await expect.poll(async () => Object.keys((await doc(page))!.sources).length).toBe(Object.keys(before.sources).length + 1);
      const id = Object.keys((await doc(page))!.sources).find((s) => !before.sources[s])!;
      const added = (await doc(page))!.sources[id];
      expect(added.image).toMatch(/^references\//);
      const k = (await page.evaluate(() => (document.querySelector("floorplan-editor") as unknown as { view: { k: number } }).view.k)) as number;

      const canvas = (await page.locator("svg.canvas").boundingBox())!;
      await page.mouse.click(canvas.x + 300, canvas.y + 300);
      await page.mouse.click(canvas.x + 500, canvas.y + 300);
      await page.locator("[name=scale-distance]").fill("250");
      await page.locator("[name=scale-distance]").press("Enter");
      await expect.poll(async () => (await doc(page))!.sources[id].transform!.scale).not.toBe(added.transform!.scale);
      const scaled = (await doc(page))!.sources[id].transform!.scale;
      expect(scaled).toBeCloseTo((2.5 * added.transform!.scale * k) / 200, 4);

      const c = await corners(page);
      const d = (await doc(page))!;
      const room = Object.keys(floorOf(d).rooms)[0];
      const ring = floorOf(d).rooms[room].nodes;
      const sides = ring.map((n, i) => [c[`${room}@${n}`], c[`${room}@${ring[(i + 1) % ring.length]}`]] as [Vec2, Vec2]);
      const [p, q] = sides.sort((x, y) => dist(y[0], y[1]) - dist(x[0], x[1]))[0];
      const centre = ring.map((n) => c[`${room}@${n}`]).reduce((s, x) => [s[0] + x[0] / ring.length, s[1] + x[1] / ring.length], [0, 0]);
      const along = (t: number): Vec2 => {
        const x: Vec2 = [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
        const toward = dist(centre, x);
        return [x[0] + ((centre[0] - x[0]) / toward) * (5 / k), x[1] + ((centre[1] - x[1]) / toward) * (5 / k)];
      };
      await page.locator("[data-tab=edit]").click();
      await page.locator("[data-tool=select]").click();
      await clickPlan(page, along(0.2));
      await expect(page.locator("text=Face of")).toBeVisible();
      await page.locator("[data-tab=images]").click();
      await page.locator(`[data-image=${id}] [data-image-tool=segment]`).click();
      await clickPlan(page, along(0.25));
      await clickPlan(page, along(0.75));
      await expect.poll(async () => (await doc(page))!.sources[id].segments?.length ?? 0).toBe(1);
      expect((await doc(page))!.sources[id].segments![0].face.room).toBe(room);
      await savedAndValid(page, name);
    });

    test("takes the next reading on a phone", async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await open(page, port);
      const r = await report(page);
      if (!r.readings.length) {
        await expect(page.locator("text=The survey is complete.")).toBeVisible();
        return;
      }
      const before = JSON.stringify(await doc(page));
      await page.locator("[data-reading]").first().click();
      const sheet = page.locator(".sheet");
      await expect(sheet).toBeVisible();
      const now = Number(((await sheet.locator(".muted").first().textContent()) ?? "").match(/now ([-\d.]+)/)![1]);
      await sheet.locator("input[name=reading]").fill(String(now));
      await sheet.locator("[data-enter]").click();
      await expect.poll(async () => JSON.stringify(await doc(page))).not.toBe(before);
      await expect(page.locator(".sheet")).toHaveCount(0);
      await savedAndValid(page, name);
    });
  });
}
