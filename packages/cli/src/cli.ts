import { parseArgs } from "node:util";
import { DeaddropError, copyDataset, listDatasets, type BlobStore } from "@deaddrop-sync/core";
import { openStore, type Environment, type OpenStore } from "./open.ts";

const HELP = `Usage: deaddrop migrate <from> <to> [--dataset <id>]

Copies a dataset to other storage. The old storage is not changed.

<from> and <to> are folders, or connection URIs such as
  deaddrop+s3://bucket/prefix?endpoint=https%3A%2F%2Fs3.example.com&region=auto
  deaddrop+webdav+https://cloud.example.com/remote.php/dav/files/me/deaddrop/
  deaddrop+postgres://db.example.com/database
  deaddrop+convex://happy-otter-123

--dataset is needed only when <from> holds more than one.

Credentials come from the environment, starting with DEADDROP_FROM_ or DEADDROP_TO_:
  S3        ACCESS_KEY_ID, SECRET_ACCESS_KEY, and SESSION_TOKEN if you have one
  WebDAV    USERNAME and PASSWORD, or TOKEN
  Postgres  USERNAME, PASSWORD
  Convex    SYNC_KEY
For example DEADDROP_TO_ACCESS_KEY_ID.`;

const NEXT = `Now switch every device to the new storage. When the last one has switched, run
this again: it brings over what devices wrote to the old storage meanwhile.
Keep the old storage until then.`;

export interface Output {
  out(line: string): void;
  err(line: string): void;
  /** Shown while copying. */
  progress?(done: number, total: number): void;
}

/** Run the command line. Returns the exit code: 0 done, 1 failed or incomplete, 2 wrong usage. */
export async function run(args: readonly string[], env: Environment, output: Output): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], allowPositionals: true, options: { dataset: { type: "string" }, help: { type: "boolean", short: "h" } } });
  } catch (error) {
    output.err(`${error instanceof Error ? error.message : String(error)}\n\n${HELP}`);
    return 2;
  }
  const { positionals: [command, from, to, ...extra], values } = parsed;
  if (values.help) {
    output.out(HELP);
    return 0;
  }
  if (command !== "migrate" || !from || !to || extra.length > 0) {
    output.err(HELP);
    return 2;
  }
  const opened: OpenStore[] = [];
  const open = (where: string, prefix: string) => {
    const next = openStore(where, prefix, env);
    opened.push(next);
    return next;
  };
  try {
    const [source, target] = [open(from, "DEADDROP_FROM_"), open(to, "DEADDROP_TO_")];
    if (source.place === target.place) throw new DeaddropError("DEADDROP_TARGET", "<from> and <to> are the same place");
    return await migrate(source.store, target.store, values.dataset, output);
  } catch (error) {
    output.err(error instanceof DeaddropError ? `${error.message} (${error.code})` : String(error));
    return 1;
  } finally {
    for (const { close } of opened) await close();
  }
}

async function migrate(from: BlobStore, to: BlobStore, wanted: string | undefined, output: Output): Promise<number> {
  const dataset = wanted ?? await onlyDataset(from);
  const report = await copyDataset({ from, to, dataset, ...(output.progress ? { onProgress: output.progress } : {}) });
  output.out(`Dataset ${dataset}: copied ${files(report.copied)} (${report.copiedBytes} bytes), ${files(report.alreadyThere)} already there.`);
  if (report.damaged.length > 0) {
    output.err(`${files(report.damaged.length)} could not be read whole and were not copied:\n${list(report.damaged)}\n` +
      "If the old storage is still syncing, wait for it to finish and run this again.");
  }
  if (report.unconfirmed.length > 0) {
    output.err(`The new storage does not show ${files(report.unconfirmed.length)} yet:\n${list(report.unconfirmed)}\nRun this again to check.`);
  }
  if (report.keptKeyFiles.length > 0) {
    output.err(`The passphrase or recovery code of these keys differs between the two storages:\n${list(report.keptKeyFiles)}\n` +
      "The new storage kept its own. If you changed the passphrase in the old storage, change it in the new one too.");
  }
  if (report.keyConflicts.length > 0) {
    output.err(`These key files hold a different key in each storage, because the key was rotated in both:\n${list(report.keyConflicts)}\n` +
      `The new storage kept its own. ${files(report.lockedOut.length)} sealed with the old storage's key were not copied.\n` +
      "On every device that used the old storage since, unlock the new storage with its passphrase and sync:\n" +
      "the device then writes its changes there again. Keep the old storage until all have done so.");
  }
  if (report.damaged.length > 0 || report.unconfirmed.length > 0 || report.keyConflicts.length > 0) return 1;
  output.out(NEXT);
  return 0;
}

async function onlyDataset(store: BlobStore): Promise<string> {
  const datasets = await listDatasets(store);
  if (datasets.length === 1) return datasets[0]!;
  throw new DeaddropError("DEADDROP_DATASET", datasets.length === 0 ? "The old storage holds no dataset" : `The old storage holds several datasets. Choose one with --dataset: ${datasets.join(", ")}`);
}

const files = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;

function list(keys: readonly string[]): string {
  const shown = keys.slice(0, 10).map((key) => `  ${key}`);
  if (keys.length > shown.length) shown.push(`  and ${keys.length - shown.length} more`);
  return shown.join("\n");
}
