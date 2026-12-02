// Runs against `vite` serving a copy of the example survey with open readings (see
// playwright.config.ts). Every corner, face and parameter comes from the document. The tests run in
// order: later ones read what earlier ones saved.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import type { CheckReport, FloorplanEditor, Measurements, PlanImage, PlanJson, Vec2 } from "@floorplan/editor";

const repo = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const root = process.env.FLOORPLAN_E2E_ROOT!;
const measurementsPath = join(root, "survey", "measurements.json");
const shots = join(repo, "docs", "screenshots");

test.describe.configure({ mode: "serial" });

async function open(page: Page): Promise<void> {
  await page.goto("/");
  await page.waitForFunction(() => {
    const el = document.querySelector("floorplan-editor") as FloorplanEditor | null;
    return !!el?.plan && !!el?.report;
  });
}

const state = <T>(page: Page, fn: (el: FloorplanEditor) => T) =>
  page.evaluate((src) => {
    const el = document.querySelector("floorplan-editor") as FloorplanEditor;
    return new Function("el", `return (${src})(el)`)(el);
  }, fn.toString()) as Promise<T>;

const plan = (page: Page) => state(page, (el) => el.plan as PlanJson);
const corners = (page: Page) => state(page, (el) => el.corners as Record<string, Vec2>);
const doc = (page: Page) => state(page, (el) => el.measurements as Measurements);
const report = (page: Page) => state(page, (el) => el.report as CheckReport);

/** Page coordinates of a plan point. */
async function screen(page: Page, p: Vec2): Promise<Vec2> {
  return page.evaluate((p) => {
    const el = document.querySelector("floorplan-editor") as FloorplanEditor;
    const r = el.shadowRoot!.querySelector("svg.canvas")!.getBoundingClientRect();
    const v = el.view;
    return [r.left + p[0] * v.k + v.tx, r.top + p[1] * v.k + v.ty] as Vec2;
  }, p);
}

async function clickAt(page: Page, p: Vec2): Promise<void> {
  const [x, y] = await screen(page, p);
  await page.mouse.click(x, y);
}

async function drag(page: Page, from: Vec2, dx: number, dy: number, during?: () => Promise<void>): Promise<void> {
  const [x, y] = await screen(page, from);
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(x + (dx * i) / 8, y + (dy * i) / 8);
  await page.waitForTimeout(100);
  if (during) await during();
  await page.mouse.up();
}

const button = (page: Page, name: string) => page.locator("floorplan-editor").getByRole("button", { name, exact: true });
const toggle = async (page: Page, name: string, on: boolean) => {
  const b = button(page, name);
  if ((await b.getAttribute("class"))?.includes("on") !== on) await b.click();
};

async function saved(page: Page): Promise<void> {
  await expect(page.locator("#save")).toHaveText("saved");
}

/** A clear patch of floor to the right of the plan, after zooming out. */
async function clearing(page: Page): Promise<Vec2> {
  const c = await corners(page);
  const xs = Object.values(c).map((v) => v[0]);
  const ys = Object.values(c).map((v) => v[1]);
  const [cx, cy] = await screen(page, [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2]);
  await page.mouse.move(cx, cy);
  await page.mouse.wheel(0, 300);
  await page.waitForTimeout(100);
  return [Math.max(...xs) + 1, Math.min(...ys) + 0.5];
}

let origin: Vec2;

test("a free corner stays where it is dropped", async ({ page }) => {
  await open(page);
  origin = await clearing(page);
  await toggle(page, "No snap", true);
  await toggle(page, "Auto-constrain", false);
  await button(page, "Room").click();
  for (const [dx, dy] of [
    [0, 0],
    [1.5, 0],
    [1.5, 1.2],
    [0, 1.2],
  ])
    await clickAt(page, [origin[0] + dx, origin[1] + dy]);
  await page.keyboard.press("Enter");
  await expect.poll(async () => Object.keys((await doc(page)).rooms)).toContain("r1");
  const room = (await doc(page)).rooms.r1;
  expect((await doc(page)).constraints.filter((c) => c.source === "sketch")).toHaveLength(0);

  const corner = room.corners[1];
  const before = (await corners(page))[corner];
  const k = (await state(page, (el) => el.view)).k;
  await drag(page, before, 60, 40);
  const dropped: Vec2 = [before[0] + 60 / k, before[1] + 40 / k];
  await expect.poll(async () => (await doc(page)).sketch[corner][0]).toBeCloseTo(dropped[0], 3);
  const after = (await corners(page))[corner];
  expect(Math.hypot(after[0] - dropped[0], after[1] - dropped[1])).toBeLessThan(0.01);
  await saved(page);
});

