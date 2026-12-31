import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DeaddropError } from "@deaddrop-sync/core";
import { describeBlobStore } from "@deaddrop-sync/conformance";
import { webdavStore } from "@deaddrop-sync/store-webdav";
import { startFakeWebdav, type Dialect, type FakeWebdav } from "./fake-webdav.ts";

for (const dialect of ["nextcloud", "apache", "plain"] satisfies Dialect[]) {
  describeBlobStore(`webdav (in-process fake, ${dialect} answers)`, async () => {
    const fake = await startFakeWebdav({ dialect });
    const store = webdavStore({ url: `${fake.url}deaddrop-data/`, username: fake.username, password: fake.password });
    return { store, cleanup: () => fake.close() };
  }, { manyKeys: 120 });
}

describe("webdavStore", () => {
  let fake: FakeWebdav;
  beforeAll(async () => { fake = await startFakeWebdav(); });
  afterAll(() => fake.close());
  const code = async (promise: Promise<unknown>) => {
    try { await promise; } catch (error) { return error instanceof DeaddropError ? error.code : `not coded: ${String(error)}`; }
    return "no error";
  };

  it("creates each missing folder once, then writes into it directly", async () => {
    const store = webdavStore({ url: `${fake.url}once/`, username: fake.username, password: fake.password });
    await store.put("deaddrop/v1/ds/sites/s1/seg/1.seg", new Uint8Array([1]));
    fake.requests.length = 0;
    await store.put("deaddrop/v1/ds/sites/s1/seg/2.seg", new Uint8Array([2]));
    expect(fake.requests.map((request) => request.method)).toEqual(["PUT"]);
    expect(fake.files.get("/remote.php/dav/files/alice/once/deaddrop/v1/ds/sites/s1/seg/2.seg")).toEqual(new Uint8Array([2]));
  });

  it("recreates a folder someone deleted since it last wrote there", async () => {
    const store = webdavStore({ url: `${fake.url}again/`, username: fake.username, password: fake.password });
    await store.put("a/b/1.seg", new Uint8Array([1]));
    await fake.removeFolder("/remote.php/dav/files/alice/again/a/");
    await store.put("a/b/2.seg", new Uint8Array([2]));
    expect(await store.list("a/")).toEqual(["a/b/2.seg"]);
  });

  it("reports refused credentials as DEADDROP_AUTH", async () => {
    const store = webdavStore({ url: fake.url, username: fake.username, password: "wrong" });
    expect(await code(store.get("x"))).toBe("DEADDROP_AUTH");
    expect(await code(store.list("x/"))).toBe("DEADDROP_AUTH");
  });

  it("reports server errors as DEADDROP_UNREACHABLE and an unreachable server likewise", async () => {
    const store = webdavStore({ url: fake.url, username: fake.username, password: fake.password });
    fake.failNext(502);
    expect(await code(store.list("x/"))).toBe("DEADDROP_UNREACHABLE");
    const closed = await startFakeWebdav();
    await closed.close();
    expect(await code(webdavStore({ url: closed.url, username: "a", password: "b" }).get("x"))).toBe("DEADDROP_UNREACHABLE");
  });

  const answering = (respond: () => Response) =>
    webdavStore({ url: "https://cloud.example.com/dav/files/alice/deaddrop/", fetch: async () => respond() });

  it("fails a listing whose entries all lie outside its folder, instead of finding nothing", async () => {
    const listing = (...hrefs: string[]) => () => new Response(
      `<d:multistatus xmlns:d="DAV:">${hrefs.map((href) => `<d:response><d:href>${href}</d:href></d:response>`).join("")}</d:multistatus>`, { status: 207 });
    expect(await code(answering(listing("/dav/files/Alice/deaddrop/", "/dav/files/Alice/deaddrop/a.seg")).list(""))).toBe("DEADDROP_STORAGE");
    // The folder itself may come back without its slash.
    expect(await answering(listing("/dav/files/alice/deaddrop")).list("")).toEqual([]);
  });

  it("reports a body cut off halfway, and a locked file, as DEADDROP_UNREACHABLE", async () => {
    const cut = (status: number) => () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError("terminated")); } }), { status });
    expect(await code(answering(cut(200)).get("x"))).toBe("DEADDROP_UNREACHABLE");
    expect(await code(answering(cut(207)).list(""))).toBe("DEADDROP_UNREACHABLE");
    expect(await code(answering(() => new Response("", { status: 423 })).put("x", new Uint8Array([1])))).toBe("DEADDROP_UNREACHABLE");
  });

  it("refuses a URL with credentials in it, without repeating them", () => {
    let message = "";
    try { webdavStore({ url: "https://me:hunter2@cloud.example.com/dav/" }); } catch (error) { message = String(error); }
    expect(message).toContain("username and password");
    expect(message).not.toContain("hunter2");
  });
});
