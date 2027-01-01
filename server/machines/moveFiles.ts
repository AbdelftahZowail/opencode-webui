/**
 * File movement helpers: streaming safe tar read/write, path validation,
 * async directory walks for non-git folders and ignored files, streaming
 * hashing/copying, and exclusive cleanup. No shell, no tar binary — incoming
 * archives are validated entry by entry.
 */

import { createHash } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, chmodSync, symlinkSync } from "node:fs";
import { lstat, mkdir, open, readdir, readlink } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { isMoveTempName, moveTempPathFor, removeOwnedTempSync } from "./moveAtomic";
import { isKeyLikePath, isSensitivePath } from "../sharedSettings/contract";

export { isKeyLikePath, isSensitivePath };


function isExistsError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === "EEXIST";
}

const MAX_TEMP_ATTEMPTS = 32;

function isUnsupportedFsyncError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS";
}

/** Fsync a directory entry table; only "not supported" errors are ignored. */
export function fsyncDirectorySync(path: string): void {
  let fd = -1;
  try {
    fd = openSync(path, "r");
    fsyncSync(fd);
  } catch (err) {
    if (!isUnsupportedFsyncError(err)) throw err;
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** Fsync each touched folder once (caller passes a Set or list). */
export function fsyncDirectoriesSync(dirs: Iterable<string>): void {
  for (const dir of new Set(dirs)) {
    fsyncDirectorySync(dir);
  }
}

export interface SkippedItem {
  path: string;
  reason: string;
}

/** Optional limits on the working files a move sends; all absent = no limit. */
export interface MoveFileLimits {
  /** Largest single file (bytes). */
  maxFileBytes?: number;
  /** Total bytes of working files sent with the move. */
  maxTotalBytes?: number;
  /** Leave image files on the source. */
  excludeImages?: boolean;
}

export interface MoveLimitBudget {
  remainingBytes?: number;
}

const IMAGE_FILE_EXT_RE = /\.(png|jpe?g|gif|webp|avif|bmp|svg|tiff?|ico|heic|heif)$/i;

export function isImageFilePath(path: string): boolean {
  return IMAGE_FILE_EXT_RE.test(path);
}

export function formatLimitBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${Math.round((n / (1024 * 1024)) * 10) / 10} MB`;
  return `${Math.round((n / (1024 * 1024 * 1024)) * 10) / 10} GB`;
}

export function createLimitBudget(limits: MoveFileLimits | undefined): MoveLimitBudget | undefined {
  if (!limits) return undefined;
  return limits.maxTotalBytes !== undefined ? { remainingBytes: limits.maxTotalBytes } : {};
}

/**
 * Decide whether a regular file or symlink is left out by the move limits.
 * Returns the report reason, or null after charging the shared byte budget.
 */
export function limitSkipReason(
  path: string,
  size: number,
  limits: MoveFileLimits | undefined,
  budget: MoveLimitBudget | undefined,
): string | null {
  if (!limits) return null;
  if (limits.excludeImages && isImageFilePath(path)) return "image files left out";
  if (limits.maxFileBytes !== undefined && size > limits.maxFileBytes) {
    return `larger than the ${formatLimitBytes(limits.maxFileBytes)} single-file limit`;
  }
  if (budget?.remainingBytes !== undefined) {
    if (size > budget.remainingBytes) {
      const total = limits.maxTotalBytes !== undefined ? formatLimitBytes(limits.maxTotalBytes) : "configured";
      return `over the ${total} total size limit`;
    }
    budget.remainingBytes -= size;
  }
  return null;
}

export interface ArchiveEntry {
  abs: string;
  /** POSIX path relative to the archive root. */
  name: string;
}


/** Yield to the event loop so large walks/hashes never starve the proxy. */
export async function yieldEventLoop(): Promise<void> {
  await new Promise<void>((res) => setImmediate(res));
}

/** Normalize a home-relative path to forward slashes; reject escapes above home. */
export function homeRelative(absPath: string, home: string): string | null {
  const homeResolved = resolve(home);
  const target = resolve(absPath);
  if (target === homeResolved) return "";
  if (!target.startsWith(homeResolved + sep)) return null;
  return target.slice(homeResolved.length + 1).split(sep).join("/");
}

/**
 * Validate an incoming archive/relative path. Rejects absolute paths, `..`,
 * NULs, backslashes on Windows-like names, and empty paths. Returns the
 * normalized POSIX path or null.
 */
export function safeRelativePath(raw: string, opts: { allowEmpty?: boolean } = {}): string | null {
  if (typeof raw !== "string" || raw.length > 4096) return null;
  if (raw.length === 0) return opts.allowEmpty ? "" : null;
  if (raw.includes("\0")) return null;
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:/.test(raw)) return null;
  let s = raw.replace(/\\/g, "/");
  if (s.endsWith("/")) s = s.slice(0, -1);
  if (s === "" || s === ".") return opts.allowEmpty ? "" : null;
  const parts: string[] = [];
  for (const part of s.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") return null;
    if (Buffer.byteLength(part) > 255) return null;
    parts.push(part);
  }
  if (parts.length === 0) return opts.allowEmpty ? "" : null;
  return parts.join("/");
}

export function isInside(root: string, candidate: string): boolean {
  const r = resolve(root);
  const c = resolve(candidate);
  return c === r || c.startsWith(r + sep);
}

/** A symlink target is safe when it is relative and resolves inside root. */
export function isSafeSymlinkTarget(root: string, linkAbs: string, target: string): boolean {
  if (target === "" || target.includes("\0")) return false;
  if (target.startsWith("/") || target.startsWith("\\") || /^[A-Za-z]:/.test(target)) return false;
  const resolved = resolve(dirname(linkAbs), target.replace(/\\/g, "/"));
  return isInside(root, resolved);
}

/** Resolve a user-supplied relative path inside a base directory without escapes. */
export function resolveInside(base: string, rel: string): string | null {
  const norm = safeRelativePath(rel);
  if (norm === null || norm === "") return null;
  const baseResolved = resolve(base);
  const target = resolve(baseResolved, norm);
  if (!isInside(baseResolved, target) || target === baseResolved) return null;
  return target;
}

/** Resolve the nearest existing ancestor to catch symlink escapes. */
export function realInside(base: string, rel: string): { abs: string; realBase: string } | null {
  const abs = resolveInside(base, rel);
  if (!abs) return null;
  let realBase: string;
  try {
    realBase = realpathSync(base);
  } catch {
    return null;
  }
  let probe = abs;
  while (!pathExists(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    const realProbe = realpathSync(probe);
    if (!isInside(realBase, realProbe)) return null;
    if (realProbe === abs) return { abs, realBase };
    const suffix = abs.slice(probe.length);
    const realAbs = realProbe + suffix;
    if (!isInside(realBase, realAbs) || realAbs === realBase) return null;
    return { abs, realBase };
  } catch {
    return null;
  }
}

export function pathExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

export function expandHomePath(raw: string, home: string): string {
  if (raw === "~") return home;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(home, raw.slice(2));
  if (raw.startsWith("/")) return resolve(raw);
  return resolve(home, raw);
}

export interface WalkResult {
  entries: ArchiveEntry[];
  skipped: SkippedItem[];
  totalBytes: number;
}

export interface WalkOptions {
  root: string;
  /** Optional repository/project root used to validate symlink targets (defaults to root). */
  linkRoot?: string;
  /** Whether `.env*` files may be archived (true only for encrypted links). */
  includeEnv?: boolean;
  signal?: AbortSignal;
  /** Optional limits for working files left on the source. */
  limits?: MoveFileLimits;
  /** Shared byte budget across walkers of one move (created from limits when absent). */
  budget?: MoveLimitBudget;
  /** Called for every entry the walker skips (complete report list). */
  onSkipped?: (item: SkippedItem) => void | Promise<void>;
  /** Optional progress callback with bytes of regular files seen so far. */
  onBytes?: (bytes: number) => void | Promise<void>;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("aborted");
}

/**
 * Streaming directory walk: yields directory (including empty directories),
 * regular file and safe symlink entries, and reports every skipped item to
 * onSkipped. No dependency/cache directory is skipped and no size limit applies.
 */
export async function* streamDirectoryForArchive(opts: WalkOptions): AsyncGenerator<ArchiveEntry> {
  const root = resolve(opts.root);
  const linkRoot = resolve(opts.linkRoot ?? opts.root);
  const includeEnv = opts.includeEnv !== false;
  const signal = opts.signal;
  const limits = opts.limits;
  const budget = opts.budget ?? createLimitBudget(limits);
  let seenEntries = 0;
  let totalBytes = 0;
  const reportSkip = async (path: string, reason: string): Promise<void> => {
    await opts.onSkipped?.({ path, reason });
  };
  const visit = async function* (dir: string, rel: string): AsyncGenerator<ArchiveEntry> {
    throwIfAborted(signal);
    let list;
    try {
      list = await readdir(dir, { withFileTypes: true });
    } catch {
      await reportSkip(rel || ".", "unreadable directory");
      return;
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of list) {
      throwIfAborted(signal);
      if (isMoveTempName(ent.name)) continue;
      const abs = join(dir, ent.name);
      const childRel = rel === "" ? ent.name : `${rel}/${ent.name}`;
      let st;
      try {
        st = await lstat(abs);
      } catch {
        await reportSkip(childRel, "unreadable entry");
        continue;
      }
      if (st.isSymbolicLink()) {
        let target: string;
        try {
          target = await readlink(abs);
        } catch {
          await reportSkip(childRel, "unreadable symlink");
          continue;
        }
        if (!isSafeSymlinkTarget(linkRoot, abs, target)) {
          await reportSkip(childRel, "symlink escapes the moved directory");
          continue;
        }
        if (limits?.excludeImages && isImageFilePath(childRel)) {
          await reportSkip(childRel, "image files left out");
          continue;
        }
        yield { abs, name: childRel };
        seenEntries++;
        if (seenEntries % 128 === 0) await yieldEventLoop();
        continue;
      }
      if (st.isDirectory()) {
        yield { abs, name: childRel };
        seenEntries++;
        if (seenEntries % 128 === 0) await yieldEventLoop();
        yield* visit(abs, childRel);
        continue;
      }
      if (!st.isFile()) {
        await reportSkip(childRel, "not a regular file");
        continue;
      }
      if (!includeEnv && (isSensitivePath(childRel) || isKeyLikePath(childRel))) {
        await reportSkip(childRel, "needs an encrypted link");
        continue;
      }
      const limitReason = limitSkipReason(childRel, st.size, limits, budget);
      if (limitReason) {
        await reportSkip(childRel, limitReason);
        continue;
      }
      totalBytes += st.size;
      await opts.onBytes?.(totalBytes);
      yield { abs, name: childRel };
      seenEntries++;
      if (seenEntries % 128 === 0) await yieldEventLoop();
    }
  };
  yield* visit(root, "");
}

/** Synchronous wrapper for small fixtures/tests (source moves use the streaming walker). */
export function walkDirectoryForArchive(opts: WalkOptions): WalkResult {
  const root = resolve(opts.root);
  const linkRoot = resolve(opts.linkRoot ?? opts.root);
  const includeEnv = opts.includeEnv !== false;
  const limits = opts.limits;
  const budget = opts.budget ?? createLimitBudget(limits);
  const entries: ArchiveEntry[] = [];
  const skipped: SkippedItem[] = [];
  let totalBytes = 0;
  const reportSkip = (path: string, reason: string): void => {
    skipped.push({ path, reason });
    opts.onSkipped?.({ path, reason });
  };
  const visit = (dir: string, rel: string): void => {
    let list;
    try {
      list = readdirSync(dir, { withFileTypes: true });
    } catch {
      reportSkip(rel || ".", "unreadable directory");
      return;
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of list) {
      if (isMoveTempName(ent.name)) continue;
      const abs = join(dir, ent.name);
      const childRel = rel === "" ? ent.name : `${rel}/${ent.name}`;
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        reportSkip(childRel, "unreadable entry");
        continue;
      }
      if (st.isSymbolicLink()) {
        let target: string;
        try {
          target = readlinkSync(abs);
        } catch {
          reportSkip(childRel, "unreadable symlink");
          continue;
        }
        if (!isSafeSymlinkTarget(linkRoot, abs, target)) {
          reportSkip(childRel, "symlink escapes the moved directory");
          continue;
        }
        if (limits?.excludeImages && isImageFilePath(childRel)) {
          reportSkip(childRel, "image files left out");
          continue;
        }
        entries.push({ abs, name: childRel });
        continue;
      }
      if (st.isDirectory()) {
        entries.push({ abs, name: childRel });
        visit(abs, childRel);
        continue;
      }
      if (!st.isFile()) {
        reportSkip(childRel, "not a regular file");
        continue;
      }
      if (!includeEnv && (isSensitivePath(childRel) || isKeyLikePath(childRel))) {
        reportSkip(childRel, "needs an encrypted link");
        continue;
      }
      const limitReason = limitSkipReason(childRel, st.size, limits, budget);
      if (limitReason) {
        reportSkip(childRel, limitReason);
        continue;
      }
      totalBytes += st.size;
      opts.onBytes?.(totalBytes);
      entries.push({ abs, name: childRel });
    }
  };
  visit(root, "");
  return { entries, skipped, totalBytes };
}

/** Streaming SHA-256 of a file (constant memory, yields between chunks). */
export async function hashFile(abs: string, opts: { signal?: AbortSignal; onBytes?: (n: number) => void } = {}): Promise<string> {
  const fh = await open(abs, "r");
  const hash = createHash("sha256");
  const buf = new Uint8Array(1024 * 1024);
  let total = 0;
  try {
    for (;;) {
      throwIfAborted(opts.signal);
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      hash.update(buf.subarray(0, bytesRead));
      total += bytesRead;
      opts.onBytes?.(total);
      await yieldEventLoop();
    }
  } finally {
    await fh.close().catch(() => undefined);
  }
  return hash.digest("hex");
}

/** Streaming copy with optional hash and exact final mode (constant memory). */
async function runParallelPool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  let firstError: unknown = null;
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    for (;;) {
      if (firstError) return;
      if (signal?.aborted) {
        if (!firstError) firstError = new Error("aborted");
        return;
      }
      const i = next++;
      if (i >= items.length) return;
      try {
        await fn(items[i]!);
      } catch (err) {
        if (!firstError) firstError = err;
        return;
      }
    }
  });
  await Promise.all(workers);
  if (firstError) throw firstError;
}

/** Fsync many files in parallel batches (bounded concurrency, constant memory). */
export async function fsyncPathsInParallel(
  paths: string[],
  opts: { concurrency?: number; signal?: AbortSignal } = {},
): Promise<void> {
  await runParallelPool(
    paths,
    opts.concurrency ?? 32,
    async (path) => {
      const fh = await open(path, "r");
      try {
        await fh.sync();
      } finally {
        await fh.close().catch(() => undefined);
      }
    },
    opts.signal,
  );
}

async function collectTreeEntriesForSync(root: string, signal?: AbortSignal): Promise<{ files: string[]; dirs: string[] }> {
  const files: string[] = [];
  const dirs: string[] = [];
  const visit = async (dir: string): Promise<void> => {
    if (signal?.aborted) throw new Error("aborted");
    dirs.push(dir);
    let list;
    try {
      list = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of list) {
      if (signal?.aborted) throw new Error("aborted");
      const abs = join(dir, ent.name);
      let st;
      try {
        st = await lstat(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) await visit(abs);
      else if (st.isFile()) files.push(abs);
      await yieldEventLoop();
    }
  };
  await visit(resolve(root));
  return { files, dirs };
}

/** Fsync every regular file (and directory metadata best effort) in parallel batches. */
export async function fsyncTreeInParallel(root: string, signal?: AbortSignal): Promise<void> {
  const { files, dirs } = await collectTreeEntriesForSync(root, signal);
  await fsyncPathsInParallel(files, { concurrency: 64, signal });
  // Directory fsyncs propagate real failures; only unsupported platforms are ignored.
  for (const dir of dirs) {
    if (signal?.aborted) throw new Error("aborted");
    fsyncDirectorySync(dir);
  }
}

/**
 * Make a finished tree durable before its final rename: one filesystem sync
 * (`sync -f`) when available, otherwise fsync all files in parallel batches.
 */
export async function syncTreeDurable(root: string, signal?: AbortSignal): Promise<"sync-f" | "batch"> {
  if (signal?.aborted) throw new Error("aborted");
  try {
    const proc = Bun.spawn(["sync", "-f", resolve(root)], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const code = await proc.exited;
    if (code === 0) return "sync-f";
  } catch {
    /* fall back to batched fsync */
  }
  await fsyncTreeInParallel(root, signal);
  return "batch";
}

/** Stream a source file into an already-open destination handle (constant memory). */
export async function copyFileIntoHandle(
  srcAbs: string,
  destFh: Awaited<ReturnType<typeof open>>,
  opts: { signal?: AbortSignal; onBytes?: (n: number) => void } = {},
): Promise<number> {
  const srcFh = await open(srcAbs, "r");
  const buf = new Uint8Array(1024 * 1024);
  let total = 0;
  try {
    for (;;) {
      throwIfAborted(opts.signal);
      const { bytesRead } = await srcFh.read(buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      let written = 0;
      while (written < bytesRead) {
        const res = await destFh.write(buf, written, bytesRead - written, null);
        if (res.bytesWritten <= 0) throw new Error("could not write file copy");
        written += res.bytesWritten;
      }
      total += bytesRead;
      opts.onBytes?.(total);
      await yieldEventLoop();
    }
  } finally {
    await srcFh.close().catch(() => undefined);
  }
  return total;
}

export async function copyFileStreaming(
  src: string,
  dest: string,
  opts: {
    mode?: number;
    signal?: AbortSignal;
    hash?: boolean;
    fsync?: boolean;
    onBytes?: (n: number) => void;
    /** Create dest exclusively ("wx") instead of truncating ("w"). */
    exclusive?: boolean;
    /** Called after an exclusive create succeeded, with the created inode. */
    onCreated?: (dev: number, ino: number) => void;
  } = {},
): Promise<string | null> {
  const srcFh = await open(src, "r");
  let destFh: Awaited<ReturnType<typeof open>>;
  try {
    destFh = await open(dest, opts.exclusive ? "wx" : "w", opts.mode ?? 0o600);
  } catch (err) {
    await srcFh.close().catch(() => undefined);
    throw err;
  }
  let created = false;
  let dev = 0;
  let ino = 0;
  const hash = opts.hash ? createHash("sha256") : null;
  const buf = new Uint8Array(1024 * 1024);
  let total = 0;
  try {
    if (opts.exclusive) {
      const st = await destFh.stat();
      dev = st.dev;
      ino = st.ino;
      created = true;
      opts.onCreated?.(dev, ino);
    }
    for (;;) {
      throwIfAborted(opts.signal);
      const { bytesRead } = await srcFh.read(buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      const chunk = buf.subarray(0, bytesRead);
      hash?.update(chunk);
      let written = 0;
      while (written < bytesRead) {
        const res = await destFh.write(buf, written, bytesRead - written, null);
        if (res.bytesWritten <= 0) throw new Error("could not write file copy");
        written += res.bytesWritten;
      }
      total += bytesRead;
      opts.onBytes?.(total);
      await yieldEventLoop();
    }
    if (opts.mode !== undefined) chmodSync(dest, opts.mode);
    if (opts.fsync) await destFh.sync();
  } catch (err) {
    await destFh.close().catch(() => undefined);
    await srcFh.close().catch(() => undefined);
    if (created) removeOwnedTempSync(dest, dev, ino);
    throw err;
  } finally {
    await srcFh.close().catch(() => undefined);
    await destFh.close().catch(() => undefined);
  }
  return hash ? hash.digest("hex") : null;
}

/** Rough byte estimate for preflight disk checks (sync for small callers). */
export function estimateDirectoryBytes(root: string, opts: { skipGit?: boolean } = {}): number {
  let total = 0;
  const visit = (dir: string): void => {
    let list;
    try {
      list = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of list) {
      const name = ent.name;
      if (opts.skipGit && name === ".git") continue;
      const abs = join(dir, name);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) visit(abs);
      else if (st.isFile()) total += st.size;
    }
  };
  visit(resolve(root));
  return total;
}

/** Async yielding byte estimate (used by source preflight for large trees). */
export async function estimateTreeBytes(
  root: string,
  opts: { skipRootGit?: boolean; signal?: AbortSignal; onBytes?: (n: number) => void } = {},
): Promise<number> {
  const rootAbs = resolve(root);
  let total = 0;
  let seen = 0;
  const visit = async (dir: string): Promise<void> => {
    throwIfAborted(opts.signal);
    let list;
    try {
      list = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of list) {
      if (opts.skipRootGit && dir === rootAbs && ent.name === ".git") continue;
      const abs = join(dir, ent.name);
      let st;
      try {
        st = await lstat(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) await visit(abs);
      else if (st.isFile()) {
        total += st.size;
        if (total > Number.MAX_SAFE_INTEGER) total = Number.MAX_SAFE_INTEGER;
        if (++seen % 200 === 0) {
          opts.onBytes?.(total);
          await yieldEventLoop();
        }
      }
    }
  };
  await visit(rootAbs);
  return total;
}

export function estimateGitExtraBytes(repoRoot: string): number {
  let total = 0;
  const visit = (dir: string): void => {
    let list;
    try {
      list = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of list) {
      const abs = join(dir, ent.name);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) visit(abs);
      else if (st.isFile()) total += st.size;
    }
  };
  visit(join(repoRoot, ".git", "objects"));
  return total;
}

// ---------------------------------------------------------------------------
// Tar writer
// ---------------------------------------------------------------------------

const UTF8_ENCODER = new TextEncoder();

/** Longest valid UTF-8 prefix of `str` whose encoded size is <= max bytes. */
function truncateUtf8(str: string, max: number): string {
  const bytes = UTF8_ENCODER.encode(str);
  if (bytes.byteLength <= max) return str;
  let end = max;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

/** Write an octal field, or GNU base-256 when the value does not fit octal. */
function putNumericField(buf: Uint8Array, offset: number, width: number, value: number): void {
  const maxOctal = 8 ** (width - 1) - 1;
  if (Number.isFinite(value) && value >= 0 && value <= maxOctal) {
    const s = Math.floor(value).toString(8).padStart(width - 1, "0") + "\0";
    buf.set(UTF8_ENCODER.encode(s), offset);
    return;
  }
  let v = BigInt(Math.max(0, Math.floor(value)));
  for (let i = width - 1; i >= 1; i--) {
    buf[offset + i] = Number(v & 0xffn);
    v >>= 8n;
  }
  const high = Number(v & 0x7fn);
  if (v > 0x7fn) throw new Error("tar numeric field overflow");
  buf[offset] = 0x80 | high;
}

/** Build one 512-byte tar header (pure; used by the writer and header unit checks). */
export function makeTarHeader(name: string, size: number, mode: number, type: string, linkname = "", mtime = 0): Uint8Array {
  return makeHeader(name, size, mode, type, linkname, mtime);
}

function makeHeader(name: string, size: number, mode: number, type: string, linkname = "", mtime = 0): Uint8Array {
  const buf = new Uint8Array(512);
  const put = (offset: number, str: string, max: number): void => {
    const bytes = UTF8_ENCODER.encode(str);
    if (bytes.byteLength > max) {
      throw new Error(`tar header field exceeds ${max} bytes: ${truncateUtf8(str, 40)}`);
    }
    buf.set(bytes, offset);
  };
  put(0, name, 100);
  putNumericField(buf, 100, 8, mode & 0o7777);
  putNumericField(buf, 108, 8, 0);
  putNumericField(buf, 116, 8, 0);
  putNumericField(buf, 124, 12, size);
  putNumericField(buf, 136, 12, mtime);
  put(148, "        ", 8);
  buf[156] = type.charCodeAt(0);
  put(157, linkname, 100);
  put(257, "ustar", 6);
  put(263, "00", 2);
  finalizeHeaderChecksum(buf);
  return buf;
}

function finalizeHeaderChecksum(buf: Uint8Array): void {
  for (let i = 148; i < 156; i++) buf[i] = 0x20;
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += buf[i]!;
  const chk = sum.toString(8).padStart(6, "0") + "\0 ";
  buf.set(UTF8_ENCODER.encode(chk), 148);
}

function splitUstarName(name: string): { name: string; prefix: string } | null {
  const bytes = UTF8_ENCODER.encode(name);
  if (bytes.byteLength <= 100) return { name, prefix: "" };
  if (bytes.byteLength > 256) return null;
  // USTAR prefix (155 bytes) + "/" + name (100 bytes). Split only on ASCII
  // slash bytes so both sides stay on UTF-8 code point boundaries.
  for (let i = bytes.byteLength - 1; i >= 1; i--) {
    if (bytes[i] !== 0x2f) continue;
    const prefixLen = i;
    const nameLen = bytes.byteLength - i - 1;
    if (prefixLen <= 155 && nameLen > 0 && nameLen <= 100) {
      return {
        prefix: new TextDecoder().decode(bytes.subarray(0, i)),
        name: new TextDecoder().decode(bytes.subarray(i + 1)),
      };
    }
  }
  return null;
}

interface SparseExtent {
  offset: number;
  length: number;
}

const SPARSE_CHUNK = 1024 * 1024;
const ZERO_CHUNK = Buffer.alloc(SPARSE_CHUNK);
const SPARSE_HEADER_ENTRIES = 4;
const SPARSE_EXT_ENTRIES = 21;
const MAX_SPARSE_EXTENTS = 65536;
const MAX_SPARSE_EXT_BLOCKS =
  Math.ceil((MAX_SPARSE_EXTENTS - SPARSE_HEADER_ENTRIES) / SPARSE_EXT_ENTRIES) + 1;

/** Scan a sparse file for its non-zero 1 MB extents (keeps holes as holes). */
async function scanSparseExtents(
  fh: Awaited<ReturnType<typeof open>>,
  fileSize: number,
  signal?: AbortSignal,
): Promise<SparseExtent[] | null> {
  const buf = Buffer.allocUnsafe(SPARSE_CHUNK);
  const extents: SparseExtent[] = [];
  let pos = 0;
  while (pos < fileSize) {
    throwIfAborted(signal);
    const want = Math.min(SPARSE_CHUNK, fileSize - pos);
    let got = 0;
    while (got < want) {
      const { bytesRead } = await fh.read(buf, got, want - got, pos + got);
      if (bytesRead <= 0) break;
      got += bytesRead;
    }
    if (got === 0) return null;
    const allZero = buf.subarray(0, got).equals(ZERO_CHUNK.subarray(0, got));
    if (!allZero) {
      const last = extents[extents.length - 1];
      if (last && last.offset + last.length === pos) last.length += got;
      else extents.push({ offset: pos, length: got });
      if (extents.length > 50000) return null;
    }
    pos += got;
    if (pos < fileSize) await yieldEventLoop();
  }
  return pos === fileSize ? extents : null;
}

function putSparseEntry(buf: Uint8Array, offset: number, extent: SparseExtent | undefined): void {
  putNumericField(buf, offset, 12, extent?.offset ?? 0);
  putNumericField(buf, offset + 12, 12, extent?.length ?? 0);
}

export interface WriteTarOptions {
  mtime?: number;
  signal?: AbortSignal;
  onBytes?: (bytes: number) => void;
}

/** Write a tar archive from file/dir/symlink entries (sync or async iterable). */
export async function writeTarFile(
  outPath: string,
  entries: Iterable<ArchiveEntry> | AsyncIterable<ArchiveEntry>,
  opts: WriteTarOptions = {},
): Promise<number> {
  const handle = await open(outPath, "w", 0o600);
  let bytes = 0;
  const write = async (data: Uint8Array): Promise<void> => {
    if (data.byteLength === 0) return;
    let written = 0;
    while (written < data.byteLength) {
      throwIfAborted(opts.signal);
      const res = await handle.write(data, written, data.byteLength - written, null);
      if (res.bytesWritten <= 0) throw new Error("could not write tar archive");
      written += res.bytesWritten;
      bytes += res.bytesWritten;
      opts.onBytes?.(bytes);
    }
  };
  const mtime = opts.mtime ?? Math.floor(Date.now() / 1000);
  let completed = false;
  try {
    for await (const entry of entries) {
      throwIfAborted(opts.signal);
      let st;
      try {
        st = lstatSync(entry.abs);
      } catch {
        throw new Error(`source entry disappeared before archiving: ${entry.name}`);
      }
      let mode = st.mode & 0o7777;
      const type = st.isDirectory() ? "5" : st.isSymbolicLink() ? "2" : "0";
      let name = entry.name;
      if (type === "5") name = name.endsWith("/") ? name : name + "/";
      if (type === "0" && !st.isFile()) throw new Error(`unsupported file type: ${entry.name}`);
      let linkname = "";
      if (type === "2") {
        try {
          linkname = readlinkSync(entry.abs);
        } catch {
          throw new Error(`symlink target disappeared before archiving: ${entry.name}`);
        }
      }
      let fh: Awaited<ReturnType<typeof open>> | null = null;
      let fileSize = 0;
      let openedMtime = 0;
      let openedCtime = 0;
      let sparseEligible = false;
      if (type === "0") {
        try {
          fh = await open(entry.abs, "r");
        } catch {
          throw new Error(`source file disappeared before archiving: ${entry.name}`);
        }
        let fst;
        try {
          fst = await fh.stat();
        } catch {
          await fh.close().catch(() => undefined);
          throw new Error(`source file disappeared before archiving: ${entry.name}`);
        }
        if (!fst.isFile()) {
          await fh.close().catch(() => undefined);
          throw new Error(`source entry changed type before archiving: ${entry.name}`);
        }
        fileSize = fst.size;
        mode = fst.mode & 0o7777;
        openedMtime = fst.mtimeMs;
        openedCtime = fst.ctimeMs;
        sparseEligible =
          fileSize >= 64 * 1024 && typeof fst.blocks === "number" && fst.blocks * 512 < fileSize;
      }
      try {
        const split = splitUstarName(name);
        if (!split) {
          const longName = UTF8_ENCODER.encode(name + "\0");
          await write(makeHeader("././@LongLink", longName.byteLength, 0o644, "L", "", mtime));
          await write(longName);
          const pad = (512 - (longName.byteLength % 512)) % 512;
          if (pad) await write(new Uint8Array(pad));
        }
        const linkBytes = UTF8_ENCODER.encode(linkname);
        if (linkBytes.byteLength > 100) {
          const longLink = UTF8_ENCODER.encode(linkname + "\0");
          await write(makeHeader("././@LongLink", longLink.byteLength, 0o644, "K", "", mtime));
          await write(longLink);
          const pad = (512 - (longLink.byteLength % 512)) % 512;
          if (pad) await write(new Uint8Array(pad));
        }
        if (type === "0" && linkname.length > 0) throw new Error("invalid linkname");
        const hdr = makeHeader(
          split ? split.name : truncateUtf8(name, 100),
          type === "0" ? fileSize : 0,
          mode,
          type,
          linkBytes.byteLength > 100 ? truncateUtf8(linkname, 100) : linkname,
          mtime,
        );
        if (split && split.prefix) {
          const pref = UTF8_ENCODER.encode(split.prefix);
          if (pref.byteLength > 155) throw new Error("tar prefix exceeds 155 bytes");
          hdr.set(pref, 345);
        }
        let sparseExtents: SparseExtent[] | null = null;
        let sparseStoredSize = 0;
        if (type === "0" && sparseEligible) {
          sparseExtents = await scanSparseExtents(fh!, fileSize, opts.signal);
          if (sparseExtents) {
            sparseStoredSize = sparseExtents.reduce((sum, e) => sum + e.length, 0);
            if (sparseStoredSize >= fileSize) sparseExtents = null;
          }
        }
        if (type === "0" && sparseExtents) {
          // Old GNU sparse header ('S'): map in the header (+ extension blocks).
          // Its sparse entries overlap the USTAR prefix area, so names that
          // would need a prefix use a GNU long-name record instead.
          let sparseHeaderName = split ? split.name : truncateUtf8(name, 100);
          if (split && split.prefix) {
            const longName = UTF8_ENCODER.encode(name + "\0");
            await write(makeHeader("././@LongLink", longName.byteLength, 0o644, "L", "", mtime));
            await write(longName);
            const pad = (512 - (longName.byteLength % 512)) % 512;
            if (pad) await write(new Uint8Array(pad));
            sparseHeaderName = truncateUtf8(name, 100);
          }
          const hsparse = makeHeader(
            sparseHeaderName,
            sparseStoredSize,
            mode,
            "S",
            "",
            mtime,
          );
          for (let i = 0; i < SPARSE_HEADER_ENTRIES; i++) {
            putSparseEntry(hsparse, 386 + i * 24, sparseExtents[i]);
          }
          hsparse[482] = sparseExtents.length > SPARSE_HEADER_ENTRIES ? 1 : 0;
          putNumericField(hsparse, 483, 12, fileSize);
          finalizeHeaderChecksum(hsparse);
          await write(hsparse);
          for (let base = SPARSE_HEADER_ENTRIES; base < sparseExtents.length; base += SPARSE_EXT_ENTRIES) {
            const block = new Uint8Array(512);
            for (let i = 0; i < SPARSE_EXT_ENTRIES; i++) {
              putSparseEntry(block, i * 24, sparseExtents[base + i]);
            }
            block[504] = base + SPARSE_EXT_ENTRIES < sparseExtents.length ? 1 : 0;
            await write(block);
          }
          const buf = new Uint8Array(1024 * 1024);
          for (const extent of sparseExtents) {
            let extPos = 0;
            while (extPos < extent.length) {
              throwIfAborted(opts.signal);
              const want = Math.min(buf.length, extent.length - extPos);
              const { bytesRead } = await fh!.read(buf, 0, want, extent.offset + extPos);
              if (bytesRead <= 0) {
                throw new Error(`source file truncated while archiving: ${entry.name}`);
              }
              await write(buf.subarray(0, bytesRead));
              extPos += bytesRead;
              await yieldEventLoop();
            }
          }
          let after;
          try {
            after = await fh!.stat();
          } catch {
            throw new Error(`source file disappeared while archiving: ${entry.name}`);
          }
          if (after.size !== fileSize || after.mtimeMs !== openedMtime || after.ctimeMs !== openedCtime) {
            throw new Error(
              `source file changed while archiving: ${entry.name} (size ${after.size}, expected ${fileSize})`,
            );
          }
          const pad = (512 - (sparseStoredSize % 512)) % 512;
          if (pad) await write(new Uint8Array(pad));
        } else {
          await write(hdr);
          if (type === "0") {
            const buf = new Uint8Array(1024 * 1024);
            let remaining = fileSize;
            let pos = 0;
            while (remaining > 0) {
              throwIfAborted(opts.signal);
              const { bytesRead } = await fh!.read(buf, 0, Math.min(buf.length, remaining), pos);
              if (bytesRead <= 0) {
                throw new Error(
                  `source file truncated while archiving: ${entry.name} (expected ${fileSize} bytes, read ${fileSize - remaining})`,
                );
              }
              await write(buf.subarray(0, bytesRead));
              pos += bytesRead;
              remaining -= bytesRead;
              await yieldEventLoop();
            }
            const probe = new Uint8Array(1);
            const extra = await fh!.read(probe, 0, 1, fileSize);
            if (extra.bytesRead > 0) {
              throw new Error(`source file changed while archiving: ${entry.name} (grew past ${fileSize} bytes)`);
            }
            let after;
            try {
              after = await fh!.stat();
            } catch {
              throw new Error(`source file disappeared while archiving: ${entry.name}`);
            }
            if (after.size !== fileSize || after.mtimeMs !== openedMtime || after.ctimeMs !== openedCtime) {
              throw new Error(
                `source file changed while archiving: ${entry.name} (size ${after.size}, expected ${fileSize})`,
              );
            }
            const pad = (512 - (fileSize % 512)) % 512;
            if (pad) await write(new Uint8Array(pad));
          }
        }
      } finally {
        if (fh) await fh.close().catch(() => undefined);
      }
      await yieldEventLoop();
    }
    await write(new Uint8Array(1024));
    completed = true;
  } finally {
    await handle.close().catch(() => undefined);
    if (!completed) {
      try {
        rmSync(outPath, { force: true });
      } catch {
        /* best effort */
      }
    }
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Safe tar reader / extractor
// ---------------------------------------------------------------------------

function readString(buf: Uint8Array, offset: number, length: number): string {
  let end = offset + length;
  for (let i = offset; i < end; i++) {
    if (buf[i] === 0) {
      end = i;
      break;
    }
  }
  return new TextDecoder().decode(buf.subarray(offset, end));
}

function parseOctalOrBase256(buf: Uint8Array, offset: number, length: number): number {
  const first = buf[offset]!;
  if (first & 0x80) {
    let value = 0;
    for (let i = 1; i < length; i++) value = value * 256 + buf[offset + i]!;
    return value;
  }
  const text = readString(buf, offset, length).trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error("invalid tar numeric field");
  return Number.parseInt(text, 8);
}

function parsePax(data: Uint8Array): { path?: string; linkpath?: string; size?: number } {
  const out: { path?: string; linkpath?: string; size?: number } = {};
  const decoder = new TextDecoder();
  let pos = 0;
  while (pos < data.byteLength) {
    let sp = pos;
    while (sp < data.byteLength && data[sp] !== 0x20) sp++;
    if (sp >= data.byteLength || sp === pos) throw new Error("invalid PAX record");
    const lenText = decoder.decode(data.subarray(pos, sp));
    if (!/^[0-9]+$/.test(lenText)) throw new Error("invalid PAX length");
    const len = Number(lenText);
    if (!Number.isSafeInteger(len) || len <= 0) throw new Error("invalid PAX length");
    const end = pos + len;
    if (end > data.byteLength || end <= sp + 1) throw new Error("invalid PAX record length");
    if (data[end - 1] !== 0x0a) throw new Error("invalid PAX record terminator");
    const record = data.subarray(sp + 1, end - 1);
    const eq = record.indexOf(0x3d);
    if (eq >= 0) {
      const key = decoder.decode(record.subarray(0, eq));
      const value = decoder.decode(record.subarray(eq + 1));
      if (key === "path") out.path = value;
      else if (key === "linkpath") out.linkpath = value;
      else if (key === "size" && /^[0-9]+$/.test(value)) {
        const n = Number(value);
        if (Number.isSafeInteger(n) && n >= 0) out.size = n;
      }
    }
    pos = end;
  }
  return out;
}

export interface ExtractResult {
  created: string[];
  /** Absolute paths of directories explicitly present as tar entries. */
  explicitDirs: string[];
  /** Absolute path -> final directory mode (special bits dropped). */
  dirFinalModes: Record<string, number>;
  /** Folders whose entries changed during extraction. */
  touchedDirs: string[];
  entries: number;
  bytes: number;
}

export interface ExtractAtomicOptions {
  moveID: string;
  /** Called durably before each temp file/symlink is created; linkTarget is set for symlinks. */
  beforeTemp: (tempPath: string, linkTarget?: string) => void;
  /** Called after an exclusive temp create succeeded, with the created inode. */
  createdTemp?: (tempPath: string, dev: number, ino: number) => void;
  /** Called when a temp attempt is abandoned (never deletes a file). */
  discardTemp?: (tempPath: string) => void;
  afterTemp?: (tempPath: string) => void;
  /** Batch journal hooks for atomic file batches (one durable write per batch). */
  beforeTemps?: (tempPaths: string[]) => void;
  createdTemps?: (entries: Array<{ path: string; dev: number; ino: number }>) => void;
  afterTemps?: (tempPaths: string[]) => void;
}

export interface ExtractOptions {
  signal?: AbortSignal;
  onBytes?: (bytes: number) => void;
  /** Write into a user checkout through sibling temp entries + rename. */
  atomic?: ExtractAtomicOptions;
  /**
   * Durability mode for extracted regular files: "per-file" fsyncs each file,
   * "batch" (default) fsyncs in parallel batches before renames (or at the
   * end for non-atomic extraction), "none" leaves syncing to the caller.
   */
  sync?: "per-file" | "batch" | "none";
  /** Files held per atomic fsync+rename batch (default 128). */
  batchSize?: number;
  /** Leave directory final modes and folder fsyncs to the caller. */
  deferDirModes?: boolean;
}

/**
 * Transactional safe extraction: validates every incoming path/link before
 * touching disk and refuses to overwrite existing non-directory paths. Streams
 * file data in chunks (no whole-file buffering). On failure removes only
 * entries created during this extraction.
 */
export async function extractTarSafely(
  tarPath: string,
  destRoot: string,
  opts: ExtractOptions = {},
): Promise<ExtractResult> {
  const root = resolve(destRoot);
  const created: string[] = [];
  const explicitDirs: string[] = [];
  const dirFinalModes = new Map<string, number>();
  const touchedDirs = new Set<string>();
  const deferDirModes = opts.deferDirModes === true;
  let handle;
  try {
    handle = await open(tarPath, "r");
  } catch (err) {
    throw new Error(`cannot open archive: ${err instanceof Error ? err.message : String(err)}`);
  }
  let position = 0;
  const fileSize = (await handle.stat()).size;
  const block = new Uint8Array(512);
  let totalBytes = 0;
  const readBlock = async (): Promise<Uint8Array | null> => {
    if (position >= fileSize) return null;
    const { bytesRead } = await handle.read(block, 0, 512, position);
    if (bytesRead === 0) return null;
    if (bytesRead < 512) throw new Error("truncated tar header");
    position += 512;
    return block.slice();
  };
  const readData = async (size: number): Promise<Uint8Array> => {
    if (size < 0 || position + size > fileSize) throw new Error("truncated tar entry");
    if (size > 16 * 1024 * 1024) throw new Error("tar metadata entry too large");
    const out = new Uint8Array(size);
    let off = 0;
    while (off < size) {
      const want = Math.min(64 * 1024, size - off);
      const { bytesRead } = await handle.read(out, off, want, position + off);
      if (bytesRead <= 0) throw new Error("truncated tar data");
      off += bytesRead;
    }
    position += size;
    const pad = (512 - (size % 512)) % 512;
    if (pad) {
      if (position + pad > fileSize) throw new Error("truncated tar padding");
      position += pad;
    }
    return out;
  };
  const skipData = async (size: number): Promise<void> => {
    const padded = size + ((512 - (size % 512)) % 512);
    if (position + padded > fileSize) throw new Error("truncated tar entry");
    position += padded;
  };
  const ensureParents = async (rel: string): Promise<void> => {
    const parts = rel.split("/");
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const parent = cur;
      cur = join(cur, parts[i]!);
      let st;
      try {
        st = await lstat(cur);
      } catch {
        touchedDirs.add(parent);
        await mkdir(cur, { mode: 0o755 });
        created.push(cur);
        continue;
      }
      if (st.isSymbolicLink()) throw new Error("tar entry traverses a symlink");
      if (!st.isDirectory()) throw new Error("tar entry parent is not a directory");
      if ((st.mode & 0o700) !== 0o700) {
        if (!dirFinalModes.has(cur)) dirFinalModes.set(cur, st.mode & 0o7777);
        chmodSync(cur, (st.mode & 0o7777) | 0o700);
        touchedDirs.add(parent);
        touchedDirs.add(cur);
      }
    }
  };

  let longName: string | null = null;
  let longLink: string | null = null;
  let pax: { path?: string; linkpath?: string; size?: number } | null = null;
  let entries = 0;
  const syncMode = opts.sync ?? "batch";
  const batchSize = Math.max(1, opts.batchSize ?? 128);
  const nonAtomicBatchFiles: string[] = [];
  interface PendingFile {
    rel: string;
    dest: string;
    fileMode: number;
    archiveMode: number;
    size: number;
    typeflag: string;
    dataPos: number;
    sparseRealSize: number;
    sparseMap: SparseExtent[] | null;
  }
  const pendingFiles: PendingFile[] = [];
  interface OpenPending {
    item: PendingFile;
    temp: string;
    fh: Awaited<ReturnType<typeof open>> | null;
    dev: number;
    ino: number;
    created: boolean;
    closed: boolean;
  }
  const flushPendingFiles = async (): Promise<void> => {
    if (pendingFiles.length === 0) return;
    const batch = pendingFiles.splice(0, pendingFiles.length);
    const atomic = opts.atomic;
    if (!atomic) return;
    const opened: OpenPending[] = batch.map((item) => ({
      item,
      temp: "",
      fh: null,
      dev: 0,
      ino: 0,
      created: false,
      closed: false,
    }));
    try {
      for (const e of opened) {
        if (opts.signal?.aborted) throw new Error("aborted");
        e.temp = moveTempPathFor(e.item.dest, atomic.moveID);
      }
      if (atomic.beforeTemps) atomic.beforeTemps(opened.map((e) => e.temp));
      else for (const e of opened) atomic.beforeTemp(e.temp);
      for (const e of opened) {
        if (opts.signal?.aborted) throw new Error("aborted");
        if (pathExists(e.item.dest)) throw new Error(`refusing to overwrite existing path: ${e.item.rel}`);
        for (let attempt = 0; ; attempt++) {
          try {
            e.fh = await open(e.temp, "wx", e.item.fileMode);
            break;
          } catch (err) {
            atomic.discardTemp?.(e.temp);
            if (isExistsError(err) && attempt + 1 < MAX_TEMP_ATTEMPTS) {
              e.temp = moveTempPathFor(e.item.dest, atomic.moveID);
              atomic.beforeTemp(e.temp);
              continue;
            }
            throw err;
          }
        }
        const st = await e.fh.stat();
        e.dev = st.dev;
        e.ino = st.ino;
        e.created = true;
      }
      const createdEntries = opened.map((e) => ({ path: e.temp, dev: e.dev, ino: e.ino }));
      if (atomic.createdTemps) atomic.createdTemps(createdEntries);
      else for (const en of createdEntries) atomic.createdTemp?.(en.path, en.dev, en.ino);
      const chunk = new Uint8Array(1024 * 1024);
      for (const e of opened) {
        const fh = e.fh!;
        if (e.item.typeflag === "S") {
          const map = e.item.sparseMap ?? [];
          const mapBytes = map.reduce((sum, ex) => sum + ex.length, 0);
          if (mapBytes !== e.item.size) throw new Error("invalid sparse tar entry size");
          await fh.truncate(e.item.sparseRealSize);
          let readPos = e.item.dataPos;
          for (const extent of map) {
            let extRemaining = extent.length;
            let extPos = extent.offset;
            while (extRemaining > 0) {
              throwIfAborted(opts.signal);
              const chunkSize = Math.min(chunk.length, extRemaining);
              const { bytesRead } = await handle.read(chunk, 0, chunkSize, readPos);
              if (bytesRead <= 0) throw new Error("truncated tar entry data");
              let written = 0;
              while (written < bytesRead) {
                const res = await fh.write(chunk, written, bytesRead - written, extPos + written);
                if (res.bytesWritten <= 0) throw new Error("could not write extracted file");
                written += res.bytesWritten;
              }
              readPos += bytesRead;
              extPos += bytesRead;
              extRemaining -= bytesRead;
              totalBytes += bytesRead;
              opts.onBytes?.(totalBytes);
              await yieldEventLoop();
            }
          }
        } else {
          let remaining = e.item.size;
          let readPos = e.item.dataPos;
          while (remaining > 0) {
            throwIfAborted(opts.signal);
            const chunkSize = Math.min(chunk.length, remaining);
            const { bytesRead } = await handle.read(chunk, 0, chunkSize, readPos);
            if (bytesRead <= 0) throw new Error("truncated tar entry data");
            let written = 0;
            while (written < bytesRead) {
              const res = await fh.write(chunk, written, bytesRead - written);
              if (res.bytesWritten <= 0) throw new Error("could not write extracted file");
              written += res.bytesWritten;
            }
            readPos += bytesRead;
            remaining -= bytesRead;
            totalBytes += bytesRead;
            opts.onBytes?.(totalBytes);
            await yieldEventLoop();
          }
        }
        chmodSync(e.temp, e.item.archiveMode);
        if (syncMode === "per-file") await fh.sync();
      }
      for (const e of opened) {
        await e.fh!.close();
        e.closed = true;
      }
      if (syncMode === "batch") {
        await fsyncPathsInParallel(opened.map((e) => e.temp), { concurrency: 32, signal: opts.signal });
      }
      const renamed: string[] = [];
      for (const e of opened) {
        if (pathExists(e.item.dest)) throw new Error(`refusing to overwrite existing path: ${e.item.rel}`);
        renameSync(e.temp, e.item.dest);
        touchedDirs.add(dirname(e.item.dest));
        e.created = false;
        renamed.push(e.temp);
        created.push(e.item.dest);
        entries++;
      }
      if (atomic.afterTemps) atomic.afterTemps(renamed);
      else for (const temp of renamed) atomic.afterTemp?.(temp);
    } catch (err) {
      for (const e of opened) {
        if (e.fh && !e.closed) await e.fh.close().catch(() => undefined);
        if (e.created) {
          if (removeOwnedTempSync(e.temp, e.dev, e.ino)) atomic.discardTemp?.(e.temp);
        } else if (e.temp) {
          atomic.discardTemp?.(e.temp);
        }
      }
      throw err;
    }
  };
  try {
    for (;;) {
      throwIfAborted(opts.signal);
      const hdr = await readBlock();
      if (!hdr) throw new Error("tar archive has no end marker");
      let allZero = true;
      for (let i = 0; i < 512; i++) {
        if (hdr[i] !== 0) {
          allZero = false;
          break;
        }
      }
      if (allZero) {
        const second = await readBlock().catch(() => null);
        if (second) {
          let zeros = true;
          for (let i = 0; i < 512; i++) {
            if (second[i] !== 0) {
              zeros = false;
              break;
            }
          }
          if (!zeros) throw new Error("data after tar end marker");
        }
        break;
      }
      const expected = parseOctalOrBase256(hdr, 148, 8);
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : hdr[i]!;
      if (sum !== expected) throw new Error("tar header checksum mismatch");
      const nameField = readString(hdr, 0, 100);
      const prefix = readString(hdr, 345, 155);
      const typeflag = String.fromCharCode(hdr[156]!);
      const linknameField = readString(hdr, 157, 100);
      let size = parseOctalOrBase256(hdr, 124, 12);
      const mode = parseOctalOrBase256(hdr, 100, 8);
      let sparseRealSize = 0;
      let sparseMap: SparseExtent[] | null = null;
      if (typeflag === "S") {
        sparseRealSize = parseOctalOrBase256(hdr, 483, 12);
        sparseMap = [];
        let headerFull = false;
        const readEntry = (buf: Uint8Array, off: number): boolean => {
          const eOff = parseOctalOrBase256(buf, off, 12);
          const eLen = parseOctalOrBase256(buf, off + 12, 12);
          if (eLen <= 0) return false;
          if (eOff < 0 || eLen < 0 || eOff + eLen > sparseRealSize) throw new Error("invalid sparse tar entry");
          const last = sparseMap![sparseMap!.length - 1];
          if (last && eOff < last.offset + last.length) throw new Error("overlapping sparse tar entry");
          sparseMap!.push({ offset: eOff, length: eLen });
          if (sparseMap!.length > MAX_SPARSE_EXTENTS) throw new Error("too many sparse extents in tar entry");
          return true;
        };
        for (let i = 0; i < SPARSE_HEADER_ENTRIES; i++) {
          if (!readEntry(hdr, 386 + i * 24)) {
            headerFull = true;
            break;
          }
        }
        let isext = !headerFull && hdr[482] !== 0;
        let extBlocks = 0;
        while (isext) {
          if (++extBlocks > MAX_SPARSE_EXT_BLOCKS) {
            throw new Error("too many sparse extension blocks in tar entry");
          }
          await yieldEventLoop();
          const ext = await readBlock();
          if (!ext) throw new Error("truncated sparse tar header");
          let full = false;
          for (let i = 0; i < SPARSE_EXT_ENTRIES; i++) {
            if (!readEntry(ext, i * 24)) {
              full = true;
              break;
            }
          }
          isext = !full && ext[504] !== 0;
        }
      }
      if (typeflag === "L") {
        const data = await readData(size);
        if (data.byteLength > 16 * 1024 * 1024) throw new Error("tar long name too long");
        longName = new TextDecoder().decode(data).replace(/\0+$/, "");
        continue;
      }
      if (typeflag === "K") {
        const data = await readData(size);
        if (data.byteLength > 16 * 1024 * 1024) throw new Error("tar long link too long");
        longLink = new TextDecoder().decode(data).replace(/\0+$/, "");
        continue;
      }
      if (typeflag === "x") {
        const data = await readData(size);
        const parsed = parsePax(data);
        pax = { ...(pax ?? {}), ...parsed };
        continue;
      }
      if (typeflag === "g") {
        await skipData(size);
        continue;
      }
      const rawName = longName ?? pax?.path ?? (prefix ? `${prefix}/${nameField}` : nameField);
      const rawLink = longLink ?? pax?.linkpath ?? linknameField;
      if (pax?.size !== undefined) size = pax.size;
      longName = null;
      longLink = null;
      pax = null;
      const rel = safeRelativePath(rawName, { allowEmpty: typeflag === "5" ? true : false });
      if (rel === null) throw new Error(`unsafe path in tar: ${rawName.slice(0, 80)}`);
      if (typeflag !== "0" && typeflag !== "\0" && typeflag !== "5" && typeflag !== "2" && typeflag !== "S") {
        throw new Error(`unsupported tar entry type: ${typeflag}`);
      }
      if (rel === "" && typeflag !== "5") throw new Error("empty tar entry path");
      const dest = rel === "" ? root : resolve(root, rel);
      if (!isInside(root, dest) || (dest === root && typeflag !== "5")) throw new Error("tar path escapes destination");
      if (typeflag === "5") {
        if (size !== 0) await skipData(size);
        if (rel === "") continue;
        let existing = null;
        try {
          existing = await lstat(dest);
        } catch {
          existing = null;
        }
        if (existing) {
          if (existing.isDirectory() && !existing.isSymbolicLink()) continue;
          throw new Error(`refusing to overwrite existing path: ${rel}`);
        }
        await ensureParents(rel);
        const finalDirMode = (mode & 0o777) || 0o755;
        const createDirMode = finalDirMode | 0o700;
        await mkdir(dest, { mode: createDirMode });
        chmodSync(dest, createDirMode);
        touchedDirs.add(dirname(dest));
        touchedDirs.add(dest);
        created.push(dest);
        explicitDirs.push(dest);
        dirFinalModes.set(dest, finalDirMode);
        entries++;
        if (entries % 64 === 0) await yieldEventLoop();
        continue;
      }
      if (typeflag === "2") {
        if (size !== 0) await skipData(size);
        if (pathExists(dest)) throw new Error(`refusing to overwrite existing path: ${rel}`);
        if (rawLink === "" || rawLink.includes("\0") || rawLink.startsWith("/")) throw new Error("unsafe symlink target");
        const resolvedLink = resolve(dirname(dest), rawLink.replace(/\\/g, "/"));
        if (!isInside(root, resolvedLink)) throw new Error("symlink escapes destination");
        await ensureParents(rel);
        if (opts.atomic) {
          let temp = "";
          for (let attempt = 0; ; attempt++) {
            temp = moveTempPathFor(dest, opts.atomic.moveID);
            opts.atomic.beforeTemp(temp, rawLink);
            try {
              symlinkSync(rawLink, temp);
              break;
            } catch (err) {
              opts.atomic.discardTemp?.(temp);
              if (isExistsError(err) && attempt + 1 < MAX_TEMP_ATTEMPTS) continue;
              throw err;
            }
          }
          let tempCreated = true;
          let tempDev = 0;
          let tempIno = 0;
          try {
            const st = lstatSync(temp);
            tempDev = st.dev;
            tempIno = st.ino;
            opts.atomic.createdTemp?.(temp, tempDev, tempIno);
            if (pathExists(dest)) throw new Error(`refusing to overwrite existing path: ${rel}`);
            renameSync(temp, dest);
            touchedDirs.add(dirname(dest));
            tempCreated = false;
            opts.atomic.afterTemp?.(temp);
          } catch (err) {
            if (tempCreated && removeOwnedTempSync(temp, tempDev, tempIno)) {
              opts.atomic.discardTemp?.(temp);
            }
            throw err;
          }
        } else {
          symlinkSync(rawLink, dest);
          touchedDirs.add(dirname(dest));
        }
        created.push(dest);
        entries++;
        if (entries % 64 === 0) await yieldEventLoop();
        continue;
      }
      if (pathExists(dest)) throw new Error(`refusing to overwrite existing path: ${rel}`);
      await ensureParents(rel);
      const fileMode = (mode & 0o777) || 0o644;
      if (opts.atomic && syncMode !== "per-file") {
        const dataPos = position;
        await skipData(size);
        pendingFiles.push({
          rel,
          dest,
          fileMode,
          archiveMode: (mode & 0o7777) || 0o644,
          size,
          typeflag,
          dataPos,
          sparseRealSize,
          sparseMap,
        });
        entries++;
        if (pendingFiles.length >= batchSize) await flushPendingFiles();
        if (entries % 64 === 0) await yieldEventLoop();
        continue;
      }
      let tempPath = "";
      let fh: Awaited<ReturnType<typeof open>>;
      if (opts.atomic) {
        for (let attempt = 0; ; attempt++) {
          tempPath = moveTempPathFor(dest, opts.atomic.moveID);
          opts.atomic.beforeTemp(tempPath);
          try {
            fh = await open(tempPath, "wx", fileMode);
            break;
          } catch (err) {
            opts.atomic.discardTemp?.(tempPath);
            if (isExistsError(err) && attempt + 1 < MAX_TEMP_ATTEMPTS) continue;
            throw err;
          }
        }
      } else {
        fh = await open(dest, "wx", fileMode);
      }
      let finalized = false;
      let tempCreated = !!opts.atomic;
      let tempDev = 0;
      let tempIno = 0;
      try {
        if (opts.atomic) {
          const st = await fh.stat();
          tempDev = st.dev;
          tempIno = st.ino;
          opts.atomic.createdTemp?.(tempPath, tempDev, tempIno);
        }
        const chunk = new Uint8Array(1024 * 1024);
        if (typeflag === "S") {
          const map = sparseMap ?? [];
          const mapBytes = map.reduce((sum, e) => sum + e.length, 0);
          if (mapBytes !== size) throw new Error("invalid sparse tar entry size");
          await fh.truncate(sparseRealSize);
          let remaining = size;
          for (const extent of map) {
            let extRemaining = extent.length;
            let extPos = extent.offset;
            while (extRemaining > 0) {
              throwIfAborted(opts.signal);
              const chunkSize = Math.min(chunk.length, extRemaining);
              const { bytesRead } = await handle.read(chunk, 0, chunkSize, position);
              if (bytesRead <= 0) throw new Error("truncated tar entry data");
              let written = 0;
              while (written < bytesRead) {
                const res = await fh.write(chunk, written, bytesRead - written, extPos + written);
                if (res.bytesWritten <= 0) throw new Error("could not write extracted file");
                written += res.bytesWritten;
              }
              position += bytesRead;
              extPos += bytesRead;
              extRemaining -= bytesRead;
              remaining -= bytesRead;
              totalBytes += bytesRead;
              opts.onBytes?.(totalBytes);
              await yieldEventLoop();
            }
          }
          if (remaining !== 0) throw new Error("truncated tar entry data");
        } else {
          let remaining = size;
          while (remaining > 0) {
            throwIfAborted(opts.signal);
            const chunkSize = Math.min(chunk.length, remaining);
            const { bytesRead } = await handle.read(chunk, 0, chunkSize, position);
            if (bytesRead <= 0) throw new Error("truncated tar entry data");
            let written = 0;
            while (written < bytesRead) {
              const res = await fh.write(chunk, written, bytesRead - written);
              if (res.bytesWritten <= 0) throw new Error("could not write extracted file");
              written += res.bytesWritten;
            }
            position += bytesRead;
            remaining -= bytesRead;
            totalBytes += bytesRead;
            opts.onBytes?.(totalBytes);
            await yieldEventLoop();
          }
        }
        const pad = (512 - (size % 512)) % 512;
        if (pad) position += pad;
        if (position > fileSize) throw new Error("truncated tar padding");
        chmodSync(opts.atomic ? tempPath : dest, (mode & 0o7777) || 0o644);
        if (syncMode === "per-file") await fh.sync();
        await fh.close();
        finalized = true;
        if (opts.atomic) {
          if (pathExists(dest)) throw new Error(`refusing to overwrite existing path: ${rel}`);
          renameSync(tempPath, dest);
          touchedDirs.add(dirname(dest));
          tempCreated = false;
        } else {
          touchedDirs.add(dirname(dest));
          if (syncMode === "batch") nonAtomicBatchFiles.push(dest);
        }
        created.push(dest);
      } catch (err) {
        if (!finalized) await fh.close().catch(() => undefined);
        if (opts.atomic && tempCreated && removeOwnedTempSync(tempPath, tempDev, tempIno)) {
          opts.atomic.discardTemp?.(tempPath);
        }
        throw err;
      }
      if (opts.atomic) opts.atomic.afterTemp?.(tempPath);
      entries++;
      if (entries % 64 === 0) await yieldEventLoop();
    }
    await flushPendingFiles();
    if (!opts.atomic && syncMode === "batch" && nonAtomicBatchFiles.length > 0) {
      await fsyncPathsInParallel(nonAtomicBatchFiles, { concurrency: 64, signal: opts.signal });
    }
  } catch (err) {
    await handle.close().catch(() => undefined);
    removeCreated(created);
    throw err;
  }
  await handle.close().catch(() => undefined);
  if (!deferDirModes) {
    const finalEntries = [...dirFinalModes.entries()].sort(
      (a, b) => b[0].split("/").length - a[0].split("/").length || b[0].localeCompare(a[0]),
    );
    for (const [dir, mode] of finalEntries) {
      try {
        const st = lstatSync(dir);
        if (st.isDirectory() && !st.isSymbolicLink() && (st.mode & 0o7777) !== mode) chmodSync(dir, mode);
      } catch {
        /* absent */
      }
    }
    fsyncDirectoriesSync(touchedDirs);
  }
  return {
    created,
    explicitDirs,
    dirFinalModes: Object.fromEntries(dirFinalModes),
    touchedDirs: [...touchedDirs],
    entries,
    bytes: totalBytes,
  };
}

/** Remove created files/symlinks first, then directories only if still empty. */
export function removeCreated(created: string[]): void {
  for (let i = created.length - 1; i >= 0; i--) {
    const p = created[i]!;
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    try {
      if (st.isDirectory()) rmdirSync(p);
      else rmSync(p, { force: true });
    } catch {
      /* best effort: a non-empty directory keeps files somebody else added */
    }
  }
}
