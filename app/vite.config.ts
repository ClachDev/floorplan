import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { measurementsApi } from "./server/api.js";

const repo = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const measurements = process.env.FLOORPLAN_MEASUREMENTS;

/** The dev server edits one file, named by `pnpm dev <measurements.json>`; there is no default. */
function api(): Plugin {
  if (measurements) return measurementsApi({ measurements: resolve(measurements) });
  return {
    name: "floorplan-measurements-required",
    configureServer() {
      throw new Error("name the measurements file: pnpm dev <measurements.json> [--host]");
    },
  };
}

export default defineConfig({
  plugins: [api()],
  server: { fs: { allow: [repo] } },
  optimizeDeps: { exclude: ["@floorplan/solver-wasm"] },
  worker: { format: "es" },
  build: { target: "es2022" },
});
