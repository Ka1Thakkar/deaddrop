# byob-sync

Working name. A local-first sync engine for SQLite where the end user brings the
backend: Postgres, Convex, S3, WebDAV, or a plain shared folder.

Status: early exploration.

## Storage adapters

| Package | Target | Tested against |
| --- | --- | --- |
| `@byob-sync/store-folder` | a local or synced folder | the real file system |
| `@byob-sync/store-s3` | S3-compatible object storage | an in-process fake S3 that checks SigV4 signatures |
| `@byob-sync/store-webdav` | WebDAV servers | an in-process fake mimicking Nextcloud and Apache quirks |

Every adapter must pass the shared [conformance suite](packages/conformance/src/index.ts).
The S3 and WebDAV adapters have not yet been run against real servers such as
AWS S3, Cloudflare R2, MinIO or Nextcloud. Postgres and Convex adapters are not
written yet.

## Research foundations

- Shapiro et al., [A Comprehensive Study of Convergent and Commutative Replicated Data Types (2011)](https://www.lip6.fr/Marc.Shapiro/papers/2011/Comprehensive-CRDTs-RR7506-2011-01.pdf)
  provides the CRDT foundations for deterministic merges. The current
  [merge implementation](packages/core/src/schema.ts) uses a last-writer-wins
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
