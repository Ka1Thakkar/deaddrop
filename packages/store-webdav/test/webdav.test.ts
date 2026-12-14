import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ByobError } from "@byob-sync/core";
import { describeBlobStore } from "@byob-sync/conformance";
import { webdavStore } from "@byob-sync/store-webdav";
import { startFakeWebdav, type Dialect, type FakeWebdav } from "./fake-webdav.ts";

for (const dialect of ["nextcloud", "apache", "plain"] satisfies Dialect[]) {
  describeBlobStore(`webdav (in-process fake, ${dialect} answers)`, async () => {
    const fake = await startFakeWebdav({ dialect });
    const store = webdavStore({ url: `${fake.url}byob-data/`, username: fake.username, password: fake.password });
    return { store, cleanup: () => fake.close() };
  }, { manyKeys: 120 });
}

describe("webdavStore", () => {
  let fake: FakeWebdav;
  beforeAll(async () => { fake = await startFakeWebdav(); });
  afterAll(() => fake.close());
  const code = async (promise: Promise<unknown>) => {
    try { await promise; } catch (error) { return error instanceof ByobError ? error.code : `not coded: ${String(error)}`; }
    return "no error";
  };

  it("creates each missing folder once, then writes into it directly", async () => {
    const store = webdavStore({ url: `${fake.url}once/`, username: fake.username, password: fake.password });
    await store.put("byob/v1/ds/sites/s1/seg/1.seg", new Uint8Array([1]));
    fake.requests.length = 0;
    await store.put("byob/v1/ds/sites/s1/seg/2.seg", new Uint8Array([2]));
    expect(fake.requests.map((request) => request.method)).toEqual(["PUT"]);
    expect(fake.files.get("/remote.php/dav/files/alice/once/byob/v1/ds/sites/s1/seg/2.seg")).toEqual(new Uint8Array([2]));
  });

  it("recreates a folder someone deleted since it last wrote there", async () => {
    const store = webdavStore({ url: `${fake.url}again/`, username: fake.username, password: fake.password });
    await store.put("a/b/1.seg", new Uint8Array([1]));
    await fake.removeFolder("/remote.php/dav/files/alice/again/a/");
    await store.put("a/b/2.seg", new Uint8Array([2]));
    expect(await store.list("a/")).toEqual(["a/b/2.seg"]);
  });

  it("reports refused credentials as BYOB_AUTH", async () => {
    const store = webdavStore({ url: fake.url, username: fake.username, password: "wrong" });
    expect(await code(store.get("x"))).toBe("BYOB_AUTH");
    expect(await code(store.list("x/"))).toBe("BYOB_AUTH");
  });

  it("reports server errors as BYOB_UNREACHABLE and an unreachable server likewise", async () => {
    const store = webdavStore({ url: fake.url, username: fake.username, password: fake.password });
    fake.failNext(502);
    expect(await code(store.list("x/"))).toBe("BYOB_UNREACHABLE");
    const closed = await startFakeWebdav();
    await closed.close();
    expect(await code(webdavStore({ url: closed.url, username: "a", password: "b" }).get("x"))).toBe("BYOB_UNREACHABLE");
  });
});
