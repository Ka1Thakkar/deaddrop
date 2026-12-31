export const TEMP_PREFIX = ".deaddrop-tmp-";

/** The path of `key` below the root, refusing any that could leave it. */
export function pathParts(key: string): string[] {
  const parts = key.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`deaddrop: invalid storage key ${JSON.stringify(key)}`);
  }
  return parts;
}

/** A file being written, by this package or by Chromium, which writes `name.crswap` first. */
export function isTemporary(name: string): boolean {
  return name.startsWith(TEMP_PREFIX) || name.endsWith(".crswap");
}
