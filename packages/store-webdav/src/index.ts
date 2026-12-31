import { DeaddropError, type BlobStore } from "@deaddrop-sync/core";

export interface WebdavStoreOptions {
  /** The folder to keep data in, such as `https://cloud.example.com/remote.php/dav/files/alice/deaddrop/`. */
  readonly url: string;
  /** Basic auth. Use an app password where the server offers one. */
  readonly username?: string;
  readonly password?: string;
  /** Extra headers on every request, such as a bearer token. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

const LIST_CONCURRENCY = 4;
const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>`;

/**
 * `BlobStore` over WebDAV: Nextcloud, ownCloud, rclone serve, Apache and
 * others. Lists by walking folders one level at a time, since many servers
 * refuse `Depth: infinity`, and creates missing folders when a write needs
 * them. Uses only fetch, so it also runs in browsers (the server then needs
 * CORS, which Nextcloud does not enable by default).
 */
export function webdavStore(options: WebdavStoreOptions): BlobStore {
  const base = new URL(options.url.endsWith("/") ? options.url : `${options.url}/`);
  if (base.username || base.password) {
    throw new DeaddropError("DEADDROP_TARGET", "Pass WebDAV credentials as username and password, not in the URL");
  }
  const basePath = decodePath(base.pathname);
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const headers: Record<string, string> = { ...options.headers };
  if (options.username !== undefined) {
    const bytes = new TextEncoder().encode(`${options.username}:${options.password ?? ""}`);
    headers["authorization"] = `Basic ${btoa(String.fromCharCode(...bytes))}`;
  }

  const urlOf = (path: string) => new URL(path.split("/").map(encodeSegment).join("/"), base).href;

  async function send(method: string, path: string, init: { body?: Uint8Array | string; headers?: Record<string, string> } = {}): Promise<Response> {
    try {
      return await doFetch(urlOf(path), {
        method,
        headers: { ...headers, ...init.headers },
        ...(init.body !== undefined ? { body: init.body } : {}),
      });
    } catch (error) {
      throw new DeaddropError("DEADDROP_UNREACHABLE", `WebDAV ${method} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Read a body, which can still fail once the headers have arrived. */
  async function received<T>(method: string, body: Promise<T>): Promise<T> {
    try {
      return await body;
    } catch (error) {
      throw new DeaddropError("DEADDROP_UNREACHABLE", `WebDAV ${method} was cut off: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function fail(method: string, response: Response): Promise<never> {
    await response.body?.cancel();
    const message = `WebDAV ${method} answered ${response.status}`;
    if (response.status === 401 || response.status === 403) throw new DeaddropError("DEADDROP_AUTH", message);
    // 423: another client holds a lock on the file, for now.
    if (response.status === 423 || response.status === 429 || response.status >= 500) throw new DeaddropError("DEADDROP_UNREACHABLE", message);
    throw new DeaddropError("DEADDROP_STORAGE", message);
  }

  /**
   * Create the base folder and every folder of `key`, one level at a time.
   * Only called after a write found a folder missing, so nothing is cached:
   * a folder someone deleted since is simply created again.
   */
  async function makeFolders(key: string): Promise<void> {
    const parts = key.split("/").slice(0, -1);
    for (let depth = 0; depth <= parts.length; depth += 1) {
      const folder = depth === 0 ? "" : `${parts.slice(0, depth).join("/")}/`;
      const response = await send("MKCOL", folder);
      // 405: it already exists.
      if (!response.ok && response.status !== 405) await fail("MKCOL", response);
      await response.body?.cancel();
    }
  }

  return {
    async put(key, bytes) {
      let response = await send("PUT", key, { body: bytes });
      if (response.status === 409 || response.status === 404) {
        await response.body?.cancel();
        await makeFolders(key);
        response = await send("PUT", key, { body: bytes });
      }
      if (!response.ok) await fail("PUT", response);
      await response.body?.cancel();
    },
    async get(key) {
      const response = await send("GET", key);
      if (response.status === 404) {
        await response.body?.cancel();
        return undefined;
      }
      if (!response.ok) await fail("GET", response);
      return new Uint8Array(await received("GET", response.arrayBuffer()));
    },
    async list(prefix) {
      const keys: string[] = [];
      const queue = [prefix.slice(0, prefix.lastIndexOf("/") + 1)];
      const visit = async (folder: string) => {
        const response = await send("PROPFIND", folder, {
          body: PROPFIND_BODY, headers: { depth: "1", "content-type": "application/xml; charset=utf-8" },
        });
        if (response.status === 404) {
          await response.body?.cancel();
          return;
        }
        if (response.status !== 207) await fail("PROPFIND", response);
        const entries = parseMultistatus(await received("PROPFIND", response.text()));
        let outside = 0;
        for (const entry of entries) {
          const path = decodePath(entry.href.startsWith("/") ? entry.href : new URL(entry.href).pathname);
          if (!`${path}/`.startsWith(basePath)) {
            outside += 1;
            continue;
          }
          const key = path.slice(basePath.length).replace(/\/$/, "");
          if (key === folder.replace(/\/$/, "")) continue;
          if (entry.collection) {
            const child = `${key}/`;
            if (child.startsWith(prefix) || prefix.startsWith(child)) queue.push(child);
          } else if (key.startsWith(prefix)) {
            keys.push(key);
          }
        }
        // The server names the folder differently, say in another letter case. Reading that
        // as an empty folder would hide every other device's files.
        if (entries.length > 0 && outside === entries.length) {
          throw new DeaddropError("DEADDROP_STORAGE", "WebDAV PROPFIND listed only paths outside the configured folder; check the URL's spelling and letter case");
        }
      };
      // Walk level by level, a few folders at a time.
      while (queue.length > 0) {
        const batch = queue.splice(0, LIST_CONCURRENCY);
        await Promise.all(batch.map(visit));
      }
      return keys;
    },
    async delete(key) {
      const response = await send("DELETE", key);
      if (!response.ok && response.status !== 404) await fail("DELETE", response);
      await response.body?.cancel();
    },
  };
}

/**
 * The hrefs of a PROPFIND multistatus answer, and which are folders. A
 * minimal reader for exactly this answer: it accepts any namespace prefix
 * (`d:`, `D:`, none) without resolving it, which holds for every server
 * deaddrop targets, since they all put these elements in `DAV:`.
 */
export function parseMultistatus(xml: string): { href: string; collection: boolean }[] {
  const tag = (name: string) => `<(?:[A-Za-z_][\\w.-]*:)?${name}\\b[^>]*`;
  const close = (name: string) => `</(?:[A-Za-z_][\\w.-]*:)?${name}\\s*>`;
  const responses = new RegExp(`${tag("response")}>([\\s\\S]*?)${close("response")}`, "g");
  const href = new RegExp(`${tag("href")}>([\\s\\S]*?)${close("href")}`);
  const resourcetype = new RegExp(`${tag("resourcetype")}(?:/>|>([\\s\\S]*?)${close("resourcetype")})`);
  const collection = new RegExp(`${tag("collection")}/?>`);
  const entries: { href: string; collection: boolean }[] = [];
  for (const match of xml.matchAll(responses)) {
    const body = match[1]!;
    const found = href.exec(body);
    if (!found) continue;
    entries.push({
      href: decodeXml(found[1]!.trim()),
      collection: collection.test(resourcetype.exec(body)?.[1] ?? ""),
    });
  }
  return entries;
}

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function decodePath(path: string): string {
  return path.split("/").map((part) => decodeURIComponent(part)).join("/");
}

function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, entity: string) => {
    if (entity.startsWith("#x")) return String.fromCodePoint(parseInt(entity.slice(2), 16));
    if (entity.startsWith("#")) return String.fromCodePoint(parseInt(entity.slice(1), 10));
    return { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" }[entity as "amp"];
  });
}
