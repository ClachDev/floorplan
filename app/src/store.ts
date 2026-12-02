// Saves measurements.json through the dev server. Unsaved edits wait in localStorage until a
// save succeeds, and are retried after a network loss.

import type { Measurements } from "@floorplan/editor";

export type SaveState = "loading" | "saved" | "pending" | "saving" | "offline" | "conflict" | "error";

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
  /** ETag of the file the edits were made on. */
  base: string | null;
}

const KEY = "floorplan-editor:unsaved";

export class MeasurementsStore extends EventTarget {
  state: SaveState = "loading";
  message = "";
  etag: string | null = null;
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
      const s = this.storage?.getItem(KEY);
      return s ? (JSON.parse(s) as Draft) : null;
    } catch {
      return null;
    }
  }

  private writeDraft(d: Draft | null): void {
    try {
      if (d) this.storage?.setItem(KEY, JSON.stringify(d));
      else this.storage?.removeItem(KEY);
    } catch {
      // Storage full or blocked: the edit still saves while the server is reachable.
    }
  }

  /** The file, or the unsaved edits made on it. Edits made on an older file are a conflict. */
  async load(): Promise<Measurements> {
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
    this.doc = doc;
    this.set("saved");
    return doc;
  }

  private async fetchFile(): Promise<{ doc: Measurements; etag: string }> {
    const res = await this.fetch(this.url, { cache: "no-store" });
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
    if (!this.doc || this.state === "conflict" || this.state === "saved") return;
    this.inflight = this.put(this.doc).finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async put(doc: Measurements): Promise<void> {
    this.set("saving");
    let res: Response;
    try {
      res = await this.fetch(this.url, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "If-Match": this.etag ?? "*" },
        body: JSON.stringify(doc, null, 2) + "\n",
      });
    } catch {
      this.set("offline", "not saved: the server is unreachable; retrying");
      this.schedule(this.retry);
      return;
    }
    if (res.status === 409) {
      this.set("conflict", "measurements.json changed on disk since it was loaded");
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
  async resolve(choice: "theirs" | "mine"): Promise<Measurements> {
    const { doc, etag } = await this.fetchFile();
    this.etag = etag;
    if (choice === "theirs" || !this.doc) {
      this.doc = doc;
      this.writeDraft(null);
      this.set("saved");
      return doc;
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
