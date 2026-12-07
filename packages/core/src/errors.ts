export type ByobErrorCode =
  | "BYOB_SCHEMA"
  | "BYOB_FORMAT"
  | "BYOB_FORMAT_TOO_NEW"
  | "BYOB_INVARIANT"
  | "BYOB_DATASET"
  /** A keyring is malformed. */
  | "BYOB_KEY"
  /** A segment is encrypted and this device has no keyring. */
  | "BYOB_KEY_REQUIRED"
  /** A segment is sealed with a key id this device does not hold. */
  | "BYOB_KEY_UNKNOWN"
  /** A segment fails authentication: wrong key, or tampered with. */
  | "BYOB_DECRYPT"
  /** A plaintext segment appeared in a dataset this device reads encrypted. */
  | "BYOB_PLAINTEXT";

/** Failures carry a stable code; callers classify by code, never by message. */
export class ByobError extends Error {
  readonly code: ByobErrorCode;

  constructor(code: ByobErrorCode, message: string) {
    super(message);
    this.name = "ByobError";
    this.code = code;
  }
}
