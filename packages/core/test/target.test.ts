import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { DeaddropError, formatTarget, parseTarget, type Target } from "@deaddrop-sync/core";

const code = (fn: () => unknown) => {
  try { fn(); } catch (error) { return error instanceof DeaddropError ? error.code : `not coded: ${String(error)}`; }
  return "no error";
};

describe("connection URIs", () => {
  it("parses a folder, keeping spaces and non-ASCII in the path", () => {
    expect(parseTarget("deaddrop+folder:///Users/me/Dropbox/My%20Notes/caf%C3%A9")).toEqual({ kind: "folder", path: "/Users/me/Dropbox/My Notes/café" });
    expect(parseTarget("deaddrop+folder:///C:/Users/me/sync")).toEqual({ kind: "folder", path: "C:/Users/me/sync" });
  });

  it("parses S3 with defaults, and with an endpoint, region and prefix", () => {
    expect(parseTarget("deaddrop+s3://my-bucket")).toEqual({
      kind: "s3", bucket: "my-bucket", prefix: "", region: "us-east-1", endpoint: "https://s3.us-east-1.amazonaws.com",
    });
    expect(parseTarget("deaddrop+s3://notes/apps/notes?endpoint=https%3A%2F%2Facct.r2.cloudflarestorage.com&region=auto")).toEqual({
      kind: "s3", bucket: "notes", prefix: "apps/notes/", region: "auto", endpoint: "https://acct.r2.cloudflarestorage.com",
    });
    expect(parseTarget("deaddrop+s3://bkt?region=eu-west-2")).toMatchObject({ endpoint: "https://s3.eu-west-2.amazonaws.com" });
  });

  it("parses WebDAV over https and http", () => {
    expect(parseTarget("deaddrop+webdav+https://cloud.example.com/remote.php/dav/files/me/deaddrop/")).toEqual({
      kind: "webdav", url: "https://cloud.example.com/remote.php/dav/files/me/deaddrop/",
    });
    expect(parseTarget("deaddrop+webdav+http://192.168.1.5:8080/")).toEqual({ kind: "webdav", url: "http://192.168.1.5:8080/" });
  });

  it("parses Postgres, with TLS unless it is switched off", () => {
    expect(parseTarget("deaddrop+postgres://db.example.com/notes")).toEqual({ kind: "postgres", host: "db.example.com", port: 5432, database: "notes", tls: true });
    expect(parseTarget("deaddrop+postgres://db.example.com:6543/my%20db?sslmode=require")).toEqual({ kind: "postgres", host: "db.example.com", port: 6543, database: "my db", tls: true });
    expect(parseTarget("deaddrop+postgres://[::1]:5433/x?sslmode=disable")).toEqual({ kind: "postgres", host: "::1", port: 5433, database: "x", tls: false });
  });

  it("parses Convex: a cloud deployment by name, or a self-hosted one by URL", () => {
    expect(parseTarget("deaddrop+convex://happy-otter-123")).toEqual({ kind: "convex", url: "https://happy-otter-123.convex.cloud" });
    expect(parseTarget("deaddrop+convex://happy-otter-123.eu-west-1")).toEqual({ kind: "convex", url: "https://happy-otter-123.eu-west-1.convex.cloud" });
    expect(parseTarget("deaddrop+convex+http://127.0.0.1:3210")).toEqual({ kind: "convex", url: "http://127.0.0.1:3210" });
    expect(parseTarget("deaddrop+convex+https://convex.example.com/")).toEqual({ kind: "convex", url: "https://convex.example.com" });
  });

  it("refuses credentials in the URI, so they never end up in config files or logs", () => {
    expect(code(() => parseTarget("deaddrop+webdav+https://me:hunter2@cloud.example.com/dav/"))).toBe("DEADDROP_TARGET");
    expect(code(() => parseTarget("deaddrop+s3://b?secretAccessKey=x"))).toBe("DEADDROP_TARGET");
    expect(code(() => parseTarget("deaddrop+s3://b?token=x"))).toBe("DEADDROP_TARGET");
    expect(code(() => parseTarget("deaddrop+s3://key:secret@b"))).toBe("DEADDROP_TARGET");
    expect(code(() => parseTarget("deaddrop+postgres://me:hunter2@db/x"))).toBe("DEADDROP_TARGET");
    expect(code(() => parseTarget("deaddrop+postgres://db/x?password=x"))).toBe("DEADDROP_TARGET");
    expect(code(() => parseTarget("deaddrop+convex+https://me:x@convex.example.com"))).toBe("DEADDROP_TARGET");
  });

  it("refuses unknown and malformed URIs with DEADDROP_TARGET", () => {
    for (const uri of [
      "https://example.com", "deaddrop+ftp://x", "deaddrop+folder://host/path", "deaddrop+folder:relative/path", "deaddrop+s3://",
      "deaddrop+s3://b?endpoint=not-a-url", "deaddrop+s3://b?unknown=1", "deaddrop+s3://bucket/a/../b", "deaddrop+s3://bucket/%2e%2e/b", "deaddrop+webdav+ftp://x/", "deaddrop+postgres://db", "deaddrop+postgres:///x",
      "deaddrop+postgres://db/a/b", "deaddrop+postgres://db:0/x", "deaddrop+postgres://db:99999/x", "deaddrop+postgres://db/x?sslmode=prefer", "deaddrop+postgres://db/x?unknown=1",
      "deaddrop+convex://", "deaddrop+convex://evil.example.com/x", "deaddrop+convex://a?b=1", "deaddrop+convex+https://host/path", "not a uri",
    ]) {
      expect(code(() => parseTarget(uri)), uri).toBe("DEADDROP_TARGET");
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
