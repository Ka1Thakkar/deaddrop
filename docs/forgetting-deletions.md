# Forgetting old deletions

When a row is deleted, every device and the storage keep a small record of it,
with the row's last values. Otherwise a device that was offline would bring the
row back. These records are kept forever, unless you let the dataset forget
them:

```ts
import { enableForgetting } from "@deaddrop-sync/core";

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

1. Update the app on every device, and restart it. Older versions refuse to write
   to the dataset from then on (`DEADDROP_FORMAT_TOO_NEW`), but one that is already
   running notices only when it opens its database again.
2. Let every device sync once with the new version. One that has not starts
   again, as if it had been away too long.
3. Turn it on from one device. Then check that `inspectDataset(store, dataset)`
   shows `forgetting`, in case another device wrote the file at the same moment.

## A device that was away too long

A device that had no complete sync for `expireAfterMs` may still hold rows whose
deletion was forgotten. Its next sync replaces its synced tables by what storage
holds. Columns that are not synced stay in rows that are still there. **In rows
that are not, they are lost**, also in new rows that were never sent.

Changes it had not sent are **not** sent. They are kept for the user:

- The result of `pull()`, `flush()` or `sync()` has `restarted: { unsent }`, the
  number of such changes.
- `engine.conflicts()` lists them, with `unsent` set to what the change was:
  `"value"`, `"added"` (to a counter), `"inserted"` or `"deleted"`. This goes for
  every column, not only those with `preserve`.
- To keep one, make the change again. Then call
  `engine.resolveConflict(conflict)`. Only this device lists them.

If storage is empty, or a file in it cannot be read yet, the sync fails with
`DEADDROP_NOT_READY` and changes nothing. Try again later. The device reads the whole
dataset into memory to start again.

## What is kept

A deleted row is not forgotten while something depends on it:

- a counter in it to which some device added more than it took away, or the other
  way round, even if the total is 0
- a text in it that is still up for review: resolve those conflicts
- a row that is not deleted and names it as its parent.

A deleted row in which a `custom` column had concurrent values takes about twice as
long to be forgotten.

The same goes for a parent whose child changed after it was deleted, until that
change is as old. A new row that names a parent deleted long ago shows up only on
the device that wrote it, as the others no longer know the parent.

A device that holds data of tables or columns its version of the app does not
register forgets nothing until it is updated.

## Limits

- A file that a device cannot read, because it lacks the key or a newer version of
  the app wrote it, keeps its syncs from being complete. `pull()` counts such
  files in `unreadable`, `rejected` and `tooNew`. If that lasts for
  `expireAfterMs`, the device stops syncing with `DEADDROP_NOT_READY` until it can
  read them. So do not leave such files in storage, and watch these counts.
- Do not use the key of a deleted row for a new one while devices run different
  versions of the app: columns that one of them does not register can then differ
  between devices. Random keys avoid this.
- A row too large for `maxSegmentBytes` is not sent until it is made smaller or the
  limit is raised. Changes in it that are then more than `expireAfterMs + delayMs`
  older than the last complete sync count as made that long before it. If the
  database was restored from a backup in the meantime, other devices can ignore
  them.
- While `dataset.cbor` is missing or incomplete, a device that has data of its own
  and is new, or was away for a week, does not sync: it fails with
  `DEADDROP_NOT_READY`. If a device finds the file missing, and again one to three
  weeks later, it goes on without it. If it does not look for longer than that, it
  waits for one more week. This goes for every dataset, as the file is what says
  whether the dataset forgets deletions. With an `expireAfterMs` under a week, a device that was away
  for longer than that can keep rows that others forgot, if it syncs just then.
- If storage takes longer than `delayMs` to show a file to a device, or a clock is
  further off than that, a deleted row can come back, or a change can be ignored
  by some devices. Choose `delayMs` generously, above all for folders that
  another program syncs.
- When [moving to other storage](moving-storage.md), finish all three steps
  within `delayMs`. Until then devices do not see each other's changes.
- Do not delete snapshot files by hand. A new device needs them to know what was
  forgotten. If storage loses one, another device replaces it at its next
  complete sync, but a device that joins before that can bring deleted rows back.
  If one is damaged, other devices notice within half of `delayMs`, and a new device
  waits for the replacement for twice `delayMs`. After that it goes on without it.
- Someone who can write to the storage can make devices start again or lose
  changes by changing `dataset.cbor`, which is not encrypted, and can stop them
  from syncing with files that no device can read.
