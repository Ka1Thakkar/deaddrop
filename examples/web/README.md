# Notes in the browser

SQLite runs in a worker and keeps its database in the browser's private file
system. Notes sync through a folder you pick, such as one in Dropbox or iCloud
Drive. Picking a folder needs a Chromium browser, such as Chrome or Edge. In
other browsers the notes stay on the device.

```sh
npm install
cd examples/web
npm run dev
```

To try two devices in one browser, open `/?device=a` and `/?device=b` and choose
the same folder in both. Add `&private-folder` to both to sync through a folder
inside the browser instead.

Choose the folder with care: this example keeps to the first one. An app that
lets people change it must [copy the dataset](../../docs/moving-storage.md) first.

- [`src/worker.ts`](src/worker.ts) opens the database, runs the sync loop, and
  lets only one tab at a time use a database.
- [`src/main.ts`](src/main.ts) is the page. It never saves over text that
  arrived while the user was typing.
- [`../notes`](../notes/index.ts) holds the tables and merge policies.

`npm run test:web`, in the root folder, runs the app in your installed Chrome.
