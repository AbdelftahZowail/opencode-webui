/**
 * File movement helpers: safe tar read/write, path validation, directory
 * walks for non-git folders and ignored files, and exclusive copy helpers.
 * No shell, no tar binary — incoming archives are validated entry by entry.
 */

import { lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmdirSync, rmSync, symlinkSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

export const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".nuxt",
  ".cache",
  ".turbo",
  ".parcel-cache",
  ".svelte-kit",
  ".angular",
  ".gradle",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  "coverage",
  "out",
]);

export const MAX_IGNORED_FILE_BYTES = 1024 * 1024;
export const MAX_IGNORED_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_NONGIT_BYTES = 500 * 1024 * 1024;

export interface SkippedItem {
  path: string;
  reason: string;
}

export interface ArchiveEntry {
  abs: string;
  /** POSIX path relative to the archive root. */
  name: string;
}

export function isEnvName(name: string): boolean {
  return name.startsWith(".env");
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
  includeEnv: boolean;
  limitBytes?: number;
  skipDirs?: Set<string>;
}

/** Walk a directory for archiving, skipping unsafe symlinks and special files. */
export function walkDirectoryForArchive(opts: WalkOptions): WalkResult {
  const root = resolve(opts.root);
  const skipDirs = opts.skipDirs ?? SKIP_DIRS;
  const entries: ArchiveEntry[] = [];
  const skipped: SkippedItem[] = [];
  let totalBytes = 0;

  const visit = (dir: string, rel: string): void => {
    let list;
    try {
      list = readdirSync(dir, { withFileTypes: true });
    } catch {
      skipped.push({ path: rel || ".", reason: "unreadable directory" });
      return;
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of list) {
      const name = ent.name;
      const abs = join(dir, name);
      const childRel = rel === "" ? name : `${rel}/${name}`;
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        skipped.push({ path: childRel, reason: "unreadable entry" });
        continue;
      }
      if (st.isSymbolicLink()) {
        let target: string;
        try {
          target = readlinkSync(abs);
        } catch {
          skipped.push({ path: childRel, reason: "unreadable symlink" });
          continue;
        }
        const bad =
          target === "" ||
          target.includes("\0") ||
          target.startsWith("/") ||
          target.split(/[\\/]/).includes("..") ||
          !isInside(root, resolve(dirname(abs), target));
        if (bad) {
          skipped.push({ path: childRel, reason: "symlink escapes the moved directory" });
          continue;
        }
        entries.push({ abs, name: childRel });
        continue;
      }
      if (st.isDirectory()) {
        if (skipDirs.has(name)) {
          skipped.push({ path: childRel, reason: "dependency/build/cache directory" });
          continue;
        }
        entries.push({ abs, name: childRel });
        visit(abs, childRel);
        continue;
      }
      if (!st.isFile()) {
        skipped.push({ path: childRel, reason: "not a regular file" });
        continue;
      }
      if (!opts.includeEnv && isEnvName(name)) {
        skipped.push({ path: childRel, reason: "needs an encrypted link" });
        continue;
      }
      totalBytes += st.size;
      if (opts.limitBytes !== undefined && totalBytes > opts.limitBytes) {
        throw new Error(`directory exceeds the ${Math.floor(opts.limitBytes / (1024 * 1024))} MB limit`);
      }
      entries.push({ abs, name: childRel });
    }
  };
  visit(root, "");
  return { entries, skipped, totalBytes };
}

/** Rough byte estimate for preflight disk checks. */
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
      if (SKIP_DIRS.has(name)) continue;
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

function octal(value: number, width: number): string {
  const s = Math.max(0, Math.floor(value)).toString(8);
  if (s.length > width - 1) return s.slice(-(width - 1));
  return s.padStart(width - 1, "0") + "\0";
}

const UTF8_ENCODER = new TextEncoder();

