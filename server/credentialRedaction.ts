/**
 * Browser-facing redaction for engine routes that can carry stored secrets.
 *
 * The proxy is the only path from the page (and page extensions) to the engine.
 * Credential entries, config documents, provider info and MCP data are small
 * JSON responses; only those routes are buffered and rewritten. Streams and
 * large answers of every other route are never read here.
 */

export type EngineRedactionKind = "credential" | "config" | "provider" | "mcp";

/** Collapse path tricks (case, encoding, double slashes, dot segments, trailing slash). */
export function normalizePathForMatch(rawPath: string): string {
  let p = rawPath.split("?")[0]!.split("#")[0]!;
  for (let i = 0; i < 4; i++) {
    try {
      const decoded = decodeURIComponent(p);
      if (decoded === p) break;
      p = decoded;
    } catch {
      break;
    }
  }
  p = p.replace(/\\/g, "/");
  const segments: string[] = [];
  for (const segment of p.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `/${segments.join("/")}`.toLowerCase();
}

function classifyDirect(canonical: string): EngineRedactionKind | null {
  let p = canonical;
  // Engine aliases / future versioned copies: /api/v2/... or /v2/api/...
  p = p.replace(/^\/api\/v\d+(?=\/|$)/, "/api");
  p = p.replace(/^\/v\d+\/api(?=\/|$)/, "/api");
  p = p.replace(/^\/v\d+(?=\/|$)/, "/api");
  // Experimental copies of the same resources.
  p = p.replace(/^\/api\/experimental(?=\/|$)/, "/api");
  if (p === "/api/credential" || p.startsWith("/api/credential/")) return "credential";
  if (p === "/api/config" || p === "/api/config/preferences") return "config";
  if (p === "/api/provider" || p.startsWith("/api/provider/")) return "provider";
  if (p === "/api/mcp" || p.startsWith("/api/mcp/")) return "mcp";
  return null;
}

export function classifyEnginePath(rawPath: string): EngineRedactionKind | null {
  const canonical = normalizePathForMatch(rawPath);
  const machine = /^\/api\/webui\/m\/[^/]+(\/.*)?$/.exec(canonical);
  if (machine) return classifyDirect(machine[1] ?? "/");
  return classifyDirect(canonical);
}

function isSecretFieldName(name: string): boolean {
  const compact = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!compact) return false;
  if (
    [
      "key",
      "keys",
      "apikey",
      "apikeys",
      "secret",
      "secrets",
      "token",
      "tokens",
      "password",
      "passwd",
      "pwd",
      "credential",
      "credentials",
      "authorization",
      "auth",
      "privatekey",
      "clientsecret",
      "accesstoken",
      "refreshtoken",
      "sessiontoken",
      "accesskey",
      "secretkey",
      "cookie",
      "cookies",
    ].includes(compact)
  ) {
    return true;
  }
  return /(?:apikey|secret|token|password|passwd|credential|privatekey)/i.test(compact);
}

/** Recursively blank secret-like string values; headers/environment maps lose every string value. */
export function redactConfigLike(input: unknown): unknown {
  if (Array.isArray(input)) return input.map((item) => redactConfigLike(item));
  if (!input || typeof input !== "object") return input;
  const obj = input as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    const lower = key.toLowerCase();
    if ((lower === "headers" || lower === "environment" || lower === "env") && value && typeof value === "object" && !Array.isArray(value)) {
      const map: Record<string, unknown> = {};
      for (const [mapKey, mapValue] of Object.entries(value as Record<string, unknown>)) {
        map[mapKey] = typeof mapValue === "string" ? "" : redactConfigLike(mapValue);
      }
      out[key] = map;
      continue;
    }
    if (typeof value === "string" && isSecretFieldName(key)) {
      out[key] = "";
      continue;
    }
    out[key] = redactConfigLike(value);
  }
  return out;
}

function lastFour(value: string): string {
  return value.length > 4 ? value.slice(-4) : "";
}

