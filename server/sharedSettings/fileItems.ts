/**
 * Shared file items (step 2): extensions, skills, plugins, commands and
 * custom themes. One folder/file is one item in the sharedSettings store
 * (prefix `extfile.<kind>.<name>`), carrying a manifest of file hashes; the
 * bytes travel over the encrypted machine link as a validated tar archive.
 * Extension on/off state is a separate `ext.enabled.<id>` item.
 *
 * Never copied: node_modules, .git, build output, extension config/state,
 * .env*, key files, symlinks and files over 20 MB (listed as "not sent").
 * Replacements are staged beside the target and renamed only after the whole
 * archive validates; the previous unit is kept in the last 5 backups.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  MAX_FILE_ITEM_FILES,
  MAX_FILE_ITEM_FILE_BYTES,
  MAX_FILE_ITEM_TOTAL_BYTES,
  extEnabledItemId,
  extFileItemId,
  fileItemIgnoredDirReason,
  fileItemSkippedFileReason,
  isFileItemPathExcluded,
  isSafeFileItemRelPath,
  normalizeRequirementsField,
  parseExtEnabledItemId,
  parseExtFileItemId,
  validateFileItemValue,
  type ExtFileKind,
  type FileItemEntry,
  type FileItemRequirements,
  type FileItemSkipped,
  type FileItemValue,
  type SharedFileItemStatus,
  type SharedFilesStatus,
} from "./contract";
import { SharedItemValidationError } from "./merge";
import type { SharedDirectPeer, SharedPeerLinkInfo } from "./sync";
import type { SharedItem } from "./store";
import {
  copyFileStreaming,
  extractTarSafely,
  hashFile,
  pathExists,
  resolveInside,
  writeTarFile,
  type ArchiveEntry,
} from "../machines/moveFiles";
import { writeBytesAtomicSync } from "../machines/moveAtomic";
import {
  gitCheckIgnored,
  gitIsTracked,
  gitRemoteIdentity,
  gitRepoRoot,
  gitRun,
} from "../machines/moveGit";

const FOLDER_KINDS = new Set<ExtFileKind>(["extension", "skill", "plugin"]);
const MAX_BACKUPS = 5;
const TMP_PREFIX = ".webui-shared-files-";
const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

export interface FileItemsConfig {
  configDir: string;
  extensionDir?: string;
  scanIntervalMs?: number;
  autoStart?: boolean;
  platform?: string;
  applyExtensionEnabled?: (extId: string, enabled: boolean) => void | Promise<void>;
}

export interface FileItemsManager {
  onItemsChanged: (keys: string[], senderId?: string) => void;
  onPeerLink: (peerId: string) => void;
  getStatusPayload: () => SharedFilesStatus;
  scanNow: () => Promise<SharedFilesStatus>;
  setReplaceGit: (replaceGit: boolean) => Promise<SharedFilesStatus>;
  installDependencies: (itemId: string) => Promise<{ ok: boolean; output?: string; error?: string }>;
  applyNow: (itemId: string) => Promise<void>;
  handlePeerFile: (senderId: string, url: URL) => Promise<Response>;
  start: () => void;
  waitApplyIdle: () => Promise<void>;
}

export interface FileItemsDeps extends FileItemsConfig {
  stateFile: string;
  selfId: () => string;
  selfName?: () => string;
  listDirectPeers: () => SharedDirectPeer[];
  getPeerLinkInfo: (peerId: string) => SharedPeerLinkInfo;
  peerRequest: (peerId: string, method: string, path: string, body?: string) => Promise<Response>;
  getItems: () => Record<string, SharedItem>;
  putItem: (id: string, value: unknown, opts?: { localOnly?: boolean }) => SharedItem;
  deleteItem: (id: string) => SharedItem;
  notifyRefresh: () => void;
}

interface LocalState {
  present: boolean;
  hash: string | null;
}

interface BackupEntry {
  hash: string;
  kind: ExtFileKind;
  name: string;
  at: number;
  folder: boolean;
}

interface PendingSwap {
  target: string;
  oldPath: string;
  newPath: string;
}

interface FileMeta {
  v: 1;
  replaceGit: boolean;
  local: Record<string, LocalState>;
  gitTracked: Record<string, boolean>;
  gitIgnored: Record<string, boolean>;
  git: { repo: string | null; hasRemote: boolean };
  backups: Record<string, BackupEntry[]>;
  appliedHash: Record<string, string>;
  error: Record<string, string>;
  restartNeeded: Record<string, boolean>;
  pendingSwap?: PendingSwap | null;
}

function emptyMeta(): FileMeta {
  return {
    v: 1,
    replaceGit: false,
    local: {},
    gitTracked: {},
    gitIgnored: {},
    git: { repo: null, hasRemote: false },
    backups: {},
    appliedHash: {},
    error: {},
    restartNeeded: {},
    pendingSwap: null,
  };
}

function sha256Bytes(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function normalizePlatformName(raw: string): string {
  const p = raw.trim().toLowerCase();
  if (p === "macos" || p === "osx" || p === "mac") return "darwin";
  if (p === "windows" || p === "win") return "win32";
  return p;
}

function programAvailable(program: string): boolean {
  if (program.includes("/") || program.includes("\\")) {
    try {
      accessSync(program, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  const pathEnv = process.env.PATH ?? "";
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of pathEnv.split(process.platform === "win32" ? ";" : ":")) {
    if (!dir) continue;
    for (const ext of exts) {
      try {
        accessSync(join(dir, program + ext), fsConstants.X_OK);
        return true;
      } catch {
        /* try next */
      }
    }
  }
  return false;
}

function canonicalManifestBytes(raw: Record<string, unknown>): string {
  const copy: Record<string, unknown> = { ...raw };
  delete copy.disabled;
  return `${JSON.stringify(copy, null, 2)}\n`;
}

function manifestHash(kind: ExtFileKind, name: string, files: FileItemEntry[]): string {
  const canonical = JSON.stringify({
    format: 1,
    kind,
    name,
    files: files.map((f) => ({ path: f.path, sha256: f.sha256, size: f.size, mode: f.mode })),
  });
  return sha256Bytes(canonical);
}

function unitFileRel(kind: ExtFileKind, name: string): string {
  return kind === "command" ? `${name}.md` : `${name}.json`;
}

function parsePackageDeps(dir: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>;
    for (const key of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      const deps = raw[key];
      if (deps && typeof deps === "object" && !Array.isArray(deps) && Object.keys(deps).length > 0) return true;
    }
  } catch {
    /* no package.json */
  }
  return false;
}

