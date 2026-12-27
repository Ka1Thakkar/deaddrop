import type { Conflict } from "@byob-sync/core";
import type { Note, NoteField } from "@byob-sync/example-notes";
import { askPermission, canPickFolder, pickFolder, savedFolder } from "./folder.ts";
import type { Calls, Message, Status, View } from "./protocol.ts";

const params = new URLSearchParams(location.search);
/** `?device=b` opens a second database, to try two devices in one browser. */
const device = (params.get("device") ?? "main").replace(/[^a-z0-9]/gi, "");

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const [status, notes, conflicts] = [element("status"), element("notes"), element("conflicts")];
const [add, chooseFolder, reconnect, syncNow] = ["add", "folder", "reconnect", "sync-now"].map((id) => element<HTMLButtonElement>(id)) as
  [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement, HTMLButtonElement];

const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
const waiting = new Map<number, { resolve: (value: never) => void; reject: (error: Error) => void }>();
let nextId = 0;

function call<K extends keyof Calls>(method: K, ...args: Parameters<Calls[K]>): Promise<ReturnType<Calls[K]>> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject });
    worker.postMessage({ id, method, args });
  });
}

worker.addEventListener("message", ({ data }: MessageEvent<Message>) => {
  if (data.type === "status") showStatus(data.status);
  else if (data.type === "changed") void attempt(render);
  else {
    const call = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.type === "result") call?.resolve(data.value as never);
    else call?.reject(new Error(data.message));
  }
});

function say(text: string, error = false): void {
  status.textContent = text;
  status.classList.toggle("error", error);
}

function showStatus(next: Status): void {
  reconnect.hidden = !(next.kind === "failed" && next.code === "BYOB_AUTH");
  if (next.kind === "syncing") say("Syncing…");
  else if (next.kind === "synced") say(`Synced at ${new Date(next.at).toLocaleTimeString()}`);
  else say(`Not synced: ${next.message} Trying again in ${Math.ceil(next.retryInMs / 1000)} s.`, true);
}

async function attempt(action: () => Promise<unknown>): Promise<void> {
  try {
    await action();
  } catch (error) {
    say(error instanceof Error ? error.message : String(error), true);
  }
}

function button(label: string, action: () => Promise<unknown>): HTMLButtonElement {
  const created = document.createElement("button");
  created.textContent = label;
  created.addEventListener("click", () => void attempt(async () => { await action(); await render(); }));
  return created;
}

/** A text field that saves what is typed, and never over a change the user has not seen. */
class Field {
  readonly #id: string;
  readonly #field: NoteField;
  readonly #input: HTMLInputElement | HTMLTextAreaElement;
  readonly #notice = document.createElement("div");
  /** The saved text this field shows, or that its edit started from. */
  #shown: string;
  /** What another device wrote while the user was typing. */
  #theirs: string | undefined;
  #saving: Promise<void> = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(note: Note, field: NoteField, input: HTMLInputElement | HTMLTextAreaElement) {
    this.#id = note.id;
    this.#field = field;
    this.#input = input;
    this.#shown = note[field];
    input.value = note[field];
    input.addEventListener("input", () => {
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => this.#save(), 300);
    });
    input.addEventListener("change", () => this.#save());
  }

