export type { BlobStore, Clock, Random, SqlDriver, SqlRow, SqlValue } from "./ports.ts";
export { ByobError, type ByobErrorCode } from "./errors.ts";
export { hlcFromParts, hlcNext, hlcNextSql, hlcObserve, hlcPhysical } from "./hlc.ts";
export { compareBytes, decodeCbor, encodeCbor, type CborValue } from "./cbor.ts";
export {
  FORMAT_VERSION,
  MAX_SEGMENT_BYTES,
  decodeSegment,
  encodeSegment,
  parseSegmentName,
  segmentName,
  toHex,
  type Cell,
  type EncodedSegment,
  type Segment,
} from "./segment.ts";
export {
  EXISTS_COLUMN,
  lww,
  mergeSql,
  quoteIdentifier,
  triggersSql,
  validateSchema,
  type ColumnPolicy,
  type LwwPolicy,
  type Schema,
  type TableSpec,
  type TestHooks,
} from "./schema.ts";
export {
  SyncEngine,
  datasetRoot,
  newId,
  openSync,
  type FlushResult,
  type PullResult,
  type SyncOptions,
} from "./engine.ts";
