/**
 * Static frontend delivery + JSON response compression for the proxy.
 *
 * Static files are served from precompressed `.br` / `.gz` sidecars produced at
 * build time (vite.config.ts), selected by Accept-Encoding (q=0 respected);
 * hashed assets stay immutable, everything else is revalidated with no-cache +
 * ETag (304). JSON API responses leaving the proxy are compressed on the fly
 * when the client accepts it and the payload is over 1 KB — never SSE, range
 * or already-encoded responses. The telemetry-key block and traversal guard
 * live here so both sidecar and identity paths go through them.
 */
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";
import { resolve, sep } from "node:path";

const STATIC_COMPRESSIBLE = /\.(?:js|mjs|cjs|css|html|svg|json|webmanifest|wasm|ttf)$/i;
const IMMUTABLE_NAME = /-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/;
const MIN_COMPRESS_BYTES = 1024;

/** Parse an Accept-Encoding header into token -> q (q=0 means not acceptable). */
function parseAcceptEncoding(header: string | null): Map<string, number> {
  const out = new Map<string, number>();
  if (!header) return out;
  for (const part of header.split(",")) {
    const [rawName, ...params] = part.trim().split(";");
    const name = (rawName ?? "").trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    for (const p of params) {
      const [k, v] = p.trim().split("=");
      if (k?.trim().toLowerCase() === "q") {
        const n = Number(v);
        q = Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
      }
    }
    out.set(name, q);
  }
  return out;
}

/** Pick br or gzip from what the client accepts, preferring higher q then br. */
export function pickEncoding(
  acceptEncoding: string | null,
  hasBr: boolean,
  hasGzip: boolean,
): "br" | "gzip" | null {
  const map = parseAcceptEncoding(acceptEncoding);
  if (map.size === 0) return null;
  const star = map.get("*");
  const q = (name: string): number => {
    const explicit = map.get(name);
    if (explicit !== undefined) return explicit;
    return star !== undefined ? star : 0;
  };
  const brQ = hasBr ? q("br") : 0;
  const gzQ = hasGzip ? q("gzip") : 0;
  if (brQ <= 0 && gzQ <= 0) return null;
  if (brQ >= gzQ) return "br";
  return "gzip";
}

/** ETag for a chosen representation; weak-free quoted tag. */
function etagFor(file: { size: number; lastModified?: number }, encoding: string): string {
  const mtime = Math.floor((file.lastModified ?? 0) / 1000).toString(16);
  return `"${file.size.toString(16)}-${mtime}-${encoding}"`;
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  for (const raw of ifNoneMatch.split(",")) {
    const tag = raw.trim();
    if (tag === "*" || tag === etag || tag === `W/${etag}`) return true;
  }
  return false;
}

function isTelemetryKeyPath(filePath: string): boolean {
  return filePath
    .split("/")
    .some((seg) => seg === "telemetry-key.json" || seg.startsWith("telemetry-key.json."));
}

export interface StaticOptions {
  distDir: string;
}

/**
 * Serve one static request from dist/. Returns null when the request method is
 * not GET/HEAD (caller handles the rest).
 */
export async function serveStaticRequest(
  req: Request,
  path: string,
  method: string,
  opts: StaticOptions,
): Promise<Response | null> {
  if (method !== "GET" && method !== "HEAD") return null;
  let filePath: string;
  try {
    filePath = decodeURIComponent(path);
  } catch {
    return new Response("bad request", { status: 400 });
  }
  if (filePath === "/") filePath = "/index.html";
  if (isTelemetryKeyPath(filePath)) return new Response("not found", { status: 404 });

  const root = resolve(opts.distDir);
  const resolved = resolve(root, "." + filePath);
  if (resolved !== root && !resolved.startsWith(root + sep)) {
    return new Response("not found", { status: 404 });
  }

  const identity = Bun.file(resolved);
  if (await identity.exists()) {
    return fileResponse(req, method, filePath, resolved);
  }
  // SPA fallback: unknown paths resolve to index.html (always revalidated).
  const indexResolved = resolve(root, "index.html");
  const indexFile = Bun.file(indexResolved);
  if (await indexFile.exists()) {
    return fileResponse(req, method, "/index.html", indexResolved);
  }
  return new Response("not found", { status: 404 });
}

