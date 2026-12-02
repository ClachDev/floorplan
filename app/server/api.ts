// Dev-server API: reads and writes measurements.json, serves and stores the files references name.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import type { Plugin } from "vite";

export interface ApiOptions {
  /** Directory that reference paths such as `data/plan.jpg` are relative to. */
  root: string;
  /** The measurements file. */
  measurements: string;
}

export const etagOf = (body: Buffer | string): string => `"${createHash("sha256").update(body).digest("hex")}"`;

/** Writes `body` to a temporary file beside `path`, then renames it over `path`. */
export async function writeAtomic(path: string, body: Buffer | string): Promise<void> {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(tmp, body);
  await rename(tmp, path);
}

const TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".yaml": "text/yaml",
  ".json": "application/json",
};

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  res.end(text);
}

async function readBody(req: IncomingMessage, limit = 32 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

/** `root/rel` when it stays inside `root/data`; null otherwise. */
function dataPath(root: string, rel: string): string | null {
  const data = resolve(root, "data");
  const p = resolve(root, rel);
  return p.startsWith(data + sep) ? p : null;
}

export type Handler = (req: IncomingMessage, res: ServerResponse, next: () => void) => Promise<void>;

export function apiHandler(opts: ApiOptions): Handler {
  return async (req, res, next) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (url.pathname === "/api/measurements") {
        if (req.method === "GET") {
          const body = await readFile(opts.measurements);
          return send(res, 200, body.toString("utf8"), { ETag: etagOf(body) });
        }
        if (req.method === "PUT") {
          const ifMatch = req.headers["if-match"];
          if (!ifMatch) return send(res, 428, { error: "If-Match is required" });
          const current = await readFile(opts.measurements);
          const etag = etagOf(current);
          if (ifMatch !== "*" && ifMatch !== etag) return send(res, 409, { error: "measurements.json changed since it was read", etag }, { ETag: etag });
          const body = await readBody(req);
          try {
            JSON.parse(body.toString("utf8"));
          } catch (e) {
            return send(res, 400, { error: `not JSON: ${(e as Error).message}` });
          }
          await writeAtomic(opts.measurements, body);
          const next = etagOf(body);
          return send(res, 200, { etag: next }, { ETag: next });
        }
        return send(res, 405, { error: "GET or PUT" });
      }
      if (url.pathname === "/api/files" && req.method === "PUT") {
        const name = basename(url.searchParams.get("name") ?? "").replace(/[^A-Za-z0-9._-]/g, "_");
        if (!name || !TYPES[extname(name).toLowerCase()]) return send(res, 400, { error: "name a file with an image extension" });
        const dir = resolve(opts.root, "data");
        await mkdir(dir, { recursive: true });
        const ext = extname(name);
        const stem = name.slice(0, -ext.length);
        let file = join(dir, name);
        for (let i = 2; existsSync(file); i++) file = join(dir, `${stem}_${i}${ext}`);
        await writeAtomic(file, await readBody(req));
        return send(res, 201, { path: relative(opts.root, file).split(sep).join("/") });
      }
      if (url.pathname.startsWith("/files/") && req.method === "GET") {
        const p = dataPath(opts.root, decodeURIComponent(url.pathname.slice("/files/".length)));
        if (!p || !existsSync(p)) return send(res, 404, { error: "no such file" });
        const body = await readFile(p);
        res.writeHead(200, { "Content-Type": TYPES[extname(p).toLowerCase()] ?? "application/octet-stream", "Cache-Control": "no-cache" });
        res.end(body);
        return;
      }
    } catch (e) {
      return send(res, 500, { error: (e as Error).message });
    }
    next();
  };
}

export function measurementsApi(opts: ApiOptions): Plugin {
  return {
    name: "floorplan-measurements-api",
    configureServer(server) {
      const handle = apiHandler(opts);
      server.middlewares.use((req, res, next) => void handle(req, res, next));
    },
  };
}
