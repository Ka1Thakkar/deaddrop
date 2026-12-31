/**
 * The example app in a real Chrome: SQLite and the sync folder both live in
 * the browser's private file system, so this also runs the browser folder
 * store on real browser handles. Run with `npm run test:web`.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openSync } from "@deaddrop-sync/core";
import { nodeSqliteDriver } from "@deaddrop-sync/driver-node-sqlite";
import { DATASET, SCHEMA, TABLES_SQL } from "@deaddrop-sync/example-notes";
import { folderStore } from "@deaddrop-sync/store-folder";

let server: ViteDevServer;
let browser: Browser;
let context: BrowserContext;
let base: string;
let problems: string[];

beforeAll(async () => {
  server = await createServer({ root: fileURLToPath(new URL("..", import.meta.url)), server: { host: "127.0.0.1", port: 0 }, logLevel: "error" });
  await server.listen();
  base = server.resolvedUrls!.local[0]!;
  browser = await chromium.launch({ channel: "chrome" });
});
afterAll(async () => {
  await browser?.close();
  await server?.close();
});
beforeEach(async () => {
  problems = [];
  context = await browser.newContext();
  context.setDefaultTimeout(20_000);
});
afterEach(async () => {
  await context.close();
  expect(problems).toEqual([]);
});

async function openApp(device: string, query = "&private-folder"): Promise<Page> {
  const page = await context.newPage();
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") problems.push(message.text()); });
  await page.goto(`${base}?device=${device}${query}`);
  await page.locator("#add:enabled").waitFor();
  return page;
}

async function synced(page: Page): Promise<void> {
  await page.locator("#status").getByText("Synced at").waitFor();
}

async function addNote(page: Page, title: string, body: string): Promise<void> {
  const before = await page.locator("article").count();
  await page.locator("#add").click();
  await expect.poll(() => page.locator("article").count()).toBe(before + 1);
  // Wait for each save: the list is sorted by title, so the card may move after it.
  const id = await page.evaluate(() => document.activeElement!.closest("article")!.dataset["id"]!);
  const card = page.locator(`article[data-id="${id}"]`);
  await card.getByLabel("Title").fill(title);
  await card.getByLabel("Text").fill(body);
  await card.getByLabel("Text").blur();
}

const texts = (page: Page) => page.locator("article textarea").evaluateAll((all) => all.map((one) => (one as HTMLTextAreaElement).value).sort());
const sync = (page: Page) => page.locator("#sync-now").click();

describe("the web example", () => {
  it("keeps notes across a reload, without any folder", async () => {
    const page = await openApp("a", "");
    await addNote(page, "Groceries", "milk");
    await expect.poll(() => texts(page)).toEqual(["milk"]);
    await page.waitForTimeout(500);
    await page.reload();
    await expect.poll(() => texts(page)).toEqual(["milk"]);
  });

  it("syncs two devices, and keeps the text that loses", async () => {
    const [a, b] = [await openApp("a"), await openApp("b")];
    await synced(a);
    await addNote(a, "Shared", "first");
    await expect.poll(() => texts(b), { timeout: 20_000 }).toEqual(["first"]);

    // Both edit before either hears of the other's edit.
    await Promise.all([a, b].map((page, index) => page.getByLabel("Text").fill(`from ${index}`)));
    const kept = a.locator("#conflicts pre");
    await kept.waitFor();
    await b.locator("#conflicts pre").waitFor();
    const [winner] = await texts(a);
    expect([winner, await kept.textContent()].sort()).toEqual(["from 0", "from 1"]);
    await expect.poll(() => texts(b)).toEqual([winner]);

    await a.getByRole("button", { name: "Discard it" }).click();
    await expect.poll(() => a.locator("#conflicts pre").count()).toBe(0);
    await expect.poll(() => b.locator("#conflicts pre").count(), { timeout: 20_000 }).toBe(0);
  });

  it("never replaces another device's text that arrived while the user was typing", async () => {
    const [a, b] = [await openApp("a"), await openApp("b")];
    await addNote(a, "Shared", "first");
    await expect.poll(() => texts(b), { timeout: 20_000 }).toEqual(["first"]);
    // Typed, but not saved yet: no input event has reached the app.
    await b.getByLabel("Text").evaluate((field) => { (field as HTMLTextAreaElement).value = "typing"; });
    await a.getByLabel("Text").fill("changed on a");
    await b.getByText("Another device changed this to: changed on a").waitFor();
    await b.getByLabel("Text").fill("typing more");
    await b.waitForTimeout(1_000);
    expect(await texts(a)).toEqual(["changed on a"]);
    await b.getByRole("button", { name: "Keep mine" }).click();
    await expect.poll(() => texts(a), { timeout: 20_000 }).toEqual(["typing more"]);
    expect(await a.locator("#conflicts pre").count()).toBe(0);
  });

  it("offers to keep a note that another device deleted while the user was typing", async () => {
    const [a, b] = [await openApp("a"), await openApp("b")];
    await addNote(a, "Shared", "first");
    await expect.poll(() => texts(b), { timeout: 20_000 }).toEqual(["first"]);
    await b.getByLabel("Text").evaluate((field) => { (field as HTMLTextAreaElement).value = "typing"; });
    await a.getByRole("button", { name: "Delete" }).click();
    await b.getByText("Another device deleted this note").waitFor();
    await b.getByLabel("Text").fill("typing more");
    await b.getByRole("button", { name: "Keep the note" }).click();
    await expect.poll(() => texts(a), { timeout: 20_000 }).toEqual(["typing more"]);
    expect(await texts(b)).toEqual(["typing more"]);
    expect(await b.getByText("Another device deleted this note").count()).toBe(0);
    // The user's own Delete asks nothing, even with unsaved text.
    await b.getByLabel("Text").evaluate((field) => { (field as HTMLTextAreaElement).value = "never mind"; });
    await b.getByRole("button", { name: "Delete" }).click();
    await expect.poll(() => b.locator("article").count()).toBe(0);
  });

  it("saves steady typing, keeps it when another device deletes the note, and warns before losing any", async () => {
    const [a, b] = [await openApp("a"), await openApp("b")];
    await addNote(a, "Shared", "first");
    await expect.poll(() => texts(b), { timeout: 20_000 }).toEqual(["first"]);
    const sentence = " and a whole further sentence, typed steadily while the note is deleted elsewhere, for longer than a poll";
    await b.getByLabel("Text").focus();
    await b.keyboard.press("End");
    const typing = b.keyboard.type(sentence, { delay: 70 });
    await b.waitForTimeout(2_000);
    await a.getByRole("button", { name: "Delete" }).click();
    await typing;
    // Wherever the deletion landed, all that was typed into the note is on screen: kept, or waiting for an answer.
    await expect.poll(async () => {
      const shown = [...await texts(b), ...await b.locator("#conflicts pre").allTextContents()];
      return shown.some((text) => text.startsWith("first and a whole"));
    }, { timeout: 20_000 }).toBe(true);

    const page = await openApp("c");
    await synced(page);
    await expect.poll(() => page.locator("article").count()).toBe(0);
    await addNote(page, "Typed", "start");
    await page.waitForTimeout(500);
    await page.getByLabel("Text").focus();
    await page.keyboard.press("End");
    await page.keyboard.type(" steadily typed", { delay: 70 });
    let warnings = 0;
    page.on("dialog", (dialog) => { warnings += 1; void dialog.accept(); });
    await page.reload();
    const [after] = await texts(page).then(async (now) => (now.length > 0 ? now : (await page.locator("article").waitFor(), texts(page))));
    // At most the last 300 ms are unsaved, and only after a warning.
    expect(after!.startsWith("start steadily")).toBe(true);
    if (after !== "start steadily typed") expect(warnings).toBe(1);
    await page.getByLabel("Text").evaluate((field) => { (field as HTMLTextAreaElement).value = "unsaved"; });
    const before = warnings;
    await page.reload();
    expect(warnings).toBe(before + 1);
  });

  it("refuses a second tab of the same device", async () => {
    await openApp("a");
    const second = await context.newPage();
    await second.goto(`${base}?device=a&private-folder`);
    await second.locator("#status").getByText("already open in another tab").waitFor();
  });

  it("opens once the page before it lets go, as after a reload", async () => {
    const first = await openApp("a", "");
    const second = await context.newPage();
    await second.goto(`${base}?device=a`);
    await second.waitForTimeout(500);
    await first.close();
    await second.locator("#add:enabled").waitFor();
  });

  it("shares its files with a Node app, both ways", async () => {
    const folder = await mkdtemp(join(tmpdir(), "deaddrop-web-"));
    try {
      const page = await openApp("a");
      await synced(page);
      await addNote(page, "Web", "from the browser");
      await expect.poll(async () => (await browserFiles(page)).length, { timeout: 20_000 }).toBeGreaterThan(0);
      await page.waitForTimeout(500);
      await sync(page);
      await synced(page);
      for (const [path, bytes] of await browserFiles(page)) {
        await mkdir(dirname(join(folder, path)), { recursive: true });
        await writeFile(join(folder, path), Uint8Array.from(bytes));
      }

      const database = new DatabaseSync(":memory:");
      database.exec(TABLES_SQL);
      const store = folderStore(folder);
      const engine = await openSync({
        db: nodeSqliteDriver(database), store, schema: SCHEMA, dataset: DATASET,
        random: { bytes: (length) => crypto.getRandomValues(new Uint8Array(length)) },
      });
      await engine.sync();
      expect(database.prepare("SELECT title, body FROM notes").all()).toEqual([{ title: "Web", body: "from the browser" }]);
      database.exec("INSERT INTO notes (id, title, body) VALUES ('node', 'Node', 'from Node')");
      await engine.sync();

      const files = await Promise.all((await store.list("deaddrop/")).map(async (key) => [key, [...await readFile(join(folder, key))]] as const));
      await page.evaluate(writeFiles, files);
      await sync(page);
      await expect.poll(() => texts(page), { timeout: 20_000 }).toEqual(["from Node", "from the browser"]);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

describe("the browser folder store on Chrome's own handles", () => {
  it("meets the rules its fake handles assume", async () => {
    const page = await openApp("a", "");
    const module = `/@fs${createRequire(import.meta.url).resolve("@deaddrop-sync/store-folder/browser")}`;
    // Vitest rewrites `import()` in this file, so the page loads the module from a script of its own.
    await page.addScriptTag({ type: "module", content: `import { browserFolderStore } from ${JSON.stringify(module)}; window.browserFolderStore = browserFolderStore;` });
    await page.waitForFunction(() => "browserFolderStore" in window);
    const seen = await page.evaluate(async () => {
      const { browserFolderStore } = window as unknown as typeof import("@deaddrop-sync/store-folder/browser");
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("rules", { create: true });
      const store = browserFolderStore(root);
      const names = ["0-0 (conflicted copy).seg", "café.seg", "a+b=c&d.seg", "100%25.seg", "~tilde.seg"];
      await Promise.all(names.map((name, index) => store.put(`p/deep/${name}`, new Uint8Array([index]))));
      const listed = await store.list("p/");
      const read = await Promise.all(names.map(async (name) => [...(await store.get(`p/deep/${name}`))!]));
      await store.put("p/deep/café.seg", new Uint8Array([9, 9]));
      const replaced = [...(await store.get("p/deep/café.seg"))!];
      // What a tab closed in the middle of a write leaves behind.
      const interrupted = await (await root.getDirectoryHandle("p")).getFileHandle("cut.seg", { create: true });
      const writing = await interrupted.createWritable();
      await writing.write(new Uint8Array([1]));
      const cut = [(await interrupted.getFile()).size, await store.get("p/cut.seg")];
      await writing.abort();
      await store.delete("p/deep/café.seg");
      await store.delete("p/deep/café.seg");
      const absent = [await store.get("p/deep/café.seg"), await store.get("no/such.seg"), (await store.list("no/")).length];
      await (await navigator.storage.getDirectory()).removeEntry("rules", { recursive: true });
      const codes = await Promise.all([() => store.list("p/"), () => store.get("p/x"), () => store.put("p/x", new Uint8Array([1])), () => store.delete("p/x")]
        .map((action) => action().then(() => "no error", (error: { code?: string }) => error.code)));
      return { names, listed: listed.sort(), read, replaced, cut, absent, codes };
    });
    expect(seen.listed).toEqual(seen.names.map((name) => `p/deep/${name}`).sort());
    expect(seen.read).toEqual([[0], [1], [2], [3], [4]]);
    expect(seen.replaced).toEqual([9, 9]);
    expect(seen.cut).toEqual([0, undefined]);
    expect(seen.absent).toEqual([undefined, undefined, 0]);
    expect(seen.codes).toEqual(Array(4).fill("DEADDROP_UNREACHABLE"));
  });
});

/** Every file of the shared folder, by path. */
function browserFiles(page: Page): Promise<[string, number[]][]> {
  return page.evaluate(async () => {
    const files: [string, number[]][] = [];
    const walk = async (directory: FileSystemDirectoryHandle, path: string) => {
      for await (const [name, handle] of directory.entries()) {
        if (handle.kind === "directory") await walk(handle as FileSystemDirectoryHandle, `${path}${name}/`);
        else files.push([path + name, [...new Uint8Array(await (await (handle as FileSystemFileHandle).getFile()).arrayBuffer())]]);
      }
    };
    await walk(await (await navigator.storage.getDirectory()).getDirectoryHandle("shared", { create: true }), "");
    return files;
  });
}

async function writeFiles(files: readonly (readonly [string, readonly number[]])[]): Promise<void> {
  const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("shared");
  for (const [path, bytes] of files) {
    const parts = path.split("/");
    let directory = root;
    for (const part of parts.slice(0, -1)) directory = await directory.getDirectoryHandle(part, { create: true });
    const writable = await (await directory.getFileHandle(parts.at(-1)!, { create: true })).createWritable();
    await writable.write(Uint8Array.from(bytes));
    await writable.close();
  }
}