test("a taped corner springs back when dropped", async ({ page }) => {
  await open(page);
  await toggle(page, "No snap", true);
  // A corner of a taped face, away from the floor's origin, which the solve holds regardless.
  const d = await doc(page);
  const origins = new Set(Object.values(d.floors).map((f) => f.origin.corner));
  const taped = d.dimensions.flatMap((x) => (x.kind === "length" ? [d.faces[x.face].from, d.faces[x.face].to] : []));
  const corner = taped.find((c) => !origins.has(c))!;
  const sketched = d.sketch[corner][0];
  const before = (await corners(page))[corner];
  await drag(page, before, 50, 35, async () => {
    // While held, the pin pulls the corner to the cursor.
    const held = (await corners(page))[corner];
    expect(Math.hypot(held[0] - before[0], held[1] - before[1])).toBeGreaterThan(0.3);
  });
  await expect.poll(async () => (await doc(page)).sketch[corner][0]).not.toBeCloseTo(sketched, 2);
  const after = (await corners(page))[corner];
  expect(Math.hypot(after[0] - before[0], after[1] - before[1])).toBeLessThan(0.01);
  await saved(page);
});

test("a room drawn with angle snap holds its angles and shows the inferred constraints", async ({ page }) => {
  await open(page);
  await clearing(page);
  await toggle(page, "No snap", false);
  await toggle(page, "Auto-constrain", true);
  // The survey's first angle parameter, as solved.
  const [, angle] = Object.entries((await plan(page))!.solve.parameters).find(([, v]) => v.unit === "deg")!;
  const slant = angle.value!;
  const theta = (slant * Math.PI) / 180;
  const o: Vec2 = [origin[0] + 2, origin[1] + 3.5];
  const pts: Vec2[] = [
    o,
    [o[0] + 2 * Math.cos(theta) + 0.02, o[1] + 2 * Math.sin(theta) - 0.03],
    [o[0] + 2 * Math.cos(theta) + 0.03, o[1] + 2],
    [o[0], o[1] + 2.02],
    o,
  ];
  const before = (await doc(page)).constraints.length;
  await button(page, "Room").click();
  for (const p of pts) await clickAt(page, p);
  await expect.poll(async () => Object.keys((await doc(page)).rooms)).toContain("r2");
  const d = await doc(page);
  const added = d.constraints.slice(before);
  expect(added.map((c) => [c.kind, c.source])).toEqual([
    ["angle", "sketch"],
    ["vertical", "sketch"],
    ["horizontal", "sketch"],
    ["vertical", "sketch"],
  ]);
  const p = await corners(page);
  const dir = (f: string) => {
    const [a, b] = [p[d.faces[f].from], p[d.faces[f].to]];
    return ((((Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI) % 180) + 180) % 180;
  };
  const faces = Object.keys(d.faces).filter((f) => d.faces[f].room === "r2");
  const dirs = faces.map(dir);
  expect(dirs.some((x) => Math.abs(x - slant) < 0.01)).toBe(true);
  expect(dirs.filter((x) => Math.abs(x - 90) < 0.01)).toHaveLength(2);
  expect(dirs.filter((x) => Math.min(x, 180 - x) < 0.01)).toHaveLength(1);
  await expect(page.locator('floorplan-editor g.glyph.sketch')).toHaveCount(4);
  await saved(page);
  await page.screenshot({ path: join(shots, "editor-1440x900.png") });
});

let entered = "";
let enteredFace = "";

test("a reading entered from the next-reading list drops out of it", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  const first = page.locator("floorplan-editor button.reading").first();
  entered = (await first.getAttribute("data-reading"))!;
  expect(entered).toMatch(/^face_length:/);
  enteredFace = entered.slice("face_length:".length);
  const box = await first.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  await first.click();
  const sheet = page.locator(`floorplan-editor [data-sheet="${entered}"]`);
  await expect(sheet).toBeVisible();
  await expect(sheet.locator("input")).toHaveAttribute("inputmode", "decimal");
  const item = (await report(page)).items.find((i) => i.id === `face:${enteredFace}`)!;
  await page.screenshot({ path: join(shots, "editor-390x844.png") });
  await sheet.locator("input").fill((item.value! * 100).toFixed(1));
  await sheet.locator("input").press("Enter");
  await expect(page.locator(`floorplan-editor [data-reading="${entered}"]`)).toHaveCount(0);
  await expect.poll(async () => (await report(page)).items.find((i) => i.id === `face:${enteredFace}`)?.passing).toBe(true);
  await saved(page);
});

