/**
 * A small in-process WebDAV server for tests, on 127.0.0.1 only. It behaves
 * like the strict servers byob-sync must cope with: PUT into a missing
 * folder answers 409, MKCOL creates one folder level at a time, PROPFIND
 * refuses `Depth: infinity`, and every request needs Basic auth.
 *
 * Its multistatus answers come in three dialects whose shapes follow the
 * servers' usual output (written for these tests, not recorded traffic):
 * "nextcloud" (`d:` prefix, extra oc/nc/s namespaces, path hrefs),
 * "apache" (`D:` prefix, as Apache mod_dav and rclone use), and "plain"
 * (default namespace, absolute-URL hrefs).
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type Dialect = "nextcloud" | "apache" | "plain";

export interface FakeWebdav {
  /** The folder the store is rooted at, as a URL. */
  readonly url: string;
  readonly username: string;
  readonly password: string;
  readonly files: Map<string, Uint8Array>;
  readonly requests: { method: string; path: string }[];
  failNext(status: number): void;
  /** Delete a folder and everything in it, as another client could. */
  removeFolder(path: string): Promise<void>;
  close(): Promise<void>;
}

export async function startFakeWebdav(options: { dialect?: Dialect } = {}): Promise<FakeWebdav> {
  const dialect = options.dialect ?? "nextcloud";
  const username = "alice";
  const password = "p@ss:word é";
  const root = "/remote.php/dav/files/alice/";
  const files = new Map<string, Uint8Array>();
  const folders = new Set<string>(["/", "/remote.php/", "/remote.php/dav/", "/remote.php/dav/files/", root]);
  const requests: { method: string; path: string }[] = [];
  let failure: number | undefined;
  let origin = "";

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => response.writeHead(500).end(String(error)));
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = new Uint8Array(Buffer.concat(chunks));
    const rawPath = new URL(request.url ?? "/", "http://fake").pathname;
    const path = rawPath.split("/").map(decodeURIComponent).join("/");
    requests.push({ method: request.method ?? "", path });
    if (failure !== undefined) {
      const status = failure;
      failure = undefined;
      return void response.writeHead(status).end();
    }
    const expected = `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
    if (request.headers["authorization"] !== expected) return void response.writeHead(401, { "www-authenticate": "Basic" }).end();
    const parent = path.replace(/[^/]+\/?$/, "");

    switch (request.method) {
      case "PUT":
        if (folders.has(`${path}/`)) return void response.writeHead(405).end();
        if (!folders.has(parent)) return void response.writeHead(409).end();
        files.set(path, body);
        return void response.writeHead(201).end();
      case "GET": {
        const file = files.get(path);
        if (!file) return void response.writeHead(404).end();
        return void response.writeHead(200).end(file);
      }
      case "DELETE":
        if (!files.delete(path)) return void response.writeHead(404).end();
        return void response.writeHead(204).end();
      case "MKCOL": {
        const folder = path.endsWith("/") ? path : `${path}/`;
        if (folders.has(folder) || files.has(path)) return void response.writeHead(405).end();
        if (!folders.has(parent)) return void response.writeHead(409).end();
        folders.add(folder);
        return void response.writeHead(201).end();
      }
      case "PROPFIND": {
        const depth = request.headers["depth"];
        if (depth !== "0" && depth !== "1") return void response.writeHead(403).end("Depth infinity is not allowed");
        const folder = path.endsWith("/") ? path : `${path}/`;
        if (!folders.has(folder)) return void response.writeHead(404).end();
        const children = depth === "1"
          ? [...folders].filter((name) => name !== folder && name.startsWith(folder) && !name.slice(folder.length, -1).includes("/"))
            .concat([...files.keys()].filter((name) => name.startsWith(folder) && !name.slice(folder.length).includes("/")))
          : [];
        return void response.writeHead(207, { "content-type": "application/xml; charset=utf-8" })
          .end(multistatus([folder, ...children]));
      }
      default:
        return void response.writeHead(405).end();
    }
  }

  function multistatus(paths: string[]): string {
    const href = (name: string) => {
      const encoded = name.split("/").map((part) => encodeURIComponent(part)).join("/");
      return dialect === "plain" ? `${origin}${encoded}` : encoded;
    };
    const p = dialect === "nextcloud" ? "d:" : dialect === "apache" ? "D:" : "";
    const open = dialect === "nextcloud"
      ? `<d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">`
      : dialect === "apache" ? `<D:multistatus xmlns:D="DAV:">` : `<multistatus xmlns="DAV:">`;
    const entries = paths.map((name) => {
      const folder = name.endsWith("/");
      const type = folder ? `<${p}resourcetype><${p}collection/></${p}resourcetype>` : `<${p}resourcetype/>`;
      const extra = dialect === "nextcloud" ? `<oc:fileid>1</oc:fileid>` : "";
      return `<${p}response><${p}href>${href(name).replace(/&/g, "&amp;")}</${p}href><${p}propstat><${p}prop>${type}${extra}` +
        `</${p}prop><${p}status>HTTP/1.1 200 OK</${p}status></${p}propstat></${p}response>`;
    }).join("\n");
    return `<?xml version="1.0" encoding="utf-8"?>\n${open}\n${entries}\n</${p}multistatus>`;
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${port}`;
  return {
    url: `${origin}${root}`,
    username, password, files, requests,
    failNext(status) { failure = status; },
    async removeFolder(path) {
      for (const folder of [...folders]) if (folder.startsWith(path)) folders.delete(folder);
      for (const file of [...files.keys()]) if (file.startsWith(path)) files.delete(file);
    },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
