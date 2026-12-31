import { DeaddropError } from "./errors.ts";

/**
 * Where a dataset's files live, as a connection URI an app can store or a
 * user can paste:
 *
 *     deaddrop+folder:///Users/me/Dropbox/notes
 *     deaddrop+s3://bucket/optional/prefix?endpoint=https%3A%2F%2F…&region=auto
 *     deaddrop+webdav+https://cloud.example.com/remote.php/dav/files/me/deaddrop/
 *     deaddrop+postgres://db.example.com:5432/database?sslmode=disable
 *     deaddrop+convex://happy-otter-123
 *     deaddrop+convex+https://convex.example.com
 *
 * Credentials never go in the URI, so it is safe to keep in config files
 * and logs: a URI with a user name, password or secret-looking parameter
 * is refused. Each adapter takes the parsed target plus its credentials.
 */
export type Target =
  | { readonly kind: "folder"; readonly path: string }
  | { readonly kind: "s3"; readonly bucket: string; readonly prefix: string; readonly region: string; readonly endpoint: string }
  | { readonly kind: "webdav"; readonly url: string }
  | { readonly kind: "postgres"; readonly host: string; readonly port: number; readonly database: string; readonly tls: boolean }
  | { readonly kind: "convex"; readonly url: string };

const S3_PARAMS = new Set(["endpoint", "region"]);
const SECRET_PARAM = /key|secret|token|password|passwd|credential|auth|signature/i;
const DEFAULT_REGION = "us-east-1";
const DEFAULT_POSTGRES_PORT = 5432;
/** A Convex cloud deployment name, with its region if it has one. */
const CONVEX_DEPLOYMENT = /^[a-z0-9-]+(\.[a-z0-9-]+)?$/;

