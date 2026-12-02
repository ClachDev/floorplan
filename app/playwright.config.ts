import { cpSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const repo = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");

// The tests edit a copy of the survey, made once per run, and a new survey in an empty directory;
// workers inherit the paths.
if (!process.env.FLOORPLAN_E2E_ROOT) {
  const root = mkdtempSync(join(tmpdir(), "floorplan-e2e-"));
  cpSync(join(repo, "data"), join(root, "data"), { recursive: true });
  mkdirSync(join(root, "new"));
  process.env.FLOORPLAN_E2E_ROOT = root;
}
const root = process.env.FLOORPLAN_E2E_ROOT;

export const PORTS = { survey: 5198, blank: 5199 };

const server = (file: string, port: number) => ({
  command: `node scripts/dev.mjs ${file} --port ${port} --strictPort --bypass-lock`,
  url: `http://localhost:${port}`,
  reuseExistingServer: false,
});

export default defineConfig({
  testDir: "e2e",
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  use: { baseURL: `http://localhost:${PORTS.survey}`, viewport: { width: 1440, height: 900 } },
  webServer: [server(join(root, "data", "measurements.json"), PORTS.survey), server(join(root, "new", "home.json"), PORTS.blank)],
});
