/**
 * Git repository helpers for moving work: identity matching, snapshotting the
 * working tree without touching the source repo, bundle creation, and
 * destination restore primitives (fast-forward or worktree).
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, copyFileSync, rmSync, statSync, chmodSync } from "node:fs";
import { open, readdir, lstat, rm, readlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  createLimitBudget,
  hashFile,
  isImageFilePath,
  isSafeSymlinkTarget,
  isKeyLikePath,
  isSensitivePath,
  isInside,
  limitSkipReason,
  pathExists,
  safeRelativePath,
  streamDirectoryForArchive,
  yieldEventLoop,
  type ArchiveEntry,
  type MoveFileLimits,
  type MoveLimitBudget,
  type SkippedItem,
} from "./moveFiles";
import type { CheckoutFingerprint, DepartureRecord, SentFileRecord } from "./moveState";
import { isMoveTempName, removeOwnedTempSync } from "./moveAtomic";

export interface GitRunOptions {
  cwd?: string;
  env?: Record<string, string>;
  input?: string | Uint8Array;
  timeoutMs?: number;
  allowFail?: boolean;
  /** Extra `-c key=value` config overrides placed before the subcommand. */
  config?: Record<string, string>;
  /** Called about every 200 ms while the command runs (progress polling). */
  onTick?: () => void;
}

export interface GitRunResult {
  code: number;
  stdout: Uint8Array;
  stderr: string;
}

const RAW_WORKTREE_CONFIG: Record<string, string> = {
  "filter.lfs.clean": "cat",
  "filter.lfs.smudge": "cat",
  "filter.lfs.required": "false",
  "filter.lfs.process": "",
};

const GIT_BASE_ENV: Record<string, string> = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "0",
};

/**
 * The one git environment builder. Every git call (gitRun and the streamed
 * history/bundle processes) starts from this cleaned environment: all
 * inherited GIT_* variables are removed, then only the explicitly supplied
 * values (and GIT_NO_REPLACE_OBJECTS/GIT_GRAFT_FILE) are set.
 */
export function buildGitEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("GIT_")) env[k] = v;
  }
  Object.assign(env, GIT_BASE_ENV, extra);
  env.GIT_NO_REPLACE_OBJECTS = "1";
  env.GIT_GRAFT_FILE = "/dev/null";
  return env;
}

function killProcessGroup(proc: { pid?: number; kill: (signal?: any) => void }): void {
  if (typeof proc.pid === "number" && proc.pid > 0) {
    try {
      process.kill(-proc.pid, "SIGKILL");
      return;
    } catch {
      /* fall back to the leader pid */
    }
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    /* ignore */
  }
}

/** Wait briefly for the process group to disappear (not for pipe EOF). */
async function waitProcessGroupGone(proc: { pid?: number }): Promise<void> {
  const pid = proc.pid;
  if (typeof pid !== "number" || pid <= 0) return;
  for (let i = 0; i < 40; i++) {
    try {
      process.kill(-pid, 0);
    } catch {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

export async function gitRun(args: string[], opts: GitRunOptions = {}): Promise<GitRunResult> {
  const env = buildGitEnv(opts.env ?? {});
  const configArgs: string[] = [];
  for (const [k, v] of Object.entries(opts.config ?? {})) configArgs.push("-c", `${k}=${v}`);
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(
      ["git", "-c", "core.hooksPath=/dev/null", ...configArgs, ...args],
      {
        cwd: opts.cwd,
        env,
        stdin: opts.input !== undefined ? (typeof opts.input === "string" ? new TextEncoder().encode(opts.input) : opts.input) : "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    const stderr = `git ${args.slice(0, 3).join(" ")} could not start in ${opts.cwd ?? "."}: ${why}`;
    if (!opts.allowFail) throw new Error(stderr);
    return { code: 1, stdout: new Uint8Array(0), stderr };
  }
  let timedOut = false;
  const timer = opts.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
      }, opts.timeoutMs)
    : null;
  timer?.unref?.();
  const tickTimer = opts.onTick
    ? setInterval(() => {
        try { opts.onTick?.(); } catch { /* progress only */ }
      }, 200)
    : null;
  tickTimer?.unref?.();
  const [outBuf, errBuf, code] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).arrayBuffer(),
    proc.exited,
  ]);
  if (timer) clearTimeout(timer);
  if (tickTimer) clearInterval(tickTimer);
  const stderr = new TextDecoder().decode(errBuf);
  const result: GitRunResult = { code, stdout: new Uint8Array(outBuf), stderr };
  if (code !== 0 && !opts.allowFail) {
    const cmd = args.slice(0, 3).join(" ");
    throw new Error(timedOut ? `git ${cmd} timed out` : `git ${cmd} failed (${code}): ${stderr.trim().slice(0, 300)}`);
  }
  return result;
}

function text(r: GitRunResult): string {
  return new TextDecoder().decode(r.stdout);
}

function trimText(r: GitRunResult): string {
  return text(r).trim();
}

export async function gitRepoRoot(dir: string): Promise<string | null> {
  const r = await gitRun(["rev-parse", "--show-toplevel"], { cwd: dir, allowFail: true });
  if (r.code !== 0) return null;
  const root = trimText(r);
  return root === "" ? null : resolve(root);
}

export async function gitCommonDir(repo: string): Promise<string | null> {
  const r = await gitRun(["rev-parse", "--git-common-dir"], { cwd: repo, allowFail: true });
  if (r.code !== 0) return null;
  const raw = trimText(r);
  if (!raw) return null;
  return resolve(repo, raw);
}

export async function gitBranch(repo: string): Promise<string | null> {
  const r = await gitRun(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: repo, allowFail: true });
  if (r.code !== 0) return null;
  const b = trimText(r);
  return b === "" ? null : b;
}

export async function gitHead(repo: string): Promise<string | null> {
  const r = await gitRun(["rev-parse", "--verify", "HEAD"], { cwd: repo, allowFail: true });
  if (r.code !== 0) return null;
  const h = trimText(r);
  return /^[0-9a-f]{40,64}$/i.test(h) ? h : null;
}

export async function gitRootCommit(repo: string): Promise<string | null> {
  const r = await gitRun(["rev-list", "--max-parents=0", "HEAD"], { cwd: repo, allowFail: true });
  if (r.code !== 0) return null;
  const lines = trimText(r)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[0-9a-f]{40,64}$/i.test(l))
    .sort();
  return lines[0] ?? null;
}

export function normalizeRemoteUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  let s = raw.trim();
  if (s === "") return null;
  let host = "";
  let path = "";
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(s);
  if (scheme) {
    const proto = scheme[1]!.toLowerCase();
    if (proto === "file") {
      path = s.slice(scheme[0].length).replace(/^\/+/, "/");
      const norm = normalizePath(path);
      return `file://${norm}`;
    }
    try {
      const u = new URL(s);
      host = u.hostname.toLowerCase();
      path = u.pathname;
      if (u.port) host += `:${u.port}`;
    } catch {
      return normalizeRawFallback(s);
    }
  } else {
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(s);
    if (scp) {
      host = scp[1]!.toLowerCase();
      path = scp[2]!;
    } else {
      return normalizePath(s);
    }
  }
  path = normalizePath(path.replace(/^\/+/, ""));
  return `${host}/${path}`;
}

function normalizePath(p: string): string {
  let out = p.replace(/\\/g, "/").replace(/\/+/g, "/");
  out = out.replace(/\/+$/, "");
  out = out.replace(/\.git$/i, "");
  out = out.replace(/\/+$/, "");
  return out;
}

function normalizeRawFallback(s: string): string {
  return normalizePath(s);
}

export interface RemoteIdentity {
  /** Remote URL as configured (raw config value, normalized). */
  configured: string | null;
  /** Remote URL after user url.*.insteadOf expansion (no network access). */
  expanded: string | null;
}

export async function gitRemoteIdentity(repo: string): Promise<RemoteIdentity> {
  const namesResult = await gitRun(["remote"], { cwd: repo, allowFail: true });
  if (namesResult.code !== 0) return { configured: null, expanded: null };
  const names = trimText(namesResult)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (names.length === 0) return { configured: null, expanded: null };
  const ordered = names.includes("origin") ? ["origin", ...names.filter((n) => n !== "origin")] : names.slice().sort();
  for (const name of ordered) {
    // Configured URL is raw config output (not rewritten by insteadOf).
    const rawRes = await gitRun(["config", "--get", `remote.${name}.url`], { cwd: repo, allowFail: true });
    const configured = rawRes.code === 0 ? normalizeRemoteUrl(trimText(rawRes)) : null;
    // Expanded URL uses insteadOf rules only; git remote get-url does no network.
    const expRes = await gitRun(["remote", "get-url", name], { cwd: repo, allowFail: true });
    const expanded = expRes.code === 0 ? normalizeRemoteUrl(trimText(expRes)) : null;
    if (configured || expanded) return { configured, expanded };
  }
  return { configured: null, expanded: null };
}

export async function gitCanonicalRemote(repo: string): Promise<string | null> {
  return (await gitRemoteIdentity(repo)).configured;
}

export function remoteIdentitiesEqual(
  a: RemoteIdentity | null | undefined,
  b: RemoteIdentity | null | undefined,
): boolean {
  const norm = (id: RemoteIdentity | null | undefined): RemoteIdentity => ({
    configured: id && typeof id.configured === "string" && id.configured.length > 0 ? id.configured : null,
    expanded: id && typeof id.expanded === "string" && id.expanded.length > 0 ? id.expanded : null,
  });
  const left = norm(a);
  const right = norm(b);
  // Two repositories without a remote are never the same repository by
  // identity (a shared first commit is not proof); bring-back uses our own
  // earlier move record instead.
  if (left.configured === null && left.expanded === null) return false;
  if (right.configured === null && right.expanded === null) return false;
  const equal = (x: string | null, y: string | null): boolean => x !== null && y !== null && x === y;
  return equal(left.configured, right.configured) || equal(left.expanded, right.expanded);
}

export interface MoveRemote {
  name: string;
  urls: string[];
  pushUrls?: string[];
}

export interface SanitizedRemoteUrl {
  ok: true;
  url: string;
  credentialsRemoved: boolean;
  changed: boolean;
  reason?: string;
}

export type SanitizedRemoteResult = SanitizedRemoteUrl | { ok: false; error: string; notCarried?: boolean };

const PLAIN_REMOTE_USER_RE = /^[A-Za-z0-9._-]+$/;
const PLAIN_REMOTE_HOST_RE = /^[A-Za-z0-9.-]+$/;
const LOCAL_PATH_START_RE = /^(?:\/|\.\/|\.\.\/|~|\\|[A-Za-z]:[\\/])/;
/** Carried URL schemes: an allow-list, never a block-list. */
const CARRIED_REMOTE_SCHEMES = new Set(["https", "http", "ssh", "git"]);
const IPV6_BRACKET_RE = /^\[[0-9A-Fa-f:.]+\]$/;

/** "::" outside an IPv6 bracket is a git remote helper or odd syntax: never carried. */
function hasDoubleColonOutsideBrackets(raw: string): boolean {
  let brackets = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === "[") brackets++;
    else if (c === "]" && brackets > 0) brackets--;
    else if (brackets === 0 && c === ":" && raw[i + 1] === ":") return true;
  }
  return false;
}

function scpHostPath(raw: string): { host: string; path: string } | null {
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]");
    if (close < 0 || raw[close + 1] !== ":") return null;
    const host = raw.slice(0, close + 1);
    const path = raw.slice(close + 2);
    if (!IPV6_BRACKET_RE.test(host) || path.length === 0) return null;
    return { host, path };
  }
  const colon = raw.indexOf(":");
  if (colon <= 0) return null;
  const host = raw.slice(0, colon);
  const path = raw.slice(colon + 1);
  if (!PLAIN_REMOTE_HOST_RE.test(host) || path.length === 0) return null;
  return { host, path };
}

/**
 * Parse a git remote address into something safe to carry between machines.
 * Credentials are never carried; query/fragment parts (which often hold
 * tokens) are dropped whole; ssh/scp keep only a plain login user name.
 * Anything that is not a clean network remote is reported as not carried.
 */
