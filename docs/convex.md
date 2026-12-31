# Syncing through Convex

The user's own Convex deployment stores a dataset's files, the same ones every
other adapter stores. A component keeps them in its own tables, apart from any
app in the same deployment, and one secret, the sync key, controls access.

## Setup

These steps have not been tried on a real deployment yet. The packages are not
published either, so for now they need a checkout of this repository.

1. Install the component in `convex/convex.config.ts`:

   ```ts
   import { defineApp } from "convex/server";
   import deaddrop from "@deaddrop-sync/store-convex/convex.config";

   const app = defineApp();
   app.use(deaddrop);
   export default app;
   ```

2. Export its functions from `convex/deaddrop.ts`:

   ```ts
   import { deaddropFunctions } from "@deaddrop-sync/store-convex/server";
   import { components } from "./_generated/api";

   export const { put, begin, append, commit, remove, get, chunk, list, latest } =
     deaddropFunctions(components.deaddrop);
   ```

3. Set a sync key, deploy, and enter the same key on each device:

   ```sh
   npx convex env set DEADDROP_SYNC_KEY "$(openssl rand -base64 32)"
   npx convex deploy
   ```

On a device:

```ts
const store = convexStore({ url: "https://happy-otter-123.convex.cloud", syncKey });
const loop = startSyncLoop({ engine, timer, random, watch: store.watch });
```

## The sync key

A deployment's URL is public by design, so something else has to keep strangers
out. A sign-in provider would do it, but every user would have to register an
OAuth client before syncing their own data. Instead there is one secret per
deployment.

- Every public function checks the key before doing anything else. Digests are
  compared in constant time.
- A deployment with no key, or one shorter than 32 characters, refuses every
  call.
- The key gives access to the stored files only. Deploying code and changing
  environment variables still need the owner's Convex account.
- The key never belongs in a connection URI. `deaddrop+convex://happy-otter-123`
  names the deployment, and the key is stored with the device's other secrets.

What follows from sharing one key:

- **Anyone holding it can read, replace and delete every file** in every dataset
  on the deployment, as with a Postgres password. End-to-end encryption keeps the
  contents private from them, but does not stop deletion.
- **One device cannot be revoked alone.** Change the key and enter the new one on
  the devices that stay. In an encrypted dataset, rotate the encryption key too,
  since the removed device still has it.

## Storage

- A Convex document holds at most 1 MiB, so files are split into chunks of
  1,000,000 bytes. A file larger than one chunk is uploaded piece by piece and
  gets its name in a final transaction, so no reader sees part of it.
- An upload that is never finished is deleted after a day.
- `watch` subscribes to the id of the newest file. It also fires for a device's
  own writes, which costs one extra sync that finds nothing to do.
