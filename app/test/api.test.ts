import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiHandler, etagOf } from "../server/api.js";

let dir: string;
let server: Server;
let base: string;
const home = () => join(dir, "home");
const file = () => join(home(), "survey.json");

async function serve(): Promise<void> {
  const handle = apiHandler({ measurements: file() });
  server = createServer((req, res) => void handle(req, res, () => res.writeHead(404).end()));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "floorplan-api-"));
  mkdirSync(home());
  writeFileSync(file(), '{"units":"m"}\n');
  writeFileSync(join(dir, "secret.png"), "outside");
  await serve();
});

afterEach(() => new Promise<void>((r) => server.close(() => r())));

const put = (headers: Record<string, string>, body = '{"units":"m"}\n') =>
  fetch(`${base}/api/measurements`, { method: "PUT", headers, body });

describe("/api/measurements", () => {
  it("serves the file with its content hash as ETag and its name", async () => {
    const res = await fetch(`${base}/api/measurements`);
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe(etagOf('{"units":"m"}\n'));
    expect(res.headers.get("x-floorplan-file")).toBe("survey.json");
    expect(res.headers.get("x-floorplan-id")).toMatch(/^[0-9a-f]{16}$/);
    expect(await res.json()).toEqual({ units: "m" });
  });

  it("writes when If-Match names the current file, atomically", async () => {
    const etag = (await fetch(`${base}/api/measurements`)).headers.get("etag")!;
    const body = '{"units":"m","settings":{}}\n';
    const res = await put({ "If-Match": etag }, body);
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe(etagOf(body));
    expect(readFileSync(file(), "utf8")).toBe(body);
    expect(readdirSync(home())).toEqual(["survey.json"]);
  });

  it("refuses with 409 when the file changed since it was read", async () => {
    const etag = (await fetch(`${base}/api/measurements`)).headers.get("etag")!;
    writeFileSync(file(), '{"units":"m","edited":"elsewhere"}\n');
    const res = await put({ "If-Match": etag });
    expect(res.status).toBe(409);
    expect(res.headers.get("etag")).toBe(etagOf('{"units":"m","edited":"elsewhere"}\n'));
    expect(readFileSync(file(), "utf8")).toContain("elsewhere");
  });

  it("needs If-Match and JSON", async () => {
    expect((await put({})).status).toBe(428);
    expect((await put({ "If-Match": "*" }, "{not json")).status).toBe(400);
  });
});

describe("a file that does not exist yet", () => {
  beforeEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    dir = mkdtempSync(join(tmpdir(), "floorplan-api-"));
    await serve();
  });

  it("reads as 404, naming the file", async () => {
    const res = await fetch(`${base}/api/measurements`);
    expect(res.status).toBe(404);
    expect(res.headers.get("x-floorplan-file")).toBe("survey.json");
  });

  it("is created by If-None-Match: *, once", async () => {
    expect((await put({ "If-Match": '"stale"' })).status).toBe(409);
    const res = await put({ "If-None-Match": "*" });
    expect(res.status).toBe(201);
    expect(res.headers.get("etag")).toBe(etagOf('{"units":"m"}\n'));
    expect(readFileSync(file(), "utf8")).toBe('{"units":"m"}\n');
    expect((await put({ "If-None-Match": "*" })).status).toBe(412);
  });
});

describe("files", () => {
  it("stores an upload beside the measurements file under a free name and serves it back", async () => {
    const png = new Uint8Array([137, 80, 78, 71]);
    const a = await (await fetch(`${base}/api/files?name=my plan.png`, { method: "PUT", body: png })).json();
    const b = await (await fetch(`${base}/api/files?name=my plan.png`, { method: "PUT", body: png })).json();
    expect(a).toEqual({ path: "my_plan.png" });
    expect(b).toEqual({ path: "my_plan_2.png" });
    expect(readdirSync(home()).sort()).toEqual(["my_plan.png", "my_plan_2.png", "survey.json"]);
    const res = await fetch(`${base}/files/my_plan.png`);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png);
  });

  it("serves nothing outside the measurements file's directory, and only known types", async () => {
    expect((await fetch(`${base}/files/..%2Fsecret.png`)).status).toBe(404);
    expect((await fetch(`${base}/files/survey.json.sh`)).status).toBe(404);
    expect((await fetch(`${base}/api/files?name=x.sh`, { method: "PUT", body: "x" })).status).toBe(400);
  });
});
