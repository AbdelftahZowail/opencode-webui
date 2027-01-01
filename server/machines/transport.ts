/**
 * Machine pairing transport helpers: invite encoding, URL safety/encryption
 * classification, and the link's mutual-HMAC proof format. Node built-ins only.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { networkInterfaces } from "node:os";

export const INVITE_PREFIX = "ocm1.";

export interface InvitePayload {
  v: 1;
  id: string;
  name: string;
  urls: string[];
  code: string;
}

export interface UrlCheck {
  ok: boolean;
  /** Normalized base URL (no trailing slash), when ok. */
  url?: string;
  /** True when the transport is HTTPS/WSS, loopback, or Tailscale. */
  encrypted?: boolean;
  error?: string;
}

export function hashInviteCode(code: string): Buffer {
  return createHash("sha256").update(code, "utf8").digest();
}

export function encodeInvite(payload: InvitePayload): string {
  return INVITE_PREFIX + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeInvite(raw: string): InvitePayload | null {
  if (typeof raw !== "string" || !raw.startsWith(INVITE_PREFIX)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw.slice(INVITE_PREFIX.length), "base64url").toString("utf8")) as Partial<InvitePayload>;
    if (!parsed || parsed.v !== 1) return null;
    if (typeof parsed.id !== "string" || typeof parsed.name !== "string" || typeof parsed.code !== "string") return null;
    if (!Array.isArray(parsed.urls) || parsed.urls.some((u) => typeof u !== "string")) return null;
    return {
      v: 1,
      id: parsed.id,
      name: parsed.name,
      urls: parsed.urls,
      code: parsed.code,
    };
  } catch {
    return null;
  }
}

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function parseIPv4(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    out.push(n);
  }
  return out;
}

function parseIPv6(host: string): number[] | null {
  let h = host.toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (!h.includes(":")) return null;
  h = h.split("%")[0] ?? h;
  const doubleAt = h.indexOf("::");
  if (doubleAt !== h.lastIndexOf("::")) return null;
  const leftRaw = doubleAt === -1 ? h : h.slice(0, doubleAt);
  const rightRaw = doubleAt === -1 ? "" : h.slice(doubleAt + 2);
  const parseSide = (side: string): number[] | null => {
    if (side === "") return [];
    const words = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      if (w.includes(".")) {
        if (i !== words.length - 1) return null;
        const v4 = parseIPv4(w);
        if (!v4) return null;
        out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(w)) return null;
      out.push(Number.parseInt(w, 16));
    }
    return out;
  };
  const left = parseSide(leftRaw);
  const right = parseSide(rightRaw);
  if (!left || !right) return null;
  let words: number[];
  if (doubleAt === -1) {
    if (left.length !== 8) return null;
    words = left;
  } else {
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    words = [...left, ...new Array<number>(missing).fill(0), ...right];
  }
  const bytes: number[] = [];
  for (const w of words) bytes.push((w >> 8) & 0xff, w & 0xff);
  return bytes;
}

/** Last 4 bytes of an IPv4-mapped IPv6 address (::ffff:a.b.c.d), else null. */
function mappedIPv4(v6: number[] | null): number[] | null {
  if (!v6 || v6.length !== 16) return null;
  for (let i = 0; i < 10; i++) if (v6[i] !== 0) return null;
  if (v6[10] !== 0xff || v6[11] !== 0xff) return null;
  return [v6[12]!, v6[13]!, v6[14]!, v6[15]!];
}

function v4Of(hostname: string): number[] | null {
  const h = stripBrackets(hostname.toLowerCase());
  const direct = parseIPv4(h);
  if (direct) return direct;
  return mappedIPv4(parseIPv6(h));
}

function isLoopbackHost(hostname: string): boolean {
  const h = stripBrackets(hostname.toLowerCase());
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  const v4 = v4Of(h);
  if (v4) return v4[0] === 127;
  const v6 = parseIPv6(h);
  if (v6) return v6.slice(0, 15).every((b) => b === 0) && v6[15] === 1;
  return false;
}

