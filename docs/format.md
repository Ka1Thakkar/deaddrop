# deaddrop storage format, versions 1 and 2

Status of version 1: **frozen** (14 December 2026). Covers plaintext and end-to-end
encrypted segments, key files, checkpoints, compaction, bootstrap snapshots
and lost-file repair.

Frozen means the bytes are fixed: the layout, file names, headers, CBOR
bodies, encryption, key files and `dataset.cbor` below, pinned by the test
vectors at the end. Any change that alters bytes on disk, or that a v1 reader
would misread, needs format version 2. Device behaviour that writes the same
v1 files (when to checkpoint, compact or snapshot, how lost files are
noticed) may still improve without a version change. Not covered yet, and to
come in a later version: splitting checkpoints and snapshots that outgrow one
file.

Before the first release the project was renamed, and with it the magic, the
root folder and the names mixed into encryption keys. Files from before that are
not readable, and the version number stayed the same.

Version 2 is only written to datasets that
[forget old deletions](#forgetting-deletions), and is not frozen yet. It
changes two files: `dataset.cbor`, and snapshots with a floor. Everything else
is version 1 there too.

## Assumptions about storage

The store is "dumb". deaddrop assumes no compare-and-swap, no atomic rename,
no read-after-write or list-after-write consistency, and that a reader may see
a partly written, late, duplicated or missing object. Correctness never
depends on any of these. Each device only ever **creates** files in its own
namespace, and every file is immutable once named. The only deletions are a
device removing files it wrote itself once a checkpoint covers them. Storage
may still lose files; see "Lost files" for how devices notice and repair.

## Layout

```text
deaddrop/v1/<dataset>/dataset.cbor
deaddrop/v1/<dataset>/keys/<keyId>.cbor
deaddrop/v1/<dataset>/sites/<siteId>/seg/<seq:012>-<hash16>.seg
deaddrop/v1/<dataset>/sites/<siteId>/ckpt/<seq:012>-<hash16>.ckpt
deaddrop/v1/<dataset>/sites/<siteId>/snap/<seq:012>-<hash16>.snap
deaddrop/v1/<dataset>/sites/<siteId>/snap/<seq:012>-<hash16>-<floor:015>.snap   (version 2)
```

- `dataset` matches `[A-Za-z0-9_-]{1,64}`. Every device that shares data uses
  the same dataset id.
- `siteId` is 32 lowercase hex characters (16 random bytes). A database takes a
  new site id when it finds it has been restored or cloned (see below).
- `seq` is the site's segment counter, starting at 1, zero-padded to 12
  digits. `hash16` is the first 8 bytes of the segment's SHA-256, in hex.
- Readers ignore every other name: temp files, sync-client conflict copies
  (`… (conflicted copy).seg`), OS junk.
- `dataset.cbor` is the deterministic CBOR map
  `{"dataset": <id>, "encrypted": bool, "format": 1}`. A missing `encrypted`
  means plaintext. `createDataset` writes it, or the first device to flush
  does. Concurrent first writers with the same setting write identical bytes.
  Before its first write, a device checks that its own setting matches
  (`DEADDROP_ENCRYPTION_MISMATCH` otherwise). A partial or corrupt `dataset.cbor`
  makes the device refuse to write until it reads cleanly.
- `keys/<keyId>.cbor` exists only for keys created with a passphrase (see
  [Key files](#key-files)).

## Segment file

```text
"DDRP" | formatVersion u16 BE | kind u8 | bodyLength u32 BE | body | sha256
```

| Field | Value |
|---|---|
| magic | `44 44 52 50` |
| formatVersion | `1`, or `2` for a snapshot with a floor |
| kind | `1`/`2` segment, `3`/`4` checkpoint, `5`/`6` snapshot (plaintext/sealed) |
| bodyLength | length of `body` in bytes |
| body | deterministic CBOR, below |
| sha256 | SHA-256 of every preceding byte |

Body: a CBOR map with text keys in deterministic order:

```text
{ "cells": [cell, …], "covers"?: [name, …], "dataset": text,
  "floor"?: uint, "frontier"?: [entry, …], "seq": uint, "site": text }
cell = [table: text, pk: value, column: text, hlc: uint, site: text, value: value]
value = null | int | float64 | text | bytes
```

`covers` appears in checkpoints only, and `frontier` in snapshots only (see
below). A body has exactly the keys its kind defines; a reader refuses any
other key. `seq` is between 1 and 2^53 − 1, and `hlc` between 0 and 2^63 − 1.
Integers in `pk` and `value` are 64-bit signed, as in SQLite. Text is kept
exactly, including a leading U+FEFF, which some UTF-8 decoders drop.

In a sealed file (kind 2, 4 or 6), `body` is instead the CBOR map
`{ "ct": bytes, "keyId": text, "nonce": bytes(24) }`, with exactly those
keys, and `ct` seals the body above (see [Encryption](#encryption)). The outer SHA-256 still covers the
whole file, so a reader without any key can tell a partial file from a
complete one.

A segment holds the latest state of each cell the site changed since its
previous segment. A row's cells are never split across two segments.
Writers pack rows so every file stays within the 64 MiB readers accept (or a
lower `maxSegmentBytes`). A row too large for any segment stays pending and
is reported as `oversized`. A checkpoint or snapshot that would exceed the
limit is not written. Readers then fall back to the segments, so nothing is
lost, but a site whose state outgrows one file stops compacting, and new
devices stop bootstrapping. Splitting checkpoints and snapshots into chunks
is planned for a later format version.

### Reading a segment

A reader applies a segment only if **all** of these hold, and otherwise treats
it as not yet readable and retries on a later pull:

1. The total length is between 43 bytes and 64 MiB and equals
   `11 + bodyLength + 32`.
2. The magic and version are as above, and the kind matches the file name:
   1 or 2 for `.seg`, 3 or 4 for `.ckpt`, 5 or 6 for `.snap`. A file with a higher version
   that passes checks 1 and 3 is reported as `DEADDROP_FORMAT_TOO_NEW` and left untouched until
   the app upgrades. So later versions keep this frame and the hash in the name.
3. The trailing SHA-256 matches, and its first 8 bytes match the file name.
4. Encryption matches the reader's setting (see [Encryption](#encryption)),
   and a sealed body opens.
5. The body decodes under strict deterministic CBOR (shortest-form integers,
   definite lengths, sorted unique map keys, no trailing bytes, depth ≤ 16).
6. The body's `dataset`, `site`, `seq` and `floor`, if any, match the path it
   was read from.
7. Every cell is a six-element array of the types above, with a non-empty
   table and column, a non-null pk, a 32-hex-character site, and, for an
   existence cell (`column = "-"`), the value `0` or `1`. Every `covers`
   name is a segment name (`<seq:012>-<hash16>.seg`), and every `frontier`
   entry is `<siteId>/seg/<name>.seg` or `<siteId>/ckpt/<name>.ckpt`.

### CBOR profile

RFC 8949 §4.2.1 core deterministic encoding, restricted to: unsigned and
negative integers (any signed 64-bit value), float64 (always float64, so a REAL
never decodes as an INTEGER), text, byte strings, arrays, maps with text keys,
`null`, `true`, `false`. No tags, no indefinite lengths.

## Encryption

A dataset is either plaintext or encrypted; every device must agree. Each
device of an encrypted dataset holds a keyring: one or more 32-byte dataset
keys, each with an id matching `[A-Za-z0-9_-]{1,32}`, one of them current.

Sealing a body `B` for the segment at `(dataset, site, seq)`:

1. `subkey = HKDF-SHA256(ikm = key, salt = empty, info = "deaddrop/seg/v1", L = 32)`.
2. `P = u32BE(len(B)) | B | zero bytes`, padded to `padme(4 + len(B))` bytes.
   PADMÉ rounds a length `L ≥ 2` up so that its lowest `E − S` bits are zero,
   where `E = floor(log2 L)` and `S = floor(log2 E) + 1`.
3. `AAD` = deterministic CBOR of
   `{"dataset", "format": 1, "keyId", "kind", "seq", "site"}`, where `kind`
   is the header's kind byte: 2 for a segment, 4 for a checkpoint, 6 for a
   snapshot. A sealed body cannot be moved between kinds.
4. `ct = XChaCha20-Poly1305(subkey, nonce, AAD).encrypt(P)` with a fresh
   random 24-byte nonce.

Readers with a keyring refuse plaintext segments (`DEADDROP_PLAINTEXT`), so
storage cannot inject unauthenticated data. Readers without one refuse sealed
segments (`DEADDROP_KEY_REQUIRED`). A key id the reader does not hold is
`DEADDROP_KEY_UNKNOWN`; a failed tag or bad padding is `DEADDROP_DECRYPT`. Refused
segments are counted, not applied, and retried on the next pull in case a key
arrives. Because the AAD names the location, a sealed segment moved to
another seq, site or dataset, or relabelled to another key id, fails to open.

### Key files

`keys/<keyId>.cbor` is the deterministic CBOR map

```text
{ "check": bytes(16), "created": uint, "keyId": text, "wraps": [wrap, …] }
passphrase wrap = { "ct", "kind": "passphrase", "m", "nonce", "p", "salt", "t" }
recovery wrap   = { "ct", "kind": "recovery", "nonce", "salt" }
```

- `check` is the first 16 bytes of
  `HMAC-SHA256(HKDF-SHA256(key, info "deaddrop/key-check/v1"), CBOR {"dataset", "keyId"})`.
  A device verifies its current key against it before its first write
  (`DEADDROP_KEY_MISMATCH` otherwise), so a wrong raw key cannot write segments
  no one else can read.
- `created` orders keys. Unlocking makes the newest key it opens current.
- Each wrap seals the 32-byte key with XChaCha20-Poly1305 under a key
  encryption key (KEK) with AAD = CBOR
  `{"dataset", "keyId", "kind", "purpose": "deaddrop/key-wrap/v1"}`:
  - passphrase: `KEK = Argon2id(NFKC(passphrase), salt(16), m KiB, t, p)`.
    The default cost is m = 19456, t = 2, p = 1. Readers skip wraps above
    m = 1 GiB, t = 16 or p = 16, because storage chooses these numbers.
  - recovery: `KEK = HKDF-SHA256(code, salt, info "deaddrop/recovery/v1")`, where
    `code` is 20 random bytes shown to the user once as 32 Crockford base32
    characters in groups of four.

Rotation: `rotateKey` adds a new key and makes it current. Old segments stay readable as
long as devices keep the old key. A new key is wrapped under the passphrase and
a new recovery code, never under an old key, so a revoked device that kept the
old key cannot unwrap it. Revoking a device also needs new storage
credentials. `changePassphrase` rewrites the passphrase wraps and keeps the
recovery wraps.

Threat model: storage is honest but curious, and may also delete, withhold,
reorder or forge files. Encryption guarantees confidentiality and integrity,
not availability. Storage still sees dataset and site ids, file counts,
padded sizes and timing. Every key holder is fully trusted and can write as
any site.

## Cells and merge

Each synced row is a set of cells keyed by `(table, pk, column)`:

- `column = "-"` is the row-existence register: `1` live, `0` deleted.
- every other column is a last-writer-wins register.

Some [merge policies](merge-policies.md) keep more than one cell for a column
`c`, under names that cannot be SQL identifiers here. To a reader that does not
know the policy, and to every file, they are cells like any other:

| Column | Policy | Value |
|---|---|---|
| `c^` | preserve, custom | the run the cell `c` belongs to, an integer; same stamp as `c` |
| `c!<run>.<site>` | preserve, custom | the newest value of that run that lost to another run, with the stamp it was written with; or null |
| `c+<site>` | counter | the total that site has added, an integer. A counter has no cell `c`. `<site>` is 32 zeros for what a migration filled in |

A reader treats a file with a `…^` cell that is not an integer as invalid.

A **run** is a series of values one site wrote, each replacing its own previous
one, and is named by the `hlc` of its first. A row inserted again starts a new
run. A device that replaces a value of another site, deletes a row, or resolves
a conflict writes null to that value's `c!…` cell, stamped `hlc + 1` with the
**value's** site. So the mark outranks the value it settles, and a later value
of the same run outranks the mark or, at an equal stamp, its null.

Every reader derives `c!…` cells itself when it sees one run lose to another.
The site that published the losing value also writes the cell, because its next
value replaces the old one in its own checkpoints. A `c!…` cell that is not
null is a conflict, unless it names the run `c` belongs to. A custom column
shows the resolver's choice among `c` and those cells, oldest first, or the
newest of them if the resolver fails.

A cell's stamp is `(hlc, site)`. `hlc` packs `(physicalMs << 16) | counter`.
The winner for a key is the cell with the greatest stamp, compared by `hlc`,
then `site` as text, then, for byte-identical stamps (only possible from a
buggy or hostile writer), the greater value in SQLite's ordering. The order is
total, so every replica picks the same winner from any set of segments in any
order, any number of times.

A row appears in the app table when its existence cell is `1` and the row it
belongs to, if its table declares a parent, has an existence cell. A row already
in the table stays, with its new values, even if its new parent is unknown. Whoever
writes an existence cell of `1` writes every column it knows in the same
segment, so a registered column without a cell was unknown to that writer: the
row shows the column's default, or is held back if the column is required and
has none.

A reader does not know the policy of a table or column it does not register, so
it must not merge those cells. It keeps the greatest per
`(table, pk, column, site)`, and merges them once an upgrade registers them.
A delete and a concurrent edit to another column do not
conflict: the edit's column cell wins its own register, but the row stays
deleted while the existence cell says `0`.

## Checkpoints and compaction

A checkpoint `sites/<siteId>/ckpt/<seq>-<hash16>.ckpt` has the segment body
plus `"covers": [name, …]`, the names of the site's segments it folds in.
Only checkpoints carry `covers`. Its cells are the fold (the winning cell per
key) of every segment this database wrote and recorded, so applying it is
the same as applying all of them. `seq` is the highest such segment's seq.

- **Writing.** A device writes a checkpoint once `checkpointEvery` (default
  64) of its recorded segments are not yet covered. `covers` lists every
  recorded segment it has not yet deleted.
- **Reading.** A reader applies every checkpoint it has not applied, records
  each covered segment as applied by its exact name, and then applies the
  remaining segments. It never skips a segment because of its seq alone. A
  restored copy that cannot see its own files may reuse a seq, and its new
  segment, having a new name, still reaches every reader.
- **Compaction.** Once the device's newest checkpoint is older than
  `compactAfterMs` (default 7 days) by its own clock, it reads that
  checkpoint back and verifies it, then deletes the segments that checkpoint
  or an earlier one covers, and its own older checkpoints. A device deletes
  only files it recorded writing, never another writer's, and never without a
  clock. The grace period lets slow sync clients deliver the checkpoint
  before the deletions.
- **Failed writes.** A device records each segment's name before writing it.
  If the write reports failure, the segment may or may not exist: readers
  apply it like any other segment if it does, and its cells are re-sent in
  later segments anyway. Checkpoints do not list it in `covers`, but
  compaction deletes it with the segments of the first checkpoint written while
  nothing is pending, which holds all its cells.
  Deleting a file that does not exist must succeed.

## Bootstrap snapshots

A snapshot `sites/<siteId>/snap/<seq>-<hash16>.snap` has the segment body
plus `"frontier": [entry, …]`, where each entry is `<siteId>/seg/<name>` or
`<siteId>/ckpt/<name>`. Only snapshots carry `frontier`. Its cells are every
winning cell the writer holds, and the greatest per site of those it does not
know how to merge, so a key can appear more than once. And the frontier names the files those cells
are the fold of that storage still holds, as far as the writer knows. Snapshot seqs are a separate per-site counter and say
nothing about segment seqs.

- **Writing.** A device writes a snapshot once `snapshotEvery` (default 256)
  files have been applied since its last one, and only when no local change
  is pending, so the cells contain nothing that is not already in storage.
  The cells and the frontier are read in one transaction.
- **Reading.** Only a database that has applied nothing yet, or that just took
  a new site id after a restore, uses a snapshot.
  It applies the first readable one, highest seq first, records it and every
  frontier entry as applied, and then pulls the remaining checkpoints and
  segments as usual. Other devices never read snapshots.
- **Compaction.** Once a device's newest snapshot is past the grace period
  and reads back intact, the device deletes its own older snapshots.
- Without a floor (see [Forgetting deletions](#forgetting-deletions)),
  snapshots are an optimisation, and deleting every one loses nothing.
- **Forgetting applied files.** After a pull, a device forgets an applied
  file that storage no longer lists when a checkpoint of the same site with
  an equal or higher seq is both applied and still listed. Compaction only
  deletes files below such a checkpoint, so the file is gone for good. If it
  ever reappears, through a listing that missed it or a storage rollback,
  merging it again changes nothing. A frontier therefore lists about as many
  files as storage holds, not every file ever applied. A file that a
  bootstrapping device finds outside the frontier is simply applied again.

## Forgetting deletions

A deletion is a row whose existence cell is `0`. It must be kept while any
device may still write what it knew of the row. A dataset can opt in to
forgetting it after that ([for app developers](forgetting-deletions.md)).
`packages/sim/src/deletion-model.ts` explains why each rule below is needed.

`dataset.cbor` then is `{"dataset": <id>, "encrypted": bool, "forget":
{"delay": uint, "expire": uint, "since": uint}, "format": 2}`, in ms. Apps that
only know version 1 refuse to write to it once they check this file again, which
they do when they open the database. The first setting a device sees is
the one it keeps, and it writes it back if `dataset.cbor` lost it or is gone.

- **Completed sync.** A device completes a sync when it has merged every file
  listed, or found it forged, damaged for longer than `delay`, or sealed in a
  dataset that is not encrypted, and then published every local change, except
  rows too large for a file. The sync counts from when its pull began.
- **Expiry.** A device that has not completed a sync for `expire` neither merges
  nor writes. It reads the snapshot with the highest floor and every other
  checkpoint and segment, and then, in one transaction, puts aside its unsent
  changes, drops everything it knew, takes a new site id and merges what it
  read. Rows of tables it does not register stay, and are checked against storage
  once it registers them again. If storage holds no such file, or one that may still become readable, it
  changes nothing and fails with `DEADDROP_NOT_READY`.
- **Floor.** From `since + delay` on, after a completed sync that began at `t`,
  a device's floor is `t − (2 × (expire + delay) + delay)`. It never goes down.
  Every deletion from before it is known to every device that may write.
- **Forgetting.** A device drops all cells of a deleted row when all of them are
  from before its floor, none was settled since (a `!` cell that became NULL),
  none is pending, no device's contribution to a count in it is other than 0, none of
  its values is up for review (see below for `custom` columns), and no row names it as its parent that is live or has a cell from after
  the floor. It forgets nothing while it
  holds cells of tables or columns it does not know. Nobody reviews the
  concurrent values of a `custom` column, so once the deletion is below the floor,
  a device writes a NULL `!` cell for each that is left. The row can go once those
  cells have waited as well.
- **Refusing.** A device with a floor ignores cells from before it, except a
  NULL `!` cell of a row it holds. It knew them all, so what it does not hold was
  forgotten.
- **Snapshots with a floor.** A device with a floor writes it in its snapshots,
  as `"floor"` in the body and in the name. Such a file has formatVersion 2. Its
  frontier may name files that still hold forgotten cells.
- **Leaving cells out.** A site leaves its forgotten cells out of its
  checkpoints only up to the floor of a snapshot it wrote at least `delay` ago,
  and that it then reads back intact.
  If none accounts for them, it writes one, whatever `snapshotEvery` says. So
  snapshots with a floor are **not** optional: without them a new device could
  show a row whose deletion is gone. Every device remembers the highest floor
  it saw. If storage loses that snapshot, a device whose own floor is as high
  writes a new one. The same goes if no snapshot with that floor is intact: every
  device reads one back twice per `delay`.
- **Joining.** A device that never sent or received anything starts from the
  readable snapshot with the highest floor, then the highest seq, and takes over
  its floor, even if it does not see `dataset.cbor` yet. It passes over one with a floor for
  one with a lower floor only after it was unreadable for `2 × delay`, and waits
  until then (`DEADDROP_NOT_READY`). It first raises the stamps of what it wrote before to at
  least `now − expire`, as others would refuse older ones. A device that is up to
  date does the same, with `synced − expire − delay`, for changes of its own that it
  could not publish for that long, because their row was too large. `synced` is when
  it last started a pull that merged every file, or a little earlier.
- **Unknown settings.** If storage has files of the dataset but `dataset.cbor` is
  missing or malformed, a device that never saw the setting, holds cells, and
  completed no sync in the last 7 days neither merges nor writes
  (`DEADDROP_NOT_READY`). If it finds the file missing, and again 7 to 21
  days later without having seen it in between, it goes on. If it looks again only
  later than that, it waits for another 7 days, once.

This relies on two things that nothing else in this format does: storage shows a
file to every device within `delay`, and clocks differ by no more than that.

## Restore and clone detection

Before writing, a site lists its own namespace. If storage holds a segment or
checkpoint (not a snapshot) from its site id with a higher seq than this database ever
reserved, the database is a restored backup or a copy. It takes a fresh site
id, starts a fresh own-log (nothing to checkpoint or delete yet), and keeps
every local change. Listings may miss files, so detection is best effort;
last-writer-wins columns do not depend on it (see checkpoint reading above), but
counters and conflicts tell writers apart by site, and do (see the limits in
[merge policies](merge-policies.md)). It runs before a pull merges anything, and
moves the counter changes and values the copy had not published yet to the new
site id. Values keep their `hlc`, so one that won a tie by site id may now lose
it: the copy reads every file again that storage still holds. A site reserves a seq in a committed transaction **before** it writes
the segment, so a crash can never make it reuse a seq.

## Lost files

Storage can lose files: a provider restores an older backup, or someone
deletes files by hand. Compaction also deletes files, but only ones below a
checkpoint of the same site, so the two can be told apart.

A reader treats an applied segment as **vanished** when it is missing from a
listing, no checkpoint of its site with an equal or higher seq is known
(listed or applied), and reading it returns nothing. An applied checkpoint
is vanished on the same terms, except that it does not explain itself. A
listing can miss files that exist, so the read is required. Confirmed
vanished files are remembered and counted on every pull until a checkpoint
explains them. A store that shows new files late can make a reader briefly
count a file whose covering checkpoint it cannot see yet.

A writer checks, before it writes, that the files it recorded writing still
exist: its newest checkpoint, and every segment with a higher seq. If one is
gone (missing from the listing and from a read), it writes a checkpoint at
once. A checkpoint holds the fold of everything the site ever wrote, so this
republishes whatever was lost, and it explains the lost files to readers.
Own files it saw in a pull count too, since a put can land and still report
failure. If only other devices saw such a file before storage lost it, its
cells are not lost: they were still pending, and went out in a later
segment. Readers keep counting it until the writer's next checkpoint.

If that checkpoint would exceed the size limit, the writer instead queues
every cell of its own that still wins to be written again, with its original
stamp, in ordinary segments, and remembers the lost files as handled. No
cells are lost, but no checkpoint explains the lost files, so readers keep
counting them as vanished until chunked checkpoints exist.

What a writer no longer holds cannot be republished: files of a site whose
database was restored from an older backup, or that took a new site id.
Readers that applied them keep their cells and keep counting them as
vanished; other devices never receive them.

## Test vectors

- `testdata/segment-v1-basic.json`: `{name, hex}` for a six-cell plaintext
  segment covering every value type (cells listed in
  `packages/core/test/segment.test.ts`).
- `testdata/segment-v1-sealed.json`: a two-cell sealed segment with key bytes
  `00..1f` and nonce bytes `00..17` (cells listed in
  `packages/core/test/crypto.test.ts`).
- `testdata/files-v1.json`: a plaintext checkpoint with `covers`, a
  plaintext snapshot with `frontier` across two sites, and the same
  checkpoint sealed (kind 4) with the key and nonce above. Also an encrypted
  dataset's `dataset.cbor` and `keys/k1.cbor`, created with every random byte
  taken from a counter `00, 01, 02, …` and Argon2id m = 8, t = 1, p = 1, with
  its passphrase, recovery code and key (inputs in
  `packages/core/test/vectors.test.ts`).

- `testdata/files-v2.json`: that dataset's `dataset.cbor` once it forgets
  deletions, and the snapshot above with a floor, plaintext and sealed (kind 6).

An independent implementation should produce the same bytes.