  get elements(): HTMLElement[] {
    return [this.#input, this.#notice];
  }

  /** The database holds `text` now. */
  update(text: string): void {
    if (text === this.#shown) return;
    if (this.#input.value === this.#shown) {
      this.#shown = text;
      this.#input.value = text;
      return;
    }
    if (this.#input.value === text) {
      this.#take(text);
      return;
    }
    this.#theirs = text;
    const message = document.createElement("p");
    message.textContent = `Another device changed this to: ${text || "(empty)"}`;
    const mine = document.createElement("button");
    mine.textContent = "Keep mine";
    mine.addEventListener("click", () => {
      this.#take(text);
      this.#save();
    });
    const theirs = document.createElement("button");
    theirs.textContent = "Use theirs";
    theirs.addEventListener("click", () => {
      this.#input.value = text;
      this.#take(text);
    });
    this.#notice.className = "kept";
    this.#notice.replaceChildren(message, mine, " ", theirs);
  }

  #take(text: string): void {
    this.#shown = text;
    this.#theirs = undefined;
    this.#notice.className = "";
    this.#notice.replaceChildren();
  }

  #save(): void {
    clearTimeout(this.#timer);
    this.#saving = this.#saving.then(() => attempt(async () => {
      const text = this.#input.value;
      if (this.#theirs !== undefined || text === this.#shown) return;
      if (await call("save", this.#id, this.#field, this.#shown, text)) this.#shown = text;
      else await render();
    }));
  }
}

interface Card {
  readonly root: HTMLElement;
  readonly fields: Readonly<Record<NoteField, Field>>;
  readonly pinned: HTMLInputElement;
}

const cards = new Map<string, Card>();

function createCard(note: Note): Card {
  const root = document.createElement("article");
  root.dataset["id"] = note.id;
  const title = document.createElement("input");
  title.type = "text";
  title.placeholder = "Title";
  title.ariaLabel = "Title";
  const body = document.createElement("textarea");
  body.placeholder = "Write something";
  body.ariaLabel = "Text";
  const fields = { title: new Field(note, "title", title), body: new Field(note, "body", body) };
  const pinned = document.createElement("input");
  pinned.type = "checkbox";
  pinned.addEventListener("change", () => void attempt(async () => { await call("pin", note.id, pinned.checked); await render(); }));
  const label = document.createElement("label");
  label.append(pinned, " Pinned");
  const row = document.createElement("div");
  row.className = "row";
  row.append(label, button("Delete", () => call("remove", note.id)));
  root.append(...fields.title.elements, ...fields.body.elements, row);
  return { root, fields, pinned };
}

function keptVersion(conflict: Conflict): HTMLElement {
  const root = document.createElement("div");
  root.className = "kept";
  const text = document.createElement("pre");
  text.textContent = String(conflict.value);
  root.append(conflict.deleted ? "A note was deleted on one device while another wrote this text:" : "Two devices changed a note at the same time. This text was not used:", text,
    button("Use this text", () => call("settle", conflict, true)), " ", button("Discard it", () => call("settle", conflict, false)));
  return root;
}

let rendering: Promise<void> = Promise.resolve();

/** Show what the database holds. One at a time, so an older view never replaces a newer one. */
function render(): Promise<void> {
  const done = rendering.then(async () => show(await call("view")));
  rendering = done.catch(() => undefined);
  return done;
}

function show(view: View): void {
  const present = new Set(view.notes.map((note) => note.id));
  for (const [id, card] of cards) {
    if (present.has(id)) continue;
    card.root.remove();
    cards.delete(id);
  }
  view.notes.forEach((note, index) => {
    let card = cards.get(note.id);
    if (!card) {
      card = createCard(note);
      cards.set(note.id, card);
    }
    card.fields.title.update(note.title);
    card.fields.body.update(note.body);
    card.pinned.checked = note.pinned;
    // Moving an element takes the focus from it, so leave the one being edited.
    const place = notes.children[index];
    if (place !== card.root && !(card.root.isConnected && card.root.contains(document.activeElement))) notes.insertBefore(card.root, place ?? null);
  });
  notes.querySelector(".empty")?.remove();
  if (view.notes.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "No notes yet.";
    notes.append(empty);
  }
  conflicts.hidden = view.conflicts.length === 0;
  conflicts.replaceChildren(...view.conflicts.map(keptVersion));
}

/** The folder in use, or the one from the last visit that needs permission again. */
let current: FileSystemDirectoryHandle | undefined;

async function connect(folder: FileSystemDirectoryHandle): Promise<void> {
  current = folder;
  await call("connect", folder);
  reconnect.hidden = true;
  syncNow.hidden = false;
  chooseFolder.textContent = "Change folder";
  await render();
}

async function start(): Promise<void> {
  await call("open", device);
  add.disabled = false;
  await render();
  add.addEventListener("click", () => void attempt(async () => {
    const id = await call("add");
    await render();
    cards.get(id)?.root.querySelector("input")?.focus();
  }));
  syncNow.addEventListener("click", () => void attempt(() => call("syncNow")));

  if (params.has("private-folder")) {
    // A folder only this browser sees: for tests, and to try two devices side by side.
    await connect(await (await navigator.storage.getDirectory()).getDirectoryHandle("shared", { create: true }));
    return;
  }
  if (!canPickFolder) {
    say("Notes are saved in this browser. Syncing through a folder needs Chrome or Edge.");
    return;
  }
  chooseFolder.hidden = false;
  chooseFolder.addEventListener("click", () => void attempt(async () => {
    const folder = await pickFolder(device);
    if (folder) await connect(folder);
  }));
  reconnect.addEventListener("click", () => void attempt(async () => {
    if (current && await askPermission(current)) await connect(current);
  }));
  const saved = await savedFolder(device);
  if (!saved) {
    say("Saved in this browser only. Choose a folder to sync, such as one in Dropbox or iCloud Drive.");
    return;
  }
  current = saved.folder;
  if (saved.allowed) return connect(saved.folder);
  say(`Not syncing: allow access to “${saved.folder.name}” again.`);
  reconnect.hidden = false;
}

void attempt(start);
