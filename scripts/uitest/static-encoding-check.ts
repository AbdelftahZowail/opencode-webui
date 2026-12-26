#!/usr/bin/env bun
/**
 * Static delivery + JSON response compression contract check.
 * Uses a temporary fixture dist/ served through server/staticFiles.ts (the
 * function the proxy delegates to) plus maybeCompressJson unit checks.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { maybeCompressJson, serveStaticRequest } from "../../server/staticFiles";

const root = mkdtempSync(join(tmpdir(), "static-check-"));
mkdirSync(join(root, "assets"), { recursive: true });
mkdirSync(join(root, "sub"), { recursive: true });

const html = "<!doctype html><title>t</title>" + "x".repeat(200);
const js = "console.log('ok');" + "y".repeat(2000);
const br = (s: string) => brotliCompressSync(Buffer.from(s));
const gz = (s: string) => gzipSync(Buffer.from(s));
writeFileSync(join(root, "index.html"), html);
writeFileSync(join(root, "index.html.br"), br(html));
writeFileSync(join(root, "index.html.gz"), gz(html));
writeFileSync(join(root, "assets", "app-ABCD1234.js"), js);
writeFileSync(join(root, "assets", "app-ABCD1234.js.br"), br(js));
writeFileSync(join(root, "assets", "app-ABCD1234.js.gz"), gz(js));
writeFileSync(join(root, "manifest.webmanifest"), JSON.stringify({ name: "x" }));
writeFileSync(join(root, "telemetry-key.json"), '{"key":"SECRET"}');
writeFileSync(join(root, "telemetry-key.json.br"), br('{"key":"SECRET"}'));
writeFileSync(join(root, "telemetry-key.json.gz"), gz('{"key":"SECRET"}'));
writeFileSync(join(root, "sub", "telemetry-key.json"), '{"key":"SECRET"}');
writeFileSync(join(tmpdir(), "static-check-secret.txt"), "TOP-SECRET");
const secret = join(tmpdir(), "static-check-secret.txt");

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? " — " + detail : ""}`);
  }
}

async function get(
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
): Promise<Response> {
  const req = new Request("http://test.local" + path, { method, headers });
  return (await serveStaticRequest(req, new URL(req.url).pathname, method, { distDir: root }))!;
}

async function decodedText(res: Response): Promise<string> {
  const buf = Buffer.from(await res.arrayBuffer());
  const enc = res.headers.get("content-encoding");
  if (enc === "br") return brotliDecompressSync(buf).toString();
  if (enc === "gzip") return gunzipSync(buf).toString();
  return buf.toString();
}

try {
  // --- Accept-Encoding negotiation -------------------------------------------------
  {
    const res = await get("/assets/app-ABCD1234.js", { "accept-encoding": "gzip, deflate, br" });
    const body = await decodedText(res);
    check("br selected when accepted", res.headers.get("content-encoding") === "br" && body === js);
    check("br keeps original content-type", (res.headers.get("content-type") ?? "").includes("javascript"));
    check("br sets vary accept-encoding", (res.headers.get("vary") ?? "").toLowerCase().includes("accept-encoding"));
    check(
      "hashed asset stays immutable",
      res.headers.get("cache-control") === "public, max-age=31536000, immutable",
    );
  }
  {
    const res = await get("/assets/app-ABCD1234.js", { "accept-encoding": "br;q=0, gzip" });
    check(
      "gzip fallback when br;q=0",
      res.headers.get("content-encoding") === "gzip" && (await decodedText(res)) === js,
    );
  }
  {
    const res = await get("/assets/app-ABCD1234.js", { "accept-encoding": "br;q=0.5, gzip;q=1" });
    check(
      "q weights respected (gzip q=1 beats br q=0.5)",
      res.headers.get("content-encoding") === "gzip",
    );
  }
  {
    const res = await get("/assets/app-ABCD1234.js", { "accept-encoding": "br;q=0, gzip;q=0" });
    const body = await decodedText(res);
    check(
      "identity when both q=0",
      !res.headers.has("content-encoding") && body === js,
    );
  }
  {
    const res = await get("/assets/app-ABCD1234.js");
    const body = await decodedText(res);
    check("identity without Accept-Encoding header", !res.headers.has("content-encoding") && body === js);
  }
  {
    const res = await get("/assets/app-ABCD1234.js", { "accept-encoding": "*" });
    check("wildcard Accept-Encoding allowed", res.headers.get("content-encoding") === "br");
  }

  // --- HEAD ------------------------------------------------------------------------
  {
    const res = await get("/assets/app-ABCD1234.js", { "accept-encoding": "br" }, "HEAD");
    const body = await res.text();
    check(
      "HEAD returns headers and no body",
      res.status === 200 &&
        body === "" &&
        res.headers.get("content-encoding") === "br" &&
        Number(res.headers.get("content-length")) > 0,
    );
  }

  // --- Non-hashed revalidation (no-cache + ETag + 304) -----------------------------
  {
    const res = await get("/", { "accept-encoding": "br" });
    const body = await decodedText(res);
    const etag = res.headers.get("etag");
    check(
      "index.html: no-cache + ETag + compressed",
      res.headers.get("cache-control") === "no-cache" &&
        !!etag &&
        res.headers.get("content-encoding") === "br" &&
        body === html,
    );
    const res304 = await get("/", { "accept-encoding": "br", "if-none-match": etag! });
    check(
      "index.html: matching If-None-Match -> 304 empty",
      res304.status === 304 && (await res304.text()) === "",
    );
    const resChanged = await get("/", { "accept-encoding": "gzip", "if-none-match": etag! });
    check("index.html: wrong-encoding ETag does not 304", resChanged.status === 200);
    const htmlType = res.headers.get("content-type") ?? "";
    check("index.html: content-type html", htmlType.includes("text/html"));
  }
  {
    const res = await get("/");
    check("identity index.html is no-cache + ETag", res.headers.get("cache-control") === "no-cache" && !!res.headers.get("etag"));
  }

  // --- SPA fallback ----------------------------------------------------------------
  {
    const res = await get("/session/some-id", { "accept-encoding": "gzip" });
    const body = await decodedText(res);
    check(
      "SPA fallback serves index.html (compressed, revalidated)",
      res.status === 200 &&
        body === html &&
        res.headers.get("content-encoding") === "gzip" &&
        res.headers.get("cache-control") === "no-cache" &&
        (res.headers.get("content-type") ?? "").includes("text/html"),
    );
  }

  // --- Telemetry key block (identity and sidecar paths) ----------------------------
  for (const p of ["/telemetry-key.json", "/telemetry-key.json.br", "/telemetry-key.json.gz", "/sub/telemetry-key.json"]) {
    const res = await get(p, { "accept-encoding": "br, gzip" });
    const body = await res.text();
    check(`telemetry key blocked: ${p}`, res.status === 404 && !body.includes("SECRET"));
  }

  // --- Traversal guard -------------------------------------------------------------
  for (const p of ["/..%2fstatic-check-secret.txt", "/%2e%2e%2fstatic-check-secret.txt", "/assets/..%2f..%2fetc%2fpasswd"]) {
    const res = await get(p);
    const body = await res.text();
    check(`traversal blocked: ${p}`, res.status === 404 && !body.includes("TOP-SECRET") && !body.includes("root:"));
  }
  {
    const res = await get("/..%2f..%2fetc/passwd", { "accept-encoding": "br" });
    const body = await res.text();
    check("traversal br path blocked", res.status === 404 && !body.includes("root:"));
  }

  // --- JSON API response compression (maybeCompressJson) ---------------------------
  const jsonObj = { data: Array.from({ length: 200 }, (_, i) => ({ i, text: "x".repeat(40) })) };
  const jsonBody = JSON.stringify(jsonObj);
  const makeReq = (headers: Record<string, string> = {}, method = "GET") =>
    new Request("http://test.local/api/session", { method, headers });
  const makeJson = () =>
    new Response(jsonBody, { headers: { "content-type": "application/json; charset=utf-8" } });
  {
    const res = await maybeCompressJson(makeReq({ "accept-encoding": "gzip, br" }), makeJson());
    const dec = brotliDecompressSync(Buffer.from(await res.arrayBuffer())).toString();
    check(
      "API JSON >1KB compressed with br",
      res.headers.get("content-encoding") === "br" && dec === jsonBody &&
        (res.headers.get("vary") ?? "").toLowerCase().includes("accept-encoding"),
    );
  }
  {
    const res = await maybeCompressJson(makeReq({ "accept-encoding": "br;q=0, gzip" }), makeJson());
    const dec = gunzipSync(Buffer.from(await res.arrayBuffer())).toString();
    check("API JSON gzip when br;q=0", res.headers.get("content-encoding") === "gzip" && dec === jsonBody);
  }
  {
    const res = await maybeCompressJson(makeReq({ "accept-encoding": "identity" }), makeJson());
    check("API JSON identity when not accepted", !res.headers.has("content-encoding") && (await res.text()) === jsonBody);
  }
  {
    const small = JSON.stringify({ ok: true });
    const res = await maybeCompressJson(
      makeReq({ "accept-encoding": "gzip, br" }),
      new Response(small, { headers: { "content-type": "application/json" } }),
    );
    check("API JSON <=1KB left uncompressed", !res.headers.has("content-encoding") && (await res.text()) === small);
  }
  {
    const sse = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: hi\n\n")); c.close(); } });
    const res = await maybeCompressJson(
      makeReq({ "accept-encoding": "br" }),
      new Response(sse, { headers: { "content-type": "text/event-stream" } }),
    );
    check("SSE passed through untouched", !res.headers.has("content-encoding"));
    await res.body?.cancel();
  }
  {
    const res = await maybeCompressJson(
      makeReq({ "accept-encoding": "br", range: "bytes=0-10" }),
      makeJson(),
    );
    check("range request left uncompressed", !res.headers.has("content-encoding"));
  }
  {
    const res = await maybeCompressJson(
      makeReq({ "accept-encoding": "br" }),
      new Response(jsonBody, { headers: { "content-type": "application/json", "content-encoding": "gzip" } }),
    );
    check("already-encoded response left untouched", res.headers.get("content-encoding") === "gzip");
  }
  {
    const res = await maybeCompressJson(makeReq({ "accept-encoding": "br" }), makeJson(), { skip: true });
    check("loopback skip option leaves JSON uncompressed", !res.headers.has("content-encoding"));
  }
  {
    const res = await maybeCompressJson(
      new Request("http://test.local/index.html", { headers: { "accept-encoding": "br" } }),
      new Response(jsonBody, { headers: { "content-type": "application/json" } }),
    );
    check("non-/api path untouched", !res.headers.has("content-encoding"));
  }

  // --- Real dist sanity (when built) ------------------------------------------------
  const realDist = join(import.meta.dir, "..", "..", "dist");
  if (existsSync(join(realDist, "index.html")) && existsSync(join(realDist, "index.html.br"))) {
    const req = new Request("http://test.local/", { headers: { "accept-encoding": "br" } });
    const res = (await serveStaticRequest(req, "/", "GET", { distDir: realDist }))!;
    check(
      "built dist index.html served br with ETag",
      res.headers.get("content-encoding") === "br" && !!res.headers.get("etag") && res.status === 200,
    );
  }
} finally {
  rmSync(root, { recursive: true, force: true });
  rmSync(secret, { force: true });
}

console.log(`\nstatic-encoding-check: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
