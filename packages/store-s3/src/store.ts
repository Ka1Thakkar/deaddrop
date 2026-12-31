import { DeaddropError, type BlobStore } from "@deaddrop-sync/core";
import { encodeKey, sha256Hex, signRequest, uriEncode, type Credentials } from "./sigv4.ts";

export interface S3StoreOptions {
  /** Service URL, such as `https://s3.us-east-1.amazonaws.com`, an R2 account endpoint, or `http://localhost:9000`. */
  readonly endpoint: string;
  readonly bucket: string;
  /** Signing region; `auto` for R2. */
  readonly region: string;
  readonly credentials: Credentials;
  /** Prepended to every key, so several apps can share a bucket. */
  readonly prefix?: string;
  /**
   * Address the bucket in the path (`endpoint/bucket/key`) rather than the
   * host name. Defaults to path style, except on AWS's own endpoints for
   * buckets without a dot: AWS's certificate does not cover the others.
   */
  readonly pathStyle?: boolean;
  /** Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Wall clock for request signing, in milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
}

/**
 * `BlobStore` over the S3 API: AWS S3, Cloudflare R2, MinIO, Backblaze B2 and
 * others. Uses only fetch and WebCrypto, so it also runs in browsers (the
 * bucket then needs CORS). Every body is sent with its SHA-256, so S3 rejects
 * one damaged in transit.
 */
export function s3Store(options: S3StoreOptions): BlobStore {
  const endpoint = new URL(options.endpoint);
  const pathStyle = options.pathStyle ?? (!endpoint.hostname.endsWith("amazonaws.com") || options.bucket.includes("."));
  const base = pathStyle
    ? `${endpoint.origin}${endpoint.pathname.replace(/\/+$/, "")}/${uriEncode(options.bucket)}`
    : `${endpoint.protocol}//${options.bucket}.${endpoint.host}${endpoint.pathname.replace(/\/+$/, "")}`;
  const prefix = options.prefix ?? "";
  // URLs resolve these away, so files would be written to one place and listed in another.
  if (prefix.split("/").some((part) => part === "." || part === "..")) {
    throw new DeaddropError("DEADDROP_TARGET", "An S3 prefix cannot have a . or .. segment");
  }
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => Date.now());

  async function send(method: string, url: string, body?: Uint8Array): Promise<Response> {
    const payloadHash = await sha256Hex(body ?? new Uint8Array());
    const signed = await signRequest({
      method, url, headers: { "x-amz-content-sha256": payloadHash }, payloadHash,
      credentials: options.credentials, region: options.region, service: "s3", now: now(),
    });
    let response: Response;
    try {
      response = await doFetch(url, { method, headers: signed.headers, ...(body ? { body } : {}) });
    } catch (error) {
      throw new DeaddropError("DEADDROP_UNREACHABLE", `S3 ${method} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return response;
  }

  /** Read a body, which can still fail once the headers have arrived. */
  async function received<T>(method: string, body: Promise<T>): Promise<T> {
    try {
      return await body;
    } catch (error) {
      throw new DeaddropError("DEADDROP_UNREACHABLE", `S3 ${method} was cut off: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function fail(method: string, response: Response): Promise<never> {
    const text = await response.text().catch(() => "");
    const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1] ?? String(response.status);
    const message = `S3 ${method} answered ${response.status} ${code}`;
    if (response.status === 401 || response.status === 403 || code === "ExpiredToken" || code === "InvalidToken") throw new DeaddropError("DEADDROP_AUTH", message);
    if (response.status === 429 || response.status >= 500 || code === "RequestTimeout") throw new DeaddropError("DEADDROP_UNREACHABLE", message);
    throw new DeaddropError("DEADDROP_STORAGE", message);
  }

  const objectUrl = (key: string) => `${base}/${encodeKey(prefix + key)}`;

  return {
    async put(key, bytes) {
      const response = await send("PUT", objectUrl(key), bytes);
      if (!response.ok) await fail("PUT", response);
      await response.body?.cancel();
    },
    async get(key) {
      const response = await send("GET", objectUrl(key));
      if (response.status === 404) {
        const text = await received("GET", response.text());
        // A missing bucket is a setup error, not a missing object.
        if (!text.includes("<Code>NoSuchBucket</Code>")) return undefined;
        throw new DeaddropError("DEADDROP_STORAGE", "S3 GET answered 404 NoSuchBucket");
      }
      if (!response.ok) await fail("GET", response);
      return new Uint8Array(await received("GET", response.arrayBuffer()));
    },
    async list(listPrefix) {
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const query = `list-type=2&prefix=${uriEncode(prefix + listPrefix)}${token ? `&continuation-token=${uriEncode(token)}` : ""}`;
        const response = await send("GET", `${base}?${query}`);
        if (!response.ok) await fail("LIST", response);
        const xml = await received("LIST", response.text());
        for (const match of xml.matchAll(/<Contents>[\s\S]*?<Key>([^<]*)<\/Key>[\s\S]*?<\/Contents>/g)) {
          keys.push(decodeXml(match[1]!).slice(prefix.length));
        }
        token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
          ? decodeXml(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1] ?? "")
          : undefined;
        if (token === "") throw new DeaddropError("DEADDROP_STORAGE", "S3 listing is truncated but has no continuation token");
      } while (token !== undefined);
      return keys;
    },
    async delete(key) {
      const response = await send("DELETE", objectUrl(key));
      // S3 answers 204 whether or not the key existed; some compatible servers answer 404.
      if (!response.ok && response.status !== 404) await fail("DELETE", response);
      await response.body?.cancel();
    },
  };
}

function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, entity: string) => {
    if (entity.startsWith("#x")) return String.fromCodePoint(parseInt(entity.slice(2), 16));
    if (entity.startsWith("#")) return String.fromCodePoint(parseInt(entity.slice(1), 10));
    return { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" }[entity as "amp"];
  });
}
