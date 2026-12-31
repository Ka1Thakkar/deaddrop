import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeaddropError, lww, openSync, startSyncLoop, validateTarget, type Timer } from "@deaddrop-sync/core";
import { describeBlobStore } from "@deaddrop-sync/conformance";
import { nodeSqliteDriver } from "@deaddrop-sync/driver-node-sqlite";
import { convexStore } from "@deaddrop-sync/store-convex";
import { startDeployment } from "./deployment.ts";

const syncKey = "correct horse battery staple, at length";
const url = "https://happy-otter-123.convex.cloud";
beforeEach(() => { vi.stubEnv("DEADDROP_SYNC_KEY", syncKey); });
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describeBlobStore("convex (convex-test)", () => {
  const { fetch } = startDeployment();
  return { store: convexStore({ url, syncKey, fetch }) };
});

describe("convexStore", () => {
  const open = () => {
    const deployment = startDeployment();
    return { deployment, store: convexStore({ url, syncKey, fetch: deployment.fetch, connect: deployment.connect }) };
  };
  const code = async (promise: Promise<unknown>) => {
    try { await promise; } catch (error) { return error instanceof DeaddropError ? error.code : `not coded: ${String(error)}`; }
    return "no error";
  };
  const message = (promise: Promise<unknown>) => promise.then(() => "", (error: Error) => error.message);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const filled = (length: number, byte: number) => new Uint8Array(length).fill(byte);
  const digest = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).join();

  it("refuses every function without the right sync key", async () => {
    const { deployment } = open();
    const store = convexStore({ url, syncKey: "wrong", fetch: deployment.fetch });
    const large = filled(1_000_001, 1);
    for (const attempt of [store.put("a", filled(1, 1)), store.put("a", large), store.get("a"), store.list(""), store.delete("a")]) {
      expect(await code(attempt)).toBe("DEADDROP_AUTH");
    }
    // The later steps of an upload and the live query, which the store never reached.
    const bytes = { $bytes: "" };
    for (const [kind, name, args] of [
      ["mutation", "append", { object: "x", index: 0, bytes }], ["mutation", "commit", { object: "x", key: "a", size: 0 }],
      ["query", "chunk", { object: "x", index: 0 }], ["query", "latest", {}],
    ] as const) {
      const response = await deployment.fetch(`${url}/api/${kind}`, {
        method: "POST", body: JSON.stringify({ path: `deaddrop:${name}`, args: [{ ...args, syncKey: "wrong" }] }),
      });
      expect(await response.json(), name).toMatchObject({ status: "error", errorData: { code: "DEADDROP_AUTH" } });
    }
    expect(await deployment.count()).toEqual({ objects: 0, chunks: 0 });
  });

  it("refuses everyone while the deployment has no key, or one too short to be safe", async () => {
    const { store } = open();
    for (const configured of [undefined, "", "short"]) {
      vi.stubEnv("DEADDROP_SYNC_KEY", configured);
      expect(await code(store.list(""))).toBe("DEADDROP_AUTH");
      expect(await message(store.list(""))).toContain("DEADDROP_SYNC_KEY");
    }
    vi.stubEnv("DEADDROP_SYNC_KEY", "short");
    expect(await code(convexStore({ url, syncKey: "short", fetch: startDeployment().fetch }).list(""))).toBe("DEADDROP_AUTH");
  });

  it("keeps a large file invisible until all of it has arrived", async () => {
    const { deployment, store } = open();
    await store.put("big", filled(10, 1));
    const seen: unknown[] = [];
    const reader = convexStore({ url, syncKey, fetch: deployment.fetch });
    let watching = false;
    deployment.hooks.before = async (path) => {
      if (watching || !["deaddrop:append", "deaddrop:commit"].includes(path)) return;
      watching = true;
      seen.push((await reader.get("big"))?.length, await reader.list(""));
      watching = false;
    };
    await store.put("big", filled(2_500_000, 2));
    expect(seen).toEqual(Array(4).fill([10, ["big"]]).flat());
    expect((await store.get("big"))?.length).toBe(2_500_000);
  });

  it("sends only the part of a buffer that a view covers", async () => {
    const { store } = open();
    await store.put("view", new Uint8Array([9, 1, 2, 9]).subarray(1, 3));
    expect(await store.get("view")).toEqual(new Uint8Array([1, 2]));
    await store.put("empty", new Uint8Array());
    expect(await store.get("empty")).toEqual(new Uint8Array());
  });

  it("reads one whole version of a file that is replaced during the read", async () => {
    const { deployment, store } = open();
    await store.put("big", filled(2_500_000, 1));
    const writer = convexStore({ url, syncKey, fetch: deployment.fetch });
    let replaced = false;
    deployment.hooks.before = async (path) => {
      if (path !== "deaddrop:chunk" || replaced) return;
      replaced = true;
      await writer.put("big", filled(1_500_000, 2));
    };
    const read = await store.get("big");
    expect(read?.length).toBe(1_500_000);
    expect(await digest(read!)).toBe(await digest(filled(1_500_000, 2)));
  });

  it("frees every chunk of a replaced or deleted file", async () => {
    const { deployment, store } = open();
    await store.put("big", filled(6_500_000, 1));
    expect(await deployment.count()).toEqual({ objects: 1, chunks: 7 });
    await store.put("big", filled(1, 1));
    await vi.waitFor(async () => expect(await deployment.count()).toEqual({ objects: 1, chunks: 1 }));
    await store.delete("big");
    expect(await deployment.count()).toEqual({ objects: 0, chunks: 0 });
  });

  it("frees an upload that was abandoned, after a day, and leaves finished ones alone", async () => {
    vi.useFakeTimers();
    const { deployment, store } = open();
    await store.put("done", filled(1_500_000, 1));
    deployment.hooks.before = async (path) => { if (path === "deaddrop:commit") throw new TypeError("connection lost"); };
    expect(await code(store.put("abandoned", filled(1_500_000, 1)))).toBe("DEADDROP_UNREACHABLE");
    expect(await deployment.count()).toEqual({ objects: 2, chunks: 4 });
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000 + 1);
    await deployment.backend.finishInProgressScheduledFunctions();
    expect(await deployment.count()).toEqual({ objects: 1, chunks: 2 });
    expect(await store.list("")).toEqual(["done"]);
  });

  it("lists past one page of a thousand keys", async () => {
    const { store } = open();
    const keys = Array.from({ length: 2_001 }, (_, index) => `p/${String(index).padStart(5, "0")}`);
    for (const key of [...keys, "o/before", "q/after"]) await store.put(key, filled(1, 1));
    expect(await store.list("p/")).toEqual(keys);
  });

  it("reports writes to a watcher until it stops", async () => {
    const { deployment, store } = open();
    let heard = 0;
    const unwatch = store.watch(() => { heard += 1; });
    await settle();
    expect(heard).toBe(1);
    await store.put("a", filled(1, 1));
    expect(heard).toBe(2);
    await store.put("a", filled(1, 2));
    expect(heard).toBe(3);
    // An upload in progress is not a change yet: one call for the whole of it.
    await store.put("big", filled(1_500_000, 1));
    expect(heard).toBe(4);
    unwatch();
    await store.put("b", filled(1, 1));
    expect(heard).toBe(4);
    expect(deployment.subscriptions.size).toBe(0);
  });

  it("codes network failures, throttling and server errors as DEADDROP_UNREACHABLE, and missing functions as DEADDROP_STORAGE", async () => {
    const { deployment, store } = open();
    deployment.failNext(new TypeError("fetch failed"));
    expect(await code(store.get("a"))).toBe("DEADDROP_UNREACHABLE");
    for (const status of [429, 500, 503]) {
      deployment.failNext(new Response("busy", { status }));
      expect(await code(store.put("a", filled(1, 1)))).toBe("DEADDROP_UNREACHABLE");
    }
    expect(await code(convexStore({ url, syncKey, module: "elsewhere", fetch: deployment.fetch }).get("a"))).toBe("DEADDROP_STORAGE");
  });

  it("passes the setup screen's probe", async () => {
    const report = await validateTarget({ store: open().store, random: { bytes: (length) => crypto.getRandomValues(new Uint8Array(length)) } });
    expect(report).toEqual({ readAfterWrite: true, listAfterWrite: true, deleteVisible: true });
  });

  it("carries an edit between two devices as it happens, without polling, then goes quiet", async () => {
    const deployment = startDeployment();
    const never: Timer = { set: () => () => {} };
    const random = { bytes: (length: number) => crypto.getRandomValues(new Uint8Array(length)) };
    const device = async () => {
      const store = convexStore({ url, syncKey, fetch: deployment.fetch, connect: deployment.connect });
      const database = new DatabaseSync(":memory:");
      database.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT)");
      const engine = await openSync({ db: nodeSqliteDriver(database), store, schema: { notes: { pk: "id", columns: { body: lww() } } }, dataset: "live", random });
      const loop = startSyncLoop({ engine, timer: never, random, watch: store.watch });
      return { database, loop, body: () => database.prepare("SELECT body FROM notes WHERE id = 'n'").get()?.["body"] };
    };
    const a = await device();
    const b = await device();
    await settle();

    a.database.exec("INSERT INTO notes VALUES ('n', 'from A')");
    a.loop.syncNow();
    await vi.waitFor(() => expect(b.body()).toBe("from A"));
    b.database.exec("UPDATE notes SET body = 'from B'");
    b.loop.syncNow();
    await vi.waitFor(() => expect(a.body()).toBe("from B"));

    // Convex also tells a device about its own writes, which must not keep either one syncing.
    await settle();
    const calls = deployment.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(deployment.calls.length).toBe(calls);
    await Promise.all([a.loop.stop(), b.loop.stop()]);
  });

  it("reports an answer cut off halfway as DEADDROP_UNREACHABLE", async () => {
    const { deployment, store } = open();
    deployment.failNext(new Response(new ReadableStream({ start(controller) { controller.error(new TypeError("terminated")); } })));
    expect(await code(store.get("a"))).toBe("DEADDROP_UNREACHABLE");
  });
});