function isTailscaleHost(hostname: string): boolean {
  const h = stripBrackets(hostname.toLowerCase());
  if (h.endsWith(".ts.net")) return true;
  const v4 = v4Of(h);
  if (v4) return v4[0] === 100 && v4[1]! >= 64 && v4[1]! <= 127;
  const v6 = parseIPv6(h);
  if (v6) {
    if (v4Of(h)) return false;
    const prefix = [0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0];
    return prefix.every((b, i) => v6[i] === b);
  }
  return false;
}

function isTailscaleAddress(hostname: string): boolean {
  const h = stripBrackets(hostname.toLowerCase());
  const v4 = v4Of(h);
  if (v4) return v4[0] === 100 && v4[1]! >= 64 && v4[1]! <= 127;
  const v6 = parseIPv6(h);
  if (!v6 || v4Of(h)) return false;
  const prefix = [0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0];
  return prefix.every((b, i) => v6[i] === b);
}

function localHasTailscaleIPv6(): boolean {
  const prefix = [0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      const v6 = parseIPv6(entry.address);
      if (v6 && prefix.every((b, i) => v6[i] === b)) return true;
    }
  }
  return false;
}

function isPrivateLanHost(hostname: string): boolean {
  const h = stripBrackets(hostname.toLowerCase());
  const v4 = v4Of(h);
  if (v4) {
    if (v4[0] === 10) return true;
    if (v4[0] === 172 && v4[1]! >= 16 && v4[1]! <= 31) return true;
    if (v4[0] === 192 && v4[1] === 168) return true;
    if (v4[0] === 169 && v4[1] === 254) return true;
    return false;
  }
  const v6 = parseIPv6(h);
  if (v6) {
    if ((v6[0]! & 0xfe) === 0xfc) return true;
    if (v6[0] === 0xfe && (v6[1]! & 0xc0) === 0x80) return true;
    return false;
  }
  return h.endsWith(".local");
}

/** Whether a socket/proxy client address is a loopback or Tailscale peer. */
export function isEncryptedPeerAddress(address: string): boolean {
  if (typeof address !== "string" || address.trim() === "") return false;
  return isLoopbackHost(address.trim()) || isTailscaleHost(address.trim());
}

export interface DialTransportOptions {
  /** Test-only: allow loopback HTTP to count as encrypted (sandbox loopback only). */
  testLoopbackEncrypted?: boolean;
}

/**
 * Classify a peer base URL. HTTPS/WSS verifies a certificate and counts as
 * encrypted; plain HTTP to a Tailscale address counts as encrypted only when
 * this machine holds an fd7a:115c:a1e0::/48 address; loopback, host names and
 * private LAN over plain HTTP are allowed but unencrypted. Plain HTTP to
 * anything else is refused.
 */
export function checkPeerUrl(raw: string, opts: DialTransportOptions = {}): UrlCheck {
  if (typeof raw !== "string" || raw.trim() === "") return { ok: false, error: "empty url" };
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { ok: false, error: `invalid url: ${raw}` };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, error: `unsupported url scheme: ${u.protocol.replace(/:$/, "")}` };
  }
  if (u.username || u.password) return { ok: false, error: "url must not contain credentials" };
  const hostname = u.hostname.toLowerCase();
  const base = u.href.replace(/\/+$/, "");
  if (u.protocol === "https:") return { ok: true, url: base, encrypted: true };
  if (isLoopbackHost(hostname)) {
    return { ok: true, url: base, encrypted: opts.testLoopbackEncrypted === true };
  }
  if (isTailscaleHost(hostname)) {
    return { ok: true, url: base, encrypted: isTailscaleAddress(hostname) && localHasTailscaleIPv6() };
  }
  if (isPrivateLanHost(hostname)) return { ok: true, url: base, encrypted: false };
  return {
    ok: false,
    error: `refusing plain http to non-private address ${hostname} — use https:// or a private/Tailscale address`,
  };
}

