/**
 * Reading one shared file unit (extension, plugin, skill, command or theme):
 * the single walker, hashing rule and requirement extraction used for
 * publishing, verifying a received archive and restoring a backup.
 */

import { createHash } from "node:crypto";
import { readFileSync, type Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  MAX_FILE_ITEM_FILES,
  MAX_FILE_ITEM_FILE_BYTES,
  fileItemIgnoredDirReason,
  fileItemSkippedFileReason,
  normalizeFileItemMode,
  normalizeRequirementsField,
  type ExtFileKind,
  type FileItemEntry,
  type FileItemRequirements,
  type FileItemSkipped,
  type FileItemValue,
} from "./contract";
import { hashFile } from "../machines/moveFiles";
import { canonicalExtensionManifest, readExtensionManifest } from "../userExtensions";

export const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** Small JSON object reader (null when absent or not an object). */
export function readJson(path: string): Record<string, unknown> | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export const FOLDER_KINDS = new Set<ExtFileKind>(["extension", "skill", "plugin"]);

export interface Walk {
  files: FileItemEntry[];
  skipped: FileItemSkipped[];
  dirs: string[];
  /** Newest mtime/ctime seen. */
  newest: number;
  manifest: Record<string, unknown> | null;
  manifestUnreadable: boolean;
}

export function platformName(raw: string): string {
  const p = raw.trim().toLowerCase();
  if (p === "macos" || p === "osx" || p === "mac") return "darwin";
  if (p === "windows" || p === "win") return "win32";
  return p;
}

export function valueHash(kind: ExtFileKind, name: string, files: FileItemEntry[]): string {
  return sha256(
    JSON.stringify({
      format: 1,
      kind,
      name,
      files: files.map((f) => ({
        path: f.path,
        sha256: f.sha256,
        size: f.size,
        mode: normalizeFileItemMode(f.mode),
      })),
    }),
  );
}

/** The 3.6.0 hash included raw permission bits; accept old received manifests. */
function legacyValueHash(kind: ExtFileKind, name: string, files: FileItemEntry[]): string {
  return sha256(
    JSON.stringify({
      format: 1,
      kind,
      name,
      files: files.map((f) => ({ path: f.path, sha256: f.sha256, size: f.size, mode: f.mode })),
    }),
  );
}

/** Validate an item manifest and normalize its file modes to 0644/0755. */
export function normalizeFileItemValue(
  kind: ExtFileKind,
  name: string,
  value: FileItemValue,
): FileItemValue | null {
  const files = value.files.map((f) => ({ ...f, mode: normalizeFileItemMode(f.mode) }));
  const canonical = valueHash(kind, name, files);
  if (value.hash !== canonical && value.hash !== legacyValueHash(kind, name, value.files)) return null;
  // Keep the stored hash (an old peer can still serve the archive by it);
  // comparisons use valueHash() over the normalized files.
  return { ...value, files };
}

export function singleFileName(kind: ExtFileKind, name: string): string {
  return kind === "command" ? `${name}.md` : `${name}.json`;
}

export async function walkUnit(kind: ExtFileKind, name: string, abs: string): Promise<Walk> {
  const out: Walk = { files: [], skipped: [], dirs: [], newest: 0, manifest: null, manifestUnreadable: false };
  const skip = (path: string, reason: string): void => void out.skipped.push({ path, reason });
  const note = (st: Stats): void => void (out.newest = Math.max(out.newest, st.mtimeMs, st.ctimeMs));

  const addFile = async (file: string, rel: string, st: Stats): Promise<void> => {
    note(st);
    const reason =
      fileItemSkippedFileReason(kind, rel) ??
      (out.files.length >= MAX_FILE_ITEM_FILES
        ? "too many files"
        : st.size > MAX_FILE_ITEM_FILE_BYTES
          ? "over 20 MB"
          : null);
    if (reason) return skip(rel, reason);
    try {
      let digest: string;
      let size = st.size;
      if (kind === "extension" && rel === "manifest.json") {
        const read = readExtensionManifest(dirname(file));
        if (read.status !== "ok") {
          out.manifestUnreadable = true;
          return;
        }
        out.manifest = read.manifest;
        const bytes = new TextEncoder().encode(canonicalExtensionManifest(read.manifest));
        digest = sha256(bytes);
        size = bytes.byteLength;
      } else {
        digest = await hashFile(file);
      }
      out.files.push({ path: rel, sha256: digest, size, mode: normalizeFileItemMode(st.mode) });
    } catch {
      skip(rel, "unreadable file");
    }
  };

  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > 20) return skip(prefix, "too deep");
    let entries;
    try {
      note(await lstat(dir));
      entries = await readdir(dir);
    } catch {
      return skip(prefix || ".", "unreadable directory");
    }
    out.dirs.push(dir);
    for (const entry of entries.sort((a, b) => a.localeCompare(b))) {
      const rel = prefix ? `${prefix}/${entry}` : entry;
      const child = join(dir, entry);
      let st: Stats;
      try {
        st = await lstat(child);
      } catch {
        skip(rel, "unreadable entry");
        continue;
      }
      if (st.isSymbolicLink()) skip(rel, "symlink");
      else if (st.isDirectory()) {
        const ignored = fileItemIgnoredDirReason(entry);
        if (ignored) skip(`${rel}/`, ignored);
        else await walk(child, rel, depth + 1);
      } else if (st.isFile()) await addFile(child, rel, st);
      else skip(rel, "not a regular file");
    }
  };

  if (FOLDER_KINDS.has(kind)) await walk(abs, "", 0);
  else await addFile(abs, singleFileName(kind, name), await lstat(abs));
  out.files.sort((a, b) => a.path.localeCompare(b.path));
  out.skipped.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

export function requirementsOf(kind: ExtFileKind, abs: string, walk: Walk): FileItemRequirements | undefined {
  let raw: Record<string, unknown> | null = null;
  const req: FileItemRequirements = {};
  if (kind === "extension" && walk.manifest) {
    raw = walk.manifest;
    Object.assign(req, normalizeRequirementsField(raw.requires));
    const platforms = [raw.platforms ?? raw.platform].flat();
    if (platforms.length > 0 && platforms.every((x) => typeof x === "string")) req.platforms = platforms as string[];
  } else if (kind === "plugin" && (raw = readJson(join(abs, "package.json")))) {
    if (Array.isArray(raw.os) && raw.os.every((x) => typeof x === "string")) req.platforms = raw.os as string[];
    Object.assign(req, normalizeRequirementsField(raw.requirements));
  }
  return Object.keys(req).length > 0 ? req : undefined;
}

export function declaresDependencies(dir: string): boolean {
  const pkg = readJson(join(dir, "package.json"));
  return ["dependencies", "optionalDependencies", "peerDependencies"].some((key) => {
    const deps = pkg?.[key];
    return !!deps && typeof deps === "object" && Object.keys(deps).length > 0;
  });
}

