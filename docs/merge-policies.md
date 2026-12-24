# Merge policies

Each synced column has a policy that says what happens when two devices change
it without having seen each other's change. The app keeps using ordinary SQL:
triggers capture every write.

```ts
import { counter, custom, lww, openSync } from "@byob-sync/core";

const schema = {
  books: { pk: "id", columns: { title: lww(), opened: counter() } },
  notes: {
    pk: "id",
    columns: { book: lww(), body: lww({ preserve: true }) },
    parent: { table: "books", column: "book" },
  },
  daily: { pk: "day", columns: { quote: custom((a, b) => (a.writtenAt <= b.writtenAt ? a : b)) } },
};
```

| Policy | Concurrent changes |
| --- | --- |
| `lww()` | The newest wins. The other is dropped. |
| `lww({ preserve: true })` | The newest wins. The other is kept for review. |
| `counter()` | They add up. |
| `custom(resolver)` | Your function picks one. |

For a set, such as tags on a note, use a table with one row per member and a
key both devices derive, such as `noteId:tagId`.

## `lww({ preserve: true })`

For text people write. `engine.conflicts()` lists every value that lost to a
concurrent edit, or whose row was deleted by a device that had not seen it. A
deletion wins over a concurrent edit, so the text shows up with
`deleted: true`.

`engine.resolveConflict(conflict)` marks one as dealt with, on every device. It
does not change the row. To use the losing text, write it to the row first.

- An edit made after seeing another is not a conflict, on any device.
- If a device keeps editing while another's edit is on its way, only its newest
  text is kept.
- Equal texts are one conflict. A text equal to the current value is none.
- NULL is never reported.

## `counter()`

Any change to the column counts as a difference: `likes = likes + 1` is +1, and
`likes = 0` is minus whatever the device showed. The column must be declared
`DEFAULT 0`, and holds integers only. Contributions of one device beyond 2^53
are refused.

If two devices insert the same row, their starting values add up.

## `custom(resolver)`

The resolver gets two concurrent values, `{ value, writtenAt, site }`, and
returns one of them. With more than two, it runs over all of them, oldest first.
Every device does this in the same order, so the result is the same everywhere
even if the function is not associative.

- It must be pure, and every version of the app must ship the same one.
- NULL never reaches it. A NULL gives way to any other concurrent value.
- A write by a device that already showed the result replaces it.

## Parents

With `parent`, a row that arrives before the row it points to waits, and shows
up once that one arrives. Deleting the parent leaves its children in place. Do
not enforce foreign keys on synced tables.

## Changing the schema

Devices may run different versions of the app.

- **Adding a table or a column** needs nothing but your own `ALTER TABLE`,
  before `openSync`. Until a device upgrades, it keeps what it does not know,
  and passes it on. After the upgrade it merges it.
- A row written by an older version shows a new column's default. Only literal
  defaults are used. A row waits if the column is `NOT NULL` without one.
- Values your migration writes into a new column are synced, unless another
  device already wrote that column of the row.
- **Changing a column's policy** is refused (`BYOB_SCHEMA`), because older
  devices would keep merging it the old way. Add a new column and copy.
- **Renaming** a column is the same: add, then copy.
- **Dropping** a column: drop the triggers `byob_<table>_ai`, `_au` and `_ad`
  first, then the column. `openSync` creates the triggers again.

## Limits

- No uniqueness beyond the primary key, and no rules across rows, such as
  "balance at least 0".
- Conflicts and counters tell devices apart by site id. A restored backup
  takes a new one as soon as it sees its own newer files in storage. If storage
  does not list them yet and it writes first, conflicts of that device can be
  missed, its counts can be lost, and a `custom` column can differ between
  devices. Plain `lww` columns are not affected.
- Counter changes still pending when a backup was made count twice if the
  original database synced them later.