export function sanitizeMoveRemoteUrl(raw: string): SanitizedRemoteResult {
  if (typeof raw !== "string" || raw.length === 0 || /[\x00-\x1f\x7f]/.test(raw)) {
    return { ok: false, error: "remote URL is empty or contains control characters", notCarried: true };
  }
  if (raw.trim() !== raw) {
    return { ok: false, error: "remote URL has surrounding whitespace", notCarried: true };
  }
  if (raw.startsWith("-")) return { ok: false, error: "remote URL beginning with '-' is refused" };
  if (hasDoubleColonOutsideBrackets(raw)) {
    return { ok: false, error: "remote address with '::' outside an IPv6 bracket is not carried", notCarried: true };
  }

  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(raw);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (!CARRIED_REMOTE_SCHEMES.has(scheme)) {
      return { ok: false, error: `remote URL scheme ${scheme}:// is not carried`, notCarried: true };
    }
    const rest = raw.slice(schemeMatch[0].length);
    if (!rest || /^[/?#\\]/.test(rest)) {
      return { ok: false, error: "remote URL has no host", notCarried: true };
    }
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return { ok: false, error: "remote URL does not parse", notCarried: true };
    }
    if (!url.hostname || url.hostname.startsWith(".") || url.hostname.endsWith(".")) {
      return { ok: false, error: "remote URL has no host", notCarried: true };
    }
    const notes: string[] = [];
    let credentialsRemoved = false;
    let changed = false;
    const hadUserInfo = raw.slice(schemeMatch[0].length).split(/[/?#]/, 1)[0]!.includes("@");
    if (scheme === "ssh") {
      let decodedUser = "";
      let decodedPass = "";
      try {
        decodedUser = decodeURIComponent(url.username);
        decodedPass = decodeURIComponent(url.password);
      } catch {
        return { ok: false, error: "remote URL has malformed percent-encoding", notCarried: true };
      }
      const userinfoRaw = raw.slice(schemeMatch[0].length).split(/[/?#]/, 1)[0]!;
      const atRaw = userinfoRaw.lastIndexOf("@");
      const rawCred = atRaw >= 0 ? userinfoRaw.slice(0, atRaw) : "";
      let keepUser = decodedUser;
      const colon = keepUser.indexOf(":");
      if (colon >= 0) {
        decodedPass = keepUser.slice(colon + 1) + (decodedPass ? `:${decodedPass}` : "");
        keepUser = keepUser.slice(0, colon);
        credentialsRemoved = true;
        changed = true;
      }
      if (decodedPass.length > 0 || rawCred.includes(":")) {
        credentialsRemoved = true;
        changed = true;
      }
      if (keepUser.length > 0 && !PLAIN_REMOTE_USER_RE.test(keepUser)) {
        if (keepUser.includes("%") || keepUser.includes("@") || keepUser.includes("/")) {
          return { ok: false, error: "remote URL has a non-plain user name", notCarried: true };
        }
        return { ok: false, error: "remote URL has an invalid user name", notCarried: true };
      }
      if (keepUser !== url.username || url.password !== "" || changed) {
        url.username = keepUser;
        url.password = "";
        changed = true;
      }
      if (hadUserInfo && keepUser.length === 0 && !credentialsRemoved) changed = true;
    } else {
      if (url.username || url.password || hadUserInfo) {
        url.username = "";
        url.password = "";
        credentialsRemoved = true;
        changed = true;
      }
    }
    if (raw.includes("?") || raw.includes("#") || url.search || url.hash) {
      url.search = "";
      url.hash = "";
      changed = true;
    }
    if (credentialsRemoved) notes.push("username/password in the URL");
    if (raw.includes("?") || raw.includes("#")) notes.push("query or fragment in the URL");
    if (!changed) return { ok: true, url: raw, credentialsRemoved: false, changed: false };
    return {
      ok: true,
      url: url.toString(),
      credentialsRemoved,
      changed: true,
      ...(notes.length > 0 ? { reason: notes.join(", ") } : {}),
    };
  }

  if (LOCAL_PATH_START_RE.test(raw) || !raw.includes(":")) {
    return { ok: false, error: "local path or file remote is not carried", notCarried: true };
  }
  if (/^[A-Za-z]:/.test(raw)) {
    return { ok: false, error: "Windows drive path (or one-letter host) is not carried", notCarried: true };
  }
  if (raw.includes("?") || raw.includes("#")) {
    return { ok: false, error: "scp-like remote address with '?' or '#' is not carried", notCarried: true };
  }
  // scp-like [userinfo@]host:path (host may be a bracketed IPv6 literal).
  let userinfo: string | null = null;
  let rest = raw;
  for (let at = raw.indexOf("@"); at >= 0; at = raw.indexOf("@", at + 1)) {
    const before = raw.slice(0, at);
    const after = raw.slice(at + 1);
    if (before.includes("/")) break;
    if (!scpHostPath(after)) continue;
    userinfo = before;
    rest = after;
    break;
  }
  const hostPath = scpHostPath(rest);
  if (!hostPath) return { ok: false, error: "remote address does not parse as host:path", notCarried: true };
  if (!hostPath.host.startsWith("[") && hostPath.host.length === 1) {
    return { ok: false, error: "one-letter host is a Windows drive path, not carried", notCarried: true };
  }
  if (userinfo === null) return { ok: true, url: raw, credentialsRemoved: false, changed: false };
  let decoded: string;
  try {
    decoded = decodeURIComponent(userinfo);
  } catch {
    return { ok: false, error: "remote address has malformed percent-encoding", notCarried: true };
  }
  const colon = decoded.indexOf(":");
  let keepUser = colon >= 0 ? decoded.slice(0, colon) : decoded;
  const dropped = colon >= 0;
  if (dropped && keepUser.length === 0) keepUser = "";
  if (keepUser.length > 0 && !PLAIN_REMOTE_USER_RE.test(keepUser)) {
    return { ok: false, error: "remote address has a non-plain user name", notCarried: true };
  }
  const hadPercent = userinfo.includes("%");
  const password = decoded.slice(colon + 1);
  if (dropped && password.length > 0) {
    // plain user before ':' kept, password part dropped
  } else if (dropped) {
    // trailing colon only: drop empty password marker
  }
  const unchanged = !dropped && !hadPercent && keepUser === userinfo;
  if (unchanged) return { ok: true, url: raw, credentialsRemoved: false, changed: false };
  if (hadPercent && !dropped) {
    return { ok: false, error: "remote address has an encoded user name", notCarried: true };
  }
  const cleaned = `${keepUser.length > 0 ? `${keepUser}@` : ""}${hostPath.host}:${hostPath.path}`;
  return {
    ok: true,
    url: cleaned,
    credentialsRemoved: dropped || password.length > 0,
    changed: true,
    reason: "username/password in the URL",
  };
}

export function isSafeMoveRemoteName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
}

/** Collect source remotes (URL values only) with credentials stripped. */
export async function collectMoveRemotes(
  repoRoot: string,
): Promise<{ remotes: MoveRemote[]; notSent: string[] }> {
  const namesRes = await gitRun(["remote"], { cwd: repoRoot, allowFail: true });
  if (namesRes.code !== 0) return { remotes: [], notSent: [] };
  const names = text(namesRes)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const remotes: MoveRemote[] = [];
  const notSent: string[] = [];
  for (const name of names) {
    if (!isSafeMoveRemoteName(name)) {
      throw new Error(`refusing remote with unsafe name: ${name.slice(0, 80)}`);
    }
    const urlsRes = await gitRun(["config", "-z", "--get-all", `remote.${name}.url`], { cwd: repoRoot, allowFail: true });
    const urlsRaw = urlsRes.code === 0 ? text(urlsRes).split("\0").filter((v) => v.length > 0) : [];
    const pushRes = await gitRun(["config", "-z", "--get-all", `remote.${name}.pushurl`], { cwd: repoRoot, allowFail: true });
    const pushRaw = pushRes.code === 0 ? text(pushRes).split("\0").filter((v) => v.length > 0) : [];
    const clean = (raw: string): string | null => {
      const res = sanitizeMoveRemoteUrl(raw);
      if (!res.ok) {
        if (res.notCarried) {
          notSent.push(`${name} remote address not carried (${res.error})`);
          return null;
        }
        throw new Error(`refusing remote ${name}: ${res.error}`);
      }
      if (res.changed) {
        notSent.push(`${name} remote address ${res.url} (${res.reason ?? "credentials in the URL"} not sent)`);
      }
      return res.url;
    };
    const urls = urlsRaw.map(clean).filter((u): u is string => u !== null);
    const pushUrls = pushRaw.map(clean).filter((u): u is string => u !== null);
    if (urls.length === 0 && pushUrls.length === 0) continue;
    remotes.push({ name, urls, ...(pushUrls.length > 0 ? { pushUrls } : {}) });
  }
  return { remotes, notSent };
}

/** Parse remotes received from a peer; URL values only, never credentials or helpers. */
export function parseIncomingRemotes(raw: unknown): MoveRemote[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("refusing invalid remote metadata");
  const out: MoveRemote[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("refusing invalid remote entry");
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name : "";
    if (!isSafeMoveRemoteName(name) || seen.has(name)) throw new Error("refusing invalid remote name");
    seen.add(name);
    const cleanUrl = (v: unknown): string => {
      if (typeof v !== "string") throw new Error("refusing invalid remote URL");
      const res = sanitizeMoveRemoteUrl(v);
      if (!res.ok) throw new Error(`refusing remote ${name}: ${res.error}`);
      if (res.changed) throw new Error(`refusing remote ${name}: a URL that needs changes is never carried`);
      return res.url;
    };
    const urls = Array.isArray(rec.urls) ? rec.urls.map(cleanUrl) : [];
    const pushUrls = Array.isArray(rec.pushUrls) ? rec.pushUrls.map(cleanUrl) : [];
    if (urls.length === 0 && pushUrls.length === 0) throw new Error("refusing remote without a URL");
    out.push({ name, urls, ...(pushUrls.length > 0 ? { pushUrls } : {}) });
  }
  return out;
}

/** Write collected remotes into a newly created repository (URL values only). */
export async function applyMoveRemotes(repoRoot: string, remotes: MoveRemote[]): Promise<void> {
  const safeRemotes = parseIncomingRemotes(remotes);
  for (const remote of safeRemotes) {
    for (const url of remote.urls) {
      await gitRun(["config", "--local", "--add", `remote.${remote.name}.url`, url], { cwd: repoRoot });
    }
    for (const url of remote.pushUrls ?? []) {
      await gitRun(["config", "--local", "--add", `remote.${remote.name}.pushurl`, url], { cwd: repoRoot });
    }
    if (remote.urls.length > 0) {
      await gitRun(
        ["config", "--local", "--add", `remote.${remote.name}.fetch`, `+refs/heads/*:refs/remotes/${remote.name}/*`],
        { cwd: repoRoot },
      );
    }
  }
}

export async function gitHasSubmodules(repo: string): Promise<boolean> {
  if (existsSync(join(repo, ".gitmodules"))) return true;
  const r = await gitRun(["ls-files", "--stage"], { cwd: repo, allowFail: true });
  if (r.code !== 0) return false;
  return /^160000 [0-9a-f]+ \d+\t/m.test(text(r));
}

export async function gitHasLfs(repo: string): Promise<boolean> {
  if (existsSync(join(repo, ".lfsconfig"))) return true;
  const attrs = join(repo, ".gitattributes");
  try {
    if (existsSync(attrs) && /filter\s*=\s*lfs/i.test(readFileSync(attrs, "utf8"))) return true;
  } catch {
    /* ignore */
  }
  const r = await gitRun(["ls-files", "-z", "--", ".gitattributes", "**/.gitattributes"], { cwd: repo, allowFail: true });
  if (r.code === 0) {
    for (const rel of text(r).split("\0")) {
      if (!rel) continue;
      try {
        if (/filter\s*=\s*lfs/i.test(readFileSync(join(repo, rel), "utf8"))) return true;
      } catch {
        /* ignore */
      }
    }
  }
  return false;
}

export async function gitIsTracked(repo: string, relPath: string): Promise<boolean> {
  const r = await gitRun(["ls-files", "--error-unmatch", "--", relPath], { cwd: repo, allowFail: true });
  return r.code === 0;
}

export async function gitCheckIgnored(repo: string, relPath: string): Promise<boolean> {
  const r = await gitRun(["check-ignore", "-q", "--", relPath], { cwd: repo, allowFail: true });
  return r.code === 0;
}

export async function gitHeadExists(repo: string, sha: string): Promise<boolean> {
  if (!/^[0-9a-f]{40,64}$/i.test(sha)) return false;
  const r = await gitRun(["cat-file", "-e", `${sha}^{commit}`], { cwd: repo, allowFail: true });
  return r.code === 0;
}

export async function gitIsAncestor(repo: string, ancestor: string, descendant: string): Promise<boolean> {
  const r = await gitRun(["merge-base", "--is-ancestor", ancestor, descendant], { cwd: repo, allowFail: true });
  return r.code === 0;
}

export async function gitIndexPath(repo: string): Promise<string> {
  const r = await gitRun(["rev-parse", "--git-path", "index"], { cwd: repo });
  const raw = trimText(r);
  return resolve(repo, raw);
}

export async function gitObjectsPath(repo: string): Promise<string> {
  const r = await gitRun(["rev-parse", "--git-path", "objects"], { cwd: repo });
  return resolve(repo, trimText(r));
}

export interface GitSourceInfo {
  repoRoot: string;
  repoRelHome: string | null;
  sessionRelInRepo: string;
  rootCommit: string | null;
  remote: string | null;
  remoteExpanded: string | null;
  branch: string | null;
  head: string;
  hasSubmodules: boolean;
  hasLfs: boolean;
}

export async function inspectSourceGit(sessionDir: string, home: string): Promise<GitSourceInfo | null> {
  const repoRoot = await gitRepoRoot(sessionDir);
  if (!repoRoot) return null;
  const head = await gitHead(repoRoot);
  if (!head) return null;
  const rootCommit = await gitRootCommit(repoRoot);
  const remoteId = await gitRemoteIdentity(repoRoot);
  const remote = remoteId.configured;
  const remoteExpanded = remoteId.expanded;
  const branch = await gitBranch(repoRoot);
  const repoHome = homeRelativePath(repoRoot, home);
  const sessionRel = sessionDir === repoRoot ? "" : relativePosix(repoRoot, sessionDir);
  return {
    repoRoot,
    repoRelHome: repoHome,
    sessionRelInRepo: sessionRel,
    rootCommit,
    remote,
    remoteExpanded,
    branch,
    head,
    hasSubmodules: await gitHasSubmodules(repoRoot),
    hasLfs: await gitHasLfs(repoRoot),
  };
}

export function homeRelativePath(absPath: string, home: string): string | null {
  const homeR = resolve(home);
  const target = resolve(absPath);
  if (target === homeR) return "";
  if (!target.startsWith(homeR + "/")) return null;
  return target.slice(homeR.length + 1);
}

export function relativePosix(base: string, target: string): string {
  const b = resolve(base);
  const t = resolve(target);
  if (t === b) return "";
  if (!isInside(b, t)) throw new Error("path is outside the repository");
  return t.slice(b.length + 1).split(/[\\/]/).join("/");
}

/** Pathspec exclusions for nested repositories, so they are sent as plain files (not gitlinks). */
async function nestedRepoExclusions(repoRoot: string, signal?: AbortSignal): Promise<string[]> {
  const ignored = await listIgnoredRoots(repoRoot);
  const ignoredRels = ignored.map((i) => i.rel);
  const nested = await findNestedRepoRoots(repoRoot, ignoredRels, signal);
  const submodules = await listHeadSubmodulePaths(repoRoot);
  return [...new Set([...nested, ...submodules])].sort();
}

async function addWorktreeFiles(
  repoRoot: string,
  env: Record<string, string>,
  signal?: AbortSignal,
  onTick?: () => void,
): Promise<void> {
  const excluded = await nestedRepoExclusions(repoRoot, signal);
  const args = [
    "add",
    "-A",
    "--",
    ".",
    ...excluded.map((rel) => `:(exclude,literal)${rel}`),
  ];
  await gitRun(args, {
    cwd: repoRoot,
    env,
    timeoutMs: 300_000,
    onTick,
    config: { ...RAW_WORKTREE_CONFIG, "core.looseCompression": "0", "core.compression": "0" },
  });
  // Exclude only exact generated move temp names (never ordinary user files
  // that merely share the prefix) from the snapshot index.
  const staged = await gitRun(["ls-files", "-z"], { cwd: repoRoot, env, timeoutMs: 60_000 });
  for (const rel of text(staged).split("\0")) {
    if (!rel || !rel.split("/").some(isMoveTempName)) continue;
    await gitRun(["update-index", "--force-remove", "--", rel], {
      cwd: repoRoot,
      env,
      allowFail: true,
    });
  }
}

export interface GitSnapshot {
  sourceHead: string;
  sourceBranch: string | null;
  rootCommit: string | null;
  remote: string | null;
  hasSubmodules: boolean;
  hasLfs: boolean;
  workTree: string;
  workCommit: string;
  stagedTree: string;
  stagedCommit: string;
  workModes: Record<string, number>;
  workDirModes: Record<string, number>;
  bundlePath: string;
  bundleBytes: number;
  /** Untracked .env* paths left out when the link is unencrypted. */
  excludedEnvPaths?: string[];
  /** Working-tree paths left out by optional move limits (with reasons). */
  excludedLimitPaths?: SkippedItem[];
  /** Exact prerequisites passed to bundle --not (shared with the history check). */
  prerequisites: string[];
}

function moveEnv(tempObjects: string, sourceObjects: string): Record<string, string> {
  return {
    GIT_OBJECT_DIRECTORY: tempObjects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: sourceObjects,
  };
}

async function createBundleRepoEnv(
  tempDir: string,
  sourceObjects: string,
): Promise<{ tempObjects: string; baseEnv: Record<string, string>; bundleRepo: string; bundleEnv: Record<string, string> }> {
  const tempObjects = join(tempDir, "objects");
  mkdirSync(tempObjects, { recursive: true, mode: 0o700 });
  const baseEnv = moveEnv(tempObjects, sourceObjects);
  const bundleRepo = join(tempDir, "bundle-repo");
  await gitRun(["init", "--bare", "-q", bundleRepo], { cwd: tempDir });
  // One shared full environment object for both git bundle create and the
  // history check run in this same temporary bundle repository.
  const bundleEnv = buildGitEnv({ ...baseEnv, GIT_DIR: bundleRepo });
  return { tempObjects, baseEnv, bundleRepo, bundleEnv };
}

/** Bundle creation may run long on a big history; fail only when progress stops. */
const BUNDLE_NO_PROGRESS_TIMEOUT_MS = 180_000;

async function gitBundleCreateWithProgress(
  bundlePath: string,
  revs: string[],
  opts: { cwd: string; env: Record<string, string>; signal?: AbortSignal; onFraction?: (fraction: number) => void },
): Promise<void> {
  const args = [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "log.showSignature=false",
    // Random already-packed data does not compress: no zlib and no delta
    // window keeps the snapshot scan fast (pack size is the same).
    "-c",
    "pack.compression=0",
    "-c",
    "pack.window=0",
    "-c",
    "core.compression=0",
    "bundle",
    "create",
    "--progress",
    bundlePath,
    ...revs,
  ];
  if (opts.signal?.aborted) throw new Error("aborted");
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(["git", ...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (err) {
    throw new Error(`git bundle create could not start: ${err instanceof Error ? err.message : String(err)}`);
  }
  let lastProgress = Date.now();
  let stopReason: "timeout" | "abort" | null = null;
  let resolveStop!: (reason: "timeout" | "abort") => void;
  const stopped = new Promise<"timeout" | "abort">((resolve) => {
    resolveStop = resolve;
  });
  let normalSettled = false;
  const triggerStop = (reason: "timeout" | "abort"): void => {
    if (normalSettled || stopReason) return;
    stopReason = reason;
    resolveStop(reason);
    killProcessGroup(proc);
  };
  const onAbort = (): void => triggerStop("abort");
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.signal?.aborted) triggerStop("abort");
  const timer = setInterval(() => {
    if (normalSettled || stopReason) return;
    if (Date.now() - lastProgress >= BUNDLE_NO_PROGRESS_TIMEOUT_MS) triggerStop("timeout");
  }, 1000);
  timer.unref?.();
  const errReader = proc.stderr.getReader();
  const outReader = proc.stdout.getReader();
  const readStream = async (reader: ReadableStreamDefaultReader<Uint8Array>, progress: boolean): Promise<string> => {
    const decoder = new TextDecoder();
    let out = "";
    let lastPct = -1;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          const chunk = decoder.decode(value, { stream: true });
          if (progress) {
            lastProgress = Date.now();
            for (const m of chunk.matchAll(/(\d{1,3})%/g)) {
              const pct = Math.min(100, Number(m[1]));
              if (pct > lastPct) {
                lastPct = pct;
                try { opts.onFraction?.(pct / 100); } catch { /* progress only */ }
              }
            }
          }
          if (out.length < 65_536) out += chunk.slice(0, 65_536 - out.length);
        }
      }
      if (out.length < 65_536) out += decoder.decode();
    } catch {
      /* stream cancelled during stop */
    }
    return out;
  };
  const errPromise = readStream(errReader, true);
  const outPromise = readStream(outReader, false);
  const normalPromise = Promise.all([errPromise, outPromise, proc.exited]).then(([err, _out, code]) => {
    normalSettled = true;
    return { kind: "normal" as const, err, code };
  });
  void normalPromise.catch(() => undefined);
  const outcome = await Promise.race([
    normalPromise,
    stopped.then((reason) => ({ kind: "stopped" as const, reason })),
  ]);
  clearInterval(timer);
  opts.signal?.removeEventListener("abort", onAbort);
  if (outcome.kind === "stopped") {
    normalSettled = true;
    killProcessGroup(proc);
    // Early stop/timeout: close readers without waiting for pipe EOF.
    void errReader.cancel().catch(() => undefined);
    void outReader.cancel().catch(() => undefined);
    await Promise.race([proc.exited.catch(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, 100))]);
    await waitProcessGroupGone(proc);
    if (outcome.reason === "abort") throw new Error("aborted");
    throw new Error(`git bundle create timed out: no progress for ${Math.round(BUNDLE_NO_PROGRESS_TIMEOUT_MS / 1000)}s`);
  }
  if (opts.signal?.aborted) throw new Error("aborted");
  if (outcome.code !== 0) {
    throw new Error(`git bundle create failed (${outcome.code}): ${outcome.err.trim().slice(0, 300)}`);
  }
}

