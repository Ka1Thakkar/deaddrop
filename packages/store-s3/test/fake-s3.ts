/**
 * A small in-process S3 server for tests: path-style PutObject, GetObject,
 * DeleteObject and ListObjectsV2 with pagination. It listens on 127.0.0.1
 * only, and checks every request the way S3 does: the SigV4 signature is
 * rebuilt from the raw request line and headers it received, and the body
 * must match x-amz-content-sha256. So a client that signs one URL and sends
 * another, or mis-hashes a body, fails here as it would against S3.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { sha256Hex, signRequest, type Credentials } from "@deaddrop-sync/store-s3";

export interface FakeS3 {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly credentials: Credentials;
  readonly objects: Map<string, Uint8Array>;
  /** Make the next `count` requests fail with this status. */
  failNext(status: number, count?: number): void;
  close(): Promise<void>;
}

export async function startFakeS3(options: { pageSize?: number } = {}): Promise<FakeS3> {
  const bucket = "test-bucket";
  const region = "us-east-1";
  const credentials = { accessKeyId: "AKIDTEST", secretAccessKey: "secret/key+with=chars" };
  const objects = new Map<string, Uint8Array>();
  const pageSize = options.pageSize ?? 1_000;
  let failures: { status: number; count: number } | undefined;

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      response.writeHead(500).end(String(error));
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = new Uint8Array(Buffer.concat(chunks));
    if (failures && failures.count > 0) {
      failures.count -= 1;
      return xmlError(response, failures.status, "InternalError");
    }
    if (!(await authorized(request, body))) return xmlError(response, 403, "SignatureDoesNotMatch");

    const url = new URL(request.url ?? "/", "http://fake");
    const [, bucketName, ...rest] = url.pathname.split("/");
    if (bucketName !== bucket) return xmlError(response, 404, "NoSuchBucket");
    const key = rest.map(decodeURIComponent).join("/");

    if (request.method === "PUT" && key) {
      objects.set(key, body);
      response.writeHead(200).end();
    } else if (request.method === "GET" && key) {
      const object = objects.get(key);
      if (!object) return xmlError(response, 404, "NoSuchKey");
      response.writeHead(200, { "content-type": "application/octet-stream" }).end(object);
    } else if (request.method === "DELETE" && key) {
      objects.delete(key);
      response.writeHead(204).end();
    } else if (request.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const after = url.searchParams.get("continuation-token") ?? "";
      const keys = [...objects.keys()].filter((name) => name.startsWith(prefix) && name > after).sort();
      const page = keys.slice(0, pageSize);
      const truncated = keys.length > page.length;
      response.writeHead(200, { "content-type": "application/xml" }).end(
        `<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
        `<Name>${bucket}</Name><Prefix>${escapeXml(prefix)}</Prefix><KeyCount>${page.length}</KeyCount>` +
        `<IsTruncated>${truncated}</IsTruncated>` +
        (truncated ? `<NextContinuationToken>${escapeXml(page.at(-1)!)}</NextContinuationToken>` : "") +
        page.map((name) => `<Contents><Key>${escapeXml(name)}</Key><Size>${objects.get(name)!.length}</Size></Contents>`).join("") +
        `</ListBucketResult>`);
    } else {
      xmlError(response, 400, "NotImplemented");
    }
  }

  /** Rebuild the signature from what arrived, exactly as S3 would. */
  async function authorized(request: IncomingMessage, body: Uint8Array): Promise<boolean> {
    const header = request.headers["authorization"];
    const match = header && /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(header);
    if (!match || match[1] !== credentials.accessKeyId || match[3] !== region) return false;
    const payloadHash = String(request.headers["x-amz-content-sha256"] ?? "");
    if (payloadHash !== (await sha256Hex(body))) return false;
    const amzDate = String(request.headers["x-amz-date"] ?? "");
    const parsed = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(amzDate);
    if (!parsed) return false;
    const now = Date.UTC(+parsed[1]!, +parsed[2]! - 1, +parsed[3]!, +parsed[4]!, +parsed[5]!, +parsed[6]!);
    const headers: Record<string, string> = {};
    for (const name of match[4]!.split(";")) {
      if (name === "host" || name === "x-amz-date") continue;
      headers[name] = String(request.headers[name] ?? "");
    }
    const host = String(request.headers["host"] ?? "");
    const signed = await signRequest({
      method: request.method ?? "GET", url: `http://${host}${request.url ?? "/"}`, headers, payloadHash,
      credentials, region, service: "s3", now,
    });
    return signed.signature === match[5];
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    bucket, region, credentials, objects,
    failNext(status, count = 1) { failures = { status, count }; },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

function xmlError(response: ServerResponse, status: number, code: string): void {
  response.writeHead(status, { "content-type": "application/xml" })
    .end(`<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code><Message>${code}</Message></Error>`);
}

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