function extractRequirements(kind: ExtFileKind, unitAbs: string): FileItemRequirements | undefined {
  if (kind === "extension") {
    try {
      const raw = JSON.parse(readFileSync(join(unitAbs, "manifest.json"), "utf8")) as Record<string, unknown>;
      const req = normalizeRequirementsField(raw.requires) ?? {};
      const merged: FileItemRequirements = { ...req };
      const topPlatform = raw.platforms ?? raw.platform;
      if (typeof topPlatform === "string") merged.platforms = [topPlatform];
      else if (Array.isArray(topPlatform) && topPlatform.every((x) => typeof x === "string")) {
        merged.platforms = topPlatform as string[];
      }
      return Object.keys(merged).length > 0 ? merged : undefined;
    } catch {
      return undefined;
    }
  }
  if (kind === "plugin") {
    try {
      const raw = JSON.parse(readFileSync(join(unitAbs, "package.json"), "utf8")) as Record<string, unknown>;
      const req: FileItemRequirements = {};
      if (Array.isArray(raw.os) && raw.os.every((x) => typeof x === "string")) {
        req.platforms = raw.os as string[];
      }
      const explicit = normalizeRequirementsField(raw.requirements);
      if (explicit) Object.assign(req, explicit);
      return Object.keys(req).length > 0 ? req : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function readExtensionDisabled(dir: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
    return raw.disabled === true;
  } catch {
    return false;
  }
}

function managedMarker(dir: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(join(dir, ".opencode-webui.json"), "utf8")) as Record<string, unknown>;
    return raw.managed === true;
  } catch {
    return false;
  }
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export function createFileItems(deps: FileItemsDeps): FileItemsManager {
  const metaPath = join(
    dirname(deps.stateFile),
    `${basename(deps.stateFile).replace(/\.json$/i, "")}.files.json`,
  );
  const backupsRoot = join(dirname(deps.stateFile), "shared-settings-file-backups");
  const roots: Record<ExtFileKind, string> = {
    extension: deps.extensionDir ?? join(deps.configDir, "webui-extensions"),
    skill: join(deps.configDir, "skills"),
    plugin: join(deps.configDir, "plugins"),
    command: join(deps.configDir, "commands"),
    theme: join(deps.configDir, "themes"),
  };

  let meta: FileMeta = loadMeta();
  let scanPromise: Promise<SharedFilesStatus> | null = null;
  let applyChain: Promise<void> = Promise.resolve();
  let started = false;
  let interval: ReturnType<typeof setInterval> | null = null;
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const retryAttempts = new Map<string, number>();
  const lastSender = new Map<string, string | undefined>();
  let lastStatusJson = "";

  function loadMeta(): FileMeta {
    try {
      const raw = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<FileMeta>;
      const base = emptyMeta();
      if (!raw || typeof raw !== "object" || raw.v !== 1) return base;
      if (typeof raw.replaceGit === "boolean") base.replaceGit = raw.replaceGit;
      if (raw.local && typeof raw.local === "object") base.local = raw.local;
      if (raw.gitTracked && typeof raw.gitTracked === "object") base.gitTracked = raw.gitTracked;
      if (raw.gitIgnored && typeof raw.gitIgnored === "object") base.gitIgnored = raw.gitIgnored;
      if (raw.git && typeof raw.git === "object") {
        base.git = {
          repo: typeof raw.git.repo === "string" ? raw.git.repo : null,
          hasRemote: raw.git.hasRemote === true,
        };
      }
      if (raw.backups && typeof raw.backups === "object" && !Array.isArray(raw.backups)) {
        for (const [id, list] of Object.entries(raw.backups)) {
          if (!Array.isArray(list)) continue;
          base.backups[id] = list
            .filter(
              (e): e is BackupEntry =>
                !!e &&
                typeof e === "object" &&
                typeof (e as BackupEntry).hash === "string" &&
                typeof (e as BackupEntry).kind === "string" &&
                typeof (e as BackupEntry).name === "string" &&
                typeof (e as BackupEntry).folder === "boolean",
            )
            .map((e) => ({
              hash: e.hash,
              kind: e.kind,
              name: e.name,
              at: typeof e.at === "number" ? e.at : 0,
              folder: e.folder,
            }));
        }
      }
      if (raw.appliedHash && typeof raw.appliedHash === "object") base.appliedHash = raw.appliedHash;
      if (raw.error && typeof raw.error === "object") base.error = raw.error;
      if (raw.restartNeeded && typeof raw.restartNeeded === "object") base.restartNeeded = raw.restartNeeded;
      if (raw.pendingSwap && typeof raw.pendingSwap === "object") {
        const p = raw.pendingSwap as Partial<PendingSwap>;
        if (typeof p.target === "string" && typeof p.oldPath === "string" && typeof p.newPath === "string") {
          base.pendingSwap = { target: p.target, oldPath: p.oldPath, newPath: p.newPath };
        }
      }
      return base;
    } catch {
      return emptyMeta();
    }
  }

  function saveMeta(): void {
    try {
      mkdirSync(dirname(metaPath), { recursive: true, mode: 0o700 });
      const text = `${JSON.stringify(meta, null, 2)}\n`;
      writeBytesAtomicSync(metaPath, "shared-files", text, 0o600, {
        beforeTemp: () => undefined,
      });
    } catch (err) {
      console.error("[webui] could not save shared file state:", err instanceof Error ? err.message : err);
    }
  }

  function unitParentDir(kind: ExtFileKind): string {
    return roots[kind];
  }

  function unitPath(kind: ExtFileKind, name: string): string {
    return FOLDER_KINDS.has(kind)
      ? join(roots[kind], name)
      : join(roots[kind], unitFileRel(kind, name));
  }

  function backupDirFor(itemId: string, hash: string): string {
    return join(backupsRoot, itemId, hash);
  }

  function backupUnitFor(itemId: string, hash: string): string | null {
    const entries = meta.backups[itemId] ?? [];
    if (!entries.some((e) => e.hash === hash)) return null;
    const dir = join(backupDirFor(itemId, hash), "unit");
    return pathExists(dir) ? dir : null;
  }

  function trimBackups(itemId: string): void {
    const list = meta.backups[itemId] ?? [];
    while (list.length > MAX_BACKUPS) {
      const drop = list.pop();
      if (drop) rmSync(backupDirFor(itemId, drop.hash), { recursive: true, force: true });
    }
    meta.backups[itemId] = list;
  }

  function recordBackup(
    itemId: string,
    kind: ExtFileKind,
    name: string,
    unitAbs: string,
    currentHash: string,
  ): void {
    if (!pathExists(unitAbs)) return;
    const existing = meta.backups[itemId]?.find((e) => e.hash === currentHash);
    if (existing && pathExists(existingDir(itemId, currentHash))) return;
    const dir = backupDirFor(itemId, currentHash);
    const unitDir = join(dir, "unit");
    try {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (FOLDER_KINDS.has(kind)) {
        cpSync(unitAbs, unitDir, { recursive: true, preserveTimestamps: true });
      } else {
        mkdirSync(unitDir, { recursive: true, mode: 0o700 });
        cpSync(unitAbs, join(unitDir, unitFileRel(kind, name)), { preserveTimestamps: true });
      }
      const list = meta.backups[itemId] ?? [];
      const filtered = list.filter((e) => e.hash !== currentHash);
      filtered.unshift({ hash: currentHash, kind, name, at: Date.now(), folder: FOLDER_KINDS.has(kind) });
      meta.backups[itemId] = filtered;
      trimBackups(itemId);
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      console.warn("[webui] shared file backup failed:", err instanceof Error ? err.message : err);
    }
  }

  function existingDir(itemId: string, hash: string): string {
    return backupDirFor(itemId, hash);
  }

  interface WalkedUnit {
    value: FileItemValue;
    abs: string;
  }

  async function buildUnit(kind: ExtFileKind, name: string): Promise<WalkedUnit | null> {
    if (!SAFE_NAME_RE.test(name)) return null;
    const abs = unitPath(kind, name);
    let rootStat;
    try {
      rootStat = lstatSync(abs);
    } catch {
      return null;
    }
    if (rootStat.isSymbolicLink()) return null;
    if (FOLDER_KINDS.has(kind)) {
      if (!rootStat.isDirectory()) return null;
    } else if (!rootStat.isFile()) {
      return null;
    }
    const files: FileItemEntry[] = [];
    const skipped: FileItemSkipped[] = [];
    let rawManifest: Record<string, unknown> | null = null;

    const addFile = async (fileAbs: string, rel: string, st: Stats): Promise<void> => {
      const skipReason = fileItemSkippedFileReason(kind, rel);
      if (skipReason) {
        skipped.push({ path: rel, reason: skipReason });
        return;
      }
      if (files.length >= MAX_FILE_ITEM_FILES) {
        skipped.push({ path: rel, reason: "too many files" });
        return;
      }
      if (st.size > MAX_FILE_ITEM_FILE_BYTES) {
        skipped.push({ path: rel, reason: "over 20 MB" });
        return;
      }
      const mode = st.mode & 0o777;
      let digest: string;
      let size = st.size;
      if (kind === "extension" && rel === "manifest.json") {
        try {
          const parsed: unknown = JSON.parse(readFileSync(fileAbs, "utf8"));
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            skipped.push({ path: rel, reason: "unreadable manifest" });
            return;
          }
          rawManifest = parsed as Record<string, unknown>;
          const canonical = canonicalManifestBytes(rawManifest);
          const bytes = new TextEncoder().encode(canonical);
          digest = sha256Bytes(bytes);
          size = bytes.byteLength;
        } catch {
          skipped.push({ path: rel, reason: "unreadable manifest" });
          return;
        }
      } else {
        try {
          digest = await hashFile(fileAbs);
        } catch {
          skipped.push({ path: rel, reason: "unreadable file" });
          return;
        }
      }
      files.push({ path: rel, sha256: digest, size, mode });
    };

    if (!FOLDER_KINDS.has(kind)) {
      const rel = unitFileRel(kind, name);
      await addFile(abs, rel, rootStat);
    } else {
      const walk = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
        if (depth > 20) return;
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch {
          skipped.push({ path: relPrefix || ".", reason: "unreadable directory" });
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          const rel = relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`;
          const childAbs = join(dir, entry.name);
          let st;
          try {
            st = await lstat(childAbs);
          } catch {
            skipped.push({ path: rel, reason: "unreadable entry" });
            continue;
          }
          if (st.isSymbolicLink()) {
            skipped.push({ path: rel, reason: "symlink" });
            continue;
          }
          if (st.isDirectory()) {
            const ignoredReason = fileItemIgnoredDirReason(entry.name);
            if (ignoredReason) {
              skipped.push({ path: `${rel}/`, reason: ignoredReason });
              continue;
            }
            await walk(childAbs, rel, depth + 1);
            continue;
          }
          if (!st.isFile()) {
            skipped.push({ path: rel, reason: "not a regular file" });
            continue;
          }
          await addFile(childAbs, rel, st);
        }
      };
      await walk(abs, "", 0);
    }

    files.sort((a, b) => a.path.localeCompare(b.path));
    skipped.sort((a, b) => a.path.localeCompare(b.path));
    const size = files.reduce((sum, f) => sum + f.size, 0);
    if (size > MAX_FILE_ITEM_TOTAL_BYTES) {
      skipped.push({ path: ".", reason: "over total size limit" });
      files.length = 0;
    }
    if (!FOLDER_KINDS.has(kind) && files.length === 0) return null;
    const value: FileItemValue = {
      format: 1,
      kind,
      name,
      hash: manifestHash(kind, name, files),
      size,
      files,
      skipped,
      ...(parsePackageDeps(abs) ? { packageDeps: true } : {}),
    };
    const req = extractRequirements(kind, abs);
    if (req) value.requirements = req;
    if (rawManifest && !value.requirements) {
      const r = normalizeRequirementsField((rawManifest as Record<string, unknown>).requires);
      if (r) value.requirements = r;
    }
    return { value, abs };
  }

  function isGeneratedPlugin(name: string, dir: string): boolean {
    if (name.startsWith("opencode-webui")) return true;
    if (managedMarker(dir)) return true;
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>;
      const pkgName = typeof pkg.name === "string" ? pkg.name : name;
      const rootPkg = JSON.parse(readFileSync(join(roots.plugin, "package.json"), "utf8")) as Record<string, unknown>;
      for (const key of ["dependencies", "optionalDependencies", "devDependencies"]) {
        const deps = rootPkg[key];
        if (deps && typeof deps === "object" && !Array.isArray(deps) && Object.prototype.hasOwnProperty.call(deps, pkgName)) {
          return true;
        }
      }
      if (pathExists(join(roots.plugin, "node_modules", pkgName))) return true;
    } catch {
      /* no package.json — hand-written plugin */
    }
    return false;
  }

  function isGeneratedExtension(name: string, dir: string): boolean {
    if (name.startsWith("opencode-webui")) return true;
    return managedMarker(dir);
  }

  interface DiscoveredUnit extends WalkedUnit {
    id: string;
    kind: ExtFileKind;
    name: string;
    tracked: boolean;
    ignored: boolean;
  }

  async function detectGit(): Promise<{ repo: string | null; hasRemote: boolean }> {
    const repo = await gitRepoRoot(deps.configDir);
    if (!repo) return { repo: null, hasRemote: false };
    const remote = await gitRemoteIdentity(repo);
    return { repo, hasRemote: !!(remote.configured || remote.expanded) };
  }

  async function pathGitState(
    gitCtx: { repo: string | null; hasRemote: boolean },
    abs: string,
    folder: boolean,
  ): Promise<{ tracked: boolean; ignored: boolean }> {
    if (!gitCtx.repo) return { tracked: false, ignored: false };
    const rel = relative(resolve(gitCtx.repo), resolve(abs));
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return { tracked: false, ignored: false };
    const posixRel = rel.split(sep).join("/");
    let tracked = false;
    if (folder) {
      const r = await gitRun(["ls-files", "-z", "--", posixRel], { cwd: gitCtx.repo, allowFail: true });
      tracked = r.code === 0 && r.stdout.byteLength > 0;
    } else {
      tracked = await gitIsTracked(gitCtx.repo, posixRel);
    }
    let ignored = false;
    if (!tracked) {
      ignored = await gitCheckIgnored(gitCtx.repo, folder ? `${posixRel}/` : posixRel);
      if (!ignored && folder) ignored = await gitCheckIgnored(gitCtx.repo, posixRel);
    }
    return { tracked, ignored };
  }

  async function discoverUnits(
    gitCtx: { repo: string | null; hasRemote: boolean },
  ): Promise<{ units: DiscoveredUnit[]; errors: Record<string, string> }> {
    const units: DiscoveredUnit[] = [];
    const errors: Record<string, string> = {};
    const consider = async (kind: ExtFileKind, name: string): Promise<void> => {
      if (!SAFE_NAME_RE.test(name)) return;
      const built = await buildUnit(kind, name);
      if (!built) return;
      const folder = FOLDER_KINDS.has(kind);
      const gitState = await pathGitState(gitCtx, built.abs, folder);
      units.push({
        ...built,
        id: extFileItemId(kind, name),
        kind,
        name,
        tracked: gitState.tracked,
        ignored: gitState.ignored,
      });
    };

    const listDirs = (root: string): string[] => {
      try {
        return readdirSync(root, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort();
      } catch {
        return [];
      }
    };
    const listFiles = (root: string, suffix: string): string[] => {
      try {
        return readdirSync(root, { withFileTypes: true })
          .filter((d) => d.isFile() && !d.name.startsWith(".") && d.name.toLowerCase().endsWith(suffix))
          .map((d) => d.name.slice(0, -suffix.length))
          .sort();
      } catch {
        return [];
      }
    };

    for (const name of listDirs(roots.extension)) {
      if (isGeneratedExtension(name, join(roots.extension, name))) continue;
      await consider("extension", name);
    }
    for (const name of listDirs(roots.skill)) await consider("skill", name);
    for (const name of listDirs(roots.plugin)) {
      if (name === "node_modules") continue;
      if (isGeneratedPlugin(name, join(roots.plugin, name))) continue;
      await consider("plugin", name);
    }
    for (const name of listFiles(roots.command, ".md")) await consider("command", name);
    for (const name of listFiles(roots.theme, ".json")) await consider("theme", name);
    return { units, errors };
  }

  function recoverPendingSwap(): void {
    const swap = meta.pendingSwap;
    if (!swap) return;
    try {
      if (!pathExists(swap.target) && pathExists(swap.oldPath)) {
        renameSync(swap.oldPath, swap.target);
      }
      if (pathExists(swap.oldPath)) rmSync(swap.oldPath, { recursive: true, force: true });
      if (pathExists(swap.newPath)) rmSync(swap.newPath, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    meta.pendingSwap = null;
    saveMeta();
  }

  function statusForItem(id: string, item: SharedItem | undefined): SharedFileItemStatus | null {
    const parsed = parseExtFileItemId(id);
    if (!parsed) return null;
    const { kind, name } = parsed;
    const value =
      item && !item.deleted && validateFileItemValue(kind, name, item.value)
        ? (item.value as FileItemValue)
        : undefined;
    const local = meta.local[id];
    const localPresent = local?.present === true;
    const localHash = localPresent ? (local.hash ?? null) : null;
    const itemHash = value?.hash ?? null;
    const tracked = meta.gitTracked[id] === true;
    const compareBlocked = tracked && !meta.replaceGit;
    let state: SharedFileItemStatus["state"];
    if (item?.localOnly) state = "only-this-machine";
    else if (compareBlocked && ((itemHash && itemHash !== localHash) || !itemHash)) state = "compare-blocked";
    else if (!item) state = localPresent ? "deleted-remote" : "missing-here";
    else if (item.deleted) state = localPresent ? "deleted-remote" : "synced";
    else if (!itemHash) state = "differs";
    else if (!localPresent) state = "missing-here";
    else if (localHash === itemHash) state = "synced";
    else state = "differs";
    const missingRequirements = value ? missingRequirementsFor(value) : [];
    const target = unitPath(kind, name);
    const depsDeclared = value?.packageDeps === true || parsePackageDeps(target);
    const needsBunInstall = FOLDER_KINDS.has(kind) && depsDeclared && !pathExists(join(target, "node_modules"));
    const origin = item?.origin ?? null;
    return {
      id,
      kind,
      name,
      state,
      localPresent,
      localHash,
      itemHash,
      localOnly: item?.localOnly === true,
      origin,
      originName: origin ? originName(origin) : null,
      tracked,
      compareBlocked,
      skipped: value?.skipped ?? [],
      missingRequirements,
      needsBunInstall,
      restartNeeded: meta.restartNeeded[id] === true,
      ...(meta.error[id] ? { error: meta.error[id] } : {}),
    };
  }

  function originName(id: string): string {
    if (id === deps.selfId()) return deps.selfName?.() || "this machine";
    const peers = deps.listDirectPeers();
    return peers.find((p) => p.id === id)?.name ?? id;
  }

  function missingRequirementsFor(value: FileItemValue): string[] {
    const req = normalizeRequirementsField(value.requirements);
    if (!req) return [];
    const out: string[] = [];
    const platform = normalizePlatformName(deps.platform ?? process.platform);
    if (req.platforms && req.platforms.length > 0) {
      const allowed = req.platforms.map(normalizePlatformName);
      if (!allowed.includes(platform)) out.push(`platform ${req.platforms.join("/")}`);
    }
    for (const program of req.programs ?? []) {
      if (!programAvailable(program)) out.push(`program ${program}`);
    }
    return out;
  }

  function getStatusPayload(): SharedFilesStatus {
    const items = deps.getItems();
    const ids = new Set<string>();
    for (const id of Object.keys(items)) if (parseExtFileItemId(id)) ids.add(id);
    for (const id of Object.keys(meta.local)) if (parseExtFileItemId(id)) ids.add(id);
    const entries: Record<string, SharedFileItemStatus> = {};
    for (const id of [...ids].sort()) {
      const s = statusForItem(id, items[id]);
      if (s) entries[id] = s;
    }
    const compareMode =
      meta.git.repo !== null &&
      !meta.replaceGit &&
      (meta.git.hasRemote || Object.values(meta.gitTracked).some((v) => v === true));
    return {
      replaceGit: meta.replaceGit,
      gitRepo: meta.git.repo,
      gitRemote: meta.git.hasRemote,
      compareMode,
      entries,
    };
  }

  function notifyRefresh(): void {
    const payload = getStatusPayload();
    const json = JSON.stringify(payload);
    if (json === lastStatusJson) return;
    lastStatusJson = json;
    deps.notifyRefresh();
  }

  async function doScan(): Promise<SharedFilesStatus> {
    recoverPendingSwap();
    const gitCtx = await detectGit();
    meta.git = gitCtx;
    const { units } = await discoverUnits(gitCtx);
    const seen = new Set<string>();
    const self = deps.selfId();

    for (const unit of units) {
      seen.add(unit.id);
      meta.local[unit.id] = { present: true, hash: unit.value.hash };
      meta.gitTracked[unit.id] = unit.tracked;
      meta.gitIgnored[unit.id] = unit.ignored;
      const items = deps.getItems();
      const existing = items[unit.id];
      const shouldSeedLocalOnly = unit.ignored && gitCtx.repo !== null;
      if (!existing) {
        try {
          deps.putItem(unit.id, unit.value, { localOnly: shouldSeedLocalOnly });
          meta.appliedHash[unit.id] = unit.value.hash;
          delete meta.error[unit.id];
        } catch (err) {
          meta.error[unit.id] = err instanceof Error ? err.message : String(err);
        }
      } else if (!deepEqualJson(existing.value, unit.value) || existing.deleted) {
        const compareBlocked = unit.tracked && !meta.replaceGit;
        const pendingRemote = existing.origin !== self && meta.appliedHash[unit.id] === unit.value.hash;
        if ((compareBlocked && existing.origin !== self) || pendingRemote) {
          /* Keep the peer item for the difference view; the next apply writes it. */
        } else {
          try {
            deps.putItem(unit.id, unit.value);
            meta.appliedHash[unit.id] = unit.value.hash;
            delete meta.error[unit.id];
          } catch (err) {
            meta.error[unit.id] = err instanceof Error ? err.message : String(err);
          }
        }
      }
      if (unit.kind === "extension") {
        const enabledId = extEnabledItemId(unit.name);
        if (!deps.getItems()[enabledId]) {
          const disabled = readExtensionDisabled(unit.abs);
          try {
            deps.putItem(enabledId, !disabled, {
              localOnly: shouldSeedLocalOnly || existing?.localOnly === true,
            });
          } catch (err) {
            meta.error[enabledId] = err instanceof Error ? err.message : String(err);
          }
        }
      }
    }

    for (const [id, item] of Object.entries(deps.getItems())) {
      if (!parseExtFileItemId(id)) continue;
      if (seen.has(id)) continue;
      const local = meta.local[id];
      if (!local?.present) continue;
      meta.local[id] = { present: false, hash: null };
      if (item.deleted) continue;
      const tracked = meta.gitTracked[id] === true;
      const compareBlocked = tracked && !meta.replaceGit;
      if (compareBlocked && item.origin !== self) continue;
      try {
        deps.deleteItem(id);
      } catch (err) {
        meta.error[id] = err instanceof Error ? err.message : String(err);
      }
    }
    saveMeta();
    notifyRefresh();
    // Pick up any remote metadata that is not materialized on this machine yet.
    for (const [id, item] of Object.entries(deps.getItems())) {
      const parsed = parseExtFileItemId(id);
      if (!parsed || item.localOnly) continue;
      const status = statusForItem(id, item);
      if (!status) continue;
      if (
        status.state === "missing-here" ||
        status.state === "differs" ||
        status.state === "deleted-remote"
      ) {
        enqueueApply(id, undefined, false);
      }
    }
    return getStatusPayload();
  }

  function scanNow(): Promise<SharedFilesStatus> {
    if (scanPromise) return scanPromise;
    scanPromise = doScan().finally(() => {
      scanPromise = null;
    });
    return scanPromise;
  }

  // ---- apply/materialize ---------------------------------------------------

  function clearRetry(id: string): void {
    const timer = retryTimers.get(id);
    if (timer) clearTimeout(timer);
    retryTimers.delete(id);
  }

  function scheduleRetry(id: string, senderId?: string): void {
    const attempts = retryAttempts.get(id) ?? 0;
    if (attempts >= 6) return;
    retryAttempts.set(id, attempts + 1);
    clearRetry(id);
    const delay = [120, 400, 1200, 3000, 5000, 5000][attempts] ?? 5000;
    const timer = setTimeout(() => {
      retryTimers.delete(id);
      enqueueApply(id, senderId, true);
    }, delay);
    timer.unref?.();
    retryTimers.set(id, timer);
  }

  function enqueueApply(id: string, senderId: string | undefined, retry = false): void {
    if (!retry) {
      clearRetry(id);
      retryAttempts.delete(id);
    }
    lastSender.set(id, senderId);
    applyChain = applyChain
      .catch(() => undefined)
      .then(async () => {
        try {
          await applyOne(id, lastSender.get(id));
        } catch (err) {
          meta.error[id] = err instanceof Error ? err.message : String(err);
          saveMeta();
          notifyRefresh();
          scheduleRetry(id, lastSender.get(id));
        }
      });
  }

  function peerCandidates(senderId: string | undefined): string[] {
    const out: string[] = [];
    const push = (id: string | undefined): void => {
      if (!id || out.includes(id)) return;
      const info = deps.getPeerLinkInfo(id);
      if (!info.known || !info.online || !info.encrypted) return;
      out.push(id);
    };
    push(senderId);
    for (const peer of deps.listDirectPeers()) push(peer.id);
    return out;
  }

  function validValueForItem(id: string, item: SharedItem | undefined): FileItemValue | null {
    const parsed = parseExtFileItemId(id);
    if (!parsed || !item || item.deleted) return null;
    if (!validateFileItemValue(parsed.kind, parsed.name, item.value)) return null;
    const value = item.value as FileItemValue;
    if (manifestHash(parsed.kind, parsed.name, value.files) !== value.hash) return null;
    return value;
  }

  function expectedRelForSingle(kind: ExtFileKind, name: string): string {
    return unitFileRel(kind, name);
  }

  async function validateExtractedTree(
    extracted: string,
    kind: ExtFileKind,
    name: string,
    value: FileItemValue,
  ): Promise<void> {
    if (value.files.length === 0) {
      if (FOLDER_KINDS.has(kind)) return;
      throw new Error("empty file item");
    }
    if (!FOLDER_KINDS.has(kind)) {
      if (value.files.length !== 1 || value.files[0]!.path !== expectedRelForSingle(kind, name)) {
        throw new Error("invalid file item manifest path");
      }
    }
    const expected = new Map(value.files.map((f) => [f.path, f]));
    const seen = new Set<string>();
    const visit = async (dir: string, relPrefix: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const ent of entries) {
        const rel = relPrefix === "" ? ent.name : `${relPrefix}/${ent.name}`;
        const abs = join(dir, ent.name);
        const st = await lstat(abs);
        if (st.isSymbolicLink()) throw new Error(`refused symlink in file item: ${rel}`);
        if (st.isDirectory()) {
          await visit(abs, rel);
          continue;
        }
        if (!st.isFile()) throw new Error(`unsupported entry in file item: ${rel}`);
        const want = expected.get(rel);
        if (!want) throw new Error(`unexpected file in archive: ${rel}`);
        if (seen.has(rel)) throw new Error(`duplicate archive path: ${rel}`);
        if (!isSafeFileItemRelPath(rel) || isFileItemPathExcluded(kind, rel)) {
          throw new Error(`refused path in file item: ${rel}`);
        }
        if (st.size !== want.size) throw new Error(`size mismatch for ${rel}`);
        if (st.size > MAX_FILE_ITEM_FILE_BYTES) throw new Error(`file over 20 MB: ${rel}`);
        const digest = await hashFile(abs);
        if (digest !== want.sha256) throw new Error(`hash mismatch for ${rel}`);
        try {
          chmodSync(abs, want.mode);
        } catch {
          /* keep extracted mode */
        }
        seen.add(rel);
      }
    };
    await visit(extracted, "");
    for (const rel of expected.keys()) {
      if (!seen.has(rel)) throw new Error(`missing file in archive: ${rel}`);
    }
  }

  async function stageExtracted(
    extracted: string,
    kind: ExtFileKind,
    name: string,
    value: FileItemValue,
  ): Promise<string> {
    const parent = unitParentDir(kind);
    mkdirSync(parent, { recursive: true, mode: 0o755 });
    const tempNew = join(parent, `${TMP_PREFIX}new-${randomBytes(8).toString("hex")}`);
    if (FOLDER_KINDS.has(kind)) {
      renameSync(extracted, tempNew);
    } else {
      const rel = expectedRelForSingle(kind, name);
      const src = resolveInside(extracted, rel);
      if (!src) throw new Error("invalid extracted file path");
      const entry = value.files[0]!;
      await copyFileStreaming(src, tempNew, { mode: entry.mode });
      try {
        chmodSync(tempNew, entry.mode);
      } catch {
        /* best effort */
      }
    }
    return tempNew;
  }

  async function stageFromBackup(
    kind: ExtFileKind,
    name: string,
    value: FileItemValue,
    backupUnit: string,
    tempRoot: string,
  ): Promise<string> {
    const extracted = join(tempRoot, "unit");
    if (FOLDER_KINDS.has(kind)) {
      cpSync(backupUnit, extracted, { recursive: true, preserveTimestamps: true });
    } else {
      mkdirSync(extracted, { recursive: true, mode: 0o700 });
      const rel = expectedRelForSingle(kind, name);
      const src = join(backupUnit, rel);
      if (!pathExists(src)) throw new Error("backup file missing");
      const dest = join(extracted, rel);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(src, dest, { preserveTimestamps: true });
    }
    await validateExtractedTree(extracted, kind, name, value);
    return await stageExtracted(extracted, kind, name, value);
  }

  async function downloadArchive(
    peerId: string,
    itemId: string,
    value: FileItemValue,
    tarPath: string,
  ): Promise<void> {
    const path = `/api/webui/shared-settings/peer/file?id=${encodeURIComponent(itemId)}&hash=${encodeURIComponent(value.hash)}`;
    const res = await deps.peerRequest(peerId, "GET", path);
    if (!res.ok || !res.body) {
      let msg = `HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body.error === "string") msg = body.error;
      } catch {
        /* ignore */
      }
      throw new Error(msg);
    }
    const maxBytes = value.size + value.files.length * 4096 + 64 * 1024;
    const fh = await open(tarPath, "w", 0o600);
    let total = 0;
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        if (!chunk || chunk.byteLength === 0) continue;
        total += chunk.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error("archive too large");
        }
        await fh.write(chunk);
      }
    } finally {
      await fh.close().catch(() => undefined);
    }
  }

  async function downloadAndApplyFromPeer(
    peerId: string,
    itemId: string,
    kind: ExtFileKind,
    name: string,
    value: FileItemValue,
  ): Promise<void> {
    const parent = unitParentDir(kind);
    mkdirSync(parent, { recursive: true, mode: 0o755 });
    const tempRoot = mkdtempSync(join(parent, `${TMP_PREFIX}tmp-`));
    try {
      const tarPath = join(tempRoot, "incoming.tar");
      await downloadArchive(peerId, itemId, value, tarPath);
      const extracted = join(tempRoot, "unit");
      mkdirSync(extracted, { recursive: true, mode: 0o700 });
      await extractTarSafely(tarPath, extracted);
      await validateExtractedTree(extracted, kind, name, value);
      const tempNew = await stageExtracted(extracted, kind, name, value);
      await commitPrepared(itemId, kind, name, value, tempNew);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }

  async function commitPrepared(
    itemId: string,
    kind: ExtFileKind,
    name: string,
    value: FileItemValue,
    tempNew: string,
  ): Promise<void> {
    const target = unitPath(kind, name);
    const current = await buildUnit(kind, name);
    if (current) recordBackup(itemId, kind, name, target, current.value.hash);
    swapIntoPlace(tempNew, target);
    meta.local[itemId] = { present: true, hash: value.hash };
    delete meta.error[itemId];
    meta.appliedHash[itemId] = value.hash;
    if (kind === "plugin") meta.restartNeeded[itemId] = true;
    saveMeta();
    if (kind === "extension") await applyEnabledForExtension(name);
    notifyRefresh();
  }

  function swapIntoPlace(tempNew: string, target: string): void {
    const parent = dirname(target);
    const oldPath = join(parent, `${TMP_PREFIX}old-${randomBytes(8).toString("hex")}`);
    meta.pendingSwap = { target, oldPath, newPath: tempNew };
    saveMeta();
    let movedOld = false;
    try {
      if (pathExists(target)) {
        renameSync(target, oldPath);
        movedOld = true;
      }
      renameSync(tempNew, target);
      meta.pendingSwap = null;
      saveMeta();
      if (movedOld) rmSync(oldPath, { recursive: true, force: true });
    } catch (err) {
      if (movedOld && !pathExists(target) && pathExists(oldPath)) {
        try {
          renameSync(oldPath, target);
        } catch {
          /* recovery on next scan handles the leftover old path */
        }
      }
      if (pathExists(tempNew)) rmSync(tempNew, { recursive: true, force: true });
      throw err;
    }
  }

  async function applyEnabledForExtension(extId: string): Promise<void> {
    if (!deps.applyExtensionEnabled) return;
    const enabledItem = deps.getItems()[extEnabledItemId(extId)];
    if (!enabledItem || enabledItem.deleted || typeof enabledItem.value !== "boolean") return;
    const fileItem = deps.getItems()[extFileItemId("extension", extId)];
    const value = validValueForItem(extFileItemId("extension", extId), fileItem);
    const missing = value ? missingRequirementsFor(value) : [];
    let effective = enabledItem.value === true;
    if (effective && missing.length > 0) {
      effective = false;
      meta.error[extFileItemId("extension", extId)] = `missing here: ${missing.join(", ")} — switched off`;
    } else if (missing.length === 0) {
      const key = extFileItemId("extension", extId);
      if (meta.error[key]?.startsWith("missing here:")) delete meta.error[key];
    }
    saveMeta();
    try {
      await deps.applyExtensionEnabled(extId, effective);
    } catch (err) {
      meta.error[extFileItemId("extension", extId)] = err instanceof Error ? err.message : String(err);
      saveMeta();
    }
  }

  async function resolveTracked(id: string, kind: ExtFileKind, name: string): Promise<boolean> {
    if (Object.prototype.hasOwnProperty.call(meta.gitTracked, id)) return meta.gitTracked[id] === true;
    const gitCtx = await detectGit();
    meta.git = gitCtx;
    const fresh = await pathGitState(gitCtx, unitPath(kind, name), FOLDER_KINDS.has(kind));
    meta.gitTracked[id] = fresh.tracked;
    meta.gitIgnored[id] = fresh.ignored;
    return fresh.tracked;
  }

  async function applyDeletion(
    itemId: string,
    kind: ExtFileKind,
    name: string,
  ): Promise<void> {
    const tracked = await resolveTracked(itemId, kind, name);
    if (tracked && !meta.replaceGit) {
      meta.error[itemId] = "tracked by Git (compare mode) — nothing deleted";
      saveMeta();
      notifyRefresh();
      return;
    }
    const current = await buildUnit(kind, name);
    if (!current) {
      meta.local[itemId] = { present: false, hash: null };
      delete meta.error[itemId];
      saveMeta();
      notifyRefresh();
      return;
    }
    const target = unitPath(kind, name);
    recordBackup(itemId, kind, name, target, current.value.hash);
    rmSync(target, { recursive: true, force: true });
    meta.local[itemId] = { present: false, hash: null };
    delete meta.error[itemId];
    if (kind === "plugin") meta.restartNeeded[itemId] = true;
    saveMeta();
    if (kind === "extension") await applyEnabledForExtension(name);
    notifyRefresh();
  }

  async function applyOne(itemId: string, senderId: string | undefined): Promise<void> {
    const parsed = parseExtFileItemId(itemId);
    if (!parsed) return;
    const { kind, name } = parsed;
    const item = deps.getItems()[itemId];
    if (!item) return;
    if (item.localOnly) {
      // Local-only content never comes from a peer.
      const current = await buildUnit(kind, name);
      meta.local[itemId] = { present: !!current, hash: current?.value.hash ?? null };
      saveMeta();
      return;
    }
    if (item.deleted) {
      await applyDeletion(itemId, kind, name);
      return;
    }
    const value = validValueForItem(itemId, item);
    if (!value) {
      meta.error[itemId] = "invalid file item manifest";
      saveMeta();
      notifyRefresh();
      return;
    }
    const current = await buildUnit(kind, name);
    const localHash = current?.value.hash ?? null;
    meta.local[itemId] = { present: !!current, hash: localHash };
    if (localHash === value.hash) {
      delete meta.error[itemId];
      meta.appliedHash[itemId] = value.hash;
      saveMeta();
      if (kind === "extension") await applyEnabledForExtension(name);
      notifyRefresh();
      return;
    }
    const tracked = await resolveTracked(itemId, kind, name);
    if (tracked && !meta.replaceGit) {
      meta.error[itemId] = "tracked by Git (compare mode) — nothing written";
      saveMeta();
      notifyRefresh();
      return;
    }
    const backupUnit = backupUnitFor(itemId, value.hash);
    if (backupUnit) {
      const parent = unitParentDir(kind);
      mkdirSync(parent, { recursive: true, mode: 0o755 });
      const tempRoot = mkdtempSync(join(parent, `${TMP_PREFIX}tmp-`));
      try {
        const tempNew = await stageFromBackup(kind, name, value, backupUnit, tempRoot);
        await commitPrepared(itemId, kind, name, value, tempNew);
        retryAttempts.delete(itemId);
        clearRetry(itemId);
        return;
      } catch (err) {
        meta.error[itemId] = err instanceof Error ? err.message : String(err);
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    }
    let lastError = "";
    for (const peerId of peerCandidates(senderId)) {
      try {
        await downloadAndApplyFromPeer(peerId, itemId, kind, name, value);
        retryAttempts.delete(itemId);
        clearRetry(itemId);
        return;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    meta.error[itemId] = lastError || "no online encrypted machine has this file item yet";
    saveMeta();
    notifyRefresh();
    scheduleRetry(itemId, senderId);
  }

  function onItemsChanged(keys: string[], senderId?: string): void {
    for (const id of keys) {
      if (parseExtFileItemId(id)) {
        enqueueApply(id, senderId, false);
      } else {
        const enabled = parseExtEnabledItemId(id);
        if (enabled) {
          applyChain = applyChain
            .catch(() => undefined)
            .then(() => applyEnabledForExtension(enabled.extId))
            .then(() => saveMeta())
            .then(() => notifyRefresh());
        }
      }
    }
  }

  function onPeerLink(peerId: string): void {
    void peerId;
    for (const id of Object.keys(meta.error)) {
      if (!parseExtFileItemId(id)) continue;
      if ((retryAttempts.get(id) ?? 0) > 0) {
        enqueueApply(id, undefined, true);
      }
    }
  }

  // ---- peer archive --------------------------------------------------------

  async function buildArchiveForItem(
    itemId: string,
    kind: ExtFileKind,
    name: string,
    value: FileItemValue,
  ): Promise<{ tarPath: string; cleanup: () => void }> {
    const unitAbs = unitPath(kind, name);
    const tmp = mkdtempSync(join(tmpdir(), "webui-shared-files-send-"));
    const cleanup = (): void => {
      rmSync(tmp, { recursive: true, force: true });
    };
    try {
      const entries: ArchiveEntry[] = [];
      for (const file of value.files) {
        let abs: string | null;
        if (FOLDER_KINDS.has(kind)) abs = resolveInside(unitAbs, file.path);
        else abs = unitAbs;
        if (!abs || !pathExists(abs)) throw new Error(`source file missing: ${file.path}`);
        const st = lstatSync(abs);
        if (st.isSymbolicLink() || !st.isFile()) throw new Error(`source file changed type: ${file.path}`);
        if (kind === "extension" && file.path === "manifest.json") {
          const raw = JSON.parse(readFileSync(abs, "utf8")) as Record<string, unknown>;
          const canonical = canonicalManifestBytes(raw);
          if (sha256Bytes(canonical) !== file.sha256) throw new Error("source manifest changed");
          const staged = join(tmp, "manifest.json");
          writeFileSync(staged, canonical, { mode: file.mode });
          chmodSync(staged, file.mode);
          entries.push({ abs: staged, name: file.path });
        } else {
          if (st.size !== file.size) throw new Error(`source file size changed: ${file.path}`);
          const digest = await hashFile(abs);
          if (digest !== file.sha256) throw new Error(`source file changed: ${file.path}`);
          entries.push({ abs, name: file.path });
        }
      }
      const tarPath = join(tmp, "files.tar");
      await writeTarFile(tarPath, entries);
      void itemId;
      return { tarPath, cleanup };
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  function streamTarResponse(tarPath: string, cleanup: () => void, value: FileItemValue): Response {
    const file = Bun.file(tarPath);
    const reader = file.stream().getReader();
    let cleaned = false;
    const done = (): void => {
      if (cleaned) return;
      cleaned = true;
      cleanup();
    };
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done: finished, value: chunk } = await reader.read();
          if (finished) {
            done();
            controller.close();
            return;
          }
          if (chunk) controller.enqueue(chunk);
        } catch (err) {
          done();
          controller.error(err);
        }
      },
      async cancel() {
        await reader.cancel().catch(() => undefined);
        done();
      },
    });
    return new Response(stream, {
      headers: {
        "content-type": "application/x-tar",
        "x-file-item-hash": value.hash,
        "x-file-item-kind": value.kind,
      },
    });
  }

  async function handlePeerFile(senderId: string, url: URL): Promise<Response> {
    try {
      const info = deps.getPeerLinkInfo(senderId);
      if (!info.known || !info.online || !info.encrypted) {
        return Response.json({ error: "encrypted link required" }, { status: 403 });
      }
      const id = url.searchParams.get("id") ?? "";
      const parsed = parseExtFileItemId(id);
      if (!parsed) return Response.json({ error: "invalid file item id" }, { status: 400 });
      const item = deps.getItems()[id];
      if (!item || item.localOnly) return Response.json({ error: "not shared here" }, { status: 404 });
      if (item.deleted) return Response.json({ error: "file item deleted" }, { status: 404 });
      const value = validValueForItem(id, item);
      if (!value) return Response.json({ error: "invalid file item manifest" }, { status: 409 });
      const wantHash = url.searchParams.get("hash");
      if (wantHash && wantHash !== value.hash) {
        return Response.json({ error: "file item changed" }, { status: 409 });
      }
      const current = await buildUnit(parsed.kind, parsed.name);
      if (!current || current.value.hash !== value.hash) {
        return Response.json({ error: "file item not available here yet" }, { status: 409 });
      }
      const archive = await buildArchiveForItem(id, parsed.kind, parsed.name, value);
      return streamTarResponse(archive.tarPath, archive.cleanup, value);
    } catch (err) {
      return Response.json({ error: err instanceof Error ? err.message : "file item unavailable" }, { status: 409 });
    }
  }

  // ---- config / install / public methods -----------------------------------

  async function setReplaceGit(replaceGit: boolean): Promise<SharedFilesStatus> {
    meta.replaceGit = replaceGit;
    saveMeta();
    if (replaceGit) {
      // Apply pending peer values first: a tracked file that was only compared
      // must not be mistaken for a newer local edit before it is materialized.
      for (const [id, item] of Object.entries(deps.getItems())) {
        if (!parseExtFileItemId(id) || item.localOnly) continue;
        try {
          await applyOne(id, undefined);
        } catch (err) {
          meta.error[id] = err instanceof Error ? err.message : String(err);
        }
      }
      saveMeta();
    }
    await scanNow();
    for (const [id, item] of Object.entries(deps.getItems())) {
      if (!parseExtFileItemId(id) || item.localOnly) continue;
      const status = statusForItem(id, item);
      if (
        status &&
        (status.state === "missing-here" ||
          status.state === "differs" ||
          status.state === "deleted-remote")
      ) {
        enqueueApply(id, undefined, false);
      }
    }
    notifyRefresh();
    return getStatusPayload();
  }

  async function installDependencies(
    itemId: string,
  ): Promise<{ ok: boolean; output?: string; error?: string }> {
    const parsed = parseExtFileItemId(itemId);
    if (!parsed || !FOLDER_KINDS.has(parsed.kind)) {
      return { ok: false, error: "not a folder file item" };
    }
    const target = unitPath(parsed.kind, parsed.name);
    if (!pathExists(join(target, "package.json"))) {
      return { ok: false, error: "no package.json on this machine yet" };
    }
    try {
      const proc = Bun.spawn(["bun", "install"], {
        cwd: target,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, CI: "1" },
      });
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text().catch(() => ""),
        new Response(proc.stderr).text().catch(() => ""),
      ]);
      const code = await proc.exited;
      if (code !== 0) {
        const msg = (stderr || stdout || `bun install exited ${code}`).trim().slice(0, 2000);
        meta.error[itemId] = msg;
        saveMeta();
        notifyRefresh();
        return { ok: false, error: msg };
      }
      delete meta.error[itemId];
      if (parsed.kind === "plugin") meta.restartNeeded[itemId] = true;
      saveMeta();
      notifyRefresh();
      return { ok: true, output: (stdout || stderr).trim().slice(0, 2000) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      meta.error[itemId] = msg;
      saveMeta();
      notifyRefresh();
      return { ok: false, error: msg };
    }
  }

  async function applyNow(itemId: string): Promise<void> {
    if (!parseExtFileItemId(itemId)) throw new SharedItemValidationError("not a file item", 400);
    retryAttempts.delete(itemId);
    clearRetry(itemId);
    await applyOne(itemId, undefined);
  }

  function start(): void {
    if (started) return;
    started = true;
    recoverPendingSwap();
    void scanNow().catch((err) => {
      console.error("[webui] shared files scan failed:", err instanceof Error ? err.message : err);
    });
    const intervalMs = deps.scanIntervalMs ?? 10_000;
    if (intervalMs > 0) {
      interval = setInterval(() => {
        void scanNow().catch(() => undefined);
      }, intervalMs);
      interval.unref?.();
    }
  }

  if (deps.autoStart !== false) start();

  return {
    onItemsChanged,
    onPeerLink,
    getStatusPayload,
    scanNow,
    setReplaceGit,
    installDependencies,
    applyNow,
    handlePeerFile,
    start,
    waitApplyIdle: async () => {
      await applyChain.catch(() => undefined);
    },
  };
}
