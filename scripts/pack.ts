/**
 * Build every public package and pack it as npm would publish it. Publishes nothing.
 *
 *   npm run build
 *
 * In the repo the packages export their TypeScript source, so nothing has to be
 * built to work on them. What is published has JavaScript and declarations
 * instead, and a package.json to match. The ones in the repo stay private, so
 * that the source cannot be published by mistake.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const ROOT = join(import.meta.dirname, "..");
const DIST = join(ROOT, "dist");
const REPOSITORY = "https://github.com/Ka1Thakkar/deaddrop";
export const TARBALLS = join(DIST, "tarballs");
export const PUBLIC_PACKAGES = [
  "core", "cli", "driver-node-sqlite", "driver-wa-sqlite", "store-convex", "store-folder", "store-postgres", "store-s3", "store-webdav",
];

interface Manifest {
  name: string;
  version: string;
  description?: string;
  private?: boolean;
  bin?: Record<string, string>;
  exports: Record<string, string>;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const built = (path: string, extension: string) => path.replace(/^\.\/src\//, "./dist/").replace(/\.ts$/, extension);
const mapValues = <T>(record: Record<string, string>, change: (value: string) => T) =>
  Object.fromEntries(Object.entries(record).map(([key, value]) => [key, change(value)]));

/** Every module that a built file imports or refers to, in any form. */
export function importsOf(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
  // The compiler's own list also has `declare module` and `import x = require()`, but not `export * as`.
  const found = ts.preProcessFile(text).importedFiles.map(({ fileName }) => fileName);
  // Node's types come with the app, as its modules do.
  found.push(...source.typeReferenceDirectives.map(({ fileName }) => fileName).filter((name) => name !== "node"));
  const visit = (node: ts.Node): void => {
    const wanted = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier
      : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) ? node.argument.literal
        : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : undefined;
    if (wanted && ts.isStringLiteralLike(wanted)) found.push(wanted.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...new Set(found)];
}

/** In the repo every package finds every other, so one that is not declared shows only after an install. */
function checkImports(target: string, { name, dependencies, peerDependencies }: Manifest): void {
  for (const file of readdirSync(join(target, "dist"), { recursive: true, encoding: "utf8" }).filter((path) => /\.(js|ts)$/.test(path))) {
    for (const wanted of importsOf(file, readFileSync(join(target, "dist", file), "utf8"))) {
      if (wanted.startsWith(".")) continue;
      const needed = wanted.split("/").slice(0, wanted.startsWith("@") ? 2 : 1).join("/");
      if (!needed.startsWith("node:") && !(needed in { ...dependencies, ...peerDependencies })) throw new Error(`${name} imports ${needed} in ${file}, but does not depend on it`);
    }
  }
}

function pack(): void {
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(TARBALLS, { recursive: true });
  execFileSync(process.execPath, [join(ROOT, "node_modules/typescript/bin/tsc"), "-p", join(ROOT, "tsconfig.build.json")], { stdio: "inherit" });
  const manifests = PUBLIC_PACKAGES.map((name) => JSON.parse(readFileSync(join(ROOT, "packages", name, "package.json"), "utf8")) as Manifest);
  const versions = new Map(manifests.map(({ name, version }) => [name, version]));
  for (const [index, manifest] of manifests.entries()) {
    const folder = PUBLIC_PACKAGES[index]!;
    const target = join(DIST, "packages", folder);
    cpSync(join(DIST, "build", folder, "src"), join(target, "dist"), { recursive: true });
    // The compiler keeps the .ts of relative imports in declarations.
    for (const file of readdirSync(join(target, "dist"), { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".d.ts"))) {
      const path = join(target, "dist", file);
      writeFileSync(path, readFileSync(path, "utf8").replaceAll(/((?:from|import) ?\(?"\.[^"]*)\.ts"/g, '$1.js"'));
    }
    const { exports, bin, ...rest } = manifest;
    delete rest.private;
    delete rest.devDependencies;
    for (const [name, wanted] of Object.entries({ ...rest.dependencies, ...rest.peerDependencies })) {
      if (name.startsWith("@deaddrop-sync/") && versions.get(name) !== wanted) throw new Error(`${manifest.name} wants ${name} ${wanted}, which is ${versions.get(name) ?? "not public"}`);
    }
    writeFileSync(join(target, "package.json"), `${JSON.stringify({
      ...rest,
      keywords: ["sqlite", "sync", "local-first", "offline", "crdt"],
      homepage: `${REPOSITORY}#readme`,
      bugs: `${REPOSITORY}/issues`,
      repository: { type: "git", url: `git+${REPOSITORY}.git`, directory: `packages/${folder}` },
      ...(bin ? { bin: mapValues(bin, (path) => built(path, ".js")) } : {}),
      exports: mapValues(exports, (path) => ({ types: built(path, ".d.ts"), default: built(path, ".js") })),
      files: ["dist"],
      publishConfig: { access: "public" },
    }, null, 2)}\n`);
    checkImports(target, manifest);
    for (const path of Object.values(bin ?? {})) chmodSync(join(target, built(path, ".js")), 0o755);
    for (const path of Object.values(exports)) if (!existsSync(join(target, built(path, ".js")))) throw new Error(`${manifest.name} exports ${path}, which was not built`);
    copyFileSync(join(ROOT, "LICENSE"), join(target, "LICENSE"));
    writeFileSync(join(target, "README.md"), `# ${manifest.name}\n\n${manifest.description}\n\nPart of [deaddrop](${REPOSITORY}#readme). Start with the\n[getting-started guide](${REPOSITORY}/blob/main/docs/getting-started.md).\n`);
    execFileSync("npm", ["pack", "--silent", "--pack-destination", TARBALLS], { cwd: target, stdio: "inherit" });
  }
}

if (process.argv[1] === import.meta.filename) pack();
