// pnpm dev <measurements.json> [vite options]: serves the editor on that file. A relative path
// is taken from the repository root, since pnpm runs scripts away from the caller's directory.
// The file need not exist yet.

import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("..", import.meta.url));
const repo = resolve(app, "..");
const [file, ...rest] = process.argv.slice(2);
if (!file || file.startsWith("-")) {
  console.error("usage: pnpm dev <measurements.json> [--host] [--port N]");
  process.exit(2);
}
const env = { ...process.env, FLOORPLAN_MEASUREMENTS: resolve(repo, file) };
console.error(`editing ${env.FLOORPLAN_MEASUREMENTS}`);
const vite = spawn("vite", rest, { stdio: "inherit", env, cwd: app });
vite.on("exit", (code, signal) => (signal ? process.kill(process.pid, signal) : process.exit(code ?? 0)));
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => vite.kill(s));
