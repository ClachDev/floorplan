import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { measurementsApi } from "./server/api.js";

const repo = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const root = resolve(process.env.FLOORPLAN_ROOT ?? repo);
const measurements = resolve(process.env.FLOORPLAN_MEASUREMENTS ?? resolve(root, "data/measurements.json"));

export default defineConfig({
  plugins: [measurementsApi({ root, measurements })],
  server: { fs: { allow: [repo] } },
  optimizeDeps: { exclude: ["@floorplan/solver-wasm"] },
  worker: { format: "es" },
  build: { target: "es2022" },
});