export async function isShallowRepository(repoRoot: string): Promise<boolean> {
  const r = await gitRun(["rev-parse", "--is-shallow-repository"], { cwd: repoRoot, allowFail: true });
  return r.code === 0 && trimText(r) === "true";
}

/**
 * Simple upper estimate of the committed versions that can travel in the
 * bundle: the uncompressed sizes of the blobs in HEAD's tree. Reads only tree
 * metadata (no working-tree content scan).
 */
export async function estimateCommittedHeadBytes(repoRoot: string): Promise<number> {
  const res = await gitRun(["ls-tree", "-r", "-l", "-z", "HEAD"], { cwd: repoRoot, allowFail: true });
  if (res.code !== 0) return 0;
  let total = 0;
  for (const rec of text(res).split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).trim().split(/\s+/);
    if (meta[1] !== "blob") continue;
    const size = Number(meta[3]);
    if (Number.isFinite(size) && size > 0) total += size;
  }
  return total;
}

/**
 * The one place that decides bundle prerequisites. Both `git bundle create
 * --not ...` and the unencrypted history check use exactly this result.
 * sourceHead is a prerequisite like any other when the destination claims it;
 * a false claim is caught by bundle verify/fetch at the destination and the
 * bundle then carries only the synthetic commits on top of it.
 */
export async function computeBundlePrerequisites(
  repoRoot: string,
  destinationKnownShas: string[],
): Promise<string[]> {
  const candidates = new Set<string>();
  for (const raw of destinationKnownShas) {
    if (typeof raw !== "string" || !/^[0-9a-f]{40,64}$/i.test(raw)) continue;
    candidates.add(raw.toLowerCase());
  }
  const out: string[] = [];
  for (const sha of candidates) {
    if (await gitHeadExists(repoRoot, sha)) out.push(sha);
  }
  out.sort();
  return out;
}

/**
 * Snapshot working tree and index into synthetic commits inside a temp object
 * store, then create a bundle with everything the destination needs. The
 * source repo's index, HEAD, refs, stash, and object store stay untouched.
 */
export interface BuildGitSnapshotOptions {
  /** When false, untracked/modified .env* content is never committed to the snapshot. */
  encrypted?: boolean;
  signal?: AbortSignal;
  /** Rough total size used to scale scan progress (0..1). */
  scanTotalBytes?: number;
  /** Scan progress 0..1 (worktree object ingest + bundle creation). */
  onProgress?: (ratio: number) => void;
  /** Optional limits on working files copied outside committed history. */
  limits?: MoveFileLimits;
  /** Shared byte budget with the ignored-file walker of the same move. */
  budget?: MoveLimitBudget;
}

async function looseObjectsBytes(dir: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const ent of entries) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) total += await looseObjectsBytes(p);
    else if (ent.isFile()) {
      try {
        total += (await lstat(p)).size;
      } catch {
        /* vanished */
      }
    }
  }
  return total;
}

