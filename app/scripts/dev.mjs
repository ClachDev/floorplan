// pnpm dev <home directory> [vite options]: serves the editor on that home, the directory that
// holds measurements.json and references/. A relative path is taken from the repository root,
// since pnpm runs scripts away from the caller's directory. The directory need not hold a
// measurements.json yet.

import { spawn } from "node:child_process";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("..", import.meta.url));
const repo = resolve(app, "..");
const [home, ...rest] = process.argv.slice(2);
if (!home || home.startsWith("-")) {
  console.error("usage: pnpm dev <home directory> [--host] [--port N]");
  process.exit(2);
}
const env = { ...process.env, FLOORPLAN_HOME: resolve(repo, home), PATH: [join(app, "node_modules", ".bin"), process.env.PATH].join(delimiter) };
console.error(`editing ${env.FLOORPLAN_HOME}`);
const vite = spawn("vite", rest, { stdio: "inherit", env, cwd: app });
vite.on("exit", (code, signal) => (signal ? process.kill(process.pid, signal) : process.exit(code ?? 0)));
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => vite.kill(s));