/** Longest valid UTF-8 prefix of `str` whose encoded size is <= max bytes. */
function truncateUtf8(str: string, max: number): string {
  const bytes = UTF8_ENCODER.encode(str);
  if (bytes.byteLength <= max) return str;
  let end = max;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(bytes.subarray(0, end));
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
  put(100, octal(mode & 0o7777, 8), 8);
  put(108, octal(0, 8), 8);
  put(116, octal(0, 8), 8);
  put(124, octal(size, 12), 12);
  put(136, octal(mtime, 12), 12);
  put(148, "        ", 8);
  buf[156] = type.charCodeAt(0);
  put(157, linkname, 100);
  put(257, "ustar", 6);
  put(263, "00", 2);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += buf[i]!;
  const chk = sum.toString(8).padStart(6, "0") + "\0 ";
  put(148, chk, 8);
  return buf;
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

export interface WriteTarOptions {
  mtime?: number;
}

/** Write a tar archive from explicit file/dir/symlink entries. */
export async function writeTarFile(outPath: string, entries: ArchiveEntry[], opts: WriteTarOptions = {}): Promise<number> {
  const handle = await open(outPath, "w", 0o600);
  let bytes = 0;
  const write = async (data: Uint8Array): Promise<void> => {
    if (data.byteLength === 0) return;
    let written = 0;
    while (written < data.byteLength) {
      const res = await handle.write(data, written, data.byteLength - written, null);
      if (res.bytesWritten <= 0) throw new Error("could not write tar archive");
      written += res.bytesWritten;
      bytes += res.bytesWritten;
    }
  };
  const mtime = opts.mtime ?? Math.floor(Date.now() / 1000);
  let completed = false;
  try {
    for (const entry of entries) {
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
        await write(hdr);
        if (type === "0") {
          const buf = new Uint8Array(64 * 1024);
          let remaining = fileSize;
          while (remaining > 0) {
            const { bytesRead } = await fh!.read(buf, 0, Math.min(buf.length, remaining), null);
            if (bytesRead <= 0) {
              throw new Error(
                `source file truncated while archiving: ${entry.name} (expected ${fileSize} bytes, read ${fileSize - remaining})`,
              );
            }
            await write(buf.subarray(0, bytesRead));
            remaining -= bytesRead;
          }
          const probe = new Uint8Array(1);
          const extra = await fh!.read(probe, 0, 1, null);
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
      } finally {
        if (fh) await fh.close().catch(() => undefined);
      }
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

function parsePax(data: Uint8Array): { path?: string; linkpath?: string } {
  const out: { path?: string; linkpath?: string } = {};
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
    }
    pos = end;
  }
  return out;
}

export interface ExtractResult {
  created: string[];
  entries: number;
}

/**
 * Transactional safe extraction: validates every incoming path/link before
 * touching disk and refuses to overwrite anything. On failure removes only
 * entries created during this extraction.
 */
export async function extractTarSafely(tarPath: string, destRoot: string): Promise<ExtractResult> {
  const root = resolve(destRoot);
  const created: string[] = [];
  let handle;
  try {
    handle = await open(tarPath, "r");
  } catch (err) {
    throw new Error(`cannot open archive: ${err instanceof Error ? err.message : String(err)}`);
  }
  let position = 0;
  const fileSize = (await handle.stat()).size;
  const block = new Uint8Array(512);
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
  const ensureParents = (rel: string): void => {
    const parts = rel.split("/");
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = join(cur, parts[i]!);
      let st;
      try {
        st = lstatSync(cur);
      } catch {
        mkdirSync(cur, { mode: 0o755 });
        created.push(cur);
        continue;
      }
      if (st.isSymbolicLink()) throw new Error("tar entry traverses a symlink");
      if (!st.isDirectory()) throw new Error("tar entry parent is not a directory");
    }
  };

  let longName: string | null = null;
  let longLink: string | null = null;
  let pax: { path?: string; linkpath?: string } | null = null;
  let entries = 0;
  try {
    for (;;) {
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
        // A second zero block ends the archive; tolerate EOF right after.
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
      const size = parseOctalOrBase256(hdr, 124, 12);
      const mode = parseOctalOrBase256(hdr, 100, 8);
      if (typeflag === "L") {
        const data = await readData(size);
        if (data.byteLength > 64 * 1024) throw new Error("tar long name too long");
        longName = new TextDecoder().decode(data).replace(/\0+$/, "");
        continue;
      }
      if (typeflag === "K") {
        const data = await readData(size);
        if (data.byteLength > 64 * 1024) throw new Error("tar long link too long");
        longLink = new TextDecoder().decode(data).replace(/\0+$/, "");
        continue;
      }
      if (typeflag === "x") {
        const data = await readData(size);
        if (data.byteLength > 256 * 1024) throw new Error("tar PAX header too long");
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
      longName = null;
      longLink = null;
      pax = null;
      const rel = safeRelativePath(rawName, { allowEmpty: typeflag === "5" ? true : false });
      if (rel === null) throw new Error(`unsafe path in tar: ${rawName.slice(0, 80)}`);
      if (typeflag !== "0" && typeflag !== "\0" && typeflag !== "5" && typeflag !== "2") {
        throw new Error(`unsupported tar entry type: ${typeflag}`);
      }
      if (rel === "" && typeflag !== "5") throw new Error("empty tar entry path");
      const dest = rel === "" ? root : resolve(root, rel);
      if (!isInside(root, dest) || dest === root && typeflag !== "5") throw new Error("tar path escapes destination");
      if (typeflag === "5") {
        if (size !== 0) await skipData(size);
        if (rel === "" || pathExists(dest)) throw new Error(`refusing to overwrite existing path: ${rel}`);
        ensureParents(rel);
        mkdirSync(dest, { mode: (mode & 0o777) || 0o755 });
        created.push(dest);
        entries++;
        continue;
      }
      if (typeflag === "2") {
        if (size !== 0) await skipData(size);
        if (pathExists(dest)) throw new Error(`refusing to overwrite existing path: ${rel}`);
        if (rawLink === "" || rawLink.includes("\0") || rawLink.startsWith("/")) throw new Error("unsafe symlink target");
        if (rawLink.replace(/\\/g, "/").split("/").includes("..")) throw new Error("symlink target contains ..");
        const resolvedLink = resolve(dirname(dest), rawLink);
        if (!isInside(root, resolvedLink) || resolvedLink === root) throw new Error("symlink escapes destination");
        ensureParents(rel);
        symlinkSync(rawLink, dest);
        created.push(dest);
        entries++;
        continue;
      }
      if (pathExists(dest)) throw new Error(`refusing to overwrite existing path: ${rel}`);
      ensureParents(rel);
      if (size > 1024 * 1024 * 1024) throw new Error("tar entry too large");
      const fh = await open(dest, "wx", (mode & 0o777) || 0o644);
      created.push(dest);
      try {
        const chunk = new Uint8Array(64 * 1024);
        let remaining = size;
        while (remaining > 0) {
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
        }
        const pad = (512 - (size % 512)) % 512;
        if (pad) position += pad;
        if (position > fileSize) throw new Error("truncated tar padding");
      } finally {
        await fh.close();
      }
      entries++;
    }
  } catch (err) {
    await handle.close().catch(() => undefined);
    removeCreated(created);
    throw err;
  }
  await handle.close().catch(() => undefined);
  return { created, entries };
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
