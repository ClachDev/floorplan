// A new user with no file: the dev server points at a path that does not exist yet.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import type { CheckReport, FloorplanEditor, Measurements, PlanJson } from "@floorplan/editor";
import { PORTS } from "../playwright.config.js";

const repo = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const file = join(process.env.FLOORPLAN_E2E_ROOT!, "new", "home.json");
const shots = join(repo, "docs", "screenshots");

test.describe.configure({ mode: "serial" });
test.use({ baseURL: `http://localhost:${PORTS.blank}` });

async function open(page: Page): Promise<void> {
  await page.goto("/");
  await page.waitForFunction(() => {
    const el = document.querySelector("floorplan-editor") as FloorplanEditor | null;
    return !!el?.plan && !!el?.report;
  });
}

const doc = (page: Page) => page.evaluate(() => (document.querySelector("floorplan-editor") as FloorplanEditor).measurements as Measurements);
const plan = (page: Page) => page.evaluate(() => (document.querySelector("floorplan-editor") as FloorplanEditor).plan as PlanJson);
const report = (page: Page) => page.evaluate(() => (document.querySelector("floorplan-editor") as FloorplanEditor).report as CheckReport);

test("a missing file opens as a blank survey, and the first room creates it", async ({ page }) => {
  expect(existsSync(file)).toBe(false);
  await open(page);
  await expect(page.locator("#file")).toHaveText("home.json");
  await expect(page.locator("#save")).toContainText("new file");
  await expect(page.locator("floorplan-editor .status")).toContainText("a new survey");

  const el = page.locator("floorplan-editor");
  await el.getByRole("button", { name: "Room", exact: true }).click();
  const r = (await el.locator("svg.canvas").boundingBox())!;
  const at = (fx: number, fy: number) => [r.x + r.width * fx, r.y + r.height * fy] as const;
  for (const [fx, fy] of [
    [0.3, 0.3],
    [0.6, 0.3],
    [0.6, 0.7],
    [0.3, 0.7],
    [0.3, 0.3],
  ])
    await page.mouse.click(...at(fx, fy));

  await expect(page.locator("#save")).toHaveText("saved");
  const saved = JSON.parse(readFileSync(file, "utf8")) as Measurements;
  const [room] = Object.values(saved.rooms);
  const [floor] = Object.values(saved.floors);
  expect(floor.origin.corner).toBe(room.corners[0]);
  expect(saved.sketch[room.corners[0]]).toEqual([0, 0]);
  expect(saved.constraints.map((c) => c.kind).sort()).toEqual(["horizontal", "horizontal", "vertical", "vertical"]);
  expect((await plan(page)).vertices[room.corners[0]]).toEqual([0, 0]);
  await page.screenshot({ path: join(shots, "new-survey-1440x900.png") });

  const out = (() => {
    try {
      return execFileSync("cargo", ["run", "--release", "-q", "-p", "floorplan-cli", "--", "check", "--json", "--measurements", file], { cwd: repo, encoding: "utf8" });
    } catch (e) {
      return (e as { stdout: string }).stdout;
    }
  })();
  const check = JSON.parse(out) as CheckReport;
  expect(check.readings.length).toBeGreaterThan(0);
});

test("the new survey reloads, and its readings can be entered on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  await expect(page.locator("#save")).toHaveText("saved");
  expect(Object.keys((await doc(page)).rooms)).toHaveLength(1);
  const first = page.locator("floorplan-editor button.reading").first();
  const key = (await first.getAttribute("data-reading"))!;
  await first.click();
  const input = page.locator(`floorplan-editor [data-sheet="${key}"] input`);
  await input.fill(key.startsWith("parameter:") ? "260" : "400");
  await input.press("Enter");
  await expect(page.locator(`floorplan-editor [data-reading="${key}"]`)).toHaveCount(0);
  await expect(page.locator("#save")).toHaveText("saved");
  expect((await report(page)).readings.some((s) => `${s.reading.kind}:${s.reading.target}` === key)).toBe(false);
});