export async function buildGitSnapshot(
  repoRoot: string,
  tempDir: string,
  destinationKnownShas: string[],
  opts: BuildGitSnapshotOptions = {},
): Promise<GitSnapshot> {
  const sourceHead = await gitHead(repoRoot);
  if (!sourceHead) throw new Error("repository has no commits to move");
  if (await isShallowRepository(repoRoot)) {
    throw new Error(
      "cannot move a shallow repository: unshallow or deepen the clone before moving (for example git fetch --unshallow)",
    );
  }
  const sourceBranch = await gitBranch(repoRoot);
  const rootCommit = await gitRootCommit(repoRoot);
  const remote = (await gitRemoteIdentity(repoRoot)).configured;
  const hasSubmodules = await gitHasSubmodules(repoRoot);
  const hasLfs = await gitHasLfs(repoRoot);

  const sourceObjects = await gitObjectsPath(repoRoot);
  const { baseEnv, bundleEnv } = await createBundleRepoEnv(tempDir, sourceObjects);

  // Staged tree from a copy of the source's real index.
  const stagedIndex = join(tempDir, "staged.index");
  const srcIndex = await gitIndexPath(repoRoot);
  if (existsSync(srcIndex)) copyFileSync(srcIndex, stagedIndex);
  else await gitRun(["read-tree", "HEAD"], { cwd: repoRoot, env: { ...baseEnv, GIT_INDEX_FILE: stagedIndex } });

  // Working-tree tree from a fresh temp index initialized from HEAD.
  const workIndex = join(tempDir, "work.index");
  const gitBaseEnv = { ...baseEnv, GIT_INDEX_FILE: workIndex };
  await gitRun(["read-tree", "HEAD"], { cwd: repoRoot, env: gitBaseEnv });
  const objectsDir = (gitBaseEnv as Record<string, string>).GIT_OBJECT_DIRECTORY ?? "";
  const totalScan = typeof opts.scanTotalBytes === "number" && opts.scanTotalBytes > 0 ? opts.scanTotalBytes : 0;
  let progressBusy = false;
  const reportScan = (): void => {
    if (!opts.onProgress || !objectsDir || progressBusy) return;
    progressBusy = true;
    void looseObjectsBytes(objectsDir)
      .then((bytes) => {
        if (!opts.onProgress) return;
        const ratio = totalScan > 0 ? Math.min(1, bytes / totalScan) : 0;
        try { opts.onProgress(Math.min(0.45, ratio * 0.45)); } catch { /* progress only */ }
      })
      .finally(() => {
        progressBusy = false;
      });
  };
  await addWorktreeFiles(repoRoot, gitBaseEnv, opts.signal, reportScan);
  try { opts.onProgress?.(0.45); } catch { /* progress only */ }
  // An unencrypted link must never carry untracked sensitive working-tree
  // content (or untracked key-like files); tracked key-like files are kept.
  const excludedEnvPaths: string[] = [];
  if (opts.encrypted === false) {
    const untrackedKeyLike = new Set<string>();
    const othersRes = await gitRun(["ls-files", "--others", "--exclude-standard", "-z"], {
      cwd: repoRoot,
      allowFail: true,
    });
    if (othersRes.code === 0) {
      for (const p of text(othersRes).split("\0")) {
        if (p && isKeyLikePath(p)) untrackedKeyLike.add(p);
      }
    }
    const excludedSet = new Set<string>();
    for (const idxPath of [stagedIndex, workIndex]) {
      const envCfg = { ...baseEnv, GIT_INDEX_FILE: idxPath };
      const listed = await gitRun(["ls-files", "-z"], { cwd: repoRoot, env: envCfg, allowFail: true });
      const isWorkIndex = idxPath === workIndex;
      for (const rel of text(listed).split("\0")) {
        if (!rel) continue;
        const sensitive = isSensitivePath(rel);
        const excludedKey = isWorkIndex && untrackedKeyLike.has(rel) && !sensitive;
        if (!sensitive && !excludedKey) continue;
        // Never put this content in the synthetic snapshot, and list the path
        // as not sent so the destination never resets it.
        await gitRun(["update-index", "--force-remove", "--", rel], { cwd: repoRoot, env: envCfg, allowFail: true });
        excludedSet.add(rel);
      }
    }
    excludedEnvPaths.push(...[...excludedSet].sort());
  }

  let excludedLimitPaths: SkippedItem[] = [];
  if (opts.limits) {
    const limits = opts.limits;
    const budget = opts.budget ?? createLimitBudget(limits);
    const headTreeRes = await gitRun(["ls-tree", "-r", "-z", "HEAD"], { cwd: repoRoot, env: baseEnv });
    const headBlobs = new Map<string, { mode: string; sha: string }>();
    for (const rec of text(headTreeRes).split("\0")) {
      if (!rec) continue;
      const tab = rec.indexOf("\t");
      if (tab < 0) continue;
      const meta = rec.slice(0, tab).split(" ");
      if (meta.length < 3 || meta[1] !== "blob") continue;
      headBlobs.set(rec.slice(tab + 1), { mode: meta[0]!, sha: meta[2]! });
    }
    const workEntries = new Map<string, { mode: string; sha: string }>();
    const listedWork = await gitRun(["ls-files", "-s", "-z"], { cwd: repoRoot, env: gitBaseEnv, allowFail: true });
    if (listedWork.code === 0) {
      for (const rec of text(listedWork).split("\0")) {
        if (!rec) continue;
        const tab = rec.indexOf("\t");
        if (tab < 0) continue;
        const parts = rec.slice(0, tab).split(" ");
        if (parts.length < 3 || parts[2] !== "0") continue;
        workEntries.set(rec.slice(tab + 1), { mode: parts[0]!, sha: parts[1]! });
      }
    }
    // Only working blobs beyond what HEAD already carries can be left out:
    // committed history still travels with the repository.
    const candidates = [...workEntries.entries()]
      .filter(([rel, w]) => {
        if (!rel || rel === ".git" || rel.startsWith(".git/")) return false;
        const h = headBlobs.get(rel);
        return !h || h.mode !== w.mode || h.sha !== w.sha;
      })
      .map(([rel]) => rel)
      .sort((a, b) => a.localeCompare(b));
    const toRestore: Array<{ path: string; mode: string; sha: string }> = [];
    const toRemove: string[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const rel = candidates[i]!;
      const abs = resolve(repoRoot, rel);
      if (!isInside(repoRoot, abs)) continue;
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      let reason: string | null = null;
      if (st.isSymbolicLink()) {
        if (limits.excludeImages && isImageFilePath(rel)) reason = "image files left out";
      } else if (st.isFile()) {
        reason = limitSkipReason(rel, st.size, limits, budget);
      }
      if (!reason) continue;
      excludedLimitPaths.push({ path: rel, reason });
      const h = headBlobs.get(rel);
      if (h) toRestore.push({ path: rel, mode: h.mode, sha: h.sha });
      else toRemove.push(rel);
      if (i % 128 === 0) await yieldEventLoop();
    }
    const applyExclusions = async (idxPath: string): Promise<void> => {
      const env = { ...baseEnv, GIT_INDEX_FILE: idxPath };
      for (let i = 0; i < toRemove.length; i += 200) {
        await gitRun(["update-index", "--force-remove", "--", ...toRemove.slice(i, i + 200)], {
          cwd: repoRoot,
          env,
          allowFail: true,
        });
      }
      if (toRestore.length > 0) {
        const input = toRestore.map((e) => `${e.mode} ${e.sha}\t${e.path}\0`).join("");
        await gitRun(["update-index", "-z", "--index-info"], { cwd: repoRoot, env, input });
      }
    };
    if (toRemove.length > 0 || toRestore.length > 0) {
      await applyExclusions(workIndex);
      await applyExclusions(stagedIndex);
    }
  }

  // Submodules are reported as not moved: pin their gitlinks back to HEAD in
  // both snapshots so missing submodule contents are never referenced.
  const headTree = await gitRun(["ls-tree", "-r", "-z", "HEAD"], { cwd: repoRoot });
  const submodulePaths: Array<{ path: string; sha: string }> = [];
  for (const rec of text(headTree).split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).split(" ");
    if (meta[0] === "160000" && meta[2]) submodulePaths.push({ path: rec.slice(tab + 1), sha: meta[2] });
  }
  if (submodulePaths.length > 0) {
    for (const sm of submodulePaths) {
      for (const idxPath of [stagedIndex, workIndex]) {
        await gitRun(
          ["update-index", "--add", "--cacheinfo", `160000,${sm.sha},${sm.path}`],
          { cwd: repoRoot, env: { ...baseEnv, GIT_INDEX_FILE: idxPath } },
        );
      }
    }
  }

  const workTree = trimText(await gitRun(["write-tree"], { cwd: repoRoot, env: gitBaseEnv }));
  // Computed after .env exclusions/submodule pinning so excluded blobs are not
  // referenced by the staged snapshot (and never enter the bundle).
  const stagedTree = trimText(await gitRun(["write-tree"], { cwd: repoRoot, env: { ...baseEnv, GIT_INDEX_FILE: stagedIndex } }));

  const identityEnv = {
    ...baseEnv,
    GIT_AUTHOR_NAME: "opencode-webui move",
    GIT_AUTHOR_EMAIL: "move@localhost",
    GIT_COMMITTER_NAME: "opencode-webui move",
    GIT_COMMITTER_EMAIL: "move@localhost",
    GIT_AUTHOR_DATE: new Date().toISOString(),
    GIT_COMMITTER_DATE: new Date().toISOString(),
  };
  const workCommit = trimText(
    await gitRun(["commit-tree", workTree, "-p", sourceHead, "-m", "webui move working snapshot"], {
      cwd: repoRoot,
      env: identityEnv,
    }),
  );
  const stagedCommit = trimText(
    await gitRun(["commit-tree", stagedTree, "-p", workCommit, "-m", "webui move staged snapshot"], {
      cwd: repoRoot,
      env: identityEnv,
    }),
  );

  const prereqs = await computeBundlePrerequisites(repoRoot, destinationKnownShas);
  const modesResult = await gitRun(
    ["diff-tree", "-r", "--no-renames", "--name-only", "-z", "--no-ext-diff", "--no-textconv", sourceHead, workCommit],
    { cwd: repoRoot, env: baseEnv },
  );
  const workModes: Record<string, number> = {};
  for (const clean of text(modesResult).split("\0")) {
    if (!clean) continue;
    const abs = resolve(repoRoot, clean);
    if (!isInside(repoRoot, abs)) continue;
    try {
      const st = lstatSync(abs);
      if (st.isFile()) workModes[clean] = st.mode & 0o777;
    } catch {
      /* deleted */
    }
  }
  // Directory modes are not part of a git tree; capture the real mode of
  // every working-tree directory (tracked and untracked) so they travel too.
  const workDirModes: Record<string, number> = {};
  const workPathsRes = await gitRun(["ls-tree", "-r", "--name-only", "-z", workCommit], {
    cwd: repoRoot,
    env: baseEnv,
    allowFail: true,
  });
  if (workPathsRes.code === 0) {
    const dirs = new Set<string>();
    for (const rel of text(workPathsRes).split("\0")) {
      if (!rel) continue;
      const parts = rel.split("/");
      for (let i = 1; i < parts.length; i++) {
        const prefix = parts.slice(0, i).join("/");
        if (prefix === ".git" || prefix.startsWith(".git/") || prefix.endsWith("/.git") || prefix.includes("/.git/")) continue;
        dirs.add(prefix);
      }
    }
    for (const rel of [...dirs].sort()) {
      const abs = resolve(repoRoot, rel);
      if (!isInside(repoRoot, abs) || abs === repoRoot) continue;
      try {
        const st = lstatSync(abs);
        if (st.isDirectory() && !st.isSymbolicLink()) workDirModes[rel] = st.mode & 0o777;
      } catch {
        /* directory disappeared */
      }
      await yieldEventLoop();
    }
  }
  // Advertise the snapshot chain from the same throwaway bare repo the
  // history check will inspect; both use the same bundleEnv object.
  const tipRef = "refs/heads/opencode-webui-move-bundle";
  await gitRun(["update-ref", tipRef, stagedCommit], { cwd: tempDir, env: bundleEnv });
  await gitRun(["symbolic-ref", "HEAD", tipRef], { cwd: tempDir, env: bundleEnv });
  if (opts.encrypted === false) {
    // Scan every commit tip that will be in the bundle (synthetic commits
    // included) in the bundle repository with the same env/pre-reqs as create.
    const sensitive = await findSensitivePathsInCommits(repoRoot, [stagedCommit], prereqs, {
      signal: opts.signal,
      env: bundleEnv,
      cwd: tempDir,
    });
    if (sensitive.length > 0) {
      throw new Error(
        `unencrypted link cannot carry repository history containing sensitive paths: ${sensitive.join(", ")}. ` +
          `Pair over https or Tailscale to move them encrypted, or remove the committed secrets from the repository history before moving.`,
      );
    }
  }
  const revs: string[] = ["HEAD"];
  if (prereqs.length > 0) revs.push("--not", ...prereqs);
  const bundlePath = join(tempDir, "repo.bundle");
  await gitBundleCreateWithProgress(bundlePath, revs, {
    cwd: tempDir,
    env: bundleEnv,
    signal: opts.signal,
    onFraction: (fraction) => {
      try { opts.onProgress?.(0.45 + 0.55 * Math.max(0, Math.min(1, fraction))); } catch { /* progress only */ }
    },
  });
  try { opts.onProgress?.(1); } catch { /* progress only */ }
  const bundleBytes = statSync(bundlePath).size;
  return {
    sourceHead,
    sourceBranch,
    rootCommit,
    remote,
    hasSubmodules,
    hasLfs,
    workTree,
    workCommit,
    stagedTree,
    stagedCommit,
    workModes,
    workDirModes,
    bundlePath,
    bundleBytes,
    prerequisites: prereqs,
    ...(excludedEnvPaths.length > 0 ? { excludedEnvPaths } : {}),
    ...(excludedLimitPaths.length > 0 ? { excludedLimitPaths } : {}),
  };
}

