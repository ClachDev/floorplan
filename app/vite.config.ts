import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { homeApi } from "./server/api.js";

const repo = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const home = process.env.FLOORPLAN_HOME;

/** The dev server edits one home, named by `pnpm dev <home directory>`; there is no default. */
function api(): Plugin {
  if (home) return homeApi({ home: resolve(home) });
  return {
    name: "floorplan-home-required",
    configureServer() {
      throw new Error("name the home directory: pnpm dev <home directory> [--host]");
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
