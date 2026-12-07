export type ByobErrorCode =
  | "BYOB_SCHEMA"
  | "BYOB_FORMAT"
  | "BYOB_FORMAT_TOO_NEW"
  | "BYOB_INVARIANT"
  | "BYOB_DATASET";

/** Failures carry a stable code; callers classify by code, never by message. */
export class ByobError extends Error {
  readonly code: ByobErrorCode;

  constructor(code: ByobErrorCode, message: string) {
    super(message);
    this.name = "ByobError";
    this.code = code;
  }
}
