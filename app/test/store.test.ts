import { describe, expect, it } from "vitest";
import { commands, type Measurements } from "@floorplan/editor";
import { MeasurementsStore } from "../src/store.js";

/** A schema-valid document, told apart by `n`. */
const doc = (n: number): Measurements => ({ ...commands.newHome(), name: `home ${n}` });

/** An in-memory server: one file and its ETag, with If-Match checked on PUT. With no initial
 * document the file does not exist until a PUT with If-None-Match: * creates it. */
function server(initial: Measurements | null, id = "a") {
  let body: string | null = initial && JSON.stringify(initial);
  let version = 1;
  const puts: { ifMatch: string; body: string }[] = [];
  let down = false;
  const f = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (down) throw new TypeError("network down");
    if (init?.method === "PUT") {
      const headers = init.headers as Record<string, string>;
      const ifMatch = headers["If-Match"] ?? (headers["If-None-Match"] ? `none-match:${headers["If-None-Match"]}` : "");
      puts.push({ ifMatch, body: init.body as string });
      if (ifMatch === "none-match:*") {
        if (body !== null) return new Response(JSON.stringify({ error: "exists" }), { status: 412 });
      } else if (body === null || ifMatch !== `"v${version}"`) return new Response(JSON.stringify({ error: "changed" }), { status: 409 });
      body = init.body as string;
      version++;
      return new Response(JSON.stringify({ etag: `"v${version}"` }), { status: 200, headers: { ETag: `"v${version}"` } });
    }
    if (body === null) return new Response('{"error":"missing"}', { status: 404, headers: { "X-Floorplan-Home": "home", "X-Floorplan-Id": id } });
    return new Response(body, { status: 200, headers: { ETag: `"v${version}"`, "X-Floorplan-Home": "home", "X-Floorplan-Id": id } });
  };
  return {
    fetch: f as typeof fetch,
    puts,
    current: () => JSON.parse(body!) as Measurements,
    /** Someone else writes the file. */
    external(d: Measurements) {
      body = JSON.stringify(d);
      version++;
    },
    setDown(v: boolean) {
      down = v;
    },
  };
}

function memoryStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
}

const opts = (s: ReturnType<typeof server>, storage = memoryStorage()) => ({ fetch: s.fetch, storage, debounce: 0, retry: 5 });
const settle = () => new Promise((r) => setTimeout(r, 30));

describe("saving", () => {
  it("does not send a document that breaks the schema", async () => {
    const s = server(doc(1));
    const store = new MeasurementsStore(opts(s));
    await store.load();
    store.change({ ...doc(2), origin: "Not An Id" });
    await settle();
    expect(s.puts).toHaveLength(0);
    expect(store.state).toBe("error");
    expect(store.message).toMatch(/schema/);
  });

  it("keeps unsaved edits apart per home", async () => {
    const storage = memoryStorage();
    const a = server(null, "a");
    a.setDown(false);
    const first = new MeasurementsStore({ ...opts(a, storage), retry: 60_000 });
    await first.load();
    a.setDown(true);
    first.change(doc(7));
    await settle();
    expect(first.state).toBe("offline");
    const other = new MeasurementsStore(opts(server(null, "b"), storage));
    expect(await other.load()).toBeNull();
    expect(other.state).toBe("new");
    a.setDown(false);
    const again = new MeasurementsStore({ ...opts(a, storage), retry: 60_000 });
    expect(await again.load()).toEqual(doc(7));
  });

  it("loads a home without measurements.json as blank and creates the file on the first edit", async () => {
    const s = server(null);
    const store = new MeasurementsStore(opts(s));
    expect(await store.load()).toBeNull();
    expect([store.state, store.home, store.etag]).toEqual(["new", "home", null]);
    await store.save();
    expect(s.puts).toHaveLength(0);
    store.change(doc(2));
    await settle();
    expect(s.puts[0].ifMatch).toBe("none-match:*");
    expect(store.state).toBe("saved");
    expect(s.current()).toEqual(doc(2));
    store.change(doc(3));
    await settle();
    expect(s.puts[1].ifMatch).toBe('"v2"');
  });

  it("saves an edit with the ETag it loaded", async () => {
    const s = server(doc(1));
    const store = new MeasurementsStore(opts(s));
    expect(await store.load()).toEqual(doc(1));
    store.change(doc(2));
    await settle();
    expect(store.state).toBe("saved");
    expect(s.puts[0].ifMatch).toBe('"v1"');
    expect(s.current()).toEqual(doc(2));
    store.change(doc(3));
    await settle();
    expect(s.puts[1].ifMatch).toBe('"v2"');
    expect(s.current()).toEqual(doc(3));
  });

  it("stops at a 409, keeps the edit, and resolves either way", async () => {
    const s = server(doc(1));
    const storage = memoryStorage();
    const store = new MeasurementsStore(opts(s, storage));
    await store.load();
    s.external(doc(9));
    store.change(doc(2));
    await settle();
    expect(store.state).toBe("conflict");
    expect(s.current()).toEqual(doc(9));
    expect(JSON.parse(storage.m.values().next().value!).doc).toEqual(doc(2));

    // Further edits wait for the conflict to be resolved.
    store.change(doc(3));
    await settle();
    expect(s.puts).toHaveLength(1);

    expect(await store.resolve("mine")).toEqual(doc(3));
    expect(store.state).toBe("saved");
    expect(s.current()).toEqual(doc(3));
    expect(storage.m.size).toBe(0);

    s.external(doc(10));
    store.change(doc(4));
    await settle();
    expect(store.state).toBe("conflict");
    expect(await store.resolve("theirs")).toEqual(doc(10));
    expect(store.state).toBe("saved");
    expect(s.current()).toEqual(doc(10));
  });

  it("retries after a network loss", async () => {
    const s = server(doc(1));
    const store = new MeasurementsStore(opts(s));
    await store.load();
    s.setDown(true);
    store.change(doc(2));
    await settle();
    expect(store.state).toBe("offline");
    s.setDown(false);
    await settle();
    expect(store.state).toBe("saved");
    expect(s.current()).toEqual(doc(2));
  });

  it("restores unsaved edits after a reload and flags those made on an older file", async () => {
    const s = server(doc(1));
    const storage = memoryStorage();
    // A page whose retry never comes: it goes offline with an edit unsaved, then closes.
    const closed = new MeasurementsStore({ ...opts(s, storage), retry: 60_000 });
    await closed.load();
    s.setDown(true);
    closed.change(doc(3));
    await settle();
    expect(closed.state).toBe("offline");
    s.setDown(false);
    const reloaded = new MeasurementsStore({ ...opts(s, storage), retry: 60_000 });
    expect(await reloaded.load()).toEqual(doc(3));
    await settle();
    expect(reloaded.state).toBe("saved");

    storage.setItem("floorplan-editor:unsaved:a", JSON.stringify({ doc: doc(5), base: '"v1"' }));
    const stale = new MeasurementsStore(opts(s, storage));
    expect(await stale.load()).toEqual(doc(5));
    expect(stale.state).toBe("conflict");
  });
});
