import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "@deaddrop-sync/cli";
import { openStore } from "../src/open.ts";
import { lww, openSync, type BlobStore } from "@deaddrop-sync/core";
import { nodeSqliteDriver } from "@deaddrop-sync/driver-node-sqlite";
import { folderStore } from "@deaddrop-sync/store-folder";
import { s3Store } from "@deaddrop-sync/store-s3";
import { startFakeS3 } from "../../store-s3/test/fake-s3.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "deaddrop-cli-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function device(store: BlobStore, dataset = "notes") {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, body)");
  const engine = await openSync({
    db: nodeSqliteDriver(database), store, dataset, schema: { notes: { pk: "id", columns: { body: lww() } } },
    random: { bytes: (length) => crypto.getRandomValues(new Uint8Array(length)) },
  });
  return { database, engine };
}

async function seeded(folder: string, dataset = "notes") {
  const { database, engine } = await device(folderStore(folder), dataset);
  database.exec("INSERT INTO notes VALUES ('n', 'moved')");
  await engine.sync();
}

async function deaddrop(args: string[], env: Record<string, string> = {}) {
  const [out, err]: [string[], string[]] = [[], []];
  const code = await run(args, env, { out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("deaddrop migrate", () => {
  it("moves a folder to S3, with credentials from the environment", async () => {
    const fake = await startFakeS3();
    try {
      await seeded(join(root, "old"));
      const to = `deaddrop+s3://${fake.bucket}/sync?endpoint=${encodeURIComponent(fake.endpoint)}`;
      const missing = await deaddrop(["migrate", join(root, "old"), to]);
      expect(missing).toMatchObject({ code: 1, err: expect.stringContaining("DEADDROP_TO_ACCESS_KEY_ID") });
      const env = { DEADDROP_TO_ACCESS_KEY_ID: fake.credentials.accessKeyId, DEADDROP_TO_SECRET_ACCESS_KEY: fake.credentials.secretAccessKey };
      const moved = await deaddrop(["migrate", join(root, "old"), to], env);
      expect(moved).toMatchObject({ code: 0, err: "" });
      expect(moved.out).toMatch(/Dataset notes: copied 1 file .*run\s+this again/s);
      expect(await deaddrop(["migrate", join(root, "old"), to], env)).toMatchObject({ code: 0, out: expect.stringContaining("copied 0 files (0 bytes), 1 file already there") });

      const joined = await device(s3Store({ endpoint: fake.endpoint, bucket: fake.bucket, region: "us-east-1", prefix: "sync/", credentials: fake.credentials }));
      await joined.engine.sync();
      expect(joined.database.prepare("SELECT body FROM notes").all()).toEqual([{ body: "moved" }]);
    } finally {
      await fake.close();
    }
  });

  it("tells two accounts at one WebDAV address apart", () => {
    const place = (username: string) => openStore("deaddrop+webdav+https://cloud.example.com/remote.php/webdav/deaddrop/", "X_", { X_USERNAME: username, X_PASSWORD: "p" }).place;
    expect(place("alice")).toBe(place("alice"));
    expect(place("alice")).not.toBe(place("bob"));
  });

  it("names a credential with a line break in it, without showing it", async () => {
    const result = await deaddrop(["migrate", "deaddrop+webdav+https://cloud.example.com/deaddrop/", join(root, "new")], { DEADDROP_FROM_TOKEN: "first\nsecond" });
    expect(result).toMatchObject({ code: 1, err: expect.stringContaining("DEADDROP_FROM_TOKEN") });
    expect(result.err).not.toMatch(/first|second/);
  });

  it("asks which dataset when there are several, and says when there is none", async () => {
    await seeded(join(root, "old"), "one");
    await seeded(join(root, "old"), "two");
    const [from, to] = [join(root, "old"), join(root, "new")];
    mkdirSync(join(from, "deaddrop/v1/gone"), { recursive: true });
    writeFileSync(join(from, "deaddrop/v1/gone/.DS_Store"), "x");
    expect(await deaddrop(["migrate", from, to])).toMatchObject({ code: 1, err: expect.stringContaining("--dataset: one, two") });
    expect(await deaddrop(["migrate", from, to, "--dataset", "two"])).toMatchObject({ code: 0 });
    expect(await folderStore(to).list("deaddrop/v1/one")).toEqual([]);
    expect(await deaddrop(["migrate", join(root, "nowhere"), to])).toMatchObject({ code: 1, err: expect.stringContaining("holds no dataset") });
  });

  it("refuses to copy a place to itself, however it is written", async () => {
    const old = join(root, "old");
    await seeded(old);
    symlinkSync(old, join(root, "link"));
    for (const to of [`${old}/`, `deaddrop+folder://${old}/`, join(root, "link")]) {
      expect(await deaddrop(["migrate", old, to])).toMatchObject({ code: 1, out: "", err: expect.stringContaining("same place") });
    }
    const env = Object.fromEntries(["FROM", "TO"].flatMap((side) => [[`DEADDROP_${side}_ACCESS_KEY_ID`, "id"], [`DEADDROP_${side}_SECRET_ACCESS_KEY`, "secret"]]));
    expect(await deaddrop(["migrate", "deaddrop+s3://bucket/a", "deaddrop+s3://bucket/a/"], env)).toMatchObject({ code: 1, err: expect.stringContaining("same place") });
  });

  it("explains itself when used wrongly", async () => {
    for (const args of [[], ["migrate", "a"], ["migrate", "a", "b", "c"], ["copy", "a", "b"], ["migrate", "a", "b", "--what"]]) {
      expect(await deaddrop(args)).toMatchObject({ code: 2, out: "", err: expect.stringContaining("Usage: deaddrop migrate") });
    }
    expect(await deaddrop(["--help"])).toMatchObject({ code: 0, out: expect.stringContaining("Usage: deaddrop migrate") });
    expect(await deaddrop(["migrate", "deaddrop+ftp://host/x", "b"])).toMatchObject({ code: 1, err: expect.stringContaining("DEADDROP_TARGET") });
  });

  it("runs as a program", async () => {
    await seeded(join(root, "old"));
    const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    const output = await new Promise<string>((resolve, reject) => {
      execFile(process.execPath, [main, "migrate", join(root, "old"), join(root, "new")], (error, stdout) => (error ? reject(error) : resolve(stdout)));
    });
    expect(output).toContain("copied 1 file");
  });
});
