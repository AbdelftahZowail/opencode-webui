/**
 * Atomic checkout writes for machine moves. Every write into a user's
 * checkout goes to a sibling temp file (recorded in the move journal before
 * it is created), is fsynced, and is renamed into place so a crash leaves
 * either the old complete file or the new complete file. Rename replaces a
 * symlink target itself and never follows it; replacing a hardlinked file
 * breaks the hardlink and leaves the other links on the old inode.
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export const MOVE_TEMP_PREFIX = ".webui-move-tmp-";

/** Exact generated temp name: prefix + short 8-char tag or move tag + 16 hex + .tmp. */
const MOVE_TEMP_NAME_RE = /^\.webui-move-tmp-(?:[A-Za-z0-9_-]{8}|mov_[A-Za-z0-9_-]{8,64})-[0-9a-f]{16}\.tmp$/;

function tempTag(moveID: string): string {
  return moveID.replace(/[^A-Za-z0-9_-]/g, "_");
}

/** True only for names in the exact generated move temp-file form. */
export function isMoveTempName(name: string): boolean {
  return MOVE_TEMP_NAME_RE.test(name);
}

export function isMoveTempPathForMove(absPath: string, moveID: string): boolean {
  const name = basename(absPath);
  const tag = tempTag(moveID).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${MOVE_TEMP_PREFIX.replace(/\./g, "\\.")}${tag}-[0-9a-f]{16}\\.tmp$`).test(name);
}

export function moveTempPathFor(targetAbs: string, moveID: string): string {
  return join(
    dirname(targetAbs),
    `${MOVE_TEMP_PREFIX}${tempTag(moveID)}-${randomBytes(8).toString("hex")}.tmp`,
  );
}

/**
 * Remove a temp entry only while it is still the exact inode this helper
 * created. Never removes a directory or a replaced file.
 */
export function removeOwnedTempSync(temp: string, dev: number, ino: number): boolean {
  try {
    const st = lstatSync(temp);
    if (st.isDirectory() && !st.isSymbolicLink()) return false;
    if (!st.isFile() && !st.isSymbolicLink()) return false;
    if (st.dev !== dev || st.ino !== ino) return false;
    unlinkSync(temp);
    return true;
  } catch {
    return false;
  }
}

export interface SyncTempHooks {
  /** Called before the temp path is created (record it durably first); linkTarget is set for symlinks. */
  beforeTemp: (tempPath: string, linkTarget?: string) => void;
  /** Called after an exclusive create succeeded, with the created inode. */
  createdTemp?: (tempPath: string, dev: number, ino: number) => void;
  /** Called when a temp attempt is abandoned (journal record removed, never deletes a file). */
  discardTemp?: (tempPath: string) => void;
  /** Called after the temp path was renamed into its target. */
  afterTemp?: (tempPath: string) => void;
  /** Batch variants: record many temp paths / inodes durably in one journal write. */
  beforeTemps?: (tempPaths: string[]) => void;
  createdTemps?: (entries: Array<{ path: string; dev: number; ino: number }>) => void;
  afterTemps?: (tempPaths: string[]) => void;
}

const MAX_TEMP_ATTEMPTS = 32;

function isExistsError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === "EEXIST";
}

export function writeBytesAtomicSync(
  destAbs: string,
  moveID: string,
  data: Uint8Array | string,
  mode: number,
  hooks: SyncTempHooks,
): void {
  const buf = typeof data === "string" ? new TextEncoder().encode(data) : data;
  for (let attempt = 0; ; attempt++) {
    const temp = moveTempPathFor(destAbs, moveID);
    hooks.beforeTemp(temp);
    let fd = -1;
    try {
      fd = openSync(temp, "wx", mode);
    } catch (err) {
      hooks.discardTemp?.(temp);
      if (isExistsError(err) && attempt + 1 < MAX_TEMP_ATTEMPTS) continue;
      throw err;
    }
    let created = true;
    let dev = 0;
    let ino = 0;
    try {
      const st = fstatSync(fd);
      dev = st.dev;
      ino = st.ino;
      hooks.createdTemp?.(temp, dev, ino);
      let off = 0;
      while (off < buf.byteLength) {
        const n = writeSync(fd, buf, off, buf.byteLength - off);
        if (n <= 0) throw new Error("short write to move temp file");
        off += n;
      }
      chmodSync(temp, mode);
      fsyncSync(fd);
      closeSync(fd);
      fd = -1;
      renameSync(temp, destAbs);
      created = false;
      hooks.afterTemp?.(temp);
      return;
    } catch (err) {
      if (fd >= 0) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      if (created && removeOwnedTempSync(temp, dev, ino)) hooks.discardTemp?.(temp);
      throw err;
    }
  }
}

export function copyFileAtomicSync(
  srcAbs: string,
  destAbs: string,
  moveID: string,
  mode: number,
  hooks: SyncTempHooks,
): void {
  let inFd = -1;
  try {
    inFd = openSync(srcAbs, "r");
    for (let attempt = 0; ; attempt++) {
      const temp = moveTempPathFor(destAbs, moveID);
      hooks.beforeTemp(temp);
      let outFd = -1;
      try {
        outFd = openSync(temp, "wx", mode);
      } catch (err) {
        hooks.discardTemp?.(temp);
        if (isExistsError(err) && attempt + 1 < MAX_TEMP_ATTEMPTS) continue;
        throw err;
      }
      let created = true;
      let dev = 0;
      let ino = 0;
      try {
        const st = fstatSync(outFd);
        dev = st.dev;
        ino = st.ino;
        hooks.createdTemp?.(temp, dev, ino);
        const buf = Buffer.allocUnsafe(1024 * 1024);
        for (;;) {
          const n = readSync(inFd, buf, 0, buf.length, null);
          if (n <= 0) break;
          let off = 0;
          while (off < n) {
            const w = writeSync(outFd, buf, off, n - off);
            if (w <= 0) throw new Error("short write to move temp file");
            off += w;
          }
        }
        chmodSync(temp, mode);
        fsyncSync(outFd);
        closeSync(outFd);
        outFd = -1;
        renameSync(temp, destAbs);
        created = false;
        hooks.afterTemp?.(temp);
        return;
      } catch (err) {
        if (outFd >= 0) {
          try { closeSync(outFd); } catch { /* ignore */ }
        }
        if (created && removeOwnedTempSync(temp, dev, ino)) hooks.discardTemp?.(temp);
        throw err;
      }
    }
  } finally {
    if (inFd >= 0) {
      try { closeSync(inFd); } catch { /* ignore */ }
    }
  }
}

export function symlinkAtomicSync(
  destAbs: string,
  target: string,
  moveID: string,
  hooks: SyncTempHooks,
): void {
  for (let attempt = 0; ; attempt++) {
    const temp = moveTempPathFor(destAbs, moveID);
    hooks.beforeTemp(temp, target);
    try {
      symlinkSync(target, temp);
    } catch (err) {
      hooks.discardTemp?.(temp);
      if (isExistsError(err) && attempt + 1 < MAX_TEMP_ATTEMPTS) continue;
      throw err;
    }
    let created = true;
    let dev = 0;
    let ino = 0;
    try {
      const st = lstatSync(temp);
      dev = st.dev;
      ino = st.ino;
      hooks.createdTemp?.(temp, dev, ino);
      renameSync(temp, destAbs);
      created = false;
      hooks.afterTemp?.(temp);
      return;
    } catch (err) {
      if (created && removeOwnedTempSync(temp, dev, ino)) hooks.discardTemp?.(temp);
      throw err;
    }
  }
}
