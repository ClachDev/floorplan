// Dev-server API: reads and writes one measurements file, and serves and stores the files its
// references name. Reference paths are relative to the measurements file's directory.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import type { Plugin } from "vite";

export interface ApiOptions {
  /** The measurements file. It need not exist yet: the first save creates it. */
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

/** `dir/rel` when it stays inside `dir`; null otherwise. */
function inside(dir: string, rel: string): string | null {
  const p = resolve(dir, rel);
  return p.startsWith(dir + sep) ? p : null;
}

export type Handler = (req: IncomingMessage, res: ServerResponse, next: () => void) => Promise<void>;

export function apiHandler(opts: ApiOptions): Handler {
  const file = resolve(opts.measurements);
  const dir = dirname(file);
  const name = basename(file);
  // Names the file to the page without disclosing its path; the page keys unsaved edits by it.
  const id = createHash("sha256").update(file).digest("hex").slice(0, 16);
  const who = { "X-Floorplan-File": name, "X-Floorplan-Id": id };
  return async (req, res, next) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (url.pathname === "/api/measurements") {
        const current = existsSync(file) ? await readFile(file) : null;
        const etag = current && etagOf(current);
        if (req.method === "GET") {
          if (!current) return send(res, 404, { error: `${name} does not exist yet`, file: name }, who);
          return send(res, 200, current.toString("utf8"), { ETag: etag!, ...who });
        }
        if (req.method === "PUT") {
          const ifMatch = req.headers["if-match"];
          const create = req.headers["if-none-match"] === "*";
          if (!ifMatch && !create) return send(res, 428, { error: "If-Match, or If-None-Match: * to create the file, is required" });
          if (create && current) return send(res, 412, { error: `${name} already exists`, etag }, { ETag: etag! });
          if (!create && !current) return send(res, 409, { error: `${name} no longer exists`, etag: null });
          if (!create && ifMatch !== "*" && ifMatch !== etag) return send(res, 409, { error: `${name} changed since it was read`, etag }, { ETag: etag! });
          const body = await readBody(req);
          try {
            JSON.parse(body.toString("utf8"));
          } catch (e) {
            return send(res, 400, { error: `not JSON: ${(e as Error).message}` });
          }
          await mkdir(dir, { recursive: true });
          await writeAtomic(file, body);
          const next = etagOf(body);
          return send(res, create ? 201 : 200, { etag: next }, { ETag: next });
        }
        return send(res, 405, { error: "GET or PUT" });
      }
      if (url.pathname === "/api/files" && req.method === "PUT") {
        const upload = basename(url.searchParams.get("name") ?? "").replace(/[^A-Za-z0-9._-]/g, "_");
        if (!upload || !TYPES[extname(upload).toLowerCase()]) return send(res, 400, { error: "name a file with an image extension" });
        await mkdir(dir, { recursive: true });
        const ext = extname(upload);
        const stem = upload.slice(0, -ext.length);
        let to = join(dir, upload);
        for (let i = 2; existsSync(to); i++) to = join(dir, `${stem}_${i}${ext}`);
        await writeAtomic(to, await readBody(req));
        return send(res, 201, { path: relative(dir, to).split(sep).join("/") });
      }
      if (url.pathname.startsWith("/files/") && req.method === "GET") {
        const p = inside(dir, decodeURIComponent(url.pathname.slice("/files/".length)));
        if (!p || !TYPES[extname(p).toLowerCase()] || !existsSync(p)) return send(res, 404, { error: "no such file" });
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
