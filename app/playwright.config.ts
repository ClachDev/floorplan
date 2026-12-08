import { defineConfig } from "@playwright/test";
import { BLANK_PORT, EXAMPLES, e2eRoot, homeDir, portOf } from "./e2e/homes.js";

e2eRoot();

const server = (dir: string, port: number) => ({
  command: `node scripts/dev.mjs ${dir} --port ${port} --strictPort --bypass-lock`,
  url: `http://localhost:${port}`,
  reuseExistingServer: false,
});

export default defineConfig({
  testDir: "e2e",
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  use: { viewport: { width: 1440, height: 900 } },
  webServer: [server(homeDir("blank"), BLANK_PORT), ...EXAMPLES.map((e) => server(homeDir(e), portOf(e)))],
});
