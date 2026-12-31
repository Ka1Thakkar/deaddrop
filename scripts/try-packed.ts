/**
 * Install the packed packages into a new app outside the repo, as a user would,
 * and follow docs/getting-started.md there. Then run the web example, installed
 * the same way, in Chrome.
 *
 *   npm run test:packed
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { PUBLIC_PACKAGES, TARBALLS } from "./pack.ts";

const ROOT = join(import.meta.dirname, "..");
const app = mkdtempSync(join(tmpdir(), "deaddrop-packed-"));
const modules = join(app, "node_modules");
const run = (command: string, ...args: string[]) => execFileSync(command, args, { cwd: app, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const node = (...args: string[]) => run(process.execPath, ...args);
const tool = (path: string) => join(ROOT, "node_modules", path);

try {
  const tarballs = readdirSync(TARBALLS).map((name) => join(TARBALLS, name));
  assert.equal(tarballs.length, PUBLIC_PACKAGES.length);
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "try-packed", private: true, type: "module" }));
  run("npm", "install", "--prefer-offline", "--no-audit", "--no-fund", ...tarballs, "@types/node@24");
  assert.deepEqual(readdirSync(join(modules, "@deaddrop-sync")).sort(), [...PUBLIC_PACKAGES].sort());

  const guide = readFileSync(join(ROOT, "docs/getting-started.md"), "utf8");
  const files = [...guide.matchAll(/```ts\n\/\/ (\S+\.ts)\n([\s\S]*?)```/g)].map(([, name, code]) => ({ name: name!, code: code! }));
  assert.deepEqual(files.map(({ name }) => name), ["notes.ts", "loop.ts", "keyring.ts"]);
  for (const { name, code } of files) writeFileSync(join(app, name), code);
  writeFileSync(join(app, "all.ts"), PUBLIC_PACKAGES.flatMap((name) => {
    const { exports } = JSON.parse(readFileSync(join(modules, "@deaddrop-sync", name, "package.json"), "utf8")) as { exports: Record<string, unknown> };
    return Object.keys(exports).map((path) => `import "@deaddrop-sync/${name}${path.slice(1)}";`);
  }).join("\n"));
  writeFileSync(join(app, "encrypted.ts"), `
    import assert from "node:assert/strict";
    import { webcrypto } from "node:crypto";
    import { folderStore } from "@deaddrop-sync/store-folder";
    import { createKeyring, openKeyring } from "./keyring.ts";
    const random = { bytes: (length: number) => webcrypto.getRandomValues(new Uint8Array(length)) };
    const store = folderStore("sealed");
    assert.deepEqual(await createKeyring(store, "notes", "correct horse", random), await openKeyring(store, "notes", "correct horse"));
  `);
  // The declarations are checked too, as an app with skipLibCheck off would.
  writeFileSync(join(app, "tsconfig.json"), JSON.stringify({
    compilerOptions: { target: "ES2023", module: "nodenext", strict: true, noEmit: true, allowImportingTsExtensions: true, exactOptionalPropertyTypes: true, types: ["node"], lib: ["ES2023", "DOM"] },
    files: ["all.ts", "encrypted.ts", "loop.ts", "notes.ts"],
  }));
  node(tool("typescript/bin/tsc"), "-p", ".");
  console.log("The guide's code compiles against the packed packages.");

  node("all.ts");
  node("notes.ts", "laptop.db", "shared", "Buy milk");
  node("notes.ts", "phone.db", "shared", "Call the bank");
  assert.equal(node("notes.ts", "laptop.db", "shared"), "Buy milk\nCall the bank\n");
  node("encrypted.ts");
  run(join(modules, ".bin/deaddrop"), "migrate", "shared", "moved");
  assert.equal(node("notes.ts", "tablet.db", "moved"), "Buy milk\nCall the bank\n");
  console.log("Two devices sync, a dataset is encrypted, and another moves to other storage.");

  // Only the example's own code and its tools come from the repo.
  const web = join(app, "examples/web");
  mkdirSync(web, { recursive: true });
  // Vite only serves files from the workspace it is in.
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "try-packed", private: true, type: "module", workspaces: ["examples/*"] }));
  cpSync(join(ROOT, "tsconfig.base.json"), join(app, "tsconfig.base.json"));
  for (const name of readdirSync(join(ROOT, "examples/web")).filter((name) => !["node_modules", "dist"].includes(name))) cpSync(join(ROOT, "examples/web", name), join(web, name), { recursive: true });
  cpSync(join(ROOT, "examples/notes"), join(app, "examples/notes"), { recursive: true });
  symlinkSync(join(app, "examples/notes"), join(modules, "@deaddrop-sync/example-notes"));
  cpSync(tool("wa-sqlite"), join(modules, "wa-sqlite"), { recursive: true });
  for (const name of ["vite", "vitest", "playwright-core"]) symlinkSync(tool(name), join(modules, name));
  node(tool("vitest/vitest.mjs"), "run", "--root", "examples/web");
  console.log("The web example runs on the packed packages in Chrome.");
} finally {
  rmSync(app, { recursive: true, force: true });
}
