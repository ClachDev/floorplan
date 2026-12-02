// Runs check() off the main thread, so the plan stays responsive while it works.

import init, { check } from "@floorplan/solver-wasm";

const ready = init();

self.onmessage = async (e: MessageEvent<{ id: number; doc: string }>) => {
  await ready;
  const { id, doc } = e.data;
  try {
    self.postMessage({ id, report: JSON.parse(check(doc)) });
  } catch (err) {
    self.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
};
