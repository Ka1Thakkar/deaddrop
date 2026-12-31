# Getting started

This builds a small notes program in Node whose notes sync between devices through
a folder. For an app in the browser, see [In the browser](#in-the-browser).

You need Node 24 or newer.

## Install

The packages are not on npm yet. Until they are, build them from the source:

```sh
git clone https://github.com/Ka1Thakkar/deaddrop.git
cd deaddrop
npm install
npm run build
```

That leaves the packages in `dist/tarballs`. In your own project, whose
`package.json` needs `"type": "module"`, install the ones you use:

```sh
npm install ../deaddrop/dist/tarballs/deaddrop-sync-{core,driver-node-sqlite,store-folder}-0.1.0.tgz
```

Every app needs `@deaddrop-sync/core`, a driver for its SQLite library, and a store
for each kind of storage it offers. The [README](../README.md#storage-adapters) lists
them. The command line tool, `deaddrop-sync-cli`, needs all the stores, so install
every file in `dist/tarballs` for it.

## Sync a table

Save this as `notes.ts`:

```ts
// notes.ts
import { randomUUID, webcrypto } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { lww, openSync, type Schema } from "@deaddrop-sync/core";
import { nodeSqliteDriver } from "@deaddrop-sync/driver-node-sqlite";
import { folderStore } from "@deaddrop-sync/store-folder";

const [file, folder, text] = process.argv.slice(2);
if (!file || !folder) throw new Error("Usage: node notes.ts <database> <folder> [new note]");

// 1. An ordinary SQLite database, with ordinary tables.
const database = new DatabaseSync(file);
database.exec("CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, body TEXT NOT NULL DEFAULT '')");

// 2. Which tables and columns to sync, and what happens when two devices change the same one.
const schema: Schema = {
  notes: { pk: "id", columns: { body: lww({ preserve: true }) } },
};

// 3. From here on, every write to those tables is recorded.
const engine = await openSync({
  db: nodeSqliteDriver(database),
  store: folderStore(folder),
  schema,
  dataset: "notes",
  random: { bytes: (length) => webcrypto.getRandomValues(new Uint8Array(length)) },
  clock: { now: () => Date.now() },
});

// 4. Write as usual, then sync: read what other devices left in the folder, and leave your own changes.
if (text) database.prepare("INSERT INTO notes (id, body) VALUES (?, ?)").run(randomUUID(), text);
await engine.sync();

for (const { body } of database.prepare("SELECT body FROM notes ORDER BY body").all()) console.log(body);
```

Two databases stand in for two devices here:

```sh
node notes.ts laptop.db shared "Buy milk"
node notes.ts phone.db shared "Call the bank"
node notes.ts laptop.db shared
```

The last command prints both notes. Use a folder in Dropbox, iCloud Drive or
Syncthing for `shared`, and it works between two computers.

Things to know about the tables:

- Every synced table needs a primary key of one `TEXT` or `BLOB` column, and its
  values must never repeat between devices. Random ids such as UUIDs are safe,
  numbers that count up are not.
- Columns that the schema does not list stay on the device. They need a default
  value or must allow `NULL`, as rows arrive from other devices without them.
- [Merge policies](merge-policies.md) explains `lww`, `counter` and `custom`, how to
  show the user the text that lost, and how to change the tables later.

## Keep it in sync

`sync()` runs once. An app that stays open uses a loop, which also waits longer
after each failure, for example when offline:

```ts
// loop.ts
import { startSyncLoop, type Random, type SyncEngine } from "@deaddrop-sync/core";

export function keepInSync(engine: SyncEngine, random: Random, refresh: () => void) {
  return startSyncLoop({
    engine,
    random,
    timer: { set: (ms, run) => { const id = setTimeout(run, ms); return () => clearTimeout(id); } },
    onSync: ({ pull }) => { if (pull.applied > 0) refresh(); },
    onError: (error, retryInMs) => console.error(`Sync failed, next try in ${retryInMs} ms`, error),
  });
}
```

Call `syncNow()` on what it returns after the user changes something. Before you
close the database, `await stop()`, which lets a sync in progress finish.

## Encrypt it

Without a keyring, whoever can read the storage can read the data. To encrypt it,
the first device creates the dataset with a passphrase, and the others unlock it:

```ts
// keyring.ts
import { createDataset, unlockWithPassphrase, type BlobStore, type Keyring, type Random } from "@deaddrop-sync/core";

/** On the first device only. */
export async function createKeyring(store: BlobStore, dataset: string, passphrase: string, random: Random): Promise<Keyring> {
  const { keyring, recoveryCode } = await createDataset({ store, dataset, passphrase, random });
  // Show it once, for the user to write down.
  console.log(`Recovery code: ${recoveryCode}`);
  return keyring!;
}

/** On every other device. */
export async function openKeyring(store: BlobStore, dataset: string, passphrase: string): Promise<Keyring> {
  return unlockWithPassphrase(store, dataset, passphrase);
}
```

Pass the result to `openSync` as `keyring`.

- Ask the user whether this is the first device. Do not create a dataset just
  because none is there: a folder that is still downloading looks empty, and two
  devices that both create one end up with different keys.
- `unlockWithRecoveryCode` takes the recovery code instead of a forgotten passphrase.
  If the user loses both, and no device still has the keyring, nobody can read
  what is in storage.
- Keep the keyring in the device's own secure storage, so that the user does not
  type the passphrase every time. Its keys are bytes, which `JSON.stringify` does
  not keep: encode them, for example as base64.
- Decide this before the first sync: a dataset cannot be encrypted afterwards.

To stop a lost or sold device from reading new data, change the credentials of the
storage and call `rotateKey` with the passphrase in use. It adds a key for what is
written from then on:

1. It returns the new `keyring`. Save it, stop the loop, and open the database
   again with it. Until then this device goes on writing with the old key.
2. It also returns a new `recoveryCode`. Show it to the user, who must keep every
   code: each one opens only its own key.
3. Unlock again on every other device, and open the database again there too.

To change the passphrase, call `changePassphrase` with a keyring that holds every
key. Any key that is missing from it keeps the old passphrase.

If the passphrase is forgotten and a device still has the full keyring, use that
one. Otherwise unlock with each recovery code, and put the `keys` of all the results
into one keyring, with `current` from the newest code. Then call `changePassphrase`
with it.

## In the browser

SQLite runs in a worker there, with
[`@deaddrop-sync/driver-wa-sqlite`](../packages/driver-wa-sqlite/src/index.ts). Install
wa-sqlite from GitHub, as the package of that name on npm is an old copy that its
author did not publish. The [web example](../examples/web/README.md) is a complete
app: [`worker.ts`](../examples/web/src/worker.ts) opens the database and runs the loop.

## Other things to read

- [Moving to other storage](moving-storage.md): copy a dataset before you open it
  somewhere else.
- [Convex](convex.md): what to add to the deployment.
- [Forgetting deletions](forgetting-deletions.md): off by default.
- [The storage format](format.md).
