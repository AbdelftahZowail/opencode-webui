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
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export const MOVE_TEMP_PREFIX = ".webui-move-tmp-";

function tempTag(moveID: string): string {
  return moveID.replace(/[^A-Za-z0-9_-]/g, "_");
}

export function isMoveTempName(name: string): boolean {
  return name.startsWith(MOVE_TEMP_PREFIX);
}

export function isMoveTempPathForMove(absPath: string, moveID: string): boolean {
  const name = basename(absPath);
  return name.startsWith(`${MOVE_TEMP_PREFIX}${tempTag(moveID)}-`) && name.endsWith(".tmp");
}

export function moveTempPathFor(targetAbs: string, moveID: string): string {
  return join(
    dirname(targetAbs),
    `${MOVE_TEMP_PREFIX}${tempTag(moveID)}-${randomBytes(8).toString("hex")}.tmp`,
  );
}

export interface SyncTempHooks {
  /** Called before the temp path is created (record it durably first). */
  beforeTemp: (tempPath: string) => void;
  /** Called after the temp path was renamed into its target. */
  afterTemp?: (tempPath: string) => void;
}

function cleanupTemp(temp: string): void {
  try {
    const st = lstatSync(temp);
    if (st.isDirectory() && !st.isSymbolicLink()) rmdirSync(temp);
    else unlinkSync(temp);
  } catch {
    /* absent */
  }
}

function finishSuccess(temp: string, hooks: SyncTempHooks): void {
  hooks.afterTemp?.(temp);
}

function failCleanup(temp: string): void {
  cleanupTemp(temp);
}

export function writeBytesAtomicSync(
  destAbs: string,
  moveID: string,
  data: Uint8Array | string,
  mode: number,
  hooks: SyncTempHooks,
): void {
  const temp = moveTempPathFor(destAbs, moveID);
  hooks.beforeTemp(temp);
  let fd = -1;
  try {
    fd = openSync(temp, "wx", mode);
    const buf = typeof data === "string" ? new TextEncoder().encode(data) : data;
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
    finishSuccess(temp, hooks);
  } catch (err) {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    failCleanup(temp);
    throw err;
  }
}

export function copyFileAtomicSync(
  srcAbs: string,
  destAbs: string,
  moveID: string,
  mode: number,
  hooks: SyncTempHooks,
): void {
  const temp = moveTempPathFor(destAbs, moveID);
  hooks.beforeTemp(temp);
  let inFd = -1;
  let outFd = -1;
  try {
    inFd = openSync(srcAbs, "r");
    outFd = openSync(temp, "wx", mode);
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
    closeSync(inFd);
    inFd = -1;
    renameSync(temp, destAbs);
    finishSuccess(temp, hooks);
  } catch (err) {
    if (outFd >= 0) {
      try { closeSync(outFd); } catch { /* ignore */ }
    }
    if (inFd >= 0) {
      try { closeSync(inFd); } catch { /* ignore */ }
    }
    failCleanup(temp);
    throw err;
  }
}

export function symlinkAtomicSync(
  destAbs: string,
  target: string,
  moveID: string,
  hooks: SyncTempHooks,
): void {
  const temp = moveTempPathFor(destAbs, moveID);
  hooks.beforeTemp(temp);
  try {
    symlinkSync(target, temp);
    renameSync(temp, destAbs);
    finishSuccess(temp, hooks);
  } catch (err) {
    failCleanup(temp);
    throw err;
  }
}