/** Allow-list redaction for Credential.Value (key -> "" + suffix; oauth drops access/refresh). */
export function redactCredentialValue(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const v = value as Record<string, unknown>;
  const type = typeof v.type === "string" ? v.type : "";
  if (type === "oauth") {
    const out: Record<string, unknown> = {};
    if (typeof v.type === "string") out.type = v.type;
    if (typeof v.methodID === "string") out.methodID = v.methodID;
    if (typeof v.expires === "number") out.expires = v.expires;
    if ("metadata" in v) out.metadata = redactConfigLike(v.metadata);
    return out;
  }
  if (type === "key") {
    const rawKey = typeof v.key === "string" ? v.key : "";
    const existingSuffix = typeof v.suffix === "string" ? v.suffix : "";
    const out: Record<string, unknown> = {
      type: "key",
      key: "",
      suffix: rawKey ? lastFour(rawKey) : existingSuffix,
    };
    if ("metadata" in v) out.metadata = redactConfigLike(v.metadata);
    if ("configuration" in v) out.configuration = redactConfigLike(v.configuration);
    return out;
  }
  // Unknown value type: keep only a non-secret type discriminator, drop everything else.
  return typeof v.type === "string" ? { type: v.type } : {};
}

function redactCredentialEntry(entry: unknown): unknown {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
  const obj = entry as Record<string, unknown>;
  const out: Record<string, unknown> = { ...obj };
  if ("value" in out) out.value = redactCredentialValue(out.value);
  return out;
}

function redactCredentialBody(body: unknown): unknown {
  if (Array.isArray(body)) return body.map((entry) => redactCredentialEntry(entry));
  if (body && typeof body === "object") {
    const obj = body as Record<string, unknown>;
    if (Array.isArray(obj.data)) return { ...obj, data: obj.data.map((entry) => redactCredentialEntry(entry)) };
    if (obj.data && typeof obj.data === "object") return { ...obj, data: redactCredentialEntry(obj.data) };
    if ("value" in obj && ("id" in obj || "integrationID" in obj)) return redactCredentialEntry(obj);
  }
  return body;
}

export function redactJsonForKind(kind: EngineRedactionKind, body: unknown): unknown {
  if (kind === "credential") return redactCredentialBody(body);
  return redactConfigLike(body);
}

function cleanResponseHeaders(headers: Headers): Headers {
  const next = new Headers(headers);
  next.delete("content-length");
  next.delete("content-encoding");
  next.delete("transfer-encoding");
  next.delete("etag");
  return next;
}

/** Rewrite one small JSON response for a listed route; other responses pass through untouched. */
export async function redactResponseForPath(res: Response, rawPath: string): Promise<Response> {
  const kind = classifyEnginePath(rawPath);
  if (!kind) return res;
  if (res.status === 204 || res.status === 304 || res.status === 205) return res;
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("json")) return res;
  const text = await res.text();
  if (!text) return new Response(null, { status: res.status, statusText: res.statusText, headers: cleanResponseHeaders(res.headers) });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return new Response(text, { status: res.status, statusText: res.statusText, headers: cleanResponseHeaders(res.headers) });
  }
  const redacted = redactJsonForKind(kind, parsed);
  const headers = cleanResponseHeaders(res.headers);
  headers.set("content-type", res.headers.get("content-type") ?? "application/json");
  return new Response(JSON.stringify(redacted), {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function isCredentialItemPath(canonical: string): boolean {
  return /^\/api\/credential\/[^/]+$/.test(canonical);
}

function isRedactedCredentialValue(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.suffix === "string") return true;
  if (v.type === "key" && v.key === "") return true;
  if (v.type === "oauth" && !("access" in v) && !("refresh" in v)) return true;
  return false;
}

/**
 * A browser PATCH on a credential may echo the redacted entry it just read.
 * Never forward that redacted value (it would overwrite the real key): keep the
 * label edit and drop the value. Non-JSON, oversized or normal requests pass
 * through untouched.
 */
export async function sanitizeCredentialPatchRequest(req: Request, rawPath: string): Promise<Request> {
  if (req.method.toUpperCase() !== "PATCH") return req;
  const kind = classifyEnginePath(rawPath);
  if (kind !== "credential") return req;
  const canonical = normalizePathForMatch(rawPath);
  const direct = canonical.startsWith("/api/webui/m/")
    ? canonical.replace(/^\/api\/webui\/m\/[^/]+/, "")
    : canonical;
  if (!isCredentialItemPath(direct)) return req;
  const contentType = (req.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("json")) return req;
  let text = "";
  try {
    text = await req.clone().text();
  } catch {
    return req;
  }
  if (!text || text.length > 64 * 1024) return req;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return req;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return req;
  const obj = { ...(parsed as Record<string, unknown>) };
  if (!("value" in obj) || !isRedactedCredentialValue(obj.value)) return req;
  delete obj.value;
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  return new Request(req.url, {
    method: req.method,
    headers,
    body: JSON.stringify(obj),
    signal: req.signal,
  });
}
