# Moving to other storage

A dataset's files have the same names and bytes in every kind of storage, so
moving one means copying its files. No device has to sync from scratch.

```sh
node packages/cli/src/main.ts migrate ~/Dropbox/notes "deaddrop+s3://my-bucket/notes?region=eu-west-1"
```

1. **Copy** with the command above.
2. **Switch every device**: open its database with the new store. Edits it had
   not synced yet go to the new storage.
3. **Copy again** once the last device has switched. This brings over what
   devices wrote to the old storage in the meantime. Keep the old storage until
   then.

Until that last copy, do not rotate the encryption key or change the passphrase.
The new storage keeps its own key files, so a passphrase changed in the old one
does not carry over: change it again in the new one. The copy tells you when the
two differ.

If the key was rotated in both, files sealed with the old storage's new key are
not copied, and are counted. A device that holds that key cannot sync with the
new storage. Unlock the new storage on it with the new storage's passphrase and
open its database with that keyring: it then writes its own changes again. Keep
the old storage until every device has done so.

If the dataset [forgets old deletions](forgetting-deletions.md), finish all three
steps within its `delayMs`, 7 days by default.

Do not open or create a dataset in the new storage before the first copy has
finished. Do not point a device at new, empty storage without copying. It would write only
what it wrote itself, not what it received from other devices.

## What to expect

- The old storage is not changed, and devices may keep syncing during the copy.
- Every data file's checksum is checked before it is copied. Key files and
  `dataset.cbor` have none, so only their structure is checked. Every file
  written is read back. Files that fail are named, and the exit code is 1.
- Running it again, also after a failure, copies only what is missing. It may
  copy back old files that a device has since tidied away in the new storage.
  They change nothing and only take up space.
- An encrypted dataset needs no passphrase to copy, and stays encrypted with the
  same keys.
- It refuses new storage that already holds an unrelated dataset with the same
  id.

## Credentials

They are read from environment variables, never from the command line. The names
start with `DEADDROP_FROM_` for the old storage and `DEADDROP_TO_` for the new one, such as
`DEADDROP_TO_ACCESS_KEY_ID`.

| Storage | Variables |
| --- | --- |
| Folder | none |
| S3 | `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, and `SESSION_TOKEN` if you have one |
| WebDAV | `USERNAME` and `PASSWORD`, or `TOKEN` |
| Postgres | `USERNAME`, `PASSWORD` |
| Convex | `SYNC_KEY` |

An app can do the same with `copyDataset()` from `@deaddrop-sync/core`.
