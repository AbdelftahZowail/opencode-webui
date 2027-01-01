/**
 * Shared server-stratum helpers for the shipped ask-user, status and
 * complaints extensions: atomic 0600 files, the loopback engine bridge with
 * its random bearer token, JSON body reading, and text secret blanking.
 *
 * Plain node builtins only (no core imports), so the folder works from a repo
 * checkout, an npm install and the materialized shipped-extension temp dir in
 * a compiled binary (`scripts/embed-dist.ts` embeds every folder). The `_shared`
 * folder has no manifest or entries, so extension discovery skips it.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export function xdgPath(value: string | undefined, fallback: string): string {
  return typeof value === "string" && value.length > 0 && isAbsolute(value) ? value : fallback;
}

/** `$XDG_STATE_HOME/opencode-webui/<extID>` (default under ~/.local/state). */
export function extensionStateRoot(extID: string): string {
  const base = xdgPath(process.env.XDG_STATE_HOME, join(homedir(), ".local", "state"));
  return join(base, "opencode-webui", extID);
}

/** Main instance owns bridge.json; sandbox instances use bridge.sandbox.json. */
export function bridgeFileName(): string {
  return process.env.WEBUI_SANDBOX === "1" ? "bridge.sandbox.json" : "bridge.json";
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best effort */
  }
}

/** Atomic 0600 write: temp file beside the target, chmod, rename, chmod. */
export function writeAtomic(file: string, content: string): void {
  ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* best effort */
  }
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    /* best effort */
  }
}

export async function readJson(req: Request, maxBytes = 1_000_000): Promise<Record<string, unknown> | null> {
  try {
    const text = await req.text();
    if (text.length > maxBytes) return null;
    const parsed: unknown = text ? JSON.parse(text) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    /* invalid body */
  }
  return null;
}

// ---------------------------------------------------------------------------
// Loopback bridge (engine half <-> proxy half)
// ---------------------------------------------------------------------------

export interface ExtensionBridgeOptions {
  /** Log prefix, e.g. "complaints". */
  name: string;
  stateDir: string;
  /** Extra header accepted beside `Authorization: Bearer <token>`. */
  headerName: string;
  /** Called after the bearer token was verified. */
  onRequest: (req: Request, url: URL) => Response | Promise<Response>;
}

export interface ExtensionBridge {
  /** Rewrite bridge.json unless a live other pid owns it. */
  ensure(): void;
  /** Stop the loopback listener and remove our bridge file. */
  stop(): void;
}

const BRIDGE_TOKEN_BYTES = 32;

/** Start the random-token loopback listener and write its 0600 bridge file. */
export function startExtensionBridge(opts: ExtensionBridgeOptions): ExtensionBridge {
  const token = randomBytes(BRIDGE_TOKEN_BYTES).toString("hex");
  const file = join(opts.stateDir, bridgeFileName());
  let server: ReturnType<typeof Bun.serve> | null = null;
  let url = "";

  const ensure = (): void => {
    if (!server || !url) return;
    try {
      const current = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown };
      if (typeof current?.pid === "number" && current.pid !== process.pid && pidAlive(current.pid)) {
        // Another live instance of the same kind owns this file; leave it alone.
        return;
      }
    } catch {
      /* missing or invalid — rewrite our own */
    }
    try {
      writeAtomic(file, JSON.stringify({ url, token, pid: process.pid }));
    } catch (err) {
      console.error(`[${opts.name}] bridge file write failed:`, err instanceof Error ? err.message : err);
    }
  };

  const tokenMatches = (req: Request): boolean => {
    const header = req.headers.get("authorization") ?? "";
    const supplied = header.startsWith("Bearer ")
      ? header.slice(7).trim()
      : (req.headers.get(opts.headerName) ?? "").trim();
    if (!supplied) return false;
    const a = Buffer.from(supplied);
    const b = Buffer.from(token);
    if (a.length !== b.length) return false;
    try {
      return timingSafeEqual(a, b);
    } catch {
      return false;
    }
  };

  ensureDir(opts.stateDir);
  try {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        try {
          if (!tokenMatches(req)) return Response.json({ error: "forbidden" }, { status: 403 });
          return await opts.onRequest(req, new URL(req.url));
        } catch (err) {
          return Response.json(
            { error: err instanceof Error ? err.message.slice(0, 200) : "bridge error" },
            { status: 500 },
          );
        }
      },
    });
    const port = Number(server.port);
    url = `http://127.0.0.1:${port}`;
    ensure();
  } catch (err) {
    console.error(`[${opts.name}] loopback bridge failed to start:`, err instanceof Error ? err.message : err);
  }

  const stop = (): void => {
    try {
      server?.stop(true);
    } catch {
      /* already stopped */
    }
    server = null;
    try {
      const current = JSON.parse(readFileSync(file, "utf8")) as { token?: unknown };
      if (current?.token === token) unlinkSync(file);
    } catch {
      /* already gone or replaced by a newer hot-swapped module */
    }
  };

  return { ensure, stop };
}

// ---------------------------------------------------------------------------
// Text hygiene: blank key/password-looking values
// ---------------------------------------------------------------------------

export const SECRET_BLANK = "[blanked]";

/** Blank values that look like keys, tokens or passwords before storing. */
export function redactSecrets(raw: string): string {
  let s = raw;
  if (!s) return "";
  // PEM blocks
  s = s.replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, SECRET_BLANK);
  // scheme://user:password@host
  s = s.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+):([^\s/@]+)@/gi, `$1$2:${SECRET_BLANK}@`);
  // Authorization / bearer / basic tokens
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${SECRET_BLANK}`);
  s = s.replace(
    /(\bauthorization\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\r\n,;]+)/gi,
    (_m, key: string) => `${key}${SECRET_BLANK}`,
  );
  // key=value / key: value / key is value
  s = s.replace(
    /\b(password|passwd|pwd|pass|secret|token|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|client[_-]?secret|auth[_-]?token|refresh[_-]?token|session[_-]?token|private[_-]?key|credentials?)\b(\s*(?:[:=]|\bis\b|\bwas\b)\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    (_m, key: string, sep: string) => `${key}${sep}${SECRET_BLANK}`,
  );
  // --password x / --token=x flags
  s = s.replace(
    /(--?[a-z0-9-]*(?:password|passwd|secret|token|api-?key|access-?key)[a-z0-9-]*)(\s*=\s*|\s+)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    (_m, flag: string, sep: string) => `${flag}${sep}${SECRET_BLANK}`,
  );
  // Well-known key/token shapes
  s = s.replace(
    /\b(sk-[A-Za-z0-9_-]{8,}|sk_(?:live|test)_[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{10,}|gho_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|glpat-[A-Za-z0-9_-]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,}|ya29\.[A-Za-z0-9_-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,})\b/g,
    SECRET_BLANK,
  );
  return s;
}

export function truncateUtf8(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  let out = "";
  let bytes = 0;
  for (const ch of s) {
    const n = Buffer.byteLength(ch, "utf8");
    if (bytes + n > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return out;
}
