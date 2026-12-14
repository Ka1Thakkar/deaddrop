/**
 * AWS Signature Version 4 for request headers, on WebCrypto, so it runs in
 * Node, browsers and React Native alike. The path is signed exactly as it
 * is sent, which is what S3 expects: S3 neither normalises nor re-encodes it.
 */

export interface Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

export interface SignInput {
  readonly method: string;
  /** Absolute URL with the path already encoded as it will be sent (see `encodeKey`). */
  readonly url: string;
  /** Headers to sign and send. `host` and `x-amz-date` are added. */
  readonly headers: Readonly<Record<string, string>>;
  /** Hex SHA-256 of the body. */
  readonly payloadHash: string;
  readonly credentials: Credentials;
  readonly region: string;
  readonly service: string;
  /** Milliseconds since the Unix epoch. */
  readonly now: number;
}

export interface Signed {
  /** Every header to send, lowercased, without `host` (fetch sets it). */
  readonly headers: Readonly<Record<string, string>>;
  readonly canonicalRequest: string;
  readonly stringToSign: string;
  readonly signature: string;
}

const encoder = new TextEncoder();

export async function signRequest(input: SignInput): Promise<Signed> {
  const url = new URL(input.url);
  const amzDate = new Date(input.now).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers)) headers[name.toLowerCase()] = value.trim().replace(/\s+/g, " ");
  headers["x-amz-date"] = amzDate;
  if (input.credentials.sessionToken !== undefined) headers["x-amz-security-token"] = input.credentials.sessionToken;
  const signedHeaders = { ...headers, host: url.host };
  const names = Object.keys(signedHeaders).sort();
  const query = url.search.length > 1
    ? url.search.slice(1).split("&").map((pair) => {
      const [name = "", value = ""] = pair.split("=").map((part) => uriEncode(decodeURIComponent(part.replace(/\+/g, "%20"))));
      return [name, value] as const;
    }).sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0)).map(([name, value]) => `${name}=${value}`).join("&")
    : "";
  const canonicalRequest = [
    input.method,
    url.pathname,
    query,
    ...names.map((name) => `${name}:${signedHeaders[name as keyof typeof signedHeaders]}`),
    "",
    names.join(";"),
    input.payloadHash,
  ].join("\n");
  const scope = `${day}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(encoder.encode(canonicalRequest))].join("\n");
  let key: Uint8Array = encoder.encode(`AWS4${input.credentials.secretAccessKey}`);
  for (const part of [day, input.region, input.service, "aws4_request"]) key = await hmac(key, part);
  const signature = toHex(await hmac(key, stringToSign));
  headers["authorization"] =
    `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
  return { headers, canonicalRequest, stringToSign, signature };
}

/** RFC 3986 percent-encoding of everything but unreserved characters, as SigV4 requires. */
export function uriEncode(text: string): string {
  return Array.from(encoder.encode(text), (byte) => {
    const char = String.fromCharCode(byte);
    return /[A-Za-z0-9\-._~]/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }).join("");
}

/** Encode a storage key for a URL path: each segment encoded, slashes kept. */
export function encodeKey(key: string): string {
  return key.split("/").map(uriEncode).join("/");
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

async function hmac(key: Uint8Array, message: string): Promise<Uint8Array> {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, encoder.encode(message)));
}

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}
