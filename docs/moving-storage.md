# Moving to other storage

A dataset's files have the same names and bytes in every kind of storage, so
moving one means copying its files. No device has to sync from scratch.

```sh
node packages/cli/src/main.ts migrate ~/Dropbox/notes "byob+s3://my-bucket/notes?region=eu-west-1"
```

1. **Copy** with the command above.
2. **Switch every device**: open its database with the new store. Edits it had
   not synced yet go to the new storage.
3. **Copy again** once the last device has switched. This brings over what
   devices wrote to the old storage in the meantime. Keep the old storage until
   then.

Do not point a device at new, empty storage without copying. It would write only
what it wrote itself, not what it received from other devices.

## What to expect

- The old storage is not changed, and devices may keep syncing during the copy.
- Every file's checksum is checked before it is copied, and the file is read back
  afterwards. Files that fail are named, and the exit code is 1.
- Running it again, also after a failure, copies only what is missing. It may
  copy back old files that a device has since tidied away in the new storage.
  They change nothing and only take up space.
- An encrypted dataset needs no passphrase to copy, and stays encrypted with the
  same keys.
- It refuses new storage that already holds an unrelated dataset with the same
  id.

## Credentials

They are read from environment variables, never from the command line. The names
start with `BYOB_FROM_` for the old storage and `BYOB_TO_` for the new one, such as
`BYOB_TO_ACCESS_KEY_ID`.

| Storage | Variables |
| --- | --- |
| Folder | none |
| S3 | `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, and `SESSION_TOKEN` if you have one |
| WebDAV | `USERNAME` and `PASSWORD`, or `TOKEN` |
| Postgres | `USERNAME`, `PASSWORD` |
| Convex | `SYNC_KEY` |

An app can do the same with `copyDataset()` from `@byob-sync/core`.
