// Drives <floorplan-editor> in the page: reads its state and clicks at plan coordinates.

import { expect, type Page } from "@playwright/test";
import type { CheckReport, FloorplanEditor, Measurements, Plan, Vec2, View } from "@floorplan/editor";

export async function open(page: Page, port: number, blank = false): Promise<void> {
  await page.goto(`http://localhost:${port}/`);
  await page.waitForFunction((blank) => {
    const el = document.querySelector("floorplan-editor") as FloorplanEditor | null;
    return blank ? !!el?.shadowRoot?.querySelector("svg.canvas") && document.querySelector("#save")?.getAttribute("data-state") === "new" : !!el?.plan && !!el?.report;
  }, blank);
}

/** Waits until every image source shown has drawn its image. */
export async function underlaysDrawn(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const el = document.querySelector("floorplan-editor") as FloorplanEditor;
    const want = Object.values(el.measurements?.sources ?? {}).filter((s) => s.image).length;
    return el.shadowRoot!.querySelectorAll("g[data-underlay] image").length === want;
  });
  await page.waitForTimeout(300);
}

const read = <T>(page: Page, expr: string) => page.evaluate((expr) => new Function("el", `return ${expr}`)(document.querySelector("floorplan-editor")), expr) as Promise<T>;

export const doc = (page: Page) => read<Measurements | null>(page, "el.measurements");
export const plan = (page: Page) => read<Plan>(page, "el.plan");
export const report = (page: Page) => read<CheckReport>(page, "el.report");
export const nodes = (page: Page) => read<Record<string, Vec2>>(page, "el.nodes");
export const corners = (page: Page) => read<Record<string, Vec2>>(page, "el.corners");
export const view = (page: Page) => read<View>(page, "el.view");

/** Page coordinates of a plan point. */
export async function screen(page: Page, p: Vec2): Promise<Vec2> {
  return page.evaluate((p) => {
    const el = document.querySelector("floorplan-editor") as FloorplanEditor;
    const r = el.shadowRoot!.querySelector("svg.canvas")!.getBoundingClientRect();
    const v = el.view;
    return [r.left + p[0] * v.k + v.tx, r.top - p[1] * v.k + v.ty] as Vec2;
  }, p);
}

export async function clickPlan(page: Page, p: Vec2, modifiers: ("Alt" | "Shift")[] = []): Promise<void> {
  const [x, y] = await screen(page, p);
  for (const m of modifiers) await page.keyboard.down(m);
  await page.mouse.click(x, y);
  for (const m of modifiers) await page.keyboard.up(m);
}

/** Waits for the page to report the document saved. */
export async function saved(page: Page): Promise<void> {
  await expect(page.locator("#save")).toHaveAttribute("data-state", "saved");
}

export const floorOf = (d: Measurements) => Object.values(d.floors)[0];
