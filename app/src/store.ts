// Saves a home's measurements.json through the dev server. A home without one loads blank, and
// the first save creates the file. Each save is validated against measurements.schema.json
// first. Unsaved edits wait in localStorage, per home, until a save succeeds, and are retried
// after a network loss.

import { schemaErrors, type Measurements } from "@floorplan/editor";

export type SaveState = "loading" | "new" | "saved" | "pending" | "saving" | "offline" | "conflict" | "error";

export interface StoreOptions {
  url?: string;
  fetch?: typeof fetch;
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  /** Delay before an edit is saved, ms. */
  debounce?: number;
  /** Delay before a save that failed on the network is retried, ms. */
  retry?: number;
}

interface Draft {
  doc: Measurements;
  /** ETag of the file the edits were made on; null for a file not created yet. */
  base: string | null;
}

/** Unsaved edits are kept per home: the server names each home by a hash of its path. */
const keyOf = (id: string) => `floorplan-editor:unsaved:${id}`;

export class MeasurementsStore extends EventTarget {
  state: SaveState = "loading";
  message = "";
  /** ETag of the file on the server; null while it does not exist. */
  etag: string | null = null;
  /** The home directory's name, as the server reports it. */
  home = "";
  /** The home's identity, as the server reports it. */
  private id = "";
  private doc: Measurements | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inflight: Promise<void> | null = null;
  private readonly url: string;
  private readonly fetch: typeof fetch;
  private readonly storage: StoreOptions["storage"];
  private readonly debounce: number;
  private readonly retry: number;

  constructor(opts: StoreOptions = {}) {
    super();
    this.url = opts.url ?? "/api/measurements";
    this.fetch = opts.fetch ?? ((...a) => fetch(...a));
    this.storage = opts.storage === undefined ? safeStorage() : opts.storage;
    this.debounce = opts.debounce ?? 400;
    this.retry = opts.retry ?? 3000;
  }

  private set(state: SaveState, message = ""): void {
    this.state = state;
    this.message = message;
    this.dispatchEvent(new Event("state"));
  }

  private readDraft(): Draft | null {
    try {
      const s = this.storage?.getItem(keyOf(this.id));
      return s ? (JSON.parse(s) as Draft) : null;
    } catch {
      return null;
    }
  }

  private writeDraft(d: Draft | null): void {
    try {
      if (d) this.storage?.setItem(keyOf(this.id), JSON.stringify(d));
      else this.storage?.removeItem(keyOf(this.id));
    } catch {
      // Storage full or blocked: the edit still saves while the server is reachable.
    }
  }

  /** The file, or the unsaved edits made on it; null, a blank home, when the file does not exist.
   * Edits made on an older file are a conflict. */
  async load(): Promise<Measurements | null> {
    const { doc, etag } = await this.fetchFile();
    this.etag = etag;
    const draft = this.readDraft();
    if (draft && draft.base === etag) {
      this.doc = draft.doc;
      this.set("pending", "unsaved edits restored");
      this.schedule(0);
      return draft.doc;
    }
    if (draft) {
      this.doc = draft.doc;
      this.set("conflict", "unsaved edits were made on an older file");
      return draft.doc;
    }
    if (!doc) {
      this.doc = null;
      this.set("new", "draw the first room to create it");
      return null;
    }
    this.doc = doc;
    this.set("saved");
    return doc;
  }

  private async fetchFile(): Promise<{ doc: Measurements | null; etag: string | null }> {
    const res = await this.fetch(this.url, { cache: "no-store" });
    this.home = res.headers.get("X-Floorplan-Home") ?? this.home;
    this.id = res.headers.get("X-Floorplan-Id") ?? this.id;
    if (res.status === 404) return { doc: null, etag: null };
    if (!res.ok) throw new Error(`GET ${this.url}: ${res.status}`);
    return { doc: (await res.json()) as Measurements, etag: res.headers.get("ETag") ?? "*" };
  }

  /** Records an edit and saves it shortly. */
  change(doc: Measurements): void {
    this.doc = doc;
    this.writeDraft({ doc, base: this.etag });
    if (this.state === "conflict") return;
    this.set("pending");
    this.schedule(this.debounce);
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.save(), ms);
  }

  /** Puts the current document. Resolves once the attempt ends, whatever its outcome. */
  async save(): Promise<void> {
    if (this.timer) clearTimeout(this.timer), (this.timer = null);
    if (this.inflight) await this.inflight;
    if (!this.doc || this.state === "conflict" || this.state === "saved" || this.state === "new") return;
    this.inflight = this.put(this.doc).finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async put(doc: Measurements): Promise<void> {
    const errors = schemaErrors(doc);
    if (errors.length) {
      this.set("error", `not saved: the document breaks measurements.schema.json: ${errors.slice(0, 3).join("; ")}`);
      return;
    }
    this.set("saving");
    let res: Response;
    try {
      res = await this.fetch(this.url, {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...(this.etag ? { "If-Match": this.etag } : { "If-None-Match": "*" }) },
        body: JSON.stringify(doc, null, 2) + "\n",
      });
    } catch {
      this.set("offline", "not saved: the server is unreachable; retrying");
      this.schedule(this.retry);
      return;
    }
    if (res.status === 409 || res.status === 412) {
      this.set("conflict", `${this.home || "the home"}'s measurements.json changed on disk since it was loaded`);
      return;
    }
    if (!res.ok) {
      this.set("error", `save failed: ${res.status} ${await res.text().catch(() => "")}`);
      return;
    }
    this.etag = res.headers.get("ETag") ?? ((await res.json()) as { etag: string }).etag;
    if (this.doc === doc) {
      this.writeDraft(null);
      this.set("saved");
    } else {
      this.writeDraft({ doc: this.doc!, base: this.etag });
      this.set("pending");
      this.schedule(0);
    }
  }

  /** Ends a conflict: `theirs` reloads the file and drops the edits; `mine` writes the edits over
   * it. Returns the document now current. */
  async resolve(choice: "theirs" | "mine"): Promise<Measurements | null> {
    const { doc, etag } = await this.fetchFile();
    this.etag = etag;
    if (choice === "theirs" || !this.doc) {
      this.doc = doc;
      this.writeDraft(null);
      this.set(doc ? "saved" : "new");
      return this.doc;
    }
    this.writeDraft({ doc: this.doc, base: etag });
    this.set("pending");
    await this.save();
    return this.doc;
  }

  /** Retries a save that failed on the network. */
  online(): void {
    if (this.state === "offline") this.schedule(0);
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}