test("the reading persists across a reload", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  const dims = (await doc(page)).dimensions.filter((d) => d.kind === "length" && d.face === enteredFace);
  expect(dims).toHaveLength(1);
  expect(dims[0]).toMatchObject({ source: "tape", sigma: 0.01 });
  expect(Date.now() - Date.parse(dims[0].date!)).toBeLessThan(10 * 60_000);
  await expect(page.locator("floorplan-editor button.reading").first()).toBeVisible();
  await expect(page.locator(`floorplan-editor [data-reading="${entered}"]`)).toHaveCount(0);
});

test("a plan image is added, scaled from two points and a corner picked on it", async ({ page }) => {
  await open(page);
  await page.locator("floorplan-editor [data-tab=references]").click();
  await page.locator('floorplan-editor input[name="plan-image"]').setInputFiles(join(repo, "examples", "tenement-flat", "lidar", "map_raw.png"));
  await expect(page.locator("floorplan-editor g[data-underlay=draft] image")).toHaveCount(1);
  const r = await page.locator("floorplan-editor svg.canvas").boundingBox();
  const at = (fx: number, fy: number): Vec2 => [r!.x + r!.width * fx, r!.y + r!.height * fy];
  await page.mouse.click(...at(0.2, 0.2));
  await page.mouse.click(...at(0.5, 0.2));
  const distance = page.locator('floorplan-editor input[name="scale-distance"]');
  await distance.fill("400");
  await distance.press("Enter");
  const corner = Object.values((await doc(page)).rooms)[0].corners[0];
  await page.locator('floorplan-editor select[name="pick-corner"]').selectOption(corner);
  await page.mouse.click(...at(0.3, 0.4));
  await expect.poll(async () => Object.keys((await doc(page)).references)).toContain("map_raw");
  const ref = (await doc(page)).references.map_raw as PlanImage;
  expect(ref.image).toBe("map_raw.png");
  expect(ref.scale).toHaveLength(1);
  expect(ref.scale[0]).toMatchObject({ axis: "both", m: 4 });
  expect(ref.origin.corner).toBe(corner);
  expect(Object.keys(ref.corners)).toEqual([corner]);
  await expect(page.locator("floorplan-editor g[data-underlay=map_raw] image")).toHaveCount(1);
  await saved(page);
});

test("floorplan check on the saved file reflects the reading", () => {
  const saved = JSON.parse(readFileSync(measurementsPath, "utf8")) as Measurements;
  expect(saved.dimensions.some((d) => d.kind === "length" && d.face === enteredFace && d.source === "tape")).toBe(true);
  let out: string;
  try {
    out = execFileSync("cargo", ["run", "--release", "-q", "-p", "floorplan-cli", "--", "check", "--json", measurementsPath], { cwd: repo, encoding: "utf8" });
  } catch (e) {
    out = (e as { stdout: string }).stdout;
  }
  const r = JSON.parse(out) as CheckReport;
  const item = r.items.find((i) => i.id === `face:${enteredFace}`)!;
  expect(item).toMatchObject({ class: "measured", passing: true, source: "tape" });
  expect(r.readings.some((s) => s.reading.kind === "face_length" && s.reading.target === enteredFace)).toBe(false);
});
