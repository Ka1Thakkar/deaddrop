import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { ByobError, formatTarget, parseTarget, type Target } from "@byob-sync/core";

const code = (fn: () => unknown) => {
  try { fn(); } catch (error) { return error instanceof ByobError ? error.code : `not coded: ${String(error)}`; }
  return "no error";
};

describe("connection URIs", () => {
  it("parses a folder, keeping spaces and non-ASCII in the path", () => {
    expect(parseTarget("byob+folder:///Users/me/Dropbox/My%20Notes/caf%C3%A9")).toEqual({ kind: "folder", path: "/Users/me/Dropbox/My Notes/café" });
    expect(parseTarget("byob+folder:///C:/Users/me/sync")).toEqual({ kind: "folder", path: "C:/Users/me/sync" });
  });

  it("parses S3 with defaults, and with an endpoint, region and prefix", () => {
    expect(parseTarget("byob+s3://my-bucket")).toEqual({
      kind: "s3", bucket: "my-bucket", prefix: "", region: "us-east-1", endpoint: "https://s3.us-east-1.amazonaws.com",
    });
    expect(parseTarget("byob+s3://notes/apps/notes?endpoint=https%3A%2F%2Facct.r2.cloudflarestorage.com&region=auto")).toEqual({
      kind: "s3", bucket: "notes", prefix: "apps/notes/", region: "auto", endpoint: "https://acct.r2.cloudflarestorage.com",
    });
    expect(parseTarget("byob+s3://bkt?region=eu-west-2")).toMatchObject({ endpoint: "https://s3.eu-west-2.amazonaws.com" });
  });

  it("parses WebDAV over https and http", () => {
    expect(parseTarget("byob+webdav+https://cloud.example.com/remote.php/dav/files/me/byob/")).toEqual({
      kind: "webdav", url: "https://cloud.example.com/remote.php/dav/files/me/byob/",
    });
    expect(parseTarget("byob+webdav+http://192.168.1.5:8080/")).toEqual({ kind: "webdav", url: "http://192.168.1.5:8080/" });
  });

  it("parses Postgres, with TLS unless it is switched off", () => {
    expect(parseTarget("byob+postgres://db.example.com/notes")).toEqual({ kind: "postgres", host: "db.example.com", port: 5432, database: "notes", tls: true });
    expect(parseTarget("byob+postgres://db.example.com:6543/my%20db?sslmode=require")).toEqual({ kind: "postgres", host: "db.example.com", port: 6543, database: "my db", tls: true });
    expect(parseTarget("byob+postgres://[::1]:5433/x?sslmode=disable")).toEqual({ kind: "postgres", host: "::1", port: 5433, database: "x", tls: false });
  });

  it("parses Convex: a cloud deployment by name, or a self-hosted one by URL", () => {
    expect(parseTarget("byob+convex://happy-otter-123")).toEqual({ kind: "convex", url: "https://happy-otter-123.convex.cloud" });
    expect(parseTarget("byob+convex://happy-otter-123.eu-west-1")).toEqual({ kind: "convex", url: "https://happy-otter-123.eu-west-1.convex.cloud" });
    expect(parseTarget("byob+convex+http://127.0.0.1:3210")).toEqual({ kind: "convex", url: "http://127.0.0.1:3210" });
    expect(parseTarget("byob+convex+https://convex.example.com/")).toEqual({ kind: "convex", url: "https://convex.example.com" });
  });

  it("refuses credentials in the URI, so they never end up in config files or logs", () => {
    expect(code(() => parseTarget("byob+webdav+https://me:hunter2@cloud.example.com/dav/"))).toBe("BYOB_TARGET");
    expect(code(() => parseTarget("byob+s3://b?secretAccessKey=x"))).toBe("BYOB_TARGET");
    expect(code(() => parseTarget("byob+s3://b?token=x"))).toBe("BYOB_TARGET");
    expect(code(() => parseTarget("byob+s3://key:secret@b"))).toBe("BYOB_TARGET");
    expect(code(() => parseTarget("byob+postgres://me:hunter2@db/x"))).toBe("BYOB_TARGET");
    expect(code(() => parseTarget("byob+postgres://db/x?password=x"))).toBe("BYOB_TARGET");
    expect(code(() => parseTarget("byob+convex+https://me:x@convex.example.com"))).toBe("BYOB_TARGET");
  });

  it("refuses unknown and malformed URIs with BYOB_TARGET", () => {
    for (const uri of [
      "https://example.com", "byob+ftp://x", "byob+folder://host/path", "byob+folder:relative/path", "byob+s3://",
      "byob+s3://b?endpoint=not-a-url", "byob+s3://b?unknown=1", "byob+s3://bucket/a/../b", "byob+s3://bucket/%2e%2e/b", "byob+webdav+ftp://x/", "byob+postgres://db", "byob+postgres:///x",
      "byob+postgres://db/a/b", "byob+postgres://db:0/x", "byob+postgres://db:99999/x", "byob+postgres://db/x?sslmode=prefer", "byob+postgres://db/x?unknown=1",
      "byob+convex://", "byob+convex://evil.example.com/x", "byob+convex://a?b=1", "byob+convex+https://host/path", "not a uri",
    ]) {
      expect(code(() => parseTarget(uri)), uri).toBe("BYOB_TARGET");
    }
  });

  it("formats every target back to a URI that parses to the same target", () => {
    const segment = fc.string({ minLength: 1, maxLength: 8 }).filter((text) => !/[/\\]/.test(text) && text !== "." && text !== "..");
    const target: fc.Arbitrary<Target> = fc.oneof(
      fc.array(segment, { minLength: 1, maxLength: 4 })
        // A POSIX folder named like a Windows drive shares its URI with that drive.
        .filter((parts) => !/^[A-Za-z]:$/.test(parts[0]!))
        .map((parts): Target => ({ kind: "folder", path: `/${parts.join("/")}` })),
      fc.record({
        bucket: fc.stringMatching(/^[a-z0-9][a-z0-9.-]{1,20}[a-z0-9]$/),
        prefix: fc.array(segment, { maxLength: 3 }).map((parts) => (parts.length ? `${parts.join("/")}/` : "")),
        region: fc.constantFrom("us-east-1", "auto", "eu-west-2"),
        endpoint: fc.constantFrom("https://acct.r2.cloudflarestorage.com", "http://127.0.0.1:9000", "https://s3.eu-west-2.amazonaws.com"),
      }).map((fields): Target => ({ kind: "s3", ...fields })),
      fc.array(segment, { maxLength: 3 }).map((parts): Target => ({
        kind: "webdav", url: new URL(`${parts.map(encodeURIComponent).join("/")}/`, "https://cloud.example.com/dav/").href,
      })),
      fc.record({
        host: fc.constantFrom("db.example.com", "127.0.0.1", "::1"), port: fc.integer({ min: 1, max: 65535 }),
        database: fc.string({ minLength: 1, maxLength: 8 }), tls: fc.boolean(),
      }).map((fields): Target => ({ kind: "postgres", ...fields })),
      fc.constantFrom("https://happy-otter-123.convex.cloud", "https://happy-otter-123.eu-west-1.convex.cloud", "http://127.0.0.1:3210", "https://convex.example.com")
        .map((url): Target => ({ kind: "convex", url })),
    );
    fc.assert(fc.property(target, (value) => {
      expect(parseTarget(formatTarget(value))).toEqual(value);
    }), { numRuns: 300 });
  });
});