export function parseTarget(uri: string): Target {
  // Parsed by hand rather than with URL, which React Native implements only in part.
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(uri)?.[1]?.toLowerCase();
  if (!scheme) throw invalid(uri, "it is not a URI");
  const hash = uri.indexOf("#");
  if (hash !== -1) throw invalid(uri, "it has a fragment");
  const queryAt = uri.indexOf("?");
  const params = parseQuery(queryAt === -1 ? "" : uri.slice(queryAt + 1), uri);
  for (const name of params.keys()) {
    if (SECRET_PARAM.test(name)) throw invalid(uri, `credentials go separately, never in the URI (${name})`);
  }
  const rest = uri.slice(scheme.length + 1, queryAt === -1 ? undefined : queryAt);

  switch (scheme) {
    case "deaddrop+folder": {
      if (!rest.startsWith("///") || params.size > 0) throw invalid(uri, "a folder is deaddrop+folder:///absolute/path");
      const path = decodeSegments(rest.slice(2), uri);
      return { kind: "folder", path: /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path };
    }
    case "deaddrop+s3": {
      const match = /^\/\/([^/]*)(\/.*)?$/.exec(rest);
      if (!match) throw invalid(uri, "an S3 target is deaddrop+s3://bucket/prefix");
      const bucket = match[1]!;
      if (bucket.includes("@")) throw invalid(uri, "credentials go separately, never in the URI");
      if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw invalid(uri, "it names no valid bucket");
      for (const name of params.keys()) {
        if (!S3_PARAMS.has(name)) throw invalid(uri, `unknown parameter ${name}`);
      }
      const region = params.get("region") ?? DEFAULT_REGION;
      if (!/^[a-z0-9-]+$/.test(region)) throw invalid(uri, "region is not valid");
      const endpoint = (params.get("endpoint") ?? defaultEndpoint(region)).replace(/\/+$/, "");
      if (!/^https?:\/\/[^/\s?#@]+(\/[^\s?#]*)?$/.test(endpoint)) throw invalid(uri, "endpoint must be an http(s) URL without credentials");
      const path = decodeSegments(match[2] ?? "", uri).replace(/^\/+|\/+$/g, "");
      if (path.split("/").some((part) => part === "." || part === "..")) throw invalid(uri, "its prefix has a . or .. segment");
      return { kind: "s3", bucket, prefix: path ? `${path}/` : "", region, endpoint };
    }
    case "deaddrop+webdav+https":
    case "deaddrop+webdav+http": {
      const authority = /^\/\/([^/]+)/.exec(rest)?.[1];
      if (!authority) throw invalid(uri, "a WebDAV target is deaddrop+webdav+https://host/path/");
      if (authority.includes("@")) throw invalid(uri, "credentials go separately, never in the URI");
      return { kind: "webdav", url: uri.slice("deaddrop+webdav+".length) };
    }
    case "deaddrop+postgres": {
      if (/^\/\/[^/]*@/.test(rest)) throw invalid(uri, "credentials go separately, never in the URI");
      const match = /^\/\/(?:\[([0-9a-f:.]+)\]|([^/:[\]\s]+))(?::(\d{1,5}))?\/([^/]+)$/i.exec(rest);
      if (!match) throw invalid(uri, "a Postgres target is deaddrop+postgres://host:port/database");
      const port = match[3] === undefined ? DEFAULT_POSTGRES_PORT : Number(match[3]);
      if (port < 1 || port > 65_535) throw invalid(uri, "its port is not valid");
      for (const name of params.keys()) {
        if (name !== "sslmode") throw invalid(uri, `unknown parameter ${name}`);
      }
      // Every mode but disable means TLS with a verified certificate. `prefer`
      // and `allow` are refused, since they fall back to plaintext silently.
      const sslmode = params.get("sslmode") ?? "verify-full";
      if (!["disable", "require", "verify-ca", "verify-full"].includes(sslmode)) throw invalid(uri, "sslmode must be disable, require, verify-ca or verify-full");
      return { kind: "postgres", host: match[1] ?? match[2]!, port, database: decodeSegments(match[4]!, uri), tls: sslmode !== "disable" };
    }
    case "deaddrop+convex": {
      const deployment = rest.replace(/^\/\//, "").replace(/\/$/, "");
      if (!rest.startsWith("//") || params.size > 0 || !CONVEX_DEPLOYMENT.test(deployment)) {
        throw invalid(uri, "a Convex target is deaddrop+convex://deployment-name, or deaddrop+convex+https://host when self-hosted");
      }
      return { kind: "convex", url: `https://${deployment}.convex.cloud` };
    }
    case "deaddrop+convex+https":
    case "deaddrop+convex+http": {
      const authority = /^\/\/([^/\s]+)\/?$/.exec(rest)?.[1];
      if (!authority || params.size > 0) throw invalid(uri, "a self-hosted Convex target is deaddrop+convex+https://host");
      if (authority.includes("@")) throw invalid(uri, "credentials go separately, never in the URI");
      return { kind: "convex", url: `${scheme.slice("deaddrop+convex+".length)}://${authority}` };
    }
    default:
      throw invalid(uri, "its scheme is not deaddrop+folder, deaddrop+s3, deaddrop+webdav+http(s), deaddrop+postgres or deaddrop+convex");
  }
}

export function formatTarget(target: Target): string {
  switch (target.kind) {
    case "folder": {
      const path = target.path.startsWith("/") ? target.path : `/${target.path}`;
      return `deaddrop+folder://${encodeSegments(path)}`;
    }
    case "s3": {
      const params: string[] = [];
      if (target.endpoint !== defaultEndpoint(target.region)) params.push(`endpoint=${encodeURIComponent(target.endpoint)}`);
      if (target.region !== DEFAULT_REGION) params.push(`region=${encodeURIComponent(target.region)}`);
      const prefix = target.prefix.replace(/\/+$/, "");
      const query = params.length > 0 ? `?${params.join("&")}` : "";
      return `deaddrop+s3://${target.bucket}${prefix ? `/${encodeSegments(prefix)}` : ""}${query}`;
    }
    case "webdav":
      return `deaddrop+webdav+${target.url}`;
    case "postgres": {
      const host = target.host.includes(":") ? `[${target.host}]` : target.host;
      const port = target.port === DEFAULT_POSTGRES_PORT ? "" : `:${target.port}`;
      return `deaddrop+postgres://${host}${port}/${encodeURIComponent(target.database)}${target.tls ? "" : "?sslmode=disable"}`;
    }
    case "convex": {
      const deployment = /^https:\/\/(.+)\.convex\.cloud$/.exec(target.url)?.[1];
      return deployment !== undefined && CONVEX_DEPLOYMENT.test(deployment) ? `deaddrop+convex://${deployment}` : `deaddrop+convex+${target.url}`;
    }
  }
}

function defaultEndpoint(region: string): string {
  return `https://s3.${region}.amazonaws.com`;
}

function parseQuery(query: string, uri: string): Map<string, string> {
  const params = new Map<string, string>();
  if (query === "") return params;
  for (const pair of query.split("&")) {
    const at = pair.indexOf("=");
    const [name, value] = at === -1 ? [pair, ""] : [pair.slice(0, at), pair.slice(at + 1)];
    try {
      params.set(decodeURIComponent(name.replace(/\+/g, " ")), decodeURIComponent(value.replace(/\+/g, " ")));
    } catch {
      throw invalid(uri, "its query is not valid percent-encoding");
    }
  }
  return params;
}

function decodeSegments(path: string, uri: string): string {
  try {
    return path.split("/").map((part) => decodeURIComponent(part)).join("/");
  } catch {
    throw invalid(uri, "its path is not valid percent-encoding");
  }
}

function encodeSegments(path: string): string {
  return path.split("/").map((part) => encodeURIComponent(part)).join("/");
}

function invalid(uri: string, reason: string): DeaddropError {
  // Never echo the URI itself: it may hold the very credentials being refused.
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(uri)?.[0] ?? "";
  return new DeaddropError("DEADDROP_TARGET", `Connection URI ${scheme ? `(${scheme}) ` : ""}is not usable: ${reason}`);
}
