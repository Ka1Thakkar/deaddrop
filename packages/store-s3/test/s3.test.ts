import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ByobError } from "@byob-sync/core";
import { describeBlobStore } from "@byob-sync/conformance";
import { s3Store } from "@byob-sync/store-s3";
import { startFakeS3, type FakeS3 } from "./fake-s3.ts";

describeBlobStore("s3 (in-process fake)", async () => {
  const fake = await startFakeS3({ pageSize: 100 });
  const store = s3Store({ endpoint: fake.endpoint, bucket: fake.bucket, region: fake.region, credentials: fake.credentials });
  return { store, cleanup: () => fake.close() };
}, { manyKeys: 250 });

describe("s3Store", () => {
  let fake: FakeS3;
  beforeAll(async () => { fake = await startFakeS3(); });
  afterAll(() => fake.close());
  const code = async (promise: Promise<unknown>) => {
    try { await promise; } catch (error) { return error instanceof ByobError ? error.code : `not coded: ${String(error)}`; }
    return "no error";
  };

  it("keeps everything under its prefix, and lists keys without it", async () => {
    const store = s3Store({ endpoint: fake.endpoint, bucket: fake.bucket, region: fake.region, credentials: fake.credentials, prefix: "apps/notes/" });
    await store.put("byob/v1/ds/dataset.cbor", new Uint8Array([1]));
    expect(fake.objects.has("apps/notes/byob/v1/ds/dataset.cbor")).toBe(true);
    expect(await store.list("byob/")).toEqual(["byob/v1/ds/dataset.cbor"]);
  });

  it("reports refused credentials as BYOB_AUTH", async () => {
    const store = s3Store({ endpoint: fake.endpoint, bucket: fake.bucket, region: fake.region,
      credentials: { ...fake.credentials, secretAccessKey: "wrong" } });
    expect(await code(store.put("x/y", new Uint8Array([1])))).toBe("BYOB_AUTH");
    expect(await code(store.get("x/y"))).toBe("BYOB_AUTH");
  });

  it("reports server errors and throttling as BYOB_UNREACHABLE, and a missing bucket as BYOB_STORAGE", async () => {
    const store = s3Store({ endpoint: fake.endpoint, bucket: fake.bucket, region: fake.region, credentials: fake.credentials });
    fake.failNext(503);
    expect(await code(store.list("x/"))).toBe("BYOB_UNREACHABLE");
    fake.failNext(429);
    expect(await code(store.get("x/y"))).toBe("BYOB_UNREACHABLE");
    const missing = s3Store({ endpoint: fake.endpoint, bucket: "no-such-bucket", region: fake.region, credentials: fake.credentials });
    expect(await code(missing.list("x/"))).toBe("BYOB_STORAGE");
  });

  it("reports a server that cannot be reached as BYOB_UNREACHABLE", async () => {
    const closed = await startFakeS3();
    await closed.close();
    const store = s3Store({ endpoint: closed.endpoint, bucket: closed.bucket, region: closed.region, credentials: closed.credentials });
    expect(await code(store.get("x/y"))).toBe("BYOB_UNREACHABLE");
  });

  /** A store whose every request gets this answer, and the URLs it asked for. */
  const answering = (respond: () => Response, options: { bucket?: string; endpoint?: string; prefix?: string } = {}) => {
    const urls: string[] = [];
    const store = s3Store({
      endpoint: "https://s3.eu-west-2.amazonaws.com", bucket: "notes", region: "eu-west-2", credentials: fake.credentials, ...options,
      fetch: async (input) => { urls.push(String(input)); return respond(); },
    });
    return { store, urls };
  };

  it("reports a body cut off halfway as BYOB_UNREACHABLE", async () => {
    const cut = () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError("terminated")); } }));
    expect(await code(answering(cut).store.get("x"))).toBe("BYOB_UNREACHABLE");
    expect(await code(answering(cut).store.list("x"))).toBe("BYOB_UNREACHABLE");
  });

  it("tells expired credentials and timeouts, which S3 also answers with 400, from other bad requests", async () => {
    for (const [s3Code, expected] of [["ExpiredToken", "BYOB_AUTH"], ["InvalidToken", "BYOB_AUTH"], ["RequestTimeout", "BYOB_UNREACHABLE"], ["InvalidRequest", "BYOB_STORAGE"]]) {
      expect(await code(answering(() => new Response(`<Error><Code>${s3Code}</Code></Error>`, { status: 400 })).store.get("x")), s3Code).toBe(expected);
    }
  });

  it("puts a bucket name with dots in the path, since AWS's certificate does not cover it as a host", async () => {
    const dotted = answering(() => new Response("x"), { bucket: "my.notes" });
    await dotted.store.get("k");
    expect(dotted.urls).toEqual(["https://s3.eu-west-2.amazonaws.com/my.notes/k"]);
    const plain = answering(() => new Response("x"));
    await plain.store.get("k");
    expect(plain.urls).toEqual(["https://notes.s3.eu-west-2.amazonaws.com/k"]);
  });

  it("refuses a prefix with . or .. segments, which a URL would resolve away", () => {
    for (const prefix of ["../x/", "a/./b/", "a/../"]) expect(() => answering(() => new Response(), { prefix }), prefix).toThrow(ByobError);
  });
});
