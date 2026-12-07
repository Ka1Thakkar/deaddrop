# byob-sync storage format, version 1 (draft)

Status: draft, written from the milestone 1 implementation. Plaintext only;
encryption, checkpoints and compaction come later and will bump the format
version where they change bytes on disk.

## Assumptions about storage

The store is "dumb". byob-sync assumes no compare-and-swap, no atomic rename,
no read-after-write or list-after-write consistency, and that a reader may see
a partly written, late, duplicated or missing object. Correctness never
depends on any of these. Each device only ever **creates** files in its own
namespace, and every file is immutable once named.

## Layout

```text
byob/v1/<dataset>/dataset.cbor
byob/v1/<dataset>/sites/<siteId>/seg/<seq:012>-<hash16>.seg
```

- `dataset` matches `[A-Za-z0-9_-]{1,64}`. Every device that shares data uses
  the same dataset id.
- `siteId` is 32 lowercase hex characters (16 random bytes). A database takes a
  new site id when it finds it has been restored or cloned (see below).
- `seq` is the site's segment counter, starting at 1, zero-padded to 12
  digits. `hash16` is the first 8 bytes of the segment's SHA-256, in hex.
- Readers ignore every other name: temp files, sync-client conflict copies
  (`… (conflicted copy).seg`), OS junk.
- `dataset.cbor` is the deterministic CBOR map `{"dataset": <id>, "format": 1}`.
  Concurrent first writers write identical bytes. Readers do not depend on it
  in version 1.

## Segment file

```text
"BYOB" | formatVersion u16 BE | kind u8 | bodyLength u32 BE | body | sha256
```

| Field | Value |
|---|---|
| magic | `42 59 4f 42` |
| formatVersion | `1` |
| kind | `1` (segment) |
| bodyLength | length of `body` in bytes |
| body | deterministic CBOR, below |
| sha256 | SHA-256 of every preceding byte |

Body: a CBOR map with text keys in deterministic order:

```text
{ "cells": [cell, …], "dataset": text, "seq": uint, "site": text }
cell = [table: text, pk: value, column: text, hlc: uint, site: text, value: value]
value = null | int | float64 | text | bytes
```

A segment holds the latest state of each cell the site changed since its
previous segment. A row's cells are never split across two segments.

### Reading a segment

A reader applies a segment only if **all** of these hold, and otherwise treats
it as not yet readable and retries on a later pull:

1. The total length is between 43 bytes and 64 MiB and equals
   `11 + bodyLength + 32`.
2. The magic, version and kind are as above. A higher version is reported as
   `BYOB_FORMAT_TOO_NEW` and left untouched until the app upgrades.
3. The trailing SHA-256 matches, and its first 8 bytes match the file name.
4. The body decodes under strict deterministic CBOR (shortest-form integers,
   definite lengths, sorted unique map keys, no trailing bytes, depth ≤ 16).
5. The body's `dataset`, `site` and `seq` match the path it was read from.
6. Every existence cell (`column = "-"`) holds `0` or `1`.

### CBOR profile

RFC 8949 §4.2.1 core deterministic encoding, restricted to: unsigned and
negative integers (any signed 64-bit value), float64 (always float64, so a REAL
never decodes as an INTEGER), text, byte strings, arrays, maps with text keys,
`null`, `true`, `false`. No tags, no indefinite lengths.

## Cells and merge

Each synced row is a set of cells keyed by `(table, pk, column)`:

- `column = "-"` is the row-existence register: `1` live, `0` deleted.
- every registered column is a last-writer-wins register.

A cell's stamp is `(hlc, site)`. `hlc` packs `(physicalMs << 16) | counter`.
The winner for a key is the cell with the greatest stamp, compared by `hlc`,
then `site` as text, then, for byte-identical stamps (only possible from a
buggy or hostile writer), the greater value in SQLite's ordering. The order is
total, so every replica picks the same winner from any set of segments in any
order, any number of times.

A row appears in the app table when its existence cell is `1` and every
registered column has a cell. Otherwise it is held in `byob_cells` until the
missing cells arrive. A delete and a concurrent edit to another column do not
conflict: the edit's column cell wins its own register, but the row stays
deleted while the existence cell says `0`.

## Restore and clone detection

Before writing, a site lists its own namespace. If storage holds a segment from
its site id with a higher seq than this database ever reserved, the database
is a restored backup or a copy. It takes a fresh site id and keeps every local
change. A site reserves a seq in a committed transaction **before** it writes
the segment, so a crash can never make it reuse a seq.

## Test vectors

`testdata/segment-v1-basic.json` holds `{name, hex}` for a six-cell segment
covering every value type, built by `packages/core/test/segment.test.ts`. An
independent implementation should produce the same bytes from the cells
listed in that test.
