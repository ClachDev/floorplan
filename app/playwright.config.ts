import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const repo = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");

// The tests edit a copy of the real data/, made once per run; workers inherit its path.
if (!process.env.FLOORPLAN_E2E_ROOT) {
  const root = mkdtempSync(join(tmpdir(), "floorplan-e2e-"));
  cpSync(join(repo, "data"), join(root, "data"), { recursive: true });
  process.env.FLOORPLAN_E2E_ROOT = root;
}

const port = 5198;

export default defineConfig({
  testDir: "e2e",
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  use: { baseURL: `http://localhost:${port}`, viewport: { width: 1440, height: 900 } },
  webServer: {
    command: `pnpm exec vite --port ${port} --strictPort`,
    url: `http://localhost:${port}`,
    reuseExistingServer: false,
    env: { FLOORPLAN_ROOT: process.env.FLOORPLAN_E2E_ROOT },
  },
});
