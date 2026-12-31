export type DeaddropErrorCode =
  | "DEADDROP_SCHEMA"
  | "DEADDROP_FORMAT"
  | "DEADDROP_FORMAT_TOO_NEW"
  | "DEADDROP_INVARIANT"
  /** A custom column's resolver threw, or returned something other than one of its arguments. */
  | "DEADDROP_RESOLVER"
  | "DEADDROP_DATASET"
  /** A keyring is malformed. */
  | "DEADDROP_KEY"
  /** A segment is encrypted and this device has no keyring. */
  | "DEADDROP_KEY_REQUIRED"
  /** A segment is sealed with a key id this device does not hold. */
  | "DEADDROP_KEY_UNKNOWN"
  /** A segment fails authentication: wrong key, or tampered with. */
  | "DEADDROP_DECRYPT"
  /** A plaintext segment appeared in a dataset this device reads encrypted. */
  | "DEADDROP_PLAINTEXT"
  /** `createDataset` found the dataset already exists. */
  | "DEADDROP_DATASET_EXISTS"
  /** A passphrase or recovery code unlocks no key. */
  | "DEADDROP_UNLOCK"
  /** A keyring's key differs from the key storage knows under that id. */
  | "DEADDROP_KEY_MISMATCH"
  /**
   * This device must start from storage, as a new one or because it was away too
   * long, but storage does not hold everything readable yet. Nothing was
   * changed: sync again later.
   */
  | "DEADDROP_NOT_READY"
  /** The dataset is encrypted and this device has no keyring, or the reverse. */
  | "DEADDROP_ENCRYPTION_MISMATCH"
  /** Storage refused the credentials, or they lack permission. */
  | "DEADDROP_AUTH"
  /** Storage could not be reached, or failed in a way worth retrying (network, 5xx, throttling). */
  | "DEADDROP_UNREACHABLE"
  /** Storage answered with an error that retrying will not fix, such as a missing bucket. */
  | "DEADDROP_STORAGE"
  /** A connection URI is malformed, unsupported, or carries credentials. */
  | "DEADDROP_TARGET";

/** Failures carry a stable code; callers classify by code, never by message. */
export class DeaddropError extends Error {
  readonly code: DeaddropErrorCode;

  constructor(code: DeaddropErrorCode, message: string) {
    super(message);
    this.name = "DeaddropError";
    this.code = code;
  }
}