async function findSensitivePathsInCommits(
  repoRoot: string,
  tips: string[],
  prerequisites: string[],
  opts: { signal?: AbortSignal; env?: Record<string, string>; cwd?: string } = {},
): Promise<string[]> {
  const env = opts.env ?? buildGitEnv();
  const cwd = opts.cwd ?? repoRoot;
  const common = ["-c", "core.hooksPath=/dev/null", "-c", "log.showSignature=false"];
  const revArgs = [...common, "rev-list", ...tips];
  if (prerequisites.length > 0) revArgs.push("--not", ...prerequisites);
  const diffArgs = [
    ...common,
    "diff-tree",
    "--stdin",
    "-r",
    "-m",
    "--root",
    "--no-renames",
    "--diff-filter=d",
    "--no-commit-id",
    "--name-only",
    "-z",
    "--no-ext-diff",
    "--no-textconv",
  ];
  let revProc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    revProc = Bun.spawn(["git", ...revArgs], {
      cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (err) {
    throw new Error(
      `could not inspect repository history for the unencrypted move: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const spawnDiffTree = () =>
    Bun.spawn(["git", ...diffArgs], {
      cwd,
      env,
      stdin: revProc.stdout,
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  let diffProc: ReturnType<typeof spawnDiffTree>;
  try {
    diffProc = spawnDiffTree();
  } catch (err) {
    killProcessGroup(revProc);
    void revProc.stderr.cancel().catch(() => undefined);
    throw new Error(
      `could not inspect repository history for the unencrypted move: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const revErrReader = revProc.stderr.getReader();
  const diffErrReader = diffProc.stderr.getReader();
  const outReader = diffProc.stdout.getReader();
  const readErr = async (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> => {
    const decoder = new TextDecoder();
    let out = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0 && out.length < 65_536) {
          out += decoder.decode(value, { stream: true }).slice(0, 65_536 - out.length);
        }
      }
      if (out.length < 65_536) out += decoder.decode();
    } catch {
      /* stream cancelled */
    }
    return out;
  };
  const revErrPromise = readErr(revErrReader);
  const diffErrPromise = readErr(diffErrReader);
  void revErrPromise.catch(() => undefined);
  void diffErrPromise.catch(() => undefined);
  const killBoth = (): void => {
    killProcessGroup(revProc);
    killProcessGroup(diffProc);
  };
  const cancelPipes = (): void => {
    void outReader.cancel().catch(() => undefined);
    void revErrReader.cancel().catch(() => undefined);
    void diffErrReader.cancel().catch(() => undefined);
  };
  const waitParentsGone = async (): Promise<void> => {
    await Promise.race([
      Promise.allSettled([revProc.exited, diffProc.exited]),
      new Promise<void>((resolve) => setTimeout(resolve, 100)),
    ]);
  };
  let abortTriggered = false;
  const onAbort = (): void => {
    abortTriggered = true;
    killBoth();
    cancelPipes();
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.signal?.aborted) onAbort();
  const found: string[] = [];
  const seen = new Set<string>();
  let buffer = "";
  let pathCount = 0;
  let stopped = false;
  const decoder = new TextDecoder();
  const checkPath = (path: string): boolean => {
    if (!path || !isSensitivePath(path) || seen.has(path)) return false;
    seen.add(path);
    found.push(path);
    return found.length >= 5;
  };
  try {
    for (;;) {
      if (opts.signal?.aborted || abortTriggered) {
        killBoth();
        cancelPipes();
        await waitParentsGone();
        throw new Error("aborted");
      }
      const { done, value } = await outReader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        buffer += decoder.decode(value, { stream: true });
        let cut: number;
        while ((cut = buffer.indexOf("\0")) >= 0) {
          const path = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 1);
          if (++pathCount % 512 === 0) await yieldEventLoop();
          if (checkPath(path)) {
            stopped = true;
            killBoth();
            cancelPipes();
            break;
          }
        }
        if (stopped) break;
      }
      await yieldEventLoop();
    }
    if (!stopped) {
      buffer += decoder.decode();
      if (buffer && checkPath(buffer)) {
        stopped = true;
        killBoth();
        cancelPipes();
      }
    }
  } catch (err) {
    killBoth();
    cancelPipes();
    await waitParentsGone();
    throw err;
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }
  if (opts.signal?.aborted || abortTriggered) {
    killBoth();
    cancelPipes();
    await waitParentsGone();
    throw new Error("aborted");
  }
  if (stopped) {
    // Early stop: group killed, pipes closed/cancelled; do not wait for pipes.
    await waitParentsGone();
    return found;
  }
  const [revCode, diffCode, revErr, diffErr] = await Promise.all([
    revProc.exited,
    diffProc.exited,
    revErrPromise,
    diffErrPromise,
  ]);
  if (revCode !== 0 || diffCode !== 0) {
    const details: string[] = [];
    if (revCode !== 0) details.push(`rev-list exit ${revCode}: ${revErr.trim().slice(0, 200)}`);
    if (diffCode !== 0) details.push(`diff-tree exit ${diffCode}: ${diffErr.trim().slice(0, 200)}`);
    throw new Error(
      `could not inspect repository history for the unencrypted move: ${details.join("; ") || "git failed"}`,
    );
  }
  return found;
}

/**
 * Return up to five sensitive paths that would travel in an unencrypted
 * bundle. Runs the same history check in the same kind of temporary bundle
 * repository/environment that buildGitSnapshot uses for bundle creation.
 */
