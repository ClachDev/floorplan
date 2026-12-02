import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiHandler, etagOf } from "../server/api.js";

let dir: string;
let server: Server;
let base: string;
const file = () => join(dir, "data", "measurements.json");

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "floorplan-api-"));
  const data = join(dir, "data");
  mkdirSync(data);
  writeFileSync(file(), '{"units":"m"}\n');
  const handle = apiHandler({ root: dir, measurements: file() });
  server = createServer((req, res) => void handle(req, res, () => res.writeHead(404).end()));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});

afterEach(() => new Promise<void>((r) => server.close(() => r())));

describe("/api/measurements", () => {
  it("serves the file with its content hash as ETag", async () => {
    const res = await fetch(`${base}/api/measurements`);
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe(etagOf('{"units":"m"}\n'));
    expect(await res.json()).toEqual({ units: "m" });
  });

  it("writes when If-Match names the current file, atomically", async () => {
    const etag = (await fetch(`${base}/api/measurements`)).headers.get("etag")!;
    const body = '{"units":"m","settings":{}}\n';
    const res = await fetch(`${base}/api/measurements`, { method: "PUT", headers: { "If-Match": etag }, body });
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe(etagOf(body));
    expect(readFileSync(file(), "utf8")).toBe(body);
    expect(readdirSync(join(dir, "data"))).toEqual(["measurements.json"]);
  });

  it("refuses with 409 when the file changed since it was read", async () => {
    const etag = (await fetch(`${base}/api/measurements`)).headers.get("etag")!;
    writeFileSync(file(), '{"units":"m","edited":"elsewhere"}\n');
    const res = await fetch(`${base}/api/measurements`, { method: "PUT", headers: { "If-Match": etag }, body: '{"units":"m"}' });
    expect(res.status).toBe(409);
    expect(res.headers.get("etag")).toBe(etagOf('{"units":"m","edited":"elsewhere"}\n'));
    expect(readFileSync(file(), "utf8")).toContain("elsewhere");
  });

  it("needs If-Match and JSON", async () => {
    expect((await fetch(`${base}/api/measurements`, { method: "PUT", body: "{}" })).status).toBe(428);
    expect((await fetch(`${base}/api/measurements`, { method: "PUT", headers: { "If-Match": "*" }, body: "{not json" })).status).toBe(400);
  });
});

describe("files", () => {
  it("stores an upload in data/ under a free name and serves it back", async () => {
    const png = new Uint8Array([137, 80, 78, 71]);
    const a = await (await fetch(`${base}/api/files?name=my plan.png`, { method: "PUT", body: png })).json();
    const b = await (await fetch(`${base}/api/files?name=my plan.png`, { method: "PUT", body: png })).json();
    expect(a).toEqual({ path: "data/my_plan.png" });
    expect(b).toEqual({ path: "data/my_plan_2.png" });
    const res = await fetch(`${base}/files/data/my_plan.png`);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png);
  });

  it("serves nothing outside data/", async () => {
    expect((await fetch(`${base}/files/data/..%2F..%2Fetc%2Fpasswd`)).status).toBe(404);
    expect((await fetch(`${base}/api/files?name=x.sh`, { method: "PUT", body: "x" })).status).toBe(400);
  });
});
