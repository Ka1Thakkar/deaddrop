# deaddrop

A local-first sync engine for SQLite in TypeScript, where each user brings the
backend: a plain shared folder, S3, WebDAV, Postgres or Convex. Devices write to
their own database, also offline, and leave their changes as files in that storage
for the others to pick up. There is no sync server to run, and the files can be
encrypted end to end.

**[Getting started](docs/getting-started.md)** shows how to use it in an app.

It is not on npm yet, and most storage adapters have only been tested against
stand-ins for the real service: see below.

## Merging

Each column has a [merge policy](docs/merge-policies.md): the newest value wins,
the losing text is kept for review, changes add up, or your own function decides.
Devices may run different versions of the app's schema.

Deletions are remembered forever, unless you let the dataset
[forget old ones](docs/forgetting-deletions.md).

## Storage adapters

| Package | Target | Tested against |
| --- | --- | --- |
| `@deaddrop-sync/store-folder` | a local or synced folder | the real file system |
| `@deaddrop-sync/store-folder/browser` | a folder picked in the browser (Chromium), or its private file system | fake browser handles on the real file system, and Chrome's private file system |
| `@deaddrop-sync/store-s3` | S3-compatible object storage | an in-process fake S3 that checks SigV4 signatures |
| `@deaddrop-sync/store-webdav` | WebDAV servers | an in-process fake mimicking Nextcloud and Apache quirks |
| `@deaddrop-sync/store-postgres` | a Postgres database (Node, Electron) | the real `pg` client on PGlite, Postgres compiled to WebAssembly |
| `@deaddrop-sync/store-convex` | a Convex deployment ([setup](docs/convex.md)) | Convex's mock backend, `convex-test` |

Every adapter must pass the shared [conformance suite](packages/conformance/src/index.ts).
The browser folder adapter has not been tried on a folder a user picked, only on
Chrome's private file system, which has the same interface. Apart from the
folder adapters, none has been run against a real server yet: not AWS S3,
Cloudflare R2, MinIO or Nextcloud, nor a networked Postgres or a Convex
deployment.

The Postgres and Convex adapters also have a `watch`. Passed to `startSyncLoop`,
it starts a sync as soon as another device writes. The other adapters poll.

`deaddrop migrate` copies a dataset from any of these to any other, except storage
inside a browser, where the app has to call `copyDataset()`: see
[Moving to other storage](docs/moving-storage.md).

## SQLite drivers

| Package | SQLite library |
| --- | --- |
| `@deaddrop-sync/driver-node-sqlite` | `node:sqlite` |
| `@deaddrop-sync/driver-wa-sqlite` | [wa-sqlite](https://github.com/rhashimoto/wa-sqlite), in the browser |

Every driver must pass the shared [driver suite](packages/conformance/src/driver.ts).
Install wa-sqlite from GitHub: the npm package of that name is an old copy that
its author did not publish.

## Examples

- [`examples/two-dbs`](examples/two-dbs/main.ts): two databases sync through a folder, in Node.
- [`examples/web`](examples/web/README.md): a notes app in the browser.

## Research foundations

- Shapiro et al., [A Comprehensive Study of Convergent and Commutative Replicated Data Types (2011)](https://www.lip6.fr/Marc.Shapiro/papers/2011/Comprehensive-CRDTs-RR7506-2011-01.pdf)
  provides the CRDT foundations for deterministic merges. The current
  [merge implementation](packages/core/src/merge.ts) uses a last-writer-wins
  register per column, ordered primarily by `(hlc, site)`, plus a separate
  row-existence register. Taking the maximum register state makes repeated and
  reordered delivery converge when replicas receive the same updates.
- Kulkarni et al., [Logical Physical Clocks and Consistent Snapshots in Globally Distributed Databases (2014)](https://cse.buffalo.edu/tech-reports/2014-04.pdf)
  introduces hybrid logical clocks, combining physical time with logical
  ordering. Our [clock implementation](packages/core/src/hlc.ts) packs physical
  milliseconds and a 16-bit logical counter into an integer. Local stamps
  advance beyond the previous stamp and any observed remote stamp; site IDs
  break ties between replicas. This ordering does not guarantee which concurrent
  edit happened last in real time.

These papers underpin techniques used here; citing them does not mean this
project reproduces or validates every algorithm or result in either paper,
including the consistent-snapshot algorithms.

## License

[MIT](LICENSE)
