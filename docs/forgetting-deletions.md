# Forgetting old deletions

When a row is deleted, every device and the storage keep a small record of it,
with the row's last values. Otherwise a device that was offline would bring the
row back. These records are kept forever, unless you let the dataset forget
them:

```ts
import { enableForgetting } from "@byob-sync/core";

await enableForgetting({ store, dataset: "notes", clock: { now: () => Date.now() } });
```

It is off by default, and **cannot be turned off or changed** afterwards.

| Setting | Default | Meaning |
| --- | --- | --- |
| `expireAfterMs` | 90 days | How long a device may go without a complete sync |
| `delayMs` | 7 days | The longest that storage takes to show a file to every device, plus how far apart their clocks may be |

A deletion is forgotten after `2 × (expireAfterMs + delayMs) + delayMs`: about
201 days by default.

## Before you turn it on

1. Update the app on every device. Older versions refuse to write to the dataset
   from then on (`BYOB_FORMAT_TOO_NEW`).
2. Let every device sync once with the new version. One that has not starts
   again, as if it had been away too long.
3. Turn it on from one device. Then check that `inspectDataset(store, dataset)`
   shows `forgetting`, in case another device wrote the file at the same moment.

## A device that was away too long

A device that had no complete sync for `expireAfterMs` may still hold rows whose
deletion was forgotten. Its next sync replaces its synced tables by what storage
holds. Columns that are not synced, of rows that are still there, stay.

Changes it had not sent are **not** sent. They are kept for the user:

- The result of `pull()`, `flush()` or `sync()` has `restarted: { unsent }`, the
  number of such changes.
- `engine.conflicts()` lists them, with `unsent` set to what the change was:
  `"value"`, `"added"` (to a counter), `"inserted"` or `"deleted"`. This goes for
  every column, not only those with `preserve`.
- To keep one, make the change again. Then call
  `engine.resolveConflict(conflict)`. Only this device lists them.

If storage is empty, or a file in it cannot be read yet, the sync fails with
`BYOB_NOT_READY` and changes nothing. Try again later. The device reads the whole
dataset into memory to start again.

## What is kept

A deleted row is not forgotten while something depends on it:

- a counter in it that is not 0
- a text in it that is still up for review: resolve those conflicts
- a row that is not deleted and names it as its parent.

A device that holds data of tables or columns its version of the app does not
register forgets nothing until it is updated.

## Limits

- If storage takes longer than `delayMs` to show a file to a device, or a clock is
  further off than that, a deleted row can come back, or a change can be ignored
  by some devices. Choose `delayMs` generously, above all for folders that
  another program syncs.
- When [moving to other storage](moving-storage.md), finish all three steps
  within `delayMs`. Until then devices do not see each other's changes.
- Do not delete snapshot files by hand. A new device needs them to know what was
  forgotten.
- Someone who can write to the storage can make devices start again or lose
  changes by changing `dataset.cbor`, which is not encrypted.
