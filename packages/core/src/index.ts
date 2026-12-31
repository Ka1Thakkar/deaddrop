export type { BlobStore, Clock, Random, SqlDriver, SqlRow, SqlValue, Timer, Watch } from "./ports.ts";
export { DeaddropError, type DeaddropErrorCode } from "./errors.ts";
export { hlcFromParts, hlcNext, hlcNextSql, hlcObserve, hlcPhysical } from "./hlc.ts";
export { KEY_LENGTH, padmeLength, validateKeyring, type Keyring } from "./crypto.ts";
export { compareBytes, decodeCbor, encodeCbor, type CborValue } from "./cbor.ts";
export {
  FORMAT_VERSION,
  SEALED_SEGMENT_KIND,
  SEGMENT_KIND,
  MAX_SEGMENT_BYTES,
  decodeSegment,
  encodeSegment,
  parseSegmentName,
  segmentName,
  toHex,
  type Cell,
  type EncodedSegment,
  type Segment,
  type FileKind,
  type SegmentEncryption,
} from "./segment.ts";
export {
  EXISTS_COLUMN,
  counter,
  custom,
  lww,
  quoteIdentifier,
  triggersSql,
  validateSchema,
  type Candidate,
  type ColumnPolicy,
  type CounterPolicy,
  type CustomPolicy,
  type LwwPolicy,
  type Resolver,
  type Schema,
  type TableSpec,
  type TestHooks,
} from "./schema.ts";
export { mergeSql, mergeStatements } from "./merge.ts";
export type { Conflict } from "./conflicts.ts";
export { enableForgetting, type EnableForgettingOptions } from "./forget.ts";
export {
  SyncEngine,
  newId,
  openSync,
  type FlushResult,
  type PullResult,
  type SyncOptions,
} from "./engine.ts";
export {
  DEFAULT_KDF,
  changePassphrase,
  checkKeyring,
  createDataset,
  datasetRoot,
  formatRecoveryCode,
  inspectDataset,
  parseRecoveryCode,
  rotateKey,
  unlockWithPassphrase,
  unlockWithRecoveryCode,
  type CreateDatasetOptions,
  type CreatedDataset,
  type DatasetInfo,
  type Forgetting,
  type KdfParams,
  type RotateKeyOptions,
} from "./keys.ts";
export { validateTarget, type TargetReport, type ValidateTargetOptions } from "./validate.ts";
export { copyDataset, listDatasets, type CopyDatasetOptions, type CopyReport } from "./migrate.ts";
export { formatTarget, parseTarget, type Target } from "./target.ts";
export { startSyncLoop, type SyncLoop, type SyncLoopOptions } from "./loop.ts";