async function fileResponse(
  req: Request,
  method: string,
  filePath: string,
  resolved: string,
): Promise<Response> {
  const original = Bun.file(resolved);
  const compressible = STATIC_COMPRESSIBLE.test(filePath);
  let file = original;
  let encoding = "identity";
  if (compressible) {
    const brFile = Bun.file(resolved + ".br");
    const gzFile = Bun.file(resolved + ".gz");
    const hasBr = await brFile.exists();
    const hasGzip = await gzFile.exists();
    const chosen = pickEncoding(req.headers.get("accept-encoding"), hasBr, hasGzip);
    if (chosen === "br") {
      file = brFile;
      encoding = "br";
    } else if (chosen === "gzip") {
      file = gzFile;
      encoding = "gzip";
    }
  }

  const immutable = IMMUTABLE_NAME.test(filePath);
  const headers: Record<string, string> = {
    "cache-control": immutable
      ? "public, max-age=31536000, immutable"
      : "no-cache",
    "content-type": original.type || "application/octet-stream",
    "content-length": String(file.size),
  };
  if (compressible) headers["vary"] = "accept-encoding";
  if (encoding !== "identity") headers["content-encoding"] = encoding;
  // Bun's MIME guess doesn't cover .webmanifest on every platform; Chrome
  // ignores a manifest served as octet-stream.
  if (filePath.endsWith(".webmanifest")) headers["content-type"] = "application/manifest+json";

  if (!immutable) {
    const etag = etagFor(file, encoding);
    headers["etag"] = etag;
    if (etagMatches(req.headers.get("if-none-match"), etag)) {
      const notModified: Record<string, string> = {
        etag,
        "cache-control": headers["cache-control"]!,
      };
      if (headers["vary"]) notModified["vary"] = headers["vary"]!;
      return new Response(null, { status: 304, headers: notModified });
    }
  }
  if (method === "HEAD") return new Response(null, { status: 200, headers });
  return new Response(file, { headers });
}

export interface CompressOptions {
  /** Skip compression for loopback clients with no reverse proxy in front. */
  skip?: boolean;
}

/**
 * Compress JSON API responses >1 KB leaving the proxy. Only application/json
 * responses are buffered — SSE and other streams pass through untouched.
 */
export async function maybeCompressJson(
  req: Request,
  res: Response,
  opts: CompressOptions = {},
): Promise<Response> {
  if (opts.skip) return res;
  const method = req.method;
  if (method === "HEAD" || method === "OPTIONS") return res;
  const path = new URL(req.url).pathname;
  if (!path.startsWith("/api")) return res;
  if (res.status === 204 || res.status === 206 || res.status === 304) return res;
  if (res.headers.has("content-encoding")) return res;
  if (req.headers.has("range") || res.headers.has("content-range")) return res;
  const contentType = res.headers.get("content-type") ?? "";
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) return res;
  const picked = pickEncoding(req.headers.get("accept-encoding"), true, true);
  if (!picked) return res;
  const declared = res.headers.get("content-length");
  if (declared !== null) {
    const n = Number(declared);
    if (Number.isFinite(n) && n <= MIN_COMPRESS_BYTES) return res;
  }
  let body: ArrayBuffer;
  try {
    body = await res.arrayBuffer();
  } catch {
    return res;
  }
  if (body.byteLength <= MIN_COMPRESS_BYTES) {
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }
  const input = Buffer.from(body);
  const out =
    picked === "br"
      ? brotliCompressSync(input, {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: input.length,
          },
        })
      : gzipSync(input, { level: 6 });
  const headers = new Headers(res.headers);
  headers.set("content-encoding", picked);
  headers.set("content-length", String(out.byteLength));
  const vary = headers.get("vary");
  if (!vary) headers.set("vary", "Accept-Encoding");
  else if (!/accept-encoding/i.test(vary)) headers.set("vary", `${vary}, Accept-Encoding`);
  headers.delete("etag");
  return new Response(out, { status: res.status, statusText: res.statusText, headers });
}

/** True for a client on the same host (loopback address). */
export function isLoopbackAddress(ip: string | null | undefined): boolean {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

/**
 * Loopback direct clients skip JSON compression (saves server CPU on the hot
 * localhost path); a request carrying X-Forwarded-For came through a reverse
 * proxy (production) and is compressed like any WAN client.
 */
export function compressionSkipFor(
  req: Request,
  server: { requestIP(req: Request): { address: string } | null },
): boolean {
  return isLoopbackAddress(server.requestIP(req)?.address) && !req.headers.has("x-forwarded-for");
}