export async function findSensitiveBundlePaths(
  repoRoot: string,
  sourceHead: string,
  destinationKnownShas: string[],
  opts: { signal?: AbortSignal } = {},
): Promise<string[]> {
  if (!/^[0-9a-f]{40,64}$/i.test(sourceHead)) return [];
  const prereqs = await computeBundlePrerequisites(repoRoot, destinationKnownShas);
  const tempDir = mkdtempSync(join(tmpdir(), "webui-move-history-"));
  try {
    const sourceObjects = await gitObjectsPath(repoRoot);
    const { bundleEnv } = await createBundleRepoEnv(tempDir, sourceObjects);
    const tipRef = "refs/heads/opencode-webui-move-history";
    await gitRun(["update-ref", tipRef, sourceHead], { cwd: tempDir, env: bundleEnv });
    await gitRun(["symbolic-ref", "HEAD", tipRef], { cwd: tempDir, env: bundleEnv });
    return await findSensitivePathsInCommits(repoRoot, [sourceHead], prereqs, {
      signal: opts.signal,
      env: bundleEnv,
      cwd: tempDir,
    });
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

export interface IgnoredCollection {
  entries: ArchiveEntry[];
  sentPaths: string[];
  skipped: SkippedItem[];
  totalBytes: number;
}

export interface ExtraWalkOptions {
  signal?: AbortSignal;
  onSkipped?: (item: SkippedItem) => void | Promise<void>;
  onBytes?: (bytes: number) => void | Promise<void>;
  /** Optional limits on ignored/nested working files. */
  limits?: MoveFileLimits;
  /** Shared byte budget with the working-tree snapshot of the same move. */
  budget?: MoveLimitBudget;
  /** Called for each present ignored/nested/submodule root (used for reuse safety). */
  onRoot?: (rel: string, kind: "ignored" | "nested" | "submodule") => void | Promise<void>;
}

async function listIgnoredRoots(repoRoot: string): Promise<Array<{ rel: string; dir: boolean }>> {
  const r = await gitRun(
    ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
    { cwd: repoRoot },
  );
  const out: Array<{ rel: string; dir: boolean }> = [];
  const seen = new Set<string>();
  for (const raw of text(r).split("\0")) {
    if (!raw) continue;
    const norm = raw.replace(/\\/g, "/");
    const dir = norm.endsWith("/");
    const rel = safeRelativePath(dir ? norm.slice(0, -1) : norm);
    if (!rel || seen.has(rel) || rel.split("/").some(isMoveTempName)) continue;
    seen.add(rel);
    out.push({ rel, dir });
  }
  return out;
}

async function reportSkippedTree(
  repoRoot: string,
  rel: string,
  opts: ExtraWalkOptions,
  reason = "needs an encrypted link",
): Promise<void> {
  const rootAbs = resolve(repoRoot, rel);
  if (!isInside(repoRoot, rootAbs) || rootAbs === repoRoot) {
    await opts.onSkipped?.({ path: rel, reason: "path escapes repository" });
    return;
  }
  let st;
  try {
    st = await lstat(rootAbs);
  } catch {
    await opts.onSkipped?.({ path: rel, reason: "unreadable entry" });
    return;
  }
  let seen = 0;
  const report = async (p: string): Promise<void> => {
    await opts.onSkipped?.({ path: p, reason });
    seen++;
    if (seen % 128 === 0) await yieldEventLoop();
  };
  const visit = async (abs: string, curRel: string): Promise<void> => {
    if (opts.signal?.aborted) throw new Error("aborted");
    let list;
    try {
      list = await readdir(abs, { withFileTypes: true });
    } catch {
      await report(curRel);
      return;
    }
    if (list.length === 0) {
      await report(curRel);
      return;
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of list) {
      if (opts.signal?.aborted) throw new Error("aborted");
      if (isMoveTempName(ent.name)) continue;
      const childAbs = join(abs, ent.name);
      const childRel = `${curRel}/${ent.name}`;
      let childSt;
      try {
        childSt = await lstat(childAbs);
      } catch {
        await report(childRel);
        continue;
      }
      if (childSt.isDirectory() && !childSt.isSymbolicLink()) await visit(childAbs, childRel);
      else await report(childRel);
    }
  };
  if (st.isDirectory() && !st.isSymbolicLink()) await visit(rootAbs, rel);
  else await report(rel);
}

async function* walkExtraRoot(
  repoRoot: string,
  rel: string,
  encrypted: boolean,
  opts: ExtraWalkOptions,
  skipReason = "needs an encrypted link",
): AsyncGenerator<ArchiveEntry> {
  if (!encrypted) {
    await reportSkippedTree(repoRoot, rel, opts, skipReason);
    return;
  }
  const abs = resolve(repoRoot, rel);
  if (!isInside(repoRoot, abs) || abs === repoRoot) {
    await opts.onSkipped?.({ path: rel, reason: "path escapes repository" });
    return;
  }
  let st;
  try {
    st = await lstat(abs);
  } catch {
    await opts.onSkipped?.({ path: rel, reason: "unreadable entry" });
    return;
  }
  if (st.isSymbolicLink()) {
    let target: string;
    try {
      target = await readlink(abs);
    } catch {
      await opts.onSkipped?.({ path: rel, reason: "unreadable symlink" });
      return;
    }
    if (!isSafeSymlinkTarget(repoRoot, abs, target)) {
      await opts.onSkipped?.({ path: rel, reason: "symlink escapes the repository" });
      return;
    }
    if (opts.limits?.excludeImages && isImageFilePath(rel)) {
      await opts.onSkipped?.({ path: rel, reason: "image files left out" });
      return;
    }
    yield { abs, name: rel };
    return;
  }
  if (!st.isDirectory()) {
    if (!st.isFile()) {
      await opts.onSkipped?.({ path: rel, reason: "not a regular file" });
      return;
    }
    if (!encrypted && isSensitivePath(rel)) {
      await opts.onSkipped?.({ path: rel, reason: "needs an encrypted link" });
      return;
    }
    const limitReason = limitSkipReason(rel, st.size, opts.limits, opts.budget);
    if (limitReason) {
      await opts.onSkipped?.({ path: rel, reason: limitReason });
      return;
    }
    yield { abs, name: rel };
    return;
  }
  // Directory root itself (including empty dirs), then everything inside it.
  yield { abs, name: rel };
  const walked = streamDirectoryForArchive({
    root: abs,
    linkRoot: repoRoot,
    includeEnv: true,
    signal: opts.signal,
    ...(opts.limits ? { limits: opts.limits } : {}),
    ...(opts.budget ? { budget: opts.budget } : {}),
    onSkipped: async (child) => {
      await opts.onSkipped?.({
        path: child.path === "." ? rel : `${rel}/${child.path}`,
        reason: child.reason,
      });
    },
    onBytes: opts.onBytes,
  });
  for await (const child of walked) {
    yield { abs: child.abs, name: child.name === "" ? rel : `${rel}/${child.name}` };
  }
}

/** Find nested git repositories (not ignored roots) under a repository. */
async function findNestedRepoRoots(repoRoot: string, ignoredRoots: string[], signal?: AbortSignal): Promise<string[]> {
  const found: string[] = [];
  const ignored = new Set(ignoredRoots);
  const underIgnored = (rel: string): boolean => {
    for (const ig of ignored) {
      if (rel === ig || rel.startsWith(ig + "/")) return true;
    }
    return false;
  };
  const visit = async (dir: string, rel: string): Promise<void> => {
    if (signal?.aborted) throw new Error("aborted");
    let list;
    try {
      list = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of list) {
      const childRel = rel === "" ? ent.name : `${rel}/${ent.name}`;
      if ((rel === "" && ent.name === ".git") || isMoveTempName(ent.name)) continue;
      if (underIgnored(childRel)) continue;
      const abs = join(dir, ent.name);
      let st;
      try {
        st = await lstat(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (ent.name === ".git" && (st.isDirectory() || st.isFile())) {
        if (rel !== "") found.push(rel);
        continue;
      }
      if (st.isDirectory()) await visit(abs, childRel);
    }
  };
  await visit(repoRoot, "");
  return found;
}

async function listHeadSubmodulePaths(repoRoot: string): Promise<string[]> {
  const r = await gitRun(["ls-tree", "-r", "-z", "HEAD"], { cwd: repoRoot, allowFail: true });
  if (r.code !== 0) return [];
  const paths: string[] = [];
  for (const rec of text(r).split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).split(" ");
    if (meta[0] !== "160000") continue;
    const rel = safeRelativePath(rec.slice(tab + 1));
    if (rel) paths.push(rel);
  }
  return [...new Set(paths)];
}

async function* streamEmptyDirs(
  repoRoot: string,
  skipRoots: string[],
  opts: ExtraWalkOptions,
): AsyncGenerator<ArchiveEntry> {
  const root = resolve(repoRoot);
  const isSkipped = (rel: string): boolean =>
    skipRoots.some((r) => rel === r || rel.startsWith(r + "/"));
  const visit = async function* (dir: string, relDir: string): AsyncGenerator<ArchiveEntry> {
    if (opts.signal?.aborted) throw new Error("aborted");
    let list;
    try {
      list = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    if (list.length === 0 && relDir !== "" && !isSkipped(relDir)) {
      yield { abs: dir, name: relDir };
      return;
    }
    for (const ent of list) {
      if ((relDir === "" && ent.name === ".git") || isMoveTempName(ent.name)) continue;
      const childRel = relDir === "" ? ent.name : `${relDir}/${ent.name}`;
      if (isSkipped(childRel)) continue;
      const abs = join(dir, ent.name);
      let st;
      try {
        st = await lstat(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      yield* visit(abs, childRel);
      await yieldEventLoop();
    }
  };
  yield* visit(root, "");
}

/**
 * Stream extras not represented as regular blobs in the working-tree snapshot:
 * every git-ignored entry (recursively, no size cap or skipped directories),
 * nested git repositories (including .git as plain files), and submodule
 * working-tree contents. All of these require an encrypted link; on an
 * unencrypted link each root is reported as not sent.
 */
export async function* streamGitExtras(
  repoRoot: string,
  encrypted: boolean,
  opts: ExtraWalkOptions = {},
): AsyncGenerator<ArchiveEntry> {
  const root = resolve(repoRoot);
  const effectiveOpts: ExtraWalkOptions = opts.limits
    ? { ...opts, budget: opts.budget ?? createLimitBudget(opts.limits) }
    : opts;
  const ignored = await listIgnoredRoots(root);
  const ignoredRoots = ignored.map((i) => i.rel);
  const yieldedRoots = new Set<string>();
  for (const item of ignored) {
    yieldedRoots.add(item.rel);
    if (!encrypted) await effectiveOpts.onRoot?.(item.rel, "ignored");
    yield* walkExtraRoot(root, item.rel, encrypted, effectiveOpts);
    await yieldEventLoop();
  }
  if (!encrypted) {
    // Nested repos/submodules also need an encrypted link; list their contents.
    const nested = await findNestedRepoRoots(root, ignoredRoots, effectiveOpts.signal);
    const submodules = await listHeadSubmodulePaths(root);
    const roots = [...new Set([...nested, ...submodules])].filter((r) => !yieldedRoots.has(r));
    roots.sort((a, b) => a.localeCompare(b));
    for (const rel of roots) {
      if (underAny(rel, ignoredRoots) || underAny(rel, [...yieldedRoots])) continue;
      yieldedRoots.add(rel);
      await effectiveOpts.onRoot?.(rel, submodules.includes(rel) ? "submodule" : "nested");
      await reportSkippedTree(root, rel, effectiveOpts);
    }
    yield* streamEmptyDirs(root, [...ignoredRoots, ...roots], effectiveOpts);
    return;
  }
  const nested = await findNestedRepoRoots(root, ignoredRoots, effectiveOpts.signal);
  const submodules = await listHeadSubmodulePaths(root);
  const candidates = [...new Set([...nested, ...submodules])]
    .filter((r) => !underAny(r, ignoredRoots))
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  const roots: string[] = [];
  for (const rel of candidates) {
    if (underAny(rel, roots)) continue;
    roots.push(rel);
  }
  for (const rel of roots) {
    const abs = resolve(root, rel);
    if (!pathExists(abs)) {
      await effectiveOpts.onSkipped?.({ path: rel, reason: "submodule has no working-tree contents" });
      continue;
    }
    yieldedRoots.add(rel);
    yield* walkExtraRoot(root, rel, encrypted, effectiveOpts);
    await yieldEventLoop();
  }
  yield* streamEmptyDirs(root, [...ignoredRoots, ...roots], effectiveOpts);
}

function underAny(rel: string, roots: string[]): boolean {
  for (const r of roots) {
    if (rel === r || rel.startsWith(r + "/")) return true;
  }
  return false;
}

export async function collectIgnoredFiles(
  repoRoot: string,
  encrypted: boolean,
): Promise<IgnoredCollection> {
  const entries: ArchiveEntry[] = [];
  const sentPaths: string[] = [];
  const skipped: SkippedItem[] = [];
  let totalBytes = 0;
  for await (const entry of streamGitExtras(repoRoot, encrypted, {
    onSkipped: (s) => {
      skipped.push(s);
    },
  })) {
    entries.push(entry);
    sentPaths.push(entry.name);
    try {
      const st = lstatSync(entry.abs);
      if (st.isFile()) totalBytes += st.size;
    } catch {
      /* report handles unreadable */
    }
  }
  return { entries, sentPaths, skipped, totalBytes };
}

/**
 * Fingerprint the checkout a session leaves behind: HEAD, branch, index tree,
 * working-tree tree and exact filesystem modes for tracked/untracked files.
 * Uses a temporary object store/index so the repository's own index, refs and
 * objects are not touched.
 */
export async function fingerprintCheckout(
  repoRoot: string,
  known?: { head: string; branch: string | null; stagedTree: string; workTree: string },
): Promise<CheckoutFingerprint> {
  const root = resolve(repoRoot);
  const head = known?.head ?? (await gitHead(root));
  if (!head) throw new Error("repository has no HEAD");
  const branch = known ? known.branch : await gitBranch(root);
  let stagedTree = known?.stagedTree;
  let workTree = known?.workTree;
  if (stagedTree === undefined || workTree === undefined) {
    const tempDir = mkdtempSync(join(tmpdir(), "webui-move-fp-"));
    try {
      const tempObjects = join(tempDir, "objects");
      mkdirSync(tempObjects, { recursive: true, mode: 0o700 });
      const sourceObjects = await gitObjectsPath(root);
      const baseEnv = moveEnv(tempObjects, sourceObjects);
      if (stagedTree === undefined) {
        const stagedIndex = join(tempDir, "staged.index");
        const srcIndex = await gitIndexPath(root);
        if (existsSync(srcIndex)) copyFileSync(srcIndex, stagedIndex);
        else await gitRun(["read-tree", "HEAD"], { cwd: root, env: { ...baseEnv, GIT_INDEX_FILE: stagedIndex } });
        stagedTree = trimText(await gitRun(["write-tree"], { cwd: root, env: { ...baseEnv, GIT_INDEX_FILE: stagedIndex } }));
      }
      if (workTree === undefined) {
        const workIndex = join(tempDir, "work.index");
        const workEnv = { ...baseEnv, GIT_INDEX_FILE: workIndex };
        await gitRun(["read-tree", "HEAD"], { cwd: root, env: workEnv });
        await addWorktreeFiles(root, workEnv);
        workTree = trimText(await gitRun(["write-tree"], { cwd: root, env: workEnv }));
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
  const modes: Record<string, number> = {};
  const listed = await gitRun(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root });
  for (const rel of text(listed).split("\0")) {
    if (!rel || isMoveTempName(basename(rel))) continue;
    const abs = resolve(root, rel);
    if (!isInside(root, abs)) continue;
    try {
      const st = lstatSync(abs);
      if (st.isFile() || st.isSymbolicLink()) modes[rel] = st.mode & 0o7777;
    } catch {
      /* deleted or unreadable */
    }
  }
  return { head, branch, stagedTree: stagedTree!, workTree: workTree!, modes };
}

async function sentRecordForPath(abs: string, relPath: string, ignored: boolean, signal?: AbortSignal): Promise<SentFileRecord | null> {
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    return null;
  }
  const mode = st.mode & 0o7777;
  if (st.isFile()) {
    const sha256 = await hashFile(abs, { signal });
    return { path: relPath, kind: "file", mode, size: st.size, sha256, ignored };
  }
  if (st.isSymbolicLink()) {
    return { path: relPath, kind: "symlink", mode, link: readlinkSync(abs), ignored };
  }
  return null;
}

function collectParentDirs(paths: string[]): string[] {
  const dirs = new Set<string>();
  for (const rel of paths) {
    if (!rel) continue;
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      if (prefix === ".git" || prefix.startsWith(".git/") || prefix.includes("/.git/") || prefix.endsWith("/.git")) continue;
      dirs.add(prefix);
    }
  }
  return [...dirs].sort();
}

export async function buildDepartureRecord(
  repoRoot: string,
  sessionID: string,
  sessionRelInRepo: string,
  known: { head: string; branch: string | null; stagedTree: string; workTree: string },
  ignoredSentEntries: Iterable<ArchiveEntry> | AsyncIterable<ArchiveEntry>,
  opts: { signal?: AbortSignal } = {},
): Promise<DepartureRecord> {
  const root = resolve(repoRoot);
  const fp = await fingerprintCheckout(root, known);
  const byPath = new Map<string, SentFileRecord>();
  for (const rel of Object.keys(fp.modes)) {
    const abs = resolve(root, rel);
    if (!isInside(root, abs) || rel === ".git" || rel.startsWith(".git/")) continue;
    const rec = await sentRecordForPath(abs, rel, false, opts.signal);
    if (rec) byPath.set(rec.path, rec);
    await yieldEventLoop();
  }
  for await (const entry of ignoredSentEntries) {
    const rel = entry.name.replace(/\\/g, "/");
    if (!rel || rel === ".git" || rel.startsWith(".git/")) continue;
    const abs = resolve(root, rel);
    if (!isInside(root, abs)) continue;
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      continue;
    }
    if (st.isDirectory()) continue;
    const rec = await sentRecordForPath(abs, rel, true, opts.signal);
    if (rec) byPath.set(rec.path, rec);
    await yieldEventLoop();
  }
  const sentFiles = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  const modes: Record<string, number> = {};
  for (const rec of sentFiles) if (!rec.ignored) modes[rec.path] = rec.mode;
  const dirModes: Record<string, number> = {};
  for (const rel of collectParentDirs(sentFiles.map((r) => r.path))) {
    const abs = resolve(root, rel);
    if (!isInside(root, abs) || abs === root) continue;
    try {
      const st = lstatSync(abs);
      if (st.isDirectory() && !st.isSymbolicLink()) dirModes[rel] = st.mode & 0o777;
    } catch {
      /* absent */
    }
  }
  return {
    version: 1,
    sessionID,
    repoRoot: root,
    sessionRelInRepo,
    createdAt: Date.now(),
    ...fp,
    modes,
    dirModes,
    sentFiles,
  };
}

export interface DepartureFileResult {
  record: DepartureRecord;
  bytes: number;
  fileCount: number;
}

/**
 * Write a departure record to an NDJSON file (bounded memory for huge repos).
 * Each line is one JSON object: meta, mode, or sent (with streamed file hash).
 */
export async function writeDepartureRecordFile(
  repoRoot: string,
  sessionID: string,
  sessionRelInRepo: string,
  known: { head: string; branch: string | null; stagedTree: string; workTree: string },
  ignoredSentPaths: AsyncIterable<string> | Iterable<string>,
  outPath: string,
  opts: { signal?: AbortSignal; onBytes?: (n: number) => void; excludePaths?: Iterable<string> } = {},
): Promise<DepartureFileResult> {
  const root = resolve(repoRoot);
  const excluded = new Set(opts.excludePaths ?? []);
  const fp = await fingerprintCheckout(root, known);
  const fh = await open(outPath, "w", 0o600);
  const writeLine = async (obj: unknown): Promise<void> => {
    const data = new TextEncoder().encode(JSON.stringify(obj) + "\n");
    let off = 0;
    while (off < data.byteLength) {
      const res = await fh.write(data, off, data.byteLength - off);
      if (res.bytesWritten <= 0) throw new Error("could not write departure record");
      off += res.bytesWritten;
    }
  };
  let lineBytes = 0;
  let fileCount = 0;
  let recordLines = 0;
  const sentPaths: string[] = [];
  const writeRecordLine = async (obj: unknown): Promise<void> => {
    await writeLine(obj);
    recordLines++;
  };
  try {
    await writeLine({
      kind: "meta",
      version: 1,
      sessionID,
      repoRoot: root,
      sessionRelInRepo,
      head: fp.head,
      branch: fp.branch,
      stagedTree: fp.stagedTree,
      workTree: fp.workTree,
    });
    const seen = new Set<string>();
    for (const rel of Object.keys(fp.modes).sort()) {
      if (opts.signal?.aborted) throw new Error("aborted");
      if (excluded.has(rel)) continue;
      const abs = resolve(root, rel);
      if (!isInside(root, abs) || rel === ".git" || rel.startsWith(".git/")) continue;
      const rec = await sentRecordForPath(abs, rel, false, opts.signal);
      if (!rec) continue;
      seen.add(rec.path);
      sentPaths.push(rec.path);
      await writeRecordLine({ kind: "mode", path: rec.path, mode: rec.mode });
      await writeRecordLine({ kind: "sent", rec });
      fileCount++;
      lineBytes += rec.size ?? 0;
      opts.onBytes?.(lineBytes);
      if (fileCount % 50 === 0) await yieldEventLoop();
    }
    for await (const rawRel of ignoredSentPaths) {
      if (opts.signal?.aborted) throw new Error("aborted");
      const rel = rawRel.replace(/\\/g, "/");
      if (!rel || rel === ".git" || rel.startsWith(".git/")) continue;
      if (seen.has(rel)) continue;
      const abs = resolve(root, rel);
      if (!isInside(root, abs)) continue;
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) continue;
      const rec = await sentRecordForPath(abs, rel, true, opts.signal);
      if (!rec) continue;
      seen.add(rec.path);
      sentPaths.push(rec.path);
      await writeRecordLine({ kind: "sent", rec });
      fileCount++;
      lineBytes += rec.size ?? 0;
      opts.onBytes?.(lineBytes);
      if (fileCount % 50 === 0) await yieldEventLoop();
    }
    for (const dirRel of collectParentDirs(sentPaths)) {
      if (opts.signal?.aborted) throw new Error("aborted");
      const abs = resolve(root, dirRel);
      if (!isInside(root, abs) || abs === root) continue;
      try {
        const st = lstatSync(abs);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        await writeRecordLine({ kind: "mode", path: dirRel, mode: st.mode & 0o777, dir: true });
      } catch {
        /* directory disappeared */
      }
    }
    await writeLine({ kind: "end", count: recordLines });
  } finally {
    await fh.close().catch(() => undefined);
  }
  const base: DepartureRecord = {
    version: 1,
    sessionID,
    repoRoot: root,
    sessionRelInRepo,
    createdAt: Date.now(),
    head: fp.head,
    branch: fp.branch,
    stagedTree: fp.stagedTree,
    workTree: fp.workTree,
    modes: {},
    sentFiles: [],
    filesPath: outPath,
  };
  return { record: base, bytes: lineBytes, fileCount };
}

export async function loadDepartureRecord(departure: DepartureRecord, opts: { signal?: AbortSignal } = {}): Promise<DepartureRecord> {
  if (!departure.filesPath) return departure;
  const fh = await open(departure.filesPath, "r");
  const modes: Record<string, number> = {};
  const dirModes: Record<string, number> = {};
  const sentFiles: SentFileRecord[] = [];
  let textBuf = "";
  const decoder = new TextDecoder();
  let meta: Partial<DepartureRecord> = {};
  let sawMeta = false;
  let sawEnd = false;
  let endCount = -1;
  let recordLines = 0;
  let bad = false;
  let ended = false;
  try {
    const chunk = new Uint8Array(1024 * 1024);
    for (;;) {
      if (opts.signal?.aborted) throw new Error("aborted");
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, null);
      if (bytesRead > 0) textBuf += decoder.decode(chunk.subarray(0, bytesRead), { stream: true });
      let start = 0;
      let nl: number;
      while ((nl = textBuf.indexOf("\n", start)) >= 0) {
        const line = textBuf.slice(start, nl).trim();
        start = nl + 1;
        if (!line) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          bad = true;
          continue;
        }
        if (ended) {
          bad = true;
          continue;
        }
        if (obj.kind === "meta") {
          if (sawMeta) bad = true;
          sawMeta = true;
          meta = obj as Partial<DepartureRecord>;
        } else if (obj.kind === "end") {
          sawEnd = true;
          ended = true;
          if (typeof obj.count === "number" && Number.isInteger(obj.count) && obj.count >= 0) endCount = obj.count;
          else bad = true;
        } else {
          recordLines++;
          if (obj.kind === "mode" && typeof obj.path === "string" && typeof obj.mode === "number") {
            if (obj.dir === true) dirModes[obj.path] = obj.mode;
            else modes[obj.path] = obj.mode;
          } else if (obj.kind === "sent" && obj.rec && typeof obj.rec === "object") {
            sentFiles.push(obj.rec as SentFileRecord);
          } else {
            bad = true;
          }
        }
      }
      if (start > 0) textBuf = textBuf.slice(start);
      if (bytesRead <= 0) break;
    }
    const tail = textBuf.trim();
    if (tail) {
      try {
        const obj = JSON.parse(tail) as Record<string, unknown>;
        if (ended) bad = true;
        else if (obj.kind === "meta") {
          if (sawMeta) bad = true;
          sawMeta = true;
          meta = obj as Partial<DepartureRecord>;
        } else if (obj.kind === "end") {
          sawEnd = true;
          ended = true;
          if (typeof obj.count === "number" && Number.isInteger(obj.count) && obj.count >= 0) endCount = obj.count;
          else bad = true;
        } else {
          recordLines++;
          if (obj.kind === "mode" && typeof obj.path === "string" && typeof obj.mode === "number") {
            if (obj.dir === true) dirModes[obj.path] = obj.mode;
            else modes[obj.path] = obj.mode;
          } else if (obj.kind === "sent" && obj.rec && typeof obj.rec === "object") {
            sentFiles.push(obj.rec as SentFileRecord);
          } else {
            bad = true;
          }
        }
      } catch {
        bad = true;
      }
    }
  } finally {
    await fh.close().catch(() => undefined);
  }
  const { filesPath: _filesPath, ...rest } = departure;
  const complete = !bad && sawMeta && sawEnd && endCount === recordLines;
  if (!complete) {
    return {
      ...rest,
      head: departure.head,
      branch: departure.branch,
      stagedTree: departure.stagedTree,
      workTree: departure.workTree,
      modes: {},
      dirModes: {},
      sentFiles: [],
      incomplete: true,
    };
  }
  return {
    ...rest,
    head: typeof meta.head === "string" ? meta.head : departure.head,
    branch: meta.branch === null || typeof meta.branch === "string" ? (meta.branch as string | null) : departure.branch,
    stagedTree: typeof meta.stagedTree === "string" ? meta.stagedTree : departure.stagedTree,
    workTree: typeof meta.workTree === "string" ? meta.workTree : departure.workTree,
    modes,
    dirModes,
    sentFiles,
  };
}

export function checkoutFingerprintsEqual(a: CheckoutFingerprint, b: CheckoutFingerprint): boolean {
  if (a.head !== b.head || a.branch !== b.branch || a.stagedTree !== b.stagedTree || a.workTree !== b.workTree) {
    return false;
  }
  const am = Object.keys(a.modes).sort();
  const bm = Object.keys(b.modes).sort();
  if (am.length !== bm.length) return false;
  for (let i = 0; i < am.length; i++) {
    if (am[i] !== bm[i] || a.modes[am[i]!] !== b.modes[bm[i]!]) return false;
  }
  return true;
}

export async function verifySentFileRecord(
  repoRoot: string,
  rec: SentFileRecord,
  opts: { signal?: AbortSignal } = {},
): Promise<boolean> {
  const root = resolve(repoRoot);
  const abs = resolve(root, rec.path);
  if (!isInside(root, abs) || abs === root) return false;
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    return false;
  }
  if ((st.mode & 0o7777) !== rec.mode) return false;
  if (rec.kind === "file") {
    if (!st.isFile()) return false;
    if (typeof rec.size !== "number" || st.size !== rec.size) return false;
    if (typeof rec.sha256 !== "string") return false;
    try {
      return (await hashFile(abs, { signal: opts.signal })) === rec.sha256;
    } catch {
      return false;
    }
  }
  if (!st.isSymbolicLink()) return false;
  try {
    return readlinkSync(abs) === rec.link;
  } catch {
    return false;
  }
}

export async function checkoutMatchesDeparture(
  repoRoot: string,
  departure: DepartureRecord,
  opts: { signal?: AbortSignal } = {},
): Promise<boolean> {
  if (resolve(departure.repoRoot) !== resolve(repoRoot)) return false;
  try {
    const dep = await loadDepartureRecord(departure, opts);
    if (dep.incomplete) return false;
    const fp = await fingerprintCheckout(repoRoot);
    if (!checkoutFingerprintsEqual(fp, dep)) return false;
    for (const rec of dep.sentFiles) {
      if (!(await verifySentFileRecord(repoRoot, rec, opts))) return false;
      await yieldEventLoop();
    }
    return true;
  } catch {
    return false;
  }
}

/** True when the checkout has submodules or any nested git repository. */
export async function hasUnsupportedReuseCheckout(repoRoot: string): Promise<boolean> {
  const root = resolve(repoRoot);
  if (await gitHasSubmodules(root)) return true;
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let list;
    try {
      list = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of list) {
      if (dir === root && ent.name === ".git") continue;
      const abs = join(dir, ent.name);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (ent.name === ".git" && (st.isDirectory() || st.isFile())) return true;
      if (st.isDirectory()) stack.push(abs);
    }
  }
  return false;
}