function lastHeaderValue(req: Request, name: string): string | undefined {
  const value = req.headers.get(name);
  if (!value) return undefined;
  const parts = value.split(",").map((p) => p.trim()).filter((p) => p.length > 0);
  return parts[parts.length - 1];
}

/**
 * Whether a request arrived over verified TLS through a trusted reverse proxy.
 * Loopback/Tailscale peer addresses, Host and X-Forwarded-Host headers are
 * never proof of the external leg.
 */
export function requestTransportEncrypted(req: Request, _peerAddress: string, trustProxy: boolean): boolean {
  if (!trustProxy) return false;
  return lastHeaderValue(req, "x-forwarded-proto")?.toLowerCase() === "https";
}

export { isLoopbackHost, isTailscaleHost, isPrivateLanHost };

export function toWsUrl(baseUrl: string): string {
  if (baseUrl.startsWith("https://")) return "wss://" + baseUrl.slice("https://".length);
  if (baseUrl.startsWith("http://")) return "ws://" + baseUrl.slice("http://".length);
  return baseUrl;
}

/**
 * Mutual-HMAC proof domain string (versioned). Passing the dialer's transport
 * statement selects v2, which binds the encrypted bit into both proofs;
 * omitting it keeps the old v1 proof for older peers.
 */
export function linkProof(
  secret: Buffer,
  role: "server" | "client",
  nonceC: string,
  nonceS: string,
  clientId: string,
  serverId: string,
  transportedEncrypted?: boolean,
): string {
  const payload =
    transportedEncrypted === undefined
      ? `ocm-link-v1|${role}|${nonceC}|${nonceS}|${clientId}|${serverId}`
      : `ocm-link-v2|${role}|${nonceC}|${nonceS}|${clientId}|${serverId}|enc=${transportedEncrypted ? 1 : 0}`;
  return createHmac("sha256", secret).update(payload, "utf8").digest("base64url");
}

export function proofEquals(a: unknown, b: string): boolean {
  if (typeof a !== "string") return false;
  let ab: Buffer;
  let bb: Buffer;
  try {
    ab = Buffer.from(a, "base64url");
    bb = Buffer.from(b, "base64url");
  } catch {
    return false;
  }
  return ab.length === bb.length && ab.length > 0 && timingSafeEqual(ab, bb);
}

const LINK_DROP_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "cookie",
  "authorization",
]);

/** Strip hop-by-hop, credential, and forwarding headers before crossing a link. */
export function filterLinkHeaders(headers: Headers | Record<string, string> | Array<[string, string]>): Record<string, string> {
  const out: Record<string, string> = {};
  let entries: Array<[string, string]>;
  if (headers instanceof Headers) entries = [...headers.entries()];
  else if (Array.isArray(headers)) entries = headers;
  else entries = Object.entries(headers);
  for (const [k, v] of entries) {
    const name = k.toLowerCase();
    if (LINK_DROP_HEADERS.has(name)) continue;
    if (name.startsWith("x-forwarded-")) continue;
    if (name.startsWith("x-opencode-")) continue;
    out[name] = String(v);
  }
  return out;
}

export function filterResponseHeaders(headers: Headers): Array<[string, string]> {
  const drop = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);
  const out: Array<[string, string]> = [];
  for (const [k, v] of headers.entries()) {
    if (drop.has(k.toLowerCase())) continue;
    out.push([k, v]);
  }
  return out;
}

export type ReadBodyResult = { ok: true; text: string } | { ok: false; tooLarge: boolean };

export async function readBodyLimited(req: Request, maxBytes: number): Promise<ReadBodyResult> {
  const length = req.headers.get("content-length");
  if (length && Number(length) > maxBytes) {
    try {
      await req.body?.cancel();
    } catch {
      /* ignore */
    }
    return { ok: false, tooLarge: true };
  }
  if (!req.body) return { ok: true, text: "" };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      total += value.length;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, tooLarge: false };
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.length;
  }
  return { ok: true, text: new TextDecoder().decode(all) };
}
