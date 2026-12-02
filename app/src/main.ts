import "@floorplan/editor";
import type { FloorplanEditor, Measurements } from "@floorplan/editor";
import { MeasurementsStore } from "./store.js";

const editor = document.querySelector("floorplan-editor") as FloorplanEditor;
const status = document.querySelector("#save") as HTMLElement;
const fileName = document.querySelector("#file") as HTMLElement;
const actions = document.querySelector("#conflict") as HTMLElement;
const store = new MeasurementsStore();

const LABELS: Record<string, string> = {
  loading: "loading…",
  new: "new file",
  saved: "saved",
  pending: "unsaved",
  saving: "saving…",
  offline: "offline",
  conflict: "conflict",
  error: "error",
};

store.addEventListener("state", () => {
  fileName.textContent = store.file;
  status.textContent = store.message ? `${LABELS[store.state]}: ${store.message}` : LABELS[store.state];
  status.dataset.state = store.state;
  actions.hidden = store.state !== "conflict";
});

editor.assets = {
  url: (path) => `/files/${path}`,
  async upload(file) {
    const res = await fetch(`/api/files?name=${encodeURIComponent(file.name)}`, { method: "PUT", body: file });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    return ((await res.json()) as { path: string }).path;
  },
};

editor.addEventListener("measurements-change", (e) => store.change((e as CustomEvent<{ measurements: Measurements }>).detail.measurements));

for (const button of actions.querySelectorAll("button")) {
  button.addEventListener("click", async () => {
    editor.measurements = await store.resolve(button.dataset.choice as "theirs" | "mine");
  });
}

window.addEventListener("online", () => store.online());
window.addEventListener("beforeunload", (e) => {
  if (store.state === "pending" || store.state === "saving") e.preventDefault();
});

try {
  editor.measurements = await store.load();
} catch (e) {
  status.textContent = `cannot load ${store.file || "the measurements file"}: ${(e as Error).message}`;
  status.dataset.state = "error";
}
