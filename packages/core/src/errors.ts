export type ByobErrorCode =
  | "BYOB_SCHEMA"
  | "BYOB_FORMAT"
  | "BYOB_FORMAT_TOO_NEW"
  | "BYOB_INVARIANT"
  /** A custom column's resolver threw, or returned something other than one of its arguments. */
  | "BYOB_RESOLVER"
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
  | "BYOB_PLAINTEXT"
  /** `createDataset` found the dataset already exists. */
  | "BYOB_DATASET_EXISTS"
  /** A passphrase or recovery code unlocks no key. */
  | "BYOB_UNLOCK"
  /** A keyring's key differs from the key storage knows under that id. */
  | "BYOB_KEY_MISMATCH"
  /**
   * This device must start from storage, as a new one or because it was away too
   * long, but storage does not hold everything readable yet. Nothing was
   * changed: sync again later.
   */
  | "BYOB_NOT_READY"
  /** The dataset is encrypted and this device has no keyring, or the reverse. */
  | "BYOB_ENCRYPTION_MISMATCH"
  /** Storage refused the credentials, or they lack permission. */
  | "BYOB_AUTH"
  /** Storage could not be reached, or failed in a way worth retrying (network, 5xx, throttling). */
  | "BYOB_UNREACHABLE"
  /** Storage answered with an error that retrying will not fix, such as a missing bucket. */
  | "BYOB_STORAGE"
  /** A connection URI is malformed, unsupported, or carries credentials. */
  | "BYOB_TARGET";

/** Failures carry a stable code; callers classify by code, never by message. */
export class ByobError extends Error {
  readonly code: ByobErrorCode;

  constructor(code: ByobErrorCode, message: string) {
    super(message);
    this.name = "ByobError";
    this.code = code;
  }
}
