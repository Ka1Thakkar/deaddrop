import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { runTwoDbs } from "./main.ts";

const fresh = () => mkdtempSync(join(tmpdir(), "deaddrop-two-dbs-test-"));

describe("two SQLite databases through a folder", () => {
  it("converges, merging columns, LWW on the same column, delete beats edit", async () => {
    const lines: string[] = [];
    expect(await runTwoDbs(fresh(), (line) => lines.push(line))).toBe(true);
    const rows = JSON.parse(lines[0]!.slice(3)) as { id: string; title: string; body: string; pinned: number }[];
    expect(rows.map((row) => row.id)).toEqual(["n1", "n3"]);
    expect(rows[0]).toMatchObject({ title: "Shopping", body: "milk, eggs", pinned: 1 });
  });

  it("two processes editing and syncing one folder concurrently converge", async () => {
    const folder = fresh();
    const seconds = Number(process.env["DEADDROP_TWO_PROCESS_SECONDS"] ?? 30);
    const worker = new URL("./worker.ts", import.meta.url).pathname;
    const run = (name: string) => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [worker, folder, join(folder, `${name}.db`), name, String(seconds)], { stdio: ["ignore", "pipe", "inherit"] });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.on("exit", (code) => (code === 0 ? resolve(output) : reject(new Error(`${name} exited with ${code}`))));
    });
    const [a, b] = await Promise.all([run("a"), run("b")]);
    expect(a.trim()).not.toBe("");
    expect(a.trim()).toBe(b.trim());
    const count = new DatabaseSync(join(folder, "a.db")).prepare("SELECT count(*) AS n FROM notes").get() as { n: number };
    expect(count.n).toBeGreaterThan(0);
    const files = readdirSync(join(folder, "store"), { recursive: true }).map(String);
    expect(files.some((name) => name.endsWith(".ckpt"))).toBe(true);
  }, 120_000);
});
