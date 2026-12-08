// A new home from a blank directory: draw a rectangle, name the room, take a dimension, place a
// door, and save a file that matches the schema and solves.

import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { BLANK_PORT, measurementsOf, schemaErrors, shots, solveHome } from "./homes.js";
import { clickPlan, corners, doc, floorOf, nodes, open, report, saved } from "./page.js";

test("draws a home from blank, names a room, adds a dimension and a door, and saves", async ({ page }) => {
  await open(page, BLANK_PORT, true);
  await page.screenshot({ path: join(shots, "new-home-1440x900.png") });

  const canvas = (await page.locator("svg.canvas").boundingBox())!;
  await page.locator("[data-tool=rect]").click();
  await page.mouse.click(canvas.x + 420, canvas.y + 220);
  await page.mouse.click(canvas.x + 720, canvas.y + 460);
  await expect.poll(async () => Object.keys(floorOf((await doc(page))!).walls).length).toBe(4);
  const created = (await doc(page))!;
  expect(floorOf(created).nodes[created.origin].at).toEqual([0, 0]);

  await page.locator("[data-tool=select]").click();
  await expect.poll(async () => (await report(page))?.unnamed_loops.length).toBe(1);
  await page.mouse.click(canvas.x + 570, canvas.y + 340);
  await page.locator("[name=room-name]").fill("Front room");
  await page.locator("[data-name-room-submit]").click();
  await expect.poll(async () => Object.keys(floorOf((await doc(page))!).rooms)).toEqual(["front_room"]);

  const c = await corners(page);
  const keys = Object.keys(c).filter((k) => k.startsWith("front_room@"));
  await clickPlan(page, c[keys[0]]);
  await clickPlan(page, c[keys[1]]);
  await page.locator("[name=corner-distance]").fill("405");
  await page.locator("[data-submit=corner-distance]").click();
  await expect.poll(async () => Object.keys((await doc(page))!.dimensions ?? {}).length).toBe(1);

  const d = (await doc(page))!;
  const n = await nodes(page);
  const [wall, w] = Object.entries(floorOf(d).walls)[0];
  await page.locator("[data-tool=door]").click();
  const [a, b] = [n[w.nodes[0]], n[w.nodes[1]]];
  await clickPlan(page, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
  await expect.poll(async () => Object.values(floorOf((await doc(page))!).openings ?? {}).map((o) => [o.kind, o.wall])).toEqual([["door", wall]]);
  const door = Object.values(floorOf((await doc(page))!).openings!)[0];
  expect(door).toMatchObject({ leaves: 1, motion: "hinged", into: "front_room" });

  await saved(page);
  const file = measurementsOf("blank");
  expect(schemaErrors(file)).toEqual([]);
  expect(Object.keys(floorOf(file).rooms)).toEqual(["front_room"]);
  expect(Object.values(file.dimensions)).toHaveLength(1);
  expect(file.sources[Object.values(file.dimensions as Record<string, { source: string }>)[0].source].kind).toBe("tape");
  expect(() => solveHome("blank")).not.toThrow();
});