export interface GitTreeEntry {
  mode: string;
  type: string;
  sha: string;
  path: string;
}

export async function gitListTreeEntries(repoRoot: string, treeish: string): Promise<GitTreeEntry[]> {
  const r = await gitRun(["ls-tree", "-r", "-z", treeish], { cwd: repoRoot });
  const out: GitTreeEntry[] = [];
  for (const rec of text(r).split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).split(" ");
    out.push({
      mode: meta[0] ?? "",
      type: meta[1] ?? "",
      sha: meta[2] ?? "",
      path: rec.slice(tab + 1),
    });
  }
  return out;
}

export async function gitReadBlob(repoRoot: string, sha: string): Promise<Uint8Array> {
  const r = await gitRun(["cat-file", "blob", sha], { cwd: repoRoot });
  return r.stdout;
}

/** Stream a git blob directly to a file (constant memory, for large files). */
/** Streaming SHA-256 of a git blob (constant memory). */
export async function gitBlobSha256(repoRoot: string, sha: string): Promise<string> {
  const proc = Bun.spawn(["git", "-c", "core.hooksPath=/dev/null", "cat-file", "blob", sha], {
    cwd: repoRoot,
    env: buildGitEnv(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const hash = createHash("sha256");
  let stderrText = "";
  try {
    const reader = proc.stdout.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) hash.update(value);
      await yieldEventLoop();
    }
  } finally {
    stderrText = await new Response(proc.stderr).text().catch(() => "");
  }
  const code = await proc.exited;
  if (code !== 0) throw new Error(`git cat-file blob failed (${code}): ${stderrText.trim().slice(0, 200)}`);
  return hash.digest("hex");
}

/** Stream a git blob into an already-open destination handle (no fsync here). */
export async function gitWriteBlobToHandle(
  repoRoot: string,
  sha: string,
  destFh: Awaited<ReturnType<typeof open>>,
  opts: { signal?: AbortSignal } = {},
): Promise<number> {
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe"> | null = null;
  let total = 0;
  try {
    proc = Bun.spawn(["git", "-c", "core.hooksPath=/dev/null", "cat-file", "blob", sha], {
      cwd: repoRoot,
      env: buildGitEnv(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const reader = proc.stdout.getReader();
    for (;;) {
      if (opts.signal?.aborted) {
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
        throw new Error("aborted");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      let off = 0;
      while (off < value.byteLength) {
        const res = await destFh.write(value, off, value.byteLength - off);
        if (res.bytesWritten <= 0) throw new Error("could not write git blob");
        off += res.bytesWritten;
      }
      total += value.byteLength;
      await yieldEventLoop();
    }
    const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (code !== 0) throw new Error(`git cat-file blob failed (${code}): ${err.trim().slice(0, 200)}`);
    return total;
  } catch (err) {
    if (proc) {
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
    }
    throw err;
  }
}

export async function gitStreamBlobToFile(
  repoRoot: string,
  sha: string,
  destAbs: string,
  mode: number,
  opts: { signal?: AbortSignal; onCreated?: (dev: number, ino: number) => void } = {},
): Promise<number> {
  const fh = await open(destAbs, "wx", mode);
  let created = true;
  let dev = 0;
  let ino = 0;
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe"> | null = null;
  let total = 0;
  try {
    const st = await fh.stat();
    dev = st.dev;
    ino = st.ino;
    opts.onCreated?.(dev, ino);
    proc = Bun.spawn(["git", "-c", "core.hooksPath=/dev/null", "cat-file", "blob", sha], {
      cwd: repoRoot,
      env: buildGitEnv(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const reader = proc.stdout.getReader();
    for (;;) {
      if (opts.signal?.aborted) {
        try { proc.kill(); } catch { /* ignore */ }
        throw new Error("aborted");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      let off = 0;
      while (off < value.byteLength) {
        const res = await fh.write(value, off, value.byteLength - off);
        if (res.bytesWritten <= 0) throw new Error("could not write git blob");
        off += res.bytesWritten;
      }
      total += value.byteLength;
      await yieldEventLoop();
    }
    chmodSync(destAbs, mode);
    await fh.sync();
    await fh.close();
    const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (code !== 0) throw new Error(`git cat-file blob failed (${code}): ${err.trim().slice(0, 200)}`);
    created = false;
    return total;
  } catch (err) {
    await fh.close().catch(() => undefined);
    if (proc) {
      try { proc.kill(); } catch { /* ignore */ }
    }
    if (created) removeOwnedTempSync(destAbs, dev, ino);
    throw err;
  }
}

export interface RepoInspection {
  repoRoot: string;
  rootCommit: string | null;
  remote: string | null;
  remoteExpanded?: string | null;
  branch: string | null;
  head: string | null;
  clean: boolean;
}

export async function inspectDestinationRepo(repoRoot: string): Promise<RepoInspection | null> {
  try {
    const realRoot = await gitRepoRoot(repoRoot);
    if (!realRoot) return null;
    const head = await gitHead(realRoot);
    if (!head) return null;
    const status = await gitRun(
      ["status", "--porcelain", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"],
      {
        cwd: realRoot,
        allowFail: true,
        config: {
          "status.renames": "false",
          "diff.renames": "false",
          "core.fsmonitor": "false",
          "status.showUntrackedFiles": "all",
        },
      },
    );
    const clean = status.code === 0 && trimText(status) === "";
    const remoteId = await gitRemoteIdentity(realRoot);
    return {
      repoRoot: realRoot,
      rootCommit: await gitRootCommit(realRoot),
      remote: remoteId.configured,
      remoteExpanded: remoteId.expanded,
      branch: await gitBranch(realRoot),
      head,
      clean,
    };
  } catch {
    return null;
  }
}

export interface BranchRefInfo {
  exists: boolean;
  head: string | null;
  checkedOut: boolean;
}

export async function inspectBranchRef(repo: string, branch: string | null): Promise<BranchRefInfo> {
  if (!branch) return { exists: false, head: null, checkedOut: false };
  const ref = `refs/heads/${branch}`;
  const existsR = await gitRun(["show-ref", "--verify", "--quiet", ref], { cwd: repo, allowFail: true });
  const headR = await gitRun(["rev-parse", "--verify", ref], { cwd: repo, allowFail: true });
  const head = existsR.code === 0 && headR.code === 0 ? trimText(headR) : null;
  let checkedOut = (await gitBranch(repo)) === branch;
  if (!checkedOut) {
    const wl = await gitRun(["worktree", "list", "--porcelain"], {
      cwd: repo,
      allowFail: true,
      config: { "core.quotePath": "false" },
    });
    if (wl.code === 0) {
      checkedOut = text(wl)
        .split("\n")
        .some((line) => line.startsWith("branch ") && line.slice("branch ".length).trim() === ref);
    }
  }
  return { exists: existsR.code === 0, head, checkedOut };
}

export function sanitizePathPart(s: string): string {
  const out = s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return out.length > 0 ? out : "detached";
}

export function shortMoveId(moveID: string): string {
  const clean = moveID.replace(/[^A-Za-z0-9]/g, "");
  return (clean.slice(-8) || "move").toLowerCase();
}

export async function chooseWorktreePath(repoRoot: string, branch: string | null, moveID: string): Promise<string> {
  const parent = dirname(repoRoot);
  const repoName = basename(repoRoot);
  const branchPart = sanitizePathPart(branch ?? "detached");
  const shortId = shortMoveId(moveID);
  let candidate = join(parent, `${repoName}-${branchPart}-${shortId}`);
  for (let i = 2; existsSync(candidate); i++) {
    candidate = join(parent, `${repoName}-${branchPart}-${shortId}-${i}`);
  }
  return candidate;
}

async function isValidBranchName(repoRoot: string, name: string): Promise<boolean> {
  if (!name) return false;
  const r = await gitRun(["check-ref-format", "--branch", name], { cwd: repoRoot, allowFail: true });
  return r.code === 0;
}

export async function chooseNewBranchName(
  repoRoot: string,
  sourceBranch: string,
  fromMachine: string,
  fromMachineId = "",
): Promise<string> {
  const from = sanitizePathPart(fromMachine);
  let base = `${sourceBranch}-from-${from}`;
  if (!(await isValidBranchName(repoRoot, base))) {
    // The name itself is not a valid ref name: fall back to the machine id.
    const idPart = sanitizePathPart(
      fromMachineId || `m${createHash("sha256").update(fromMachine).digest("hex").slice(0, 8)}`,
    );
    base = `${sourceBranch}-from-${idPart}`;
    if (!(await isValidBranchName(repoRoot, base))) {
      base = `move-from-${idPart}`;
      if (!(await isValidBranchName(repoRoot, base))) {
        throw new Error(`cannot form a valid branch name for ${sourceBranch}`);
      }
    }
  }
  let name = base;
  for (let i = 2; ; i++) {
    const r = await gitRun(["show-ref", "--verify", "--quiet", `refs/heads/${name}`], { cwd: repoRoot, allowFail: true });
    if (r.code !== 0) return name;
    name = `${base}-${i}`;
  }
}

/** Fetch a source bundle into a temporary ref in the destination repo. */
export async function fetchBundleToTempRef(
  repoRoot: string,
  bundlePath: string,
  moveID: string,
): Promise<string> {
  const verify = await gitRun(["bundle", "verify", bundlePath], { cwd: repoRoot, allowFail: true });
  if (verify.code !== 0) {
    const detail = verify.stderr.trim();
    const missing = /Repository lacks these prerequisite commits:\s*([^\n]+)/i.exec(detail);
    if (missing) {
      throw new Error(`destination lacks prerequisite commit(s) required by this bundle: ${missing[1]!.trim()}`);
    }
    throw new Error(`bundle verify failed: ${detail.slice(0, 300) || `git exit ${verify.code}`}`);
  }
  const tempRef = `refs/opencode-webui-move/${moveID}`;
  await gitRun(
    ["fetch", "--no-tags", "--no-write-fetch-head", bundlePath, `+HEAD:${tempRef}`],
    { cwd: repoRoot },
  );
  return tempRef;
}

export async function deleteTempRef(repoRoot: string, tempRef: string): Promise<void> {
  await gitRun(["update-ref", "-d", tempRef], { cwd: repoRoot, allowFail: true });
}

export async function gitObjectExists(repo: string, sha: string): Promise<boolean> {
  const r = await gitRun(["cat-file", "-e", sha], { cwd: repo, allowFail: true });
  return r.code === 0;
}

export async function generateUncommittedPatch(
  repoCwd: string,
  baseHead: string,
  workCommit: string,
  outPath: string,
): Promise<number> {
  const proc = Bun.spawn(
    [
      "git",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "log.showSignature=false",
      "diff",
      "--binary",
      "--no-renames",
      "--full-index",
      "--no-ext-diff",
      "--no-textconv",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      baseHead,
      workCommit,
    ],
    {
      cwd: repoCwd,
      env: buildGitEnv(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const out = await open(outPath, "w", 0o600);
  let total = 0;
  try {
    const reader = proc.stdout.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        await out.write(value);
        total += value.byteLength;
      }
    }
  } finally {
    await out.close();
  }
  const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) {
    await rm(outPath, { force: true }).catch(() => undefined);
    throw new Error(`git diff failed (${code}): ${err.trim().slice(0, 300)}`);
  }
  return total;
}

export async function applyPatchToWorktree(worktreeDir: string, patchPath: string): Promise<void> {
  const patchStat = await import("node:fs").then((m) => m.statSync(patchPath));
  if (patchStat.size === 0) return;
  await gitRun(["apply", "--binary", "--whitespace=nowarn", patchPath], { cwd: worktreeDir, timeoutMs: 120_000 });
}

export async function initRepoFromBundle(
  targetRepoRoot: string,
  bundlePath: string,
  sourceHead: string,
  sourceBranch: string | null,
): Promise<{ branch: string; preexistedEmpty: boolean }> {
  let preexistedEmpty = false;
  if (existsSync(targetRepoRoot)) {
    const list = readdirSync(targetRepoRoot);
    if (list.length > 0) throw new Error(`target repository path is not empty: ${targetRepoRoot}`);
    preexistedEmpty = true;
  } else {
    mkdirSync(targetRepoRoot, { recursive: true, mode: 0o755 });
  }
  await gitRun(["init", "-q"], { cwd: targetRepoRoot });
  const branch = sourceBranch || "move";
  await gitRun(["symbolic-ref", "HEAD", `refs/heads/${branch}`], { cwd: targetRepoRoot });
  await gitRun(["fetch", "--no-tags", "--no-write-fetch-head", bundlePath, "HEAD"], { cwd: targetRepoRoot });
  if (!(await gitHeadExists(targetRepoRoot, sourceHead))) {
    throw new Error("bundle did not provide the source HEAD commit");
  }
  // Update the branch ref only; the caller materializes the working tree
  // through atomic temp-file renames.
  await gitRun(["update-ref", `refs/heads/${branch}`, sourceHead], { cwd: targetRepoRoot });
  return { branch, preexistedEmpty };
}

export async function listKnownProjectDirs(engineGet: (path: string) => Promise<unknown>): Promise<string[]> {
  let raw: unknown;
  try {
    raw = await engineGet("/api/project");
  } catch {
    return [];
  }
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { data?: unknown }).data)
      ? ((raw as { data: unknown[] }).data)
      : [];
  const out: string[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.canonical === "string" && rec.canonical.length > 0) out.push(rec.canonical);
    if (typeof rec.directory === "string" && rec.directory.length > 0) out.push(rec.directory);
  }
  return [...new Set(out)];
}
