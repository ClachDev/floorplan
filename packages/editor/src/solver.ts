import init, { solve, solvePinned, check } from "@floorplan/solver-wasm";
import type { CheckReport, PlanJson, Vec2 } from "./types.js";

/** A corner held at a point during a drag. */
export interface Pin {
  corner: string;
  at: Vec2;
  sigma: number;
}

/** `solve` runs synchronously, for drags; `check` may run off the main thread. Documents travel
 * as measurements.json text. */
export interface Solver {
  solve(doc: string, pins?: Pin[]): PlanJson;
  check(doc: string): Promise<CheckReport>;
}

let ready: Promise<unknown> | null = null;

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The wasm solver, with `check` in a Web Worker when the platform has one. */
export async function wasmSolver(): Promise<Solver> {
  ready ??= init();
  await ready;
  const worker = typeof Worker === "undefined" ? null : startWorker();
  return {
    solve(doc, pins) {
      try {
        return JSON.parse(pins?.length ? solvePinned(doc, JSON.stringify(pins)) : solve(doc)) as PlanJson;
      } catch (e) {
        throw new Error(errorText(e));
      }
    },
    check(doc) {
      if (worker) return worker(doc);
      try {
        return Promise.resolve(JSON.parse(check(doc)) as CheckReport);
      } catch (e) {
        return Promise.reject(new Error(errorText(e)));
      }
    },
  };
}

function startWorker(): (doc: string) => Promise<CheckReport> {
  const w = new Worker(new URL("./check-worker.ts", import.meta.url), { type: "module" });
  const pending = new Map<number, { resolve: (r: CheckReport) => void; reject: (e: Error) => void }>();
  let next = 0;
  w.onmessage = (e: MessageEvent<{ id: number; report?: CheckReport; error?: string }>) => {
    const p = pending.get(e.data.id);
    pending.delete(e.data.id);
    if (!p) return;
    if (e.data.error !== undefined) p.reject(new Error(e.data.error));
    else p.resolve(e.data.report!);
  };
  return (doc) =>
    new Promise((resolve, reject) => {
      const id = next++;
      pending.set(id, { resolve, reject });
      w.postMessage({ id, doc });
    });
}
