// Dev-server API for one home directory: reads and writes its measurements.json, stores images
// in its references/, and serves files from it. Image paths are relative to the home directory.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { link, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import type { Plugin } from "vite";

export interface ApiOptions {
  /** The home directory. It need not hold a measurements.json yet: the first save creates it. */
  home: string;
}

export const MEASUREMENTS = "measurements.json";
export const REFERENCES = "references";

export const etagOf = (body: Buffer | string): string => `"${createHash("sha256").update(body).digest("hex")}"`;

const tmpBeside = (path: string) => join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);

/** Writes `body` to a temporary file beside `path`, then renames it over `path`. */
export async function writeAtomic(path: string, body: Buffer | string): Promise<void> {
  const tmp = tmpBeside(path);
  await writeFile(tmp, body);
  await rename(tmp, path);
}

/** Writes `body` to `path` whole or not at all, and only if `path` does not exist: the temporary
 * file is linked to `path`, which fails when something is already there. */
export async function createAtomic(path: string, body: Buffer | string): Promise<boolean> {
  const tmp = tmpBeside(path);
  await writeFile(tmp, body);
  try {
    await link(tmp, path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

const TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pgm": "image/x-portable-graymap",
  ".yaml": "text/yaml",
  ".json": "application/json",
};

const IMAGES = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);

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
  const dir = resolve(opts.home);
  const file = join(dir, MEASUREMENTS);
  const name = basename(dir);
  // Names the home to the page without disclosing its path; the page keys unsaved edits by it.
  const id = createHash("sha256").update(dir).digest("hex").slice(0, 16);
  const who = { "X-Floorplan-Home": name, "X-Floorplan-Id": id };
  return async (req, res, next) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (url.pathname === "/api/measurements") {
        const current = existsSync(file) ? await readFile(file) : null;
        const etag = current && etagOf(current);
        if (req.method === "GET") {
          if (!current) return send(res, 404, { error: `${name} has no ${MEASUREMENTS} yet`, home: name }, who);
          return send(res, 200, current.toString("utf8"), { ETag: etag!, ...who });
        }
        if (req.method === "PUT") {
          const ifMatch = req.headers["if-match"];
          const create = req.headers["if-none-match"] === "*";
          if (!ifMatch && !create) return send(res, 428, { error: "If-Match, or If-None-Match: * to create the file, is required" });
          if (create && current) return send(res, 412, { error: `${MEASUREMENTS} already exists`, etag }, { ETag: etag! });
          if (!create && !current) return send(res, 409, { error: `${MEASUREMENTS} no longer exists`, etag: null });
          if (!create && ifMatch !== "*" && ifMatch !== etag) return send(res, 409, { error: `${MEASUREMENTS} changed since it was read`, etag }, { ETag: etag! });
          const body = await readBody(req);
          try {
            JSON.parse(body.toString("utf8"));
          } catch (e) {
            return send(res, 400, { error: `not JSON: ${(e as Error).message}` });
          }
          await mkdir(dir, { recursive: true });
          if (create) {
            if (!(await createAtomic(file, body))) return send(res, 412, { error: `${MEASUREMENTS} already exists` });
          } else await writeAtomic(file, body);
          const next = etagOf(body);
          return send(res, create ? 201 : 200, { etag: next }, { ETag: next });
        }
        return send(res, 405, { error: "GET or PUT" });
      }
      if (url.pathname === "/api/files" && req.method === "PUT") {
        const upload = basename(url.searchParams.get("name") ?? "").replace(/[^A-Za-z0-9._-]/g, "_");
        if (!upload || !IMAGES.has(extname(upload).toLowerCase())) return send(res, 400, { error: "name a file with an image extension" });
        const refs = join(dir, REFERENCES);
        await mkdir(refs, { recursive: true });
        const body = await readBody(req);
        const ext = extname(upload);
        const stem = upload.slice(0, -ext.length);
        for (let i = 1; ; i++) {
          const to = join(refs, i === 1 ? upload : `${stem}_${i}${ext}`);
          if (await createAtomic(to, body)) return send(res, 201, { path: relative(dir, to).split(sep).join("/") });
        }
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

export function homeApi(opts: ApiOptions): Plugin {
  return {
    name: "floorplan-home-api",
    configureServer(server) {
      const handle = apiHandler(opts);
      server.middlewares.use((req, res, next) => void handle(req, res, next));
    },
  };
}
