/**
 * Shared file items (step 2): one folder/file = one `extfile.<kind>.<name>`
 * item; bytes travel over the encrypted link as a validated tar; extension
 * on/off is a separate `ext.enabled.<id>` item.
 * - A deletion is never deduced from absence: a folder that disappeared is
 *   only listed as "gone here" until the user says what to do.
 * - Every write into the config folder goes through `writeConfig`; in Git
 *   compare mode nothing is written.
 * - Only whole, quiet folders are published (two equal looks); nothing runs
 *   without a paired encrypted machine.
 * - Never copied: node_modules, .git, build output, extension config/state,
 *   .env*, key files, symlinks, files over 20 MB. A replaced folder keeps its
 *   own copies of those.
 */

import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher,
  type Stats,
} from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  MAX_FILE_ITEM_TOTAL_BYTES,
  extEnabledItemId,
  extFileItemId,
  parseExtEnabledItemId,
  parseExtFileItemId,
  validateFileItemValue,
  type ExtFileKind,
  type FileItemEntry,
  type FileItemSkipped,
  type FileItemValue,
  type SharedFileItemStatus,
  type SharedFilesStatus,
} from "./contract";
import {
  FOLDER_KINDS,
  declaresDependencies,
  readJson,
  normalizeFileItemValue,
  requirementsOf,
  singleFileName,
  valueHash,
  walkUnit,
  type Walk,
} from "./fileUnit";
import { SharedItemValidationError } from "./merge";
import { downloadArchive, streamUnitArchive, unmetRequirements } from "./fileTransfer";
import type { SharedDirectPeer, SharedPeerLinkInfo } from "./sync";
import type { SharedItem } from "./store";
import { extractTarSafely, pathExists } from "../machines/moveFiles";
import { copyFileAtomicSync, writeBytesAtomicSync } from "../machines/moveAtomic";
import { gitCheckIgnored, gitRemoteIdentity, gitRepoRoot, gitRun } from "../machines/moveGit";
import { hasManagedMarker, readExtensionManifest } from "../userExtensions";

const MAX_BACKUPS = 5;
const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
/** The one temp name a folder passes through inside a root; swept at start. */
const SWAP_NAME = ".webui-shared-swap";
const QUIET_MS = 5_000;
const SLOW_LOOK_MS = 5 * 60_000;
const RETRY_DELAYS = [120, 400, 1200, 3000, 5000, 5000];
const COMPARE_NOTE = "tracked by Git (compare mode) — nothing written";

export interface FileItemsConfig {
  configDir: string;
  extensionDir?: string;
  /** How long a folder must be unchanged before it is published. */
  quietMs?: number;
  /** False: never watch or scan by itself (checks drive the scans). */
  autoStart?: boolean;
  platform?: string;
  applyExtensionEnabled?: (extId: string, enabled: boolean) => void | Promise<void>;
}

export interface FileItemsManager {
  /** A paired encrypted machine exists. Without one nothing is scanned. */
  active: () => boolean;
  /** Start or stop watching after pairing changed. */
  refresh: () => void;
  onItemsChanged: (keys: string[], senderId?: string) => void;
  /** A link or a first choice arrived: try what is still waiting. */
  retryPending: () => void;
  /** Publish what is on disk now, waiting for unsettled folders once. */
  settle: () => Promise<void>;
  present: (itemId: string) => boolean;
  /** Any extension, plugin, skill, command or theme folder on this machine. */
  hasLocalUnits: () => boolean;
  getStatusPayload: () => SharedFilesStatus;
  scanNow: () => Promise<SharedFilesStatus>;
  setReplaceGit: (replaceGit: boolean) => Promise<SharedFilesStatus>;
  /** The user's answer for the folders that are gone here. */
  resolveGone: (removeEverywhere: boolean) => Promise<SharedFilesStatus>;
  installDependencies: (itemId: string) => Promise<{ ok: boolean; output?: string; error?: string }>;
  applyNow: (itemId: string) => Promise<void>;
  handlePeerFile: (senderId: string, url: URL) => Promise<Response>;
  /** THE config-folder write guard (Git compare mode also holds for engine config writes). */
  guardConfigWrite: () => Promise<{ ok: true } | { ok: false; error: string }>;
}

export interface FileItemsDeps extends FileItemsConfig {
  stateFile: string;
  selfId: () => string;
  selfName?: () => string;
  listDirectPeers: () => SharedDirectPeer[];
  getPeerLinkInfo: (peerId: string) => SharedPeerLinkInfo;
  peerRequest: (peerId: string, method: string, path: string, body?: string) => Promise<Response>;
  /** True while a paired machine is (or was last) linked encrypted. */
  hasEncryptedPeer: () => boolean;
  /** The first-pairing choice with this machine has been made here. */
  isReviewed: (peerId: string) => boolean;
  /** The other machine says it has made its first choice about this one. */
  isPeerReviewedByThem: (peerId: string) => boolean;
  getItems: () => Record<string, SharedItem>;
  putItem: (id: string, value: unknown, opts?: { localOnly?: boolean }) => SharedItem;
  deleteItem: (id: string) => SharedItem;
  setLocalOnly: (id: string, localOnly: boolean) => SharedItem;
  notifyRefresh: () => void;
}

interface BackupEntry {
  hash: string;
  at: number;
}

interface FileMeta {
  v: 1;
  replaceGit: boolean;
  local: Record<string, { present: boolean; hash: string | null }>;
  gitTracked: Record<string, boolean>;
  git: { repo: string | null; hasRemote: boolean; tracked: boolean };
  backups: Record<string, BackupEntry[]>;
  /** The local content last published or written: anything else is a local edit. */
  appliedHash: Record<string, string>;
  /** Disappeared here, waiting for the user's answer. */
  gone: Record<string, number>;
  error: Record<string, string>;
  restartNeeded: Record<string, boolean>;
  pendingSwap?: { target: string; newPath: string } | null;
  pendingTemp?: string | null;
}

type Unit =
  | { state: "absent" | "other" | "unreadable" }
  | { state: "ok"; value: FileItemValue; walk: Walk };

function emptyMeta(): FileMeta {
  return {
    v: 1,
    replaceGit: false,
    local: {},
    gitTracked: {},
    git: { repo: null, hasRemote: false, tracked: false },
    backups: {},
    appliedHash: {},
    gone: {},
    error: {},
    restartNeeded: {},
  };
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * The one way a unit is read and hashed (publishing, verifying an archive,
 * restoring a backup): excluded paths are listed, never hashed, and an
 * extension manifest is hashed in its canonical form (without `disabled`).
 */
export function createFileItems(deps: FileItemsDeps): FileItemsManager {
  const unmet = (value: FileItemValue | null): string[] =>
    unmetRequirements(value, deps.platform ?? process.platform, (name) => !!Bun.which(name));

  const stateDir = dirname(deps.stateFile);
  const stem = basename(deps.stateFile).replace(/\.json$/i, "");
  const metaPath = join(stateDir, `${stem}.files.json`);
  const backupsRoot = join(stateDir, "shared-settings-file-backups");
  /** Downloads and staging live here, never in the config folder. */
  const tmpRoot = join(stateDir, `${stem}.files-tmp`);
  const roots: Record<ExtFileKind, string> = {
    extension: deps.extensionDir ?? join(deps.configDir, "webui-extensions"),
    skill: join(deps.configDir, "skills"),
    plugin: join(deps.configDir, "plugins"),
    command: join(deps.configDir, "commands"),
    theme: join(deps.configDir, "themes"),
  };
  const quietMs = deps.quietMs ?? QUIET_MS;

  let savedMeta = "";
  const meta: FileMeta = loadMeta();
  let chain: Promise<unknown> = Promise.resolve();
  let scanPromise: Promise<SharedFilesStatus> | null = null;
  let running = false;
  let slowLook: ReturnType<typeof setInterval> | null = null;
  let scanTimer: ReturnType<typeof setTimeout> | null = null;
  let scanDue = 0;
  const watchers = new Map<string, FSWatcher>();
  const looks = new Map<string, { hash: string; at: number }>();
  const unsettled = new Set<string>();
  const retries = new Map<string, { attempts: number; timer: ReturnType<typeof setTimeout> }>();
  let lastStatusJson = "";

  function loadMeta(): FileMeta {
    const base = emptyMeta();
    const raw = readJson(metaPath) as Partial<FileMeta> | null;
    if (!raw || raw.v !== 1) return base;
    for (const key of ["local", "gitTracked", "appliedHash", "gone", "error", "restartNeeded", "backups"] as const) {
      const value = raw[key];
      if (value && typeof value === "object" && !Array.isArray(value)) Object.assign(base[key], value);
    }
    base.replaceGit = raw.replaceGit === true;
    if (raw.git && typeof raw.git === "object") Object.assign(base.git, raw.git);
    if (typeof raw.pendingSwap?.target === "string" && typeof raw.pendingSwap.newPath === "string") {
      base.pendingSwap = raw.pendingSwap;
    }
    if (typeof raw.pendingTemp === "string") base.pendingTemp = raw.pendingTemp;
    savedMeta = `${JSON.stringify(base, null, 2)}\n`;
    return base;
  }

  function saveMeta(): void {
    const text = `${JSON.stringify(meta, null, 2)}\n`;
    if (text === savedMeta) return;
    try {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      writeBytesAtomicSync(metaPath, "shared-files", text, 0o600, { beforeTemp: () => undefined });
      savedMeta = text;
    } catch (err) {
      console.error("[webui] could not save shared file state:", errText(err));
    }
  }

  function unitPath(kind: ExtFileKind, name: string): string {
    return join(roots[kind], FOLDER_KINDS.has(kind) ? name : singleFileName(kind, name));
  }

  function present(itemId: string): boolean {
    const parsed = parseExtFileItemId(itemId);
    return !!parsed && pathExists(unitPath(parsed.kind, parsed.name));
  }
  function hasLocalUnits(): boolean {
    return (Object.keys(roots) as ExtFileKind[]).some((kind) => names(kind).length > 0);
  }

  async function readUnit(kind: ExtFileKind, name: string): Promise<Unit> {
    const abs = unitPath(kind, name);
    let st: Stats;
    try {
      st = await lstat(abs);
    } catch (err) {
      return { state: (err as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "other" };
    }
    if (FOLDER_KINDS.has(kind) ? !st.isDirectory() : !st.isFile()) return { state: "other" };
    const walk = await walkUnit(kind, name, abs);
    if (walk.manifestUnreadable) return { state: "unreadable" };
    if (!FOLDER_KINDS.has(kind) && walk.files.length === 0) return { state: "other" };
    const value: FileItemValue = {
      format: 1,
      kind,
      name,
      hash: valueHash(kind, name, walk.files),
      size: walk.files.reduce((sum, f) => sum + f.size, 0),
      files: walk.files,
      skipped: walk.skipped.slice(0, 500),
      ...(declaresDependencies(abs) ? { packageDeps: true } : {}),
    };
    const requirements = requirementsOf(kind, abs, walk);
    if (requirements) value.requirements = requirements;
    return { state: "ok", value, walk };
  }

  function itemValue(id: string, item: SharedItem | undefined): FileItemValue | null {
    const parsed = parseExtFileItemId(id);
    if (!parsed || !item || item.deleted) return null;
    if (!validateFileItemValue(parsed.kind, parsed.name, item.value)) return null;
    const value = normalizeFileItemValue(parsed.kind, parsed.name, item.value as FileItemValue);
    return value ? value : null;
  }

  // ---- Git (cached until the repository's index or ignore rules change) -----

  let gitCache: { key: string; ignored: Map<string, boolean>; tracked: string[] } | null = null;

  function gitKey(): string | null {
    for (let dir = resolve(deps.configDir); ; dir = dirname(dir)) {
      const dot = join(dir, ".git");
      if (existsSync(dot)) {
        let gitDir = dot;
        try {
          if (statSync(dot).isFile()) gitDir = resolve(dir, readFileSync(dot, "utf8").replace(/^gitdir:\s*/, "").trim());
        } catch {
          /* keep .git */
        }
        const parts = [
          join(gitDir, "index"),
          join(gitDir, "config"),
          join(gitDir, "info", "exclude"),
          join(dir, ".gitignore"),
          join(deps.configDir, ".gitignore"),
        ].map((path) => {
          try {
            const st = statSync(path);
            return `${st.mtimeMs}:${st.size}`;
          } catch {
            return "-";
          }
        });
        return `${dir}|${parts.join("|")}`;
      }
      if (dirname(dir) === dir) return null;
    }
  }

  function repoRel(repo: string, abs: string): string | null {
    const rel = relative(repo, resolve(abs));
    return !rel || rel.startsWith("..") || isAbsolute(rel) ? null : rel.split(sep).join("/");
  }

  async function refreshGit(): Promise<void> {
    const key = gitKey();
    if (key && gitCache?.key === key) return;
    const repo = key ? await gitRepoRoot(deps.configDir) : null;
    if (!repo) {
      gitCache = null;
      meta.git = { repo: null, hasRemote: false, tracked: false };
      return;
    }
    const remote = await gitRemoteIdentity(repo);
    const paths = Object.values(roots).flatMap((root) => repoRel(repo, root) ?? []);
    const listed = paths.length
      ? await gitRun(["ls-files", "-z", "--", ...paths], { cwd: repo, allowFail: true })
      : null;
    const tracked = listed?.code === 0 ? new TextDecoder().decode(listed.stdout).split("\0").filter(Boolean) : [];
    gitCache = { key: key!, ignored: new Map(), tracked };
    meta.git = { repo, hasRemote: !!(remote.configured || remote.expanded), tracked: tracked.length > 0 };
  }

  async function gitStateOf(kind: ExtFileKind, name: string): Promise<{ tracked: boolean; ignored: boolean }> {
    const repo = meta.git.repo;
    const rel = repo ? repoRel(repo, unitPath(kind, name)) : null;
    if (!repo || !rel || !gitCache) return { tracked: false, ignored: false };
    const folder = FOLDER_KINDS.has(kind);
    const tracked = gitCache.tracked.some((p) => (folder ? p.startsWith(`${rel}/`) : p === rel));
    if (tracked) return { tracked, ignored: false };
    let ignored = gitCache.ignored.get(rel);
    if (ignored === undefined) {
      ignored = (folder && (await gitCheckIgnored(repo, `${rel}/`))) || (await gitCheckIgnored(repo, rel));
      gitCache.ignored.set(rel, ignored);
    }
    return { tracked, ignored };
  }

  function compareMode(): boolean {
    return meta.git.repo !== null && !meta.replaceGit && (meta.git.hasRemote || meta.git.tracked);
  }
  /** THE guard: every write into the config folder goes through here. */
  async function guardConfigWrite(): Promise<{ ok: true } | { ok: false; error: string }> {
    await refreshGit();
    return compareMode() ? { ok: false, error: COMPARE_NOTE } : { ok: true };
  }
  async function writeConfig(errorKey: string, write: () => void | Promise<void>): Promise<boolean> {
    const guard = await guardConfigWrite();
    if (!guard.ok) {
      meta.error[errorKey] = guard.error;
      return false;
    }
    await write();
    return true;
  }

  // ---- status ---------------------------------------------------------------

  function originName(id: string): string {
    if (id === deps.selfId()) return deps.selfName?.() || "this machine";
    return deps.listDirectPeers().find((p) => p.id === id)?.name ?? id;
  }

  function statusForItem(id: string, item: SharedItem | undefined): SharedFileItemStatus | null {
    const parsed = parseExtFileItemId(id);
    if (!parsed) return null;
    const { kind, name } = parsed;
    const value = itemValue(id, item);
    const localPresent = meta.local[id]?.present === true;
    const localHash = localPresent ? meta.local[id]!.hash : null;
    const itemHash = value ? valueHash(value.kind, value.name, value.files) : null;
    const compare = compareMode();
    const differs = item?.deleted ? localPresent : !item || !localPresent || localHash !== itemHash;
    let state: SharedFileItemStatus["state"];
    if (item?.localOnly) state = "only-this-machine";
    else if (meta.gone[id]) state = "deleted-here";
    else if (compare && differs) state = "compare-blocked";
    else if (!item) state = localPresent ? "deleted-remote" : "missing-here";
    else if (item.deleted) state = localPresent ? "deleted-remote" : "synced";
    else if (!itemHash) state = "differs";
    else if (!localPresent) state = "missing-here";
    else state = differs ? "differs" : "synced";
    const target = unitPath(kind, name);
    const needsBunInstall =
      FOLDER_KINDS.has(kind) &&
      (value?.packageDeps === true || declaresDependencies(target)) &&
      !pathExists(join(target, "node_modules"));
    return {
      id,
      kind,
      name,
      state,
      localPresent,
      localHash,
      itemHash,
      localOnly: item?.localOnly === true,
      origin: item?.origin ?? null,
      originName: item?.origin ? originName(item.origin) : null,
      tracked: meta.gitTracked[id] === true,
      compareBlocked: compare,
      skipped: value?.skipped ?? [],
      missingRequirements: unmet(value),
      needsBunInstall,
      restartNeeded: meta.restartNeeded[id] === true,
      ...(meta.error[id] ? { error: meta.error[id] } : {}),
    };
  }

  function getStatusPayload(): SharedFilesStatus {
    const items = deps.getItems();
    const ids = new Set([
      ...Object.keys(items),
      ...Object.keys(meta.local),
      ...Object.keys(meta.error),
      ...Object.keys(meta.gone),
    ]);
    const entries: Record<string, SharedFileItemStatus> = {};
    for (const id of [...ids].sort()) {
      const status = statusForItem(id, items[id]);
      if (status) entries[id] = status;
    }
    return {
      replaceGit: meta.replaceGit,
      gitRepo: meta.git.repo,
      gitRemote: meta.git.hasRemote,
      compareMode: compareMode(),
      gone: Object.keys(meta.gone).sort(),
      entries,
    };
  }

  function notifyRefresh(): void {
    saveMeta();
    const json = JSON.stringify(getStatusPayload());
    if (json === lastStatusJson) return;
    lastStatusJson = json;
    deps.notifyRefresh();
  }

  // ---- scanning -------------------------------------------------------------

  /** Two equal looks at least quietMs apart, and no change within quietMs. */
  function settled(id: string, hash: string, newest: number): boolean {
    if (quietMs <= 0) return true;
    const now = Date.now();
    const first = looks.get(id);
    if (!first || first.hash !== hash) looks.set(id, { hash, at: now });
    else if (now - first.at >= quietMs && now - newest >= quietMs) return true;
    unsettled.add(id);
    scheduleScan(quietMs + 50);
    return false;
  }

  function scheduleScan(delay: number): void {
    if (!running) return;
    const due = Date.now() + delay;
    if (scanTimer && scanDue <= due) return;
    if (scanTimer) clearTimeout(scanTimer);
    scanDue = due;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      void scanNow().catch(() => undefined);
    }, delay);
    scanTimer.unref?.();
  }

  function names(kind: ExtFileKind): string[] {
    const suffix = FOLDER_KINDS.has(kind) ? "" : singleFileName(kind, "");
    try {
      return readdirSync(roots[kind], { withFileTypes: true })
        .filter((d) => (suffix ? d.isFile() && d.name.endsWith(suffix) : d.isDirectory()))
        .map((d) => d.name.slice(0, d.name.length - suffix.length))
        .filter((name) => SAFE_NAME_RE.test(name) && !isGenerated(kind, name))
        .sort();
    } catch {
      return [];
    }
  }

  /** Our own generated folders and npm-installed plugins are never shared. */
  function isGenerated(kind: ExtFileKind, name: string): boolean {
    if (kind !== "extension" && kind !== "plugin") return false;
    const dir = join(roots[kind], name);
    if (name === "node_modules" || name.startsWith("opencode-webui") || hasManagedMarker(dir)) return true;
    if (kind !== "plugin") return false;
    const own = readJson(join(dir, "package.json"));
    if (!own) return false;
    const pkg = typeof own.name === "string" ? own.name : name;
    const root = readJson(join(roots.plugin, "package.json"));
    const listed = ["dependencies", "optionalDependencies", "devDependencies"].some((key) =>
      Object.prototype.hasOwnProperty.call(root?.[key] ?? {}, pkg),
    );
    return listed || pathExists(join(roots.plugin, "node_modules", pkg));
  }

  function watchDirs(dirs: Set<string>): void {
    for (const [dir, watcher] of watchers) {
      if (dirs.has(dir)) continue;
      watcher.close();
      watchers.delete(dir);
    }
    if (!running) return;
    for (const dir of dirs) {
      if (watchers.has(dir)) continue;
      try {
        const watcher = watch(dir, { persistent: false }, () => scheduleScan(300));
        watcher.on("error", () => {
          watcher.close();
          watchers.delete(dir);
        });
        watchers.set(dir, watcher);
      } catch {
        /* gone meanwhile; the next look attaches again */
      }
    }
  }

  /** Publish one unit found on disk, unless it is only waiting to be written. */
  async function publish(kind: ExtFileKind, name: string, unit: Unit & { state: "ok" }): Promise<void> {
    const id = extFileItemId(kind, name);
    const { value, walk } = unit;
    const git = await gitStateOf(kind, name);
    meta.gitTracked[id] = git.tracked;
    meta.local[id] = { present: true, hash: value.hash };
    delete meta.gone[id];
    const existing = deps.getItems()[id];
    const accounted = meta.appliedHash[id];
    const localOnly = git.ignored;
    const put = (): void => {
      deps.putItem(id, value, existing ? {} : { localOnly });
      meta.appliedHash[id] = value.hash;
      delete meta.error[id];
    };
    const existingValue = existing && !existing.deleted ? (existing.value as FileItemValue | undefined) : undefined;
    const existingHash = existingValue
      ? valueHash(existingValue.kind, existingValue.name, existingValue.files)
      : null;
    if (existing && !existing.deleted && existingHash === value.hash) {
      meta.appliedHash[id] = value.hash;
    } else if (existing && accounted === value.hash) {
      // Unchanged here since we last looked: the item is newer, apply writes it.
    } else if (existing && !existing.deleted && accounted === undefined && existing.origin !== deps.selfId()) {
      meta.appliedHash[id] = value.hash;
    } else if (value.size > MAX_FILE_ITEM_TOTAL_BYTES) {
      meta.error[id] = "too big to share";
    } else if (settled(id, value.hash, walk.newest)) {
      put();
    }
    if (kind !== "extension") return;
    const manifestId = typeof walk.manifest?.id === "string" ? walk.manifest.id : name;
    const enabledId = extEnabledItemId(manifestId);
    if (!deps.getItems()[id] || deps.getItems()[enabledId]) return;
    deps.putItem(enabledId, walk.manifest?.disabled !== true, {
      localOnly: localOnly || deps.getItems()[id]!.localOnly,
    });
  }

  async function doScan(): Promise<SharedFilesStatus> {
    if (!active()) return getStatusPayload();
    await refreshGit();
    unsettled.clear();
    const dirs = new Set(Object.values(roots).filter((root) => existsSync(root)));
    const seen = new Set<string>();
    for (const kind of Object.keys(roots) as ExtFileKind[]) {
      for (const name of names(kind)) {
        const id = extFileItemId(kind, name);
        try {
          const unit = await readUnit(kind, name);
          if (unit.state === "unreadable") {
            seen.add(id);
            unsettled.add(id);
            looks.delete(id);
            meta.error[id] = "manifest unreadable — left alone";
            if (FOLDER_KINDS.has(kind)) dirs.add(unitPath(kind, name));
          }
          if (unit.state !== "ok") continue;
          seen.add(id);
          for (const dir of unit.walk.dirs) dirs.add(dir);
          if (meta.error[id]?.startsWith("manifest unreadable")) delete meta.error[id];
          await publish(kind, name, unit);
        } catch (err) {
          meta.error[id] = errText(err);
        }
      }
    }

    // Folders we knew that are not there any more: ask, never delete.
    for (const [id, local] of Object.entries(meta.local)) {
      if (seen.has(id) || !local.present || present(id)) continue;
      const item = deps.getItems()[id];
      if (item && !item.deleted && !item.localOnly) {
        if (!settled(id, "absent", 0)) continue;
        meta.gone[id] = Date.now();
      }
      meta.local[id] = { present: false, hash: null };
      delete meta.appliedHash[id];
      delete meta.error[id];
    }
    watchDirs(dirs);
    notifyRefresh();
    enqueuePending();
    return getStatusPayload();
  }

  /** Run after whatever is being written, so a scan never sees half a swap. */
  function queue<T>(work: () => Promise<T>): Promise<T> {
    const next = chain.then(work);
    chain = next.catch(() => undefined);
    return next;
  }

  function scanNow(): Promise<SharedFilesStatus> {
    scanPromise ??= queue(doScan).finally(() => {
      scanPromise = null;
    });
    return scanPromise;
  }

  async function settle(): Promise<void> {
    if (!active()) return;
    await scanNow();
    if (unsettled.size === 0 || quietMs <= 0) return;
    await new Promise((done) => setTimeout(done, quietMs + 50));
    await scanNow();
  }

  // ---- writing --------------------------------------------------------------

  /** Copy the current unit into the state folder. False = could not, do not touch it. */
  function backup(id: string, kind: ExtFileKind, name: string, hash: string): boolean {
    const dir = join(backupsRoot, id, hash);
    try {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(join(dir, "unit"), { recursive: true, mode: 0o700 });
      cpSync(unitPath(kind, name), FOLDER_KINDS.has(kind) ? join(dir, "unit") : join(dir, "unit", singleFileName(kind, name)), {
        recursive: true,
        preserveTimestamps: true,
        verbatimSymlinks: true,
        filter: (source) => basename(source) !== "node_modules",
      });
    } catch (err) {
      console.warn("[webui] shared file backup failed:", errText(err));
      return false;
    }
    const list = [{ hash, at: Date.now() }, ...(meta.backups[id] ?? []).filter((e) => e.hash !== hash)];
    for (const drop of list.splice(MAX_BACKUPS)) rmSync(join(backupsRoot, id, drop.hash), { recursive: true, force: true });
    meta.backups[id] = list;
    return true;
  }

  /**
   * Put a verified staged unit in place. Folders pass through SWAP_NAME beside
   * the target; `keep` are this machine's own never-shared paths, carried over.
   */
  function swapIn(kind: ExtFileKind, name: string, staged: string, keep: FileItemSkipped[]): void {
    const target = unitPath(kind, name);
    mkdirSync(dirname(target), { recursive: true });
    if (!FOLDER_KINDS.has(kind)) {
      const file = join(staged, singleFileName(kind, name));
      copyFileAtomicSync(file, target, "shared-files", statSync(file).mode & 0o777, {
        beforeTemp: (temp) => {
          meta.pendingTemp = temp;
          saveMeta();
        },
        afterTemp: () => void (meta.pendingTemp = null),
      });
      return;
    }
    const beside = join(dirname(target), SWAP_NAME);
    rmSync(beside, { recursive: true, force: true });
    try {
      renameSync(staged, beside);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
      cpSync(staged, beside, { recursive: true, preserveTimestamps: true });
    }
    for (const { path } of keep) {
      const from = join(target, path);
      const to = join(beside, path);
      if (path === "." || !pathExists(from) || pathExists(to)) continue;
      mkdirSync(dirname(to), { recursive: true });
      cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    }
    meta.pendingSwap = { target, newPath: beside };
    saveMeta();
    rmSync(target, { recursive: true, force: true });
    renameSync(beside, target);
    meta.pendingSwap = null;
    saveMeta();
  }

  /** Finish or throw away what a killed process left behind. */
  function sweep(): void {
    try {
      const swap = meta.pendingSwap;
      if (swap && pathExists(swap.newPath)) {
        rmSync(swap.target, { recursive: true, force: true });
        renameSync(swap.newPath, swap.target);
      }
      if (meta.pendingTemp) rmSync(meta.pendingTemp, { force: true });
      for (const root of Object.values(roots)) {
        const left = join(root, SWAP_NAME);
        if (pathExists(left)) rmSync(left, { recursive: true, force: true });
      }
      rmSync(tmpRoot, { recursive: true, force: true });
      if (swap || meta.pendingTemp) {
        meta.pendingSwap = null;
        meta.pendingTemp = null;
        saveMeta();
      }
    } catch (err) {
      console.warn("[webui] could not clean up shared file leftovers:", errText(err));
    }
  }

  async function withTemp<T>(run: (dir: string) => Promise<T>): Promise<T> {
    mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(tmpRoot, "t-"));
    try {
      return await run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** A staged unit must hold exactly the manifest's files and, from a peer, nothing else. */
  async function verify(dir: string, value: FileItemValue, fromPeer: boolean): Promise<void> {
    const { kind, name } = value;
    const folder = FOLDER_KINDS.has(kind);
    if (!folder && value.files[0]?.path !== singleFileName(kind, name)) throw new Error("invalid file item manifest path");
    if (fromPeer && !folder && (await readdir(dir)).length !== 1) throw new Error("unexpected file in archive");
    const walk = await walkUnit(kind, name, folder ? dir : join(dir, singleFileName(kind, name)));
    if (walk.manifestUnreadable) throw new Error("unreadable extension manifest");
    if (fromPeer && walk.skipped.length > 0) throw new Error(`refused path in file item: ${walk.skipped[0]!.path}`);
    if (fromPeer && folder) {
      const expectedDirs = new Set<string>();
      for (const file of value.files) {
        let at = file.path;
        while (at.includes("/")) {
          at = at.slice(0, at.lastIndexOf("/"));
          expectedDirs.add(at);
        }
      }
      for (const d of walk.dirs) {
        const rel = relative(dir, d).split(sep).join("/");
        if (rel !== "" && !expectedDirs.has(rel)) throw new Error(`unexpected directory in archive: ${rel}`);
      }
    }
    const key = (files: FileItemEntry[]): string => files.map((f) => `${f.path}\0${f.size}\0${f.sha256}`).join("\n");
    if (key(walk.files) !== key(value.files)) throw new Error("archive does not match the file item");
    for (const file of value.files) {
      chmodSync(join(dir, file.path), file.mode);
    }
  }

  /** Back up, write the staged unit and set its on/off state. */
  async function commit(id: string, value: FileItemValue, staged: string): Promise<void> {
    const { kind, name } = value;
    const current = await readUnit(kind, name);
    if (current.state === "unreadable" || current.state === "other") throw new Error("local folder left alone");
    if (current.state === "ok" && !backup(id, kind, name, current.value.hash)) {
      throw new Error("backup failed — not replaced");
    }
    // Arrive with the right on/off state, so nothing is briefly switched on.
    const manifest = kind === "extension" ? readExtensionManifest(staged) : null;
    if (manifest?.status === "ok") {
      const manifestId = typeof manifest.manifest.id === "string" ? manifest.manifest.id : name;
      const shared = deps.getItems()[extEnabledItemId(manifestId)]?.value;
      const local = current.state === "ok" ? current.walk.manifest?.disabled !== true : true;
      const enabled = (typeof shared === "boolean" ? shared : local) && unmet(value).length === 0;
      const next = { ...manifest.manifest, ...(enabled ? {} : { disabled: true }) };
      if (enabled) delete next.disabled;
      writeFileSync(join(staged, "manifest.json"), `${JSON.stringify(next, null, 2)}\n`);
    }
    const written = await writeConfig(id, () =>
      swapIn(kind, name, staged, current.state === "ok" ? current.walk.skipped : []),
    );
    if (!written) return;
    const canonical = valueHash(kind, name, value.files);
    meta.local[id] = { present: true, hash: canonical };
    meta.appliedHash[id] = canonical;
    delete meta.error[id];
    if (kind === "plugin") meta.restartNeeded[id] = true;
    saveMeta();
    if (kind === "extension") await applyEnabled(name);
  }

  function folderOfExtension(extId: string): string {
    if (pathExists(join(roots.extension, extId))) return extId;
    return names("extension").find((name) => {
      const read = readExtensionManifest(join(roots.extension, name));
      return read.status === "ok" && read.manifest.id === extId;
    }) ?? extId;
  }

  async function applyEnabled(folderOrId: string, remote = true): Promise<void> {
    const folder = folderOfExtension(folderOrId);
    const read = readExtensionManifest(join(roots.extension, folder));
    if (read.status === "unreadable") return;
    const manifest = read.status === "ok" ? read.manifest : null;
    const extId = typeof manifest?.id === "string" ? manifest.id : folder;
    const wanted = deps.getItems()[extEnabledItemId(extId)];
    if (!wanted || wanted.deleted || typeof wanted.value !== "boolean") return;
    const key = extFileItemId("extension", folder);
    const missing = unmet(itemValue(key, deps.getItems()[key]));
    if (wanted.value && missing.length > 0) meta.error[key] = `missing here: ${missing.join(", ")} — switched off`;
    else if (meta.error[key]?.startsWith("missing here:")) delete meta.error[key];
    const enabled = wanted.value && missing.length === 0;
    // Nothing to write when the folder already says so.
    if ((manifest?.disabled === true) === !enabled) return;
    try {
      if (remote) await writeConfig(key, () => deps.applyExtensionEnabled?.(extId, enabled));
      else await deps.applyExtensionEnabled?.(extId, enabled);
    } catch (err) {
      meta.error[key] = errText(err);
    }
  }

  async function applyDeletion(id: string, kind: ExtFileKind, name: string): Promise<void> {
    delete meta.gone[id];
    const current = await readUnit(kind, name);
    if (current.state === "absent") {
      meta.local[id] = { present: false, hash: null };
      delete meta.appliedHash[id];
      delete meta.error[id];
      return;
    }
    // Only content we know about is removed; a local edit is published instead.
    if (current.state !== "ok" || meta.appliedHash[id] !== current.value.hash) return scheduleScan(300);
    if (!backup(id, kind, name, current.value.hash)) throw new Error("backup failed — nothing deleted");
    const written = await writeConfig(id, () => rmSync(unitPath(kind, name), { recursive: true, force: true }));
    if (!written) return;
    meta.local[id] = { present: false, hash: null };
    delete meta.appliedHash[id];
    delete meta.error[id];
    if (kind === "plugin") meta.restartNeeded[id] = true;
  }

  function linked(peerId: string): boolean {
    const info = deps.getPeerLinkInfo(peerId);
    return info.known && info.online && info.encrypted && deps.isReviewed(peerId);
  }
  async function applyOne(id: string, senderId: string | undefined): Promise<void> {
    const parsed = parseExtFileItemId(id);
    const item = deps.getItems()[id];
    if (!parsed || !item || item.localOnly || !active()) return;
    const { kind, name } = parsed;
    if (item.deleted) return applyDeletion(id, kind, name);
    if (meta.gone[id]) return;
    const value = itemValue(id, item);
    if (!value) {
      meta.error[id] = "invalid file item manifest";
      return;
    }
    const current = await readUnit(kind, name);
    if (current.state === "unreadable" || current.state === "other") return scheduleScan(quietMs + 50);
    // We knew it and it is gone: that is a question, not a reason to write it back.
    if (current.state === "absent" && meta.local[id]?.present) return scheduleScan(300);
    const localHash = current.state === "ok" ? current.value.hash : null;
    const itemHash = valueHash(kind, name, value.files);
    if (localHash === itemHash) {
      meta.local[id] = { present: true, hash: localHash };
      meta.appliedHash[id] = itemHash;
      delete meta.error[id];
      if (kind === "extension") await applyEnabled(name);
      return;
    }
    if (current.state === "ok") {
      const accounted = meta.appliedHash[id];
      // A local edit not yet published, or a folder being written right now.
      if (accounted !== undefined && accounted !== localHash) return scheduleScan(300);
      if (accounted === undefined && Date.now() - current.walk.newest < quietMs) return scheduleScan(quietMs + 50);
    }
    meta.local[id] = { present: current.state === "ok", hash: localHash };
    await refreshGit();
    if (compareMode()) {
      meta.error[id] = COMPARE_NOTE;
      return;
    }
    const missing = kind === "plugin" ? unmet(value) : [];
    if (missing.length > 0) {
      // The files wait on the other machine; plugins/ gets nothing it cannot run.
      meta.error[id] = `needs ${missing.join(", ")}`;
      return;
    }
    let lastError = "";
    let choicePending = false;
    const saved = join(backupsRoot, id, value.hash, "unit");
    const sources = [
      ...(meta.backups[id]?.some((e) => e.hash === value.hash) && pathExists(saved) ? [null] : []),
      ...new Set([senderId, ...deps.listDirectPeers().map((p) => p.id)].filter((p): p is string => !!p && linked(p))),
    ];
    for (const peerId of sources) {
      try {
        await withTemp(async (tmp) => {
          const staged = join(tmp, "unit");
          mkdirSync(staged, { mode: 0o700 });
          if (peerId === null) {
            cpSync(saved, staged, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
          } else {
            await downloadArchive(deps.peerRequest, peerId, id, value, join(tmp, "incoming.tar"), deps.isReviewed(peerId));
            await extractTarSafely(join(tmp, "incoming.tar"), staged);
          }
          await verify(staged, value, peerId !== null);
          await commit(id, value, staged);
        });
        clearRetry(id);
        return;
      } catch (err) {
        // A 403 is the other side's first choice still missing: wait quietly, retry later.
        if ((err as { status?: number }).status === 403 && peerId !== null) {
          choicePending = true;
          continue;
        }
        // A broken backup is the real story; a peer's "not here" must not hide it.
        lastError = lastError.startsWith("backup: ") ? lastError : `${peerId === null ? "backup: " : ""}${errText(err)}`;
      }
    }
    if (choicePending && !lastError) {
      delete meta.error[id];
      scheduleRetry(id, senderId);
      return;
    }
    meta.error[id] = lastError || "no online encrypted machine has this file item yet";
    scheduleRetry(id, senderId);
  }

  function clearRetry(id: string): void {
    const retry = retries.get(id);
    if (retry) clearTimeout(retry.timer);
    retries.delete(id);
  }
  function scheduleRetry(id: string, senderId: string | undefined): void {
    const attempts = retries.get(id)?.attempts ?? 0;
    const delay = RETRY_DELAYS[attempts];
    if (delay === undefined) return;
    clearRetry(id);
    const timer = setTimeout(() => enqueueApply(id, senderId), delay);
    timer.unref?.();
    retries.set(id, { attempts: attempts + 1, timer });
  }

  function enqueueApply(id: string, senderId?: string): void {
    void queue(async () => {
      try {
        await applyOne(id, senderId);
      } catch (err) {
        meta.error[id] = errText(err);
        scheduleRetry(id, senderId);
      }
      if (active()) notifyRefresh();
    });
  }

  /** Items that are not what this machine has on disk. */
  function enqueuePending(): void {
    for (const [id, item] of Object.entries(deps.getItems())) {
      if (!parseExtFileItemId(id) || item.localOnly || unsettled.has(id)) continue;
      const state = statusForItem(id, item)!.state;
      if (state === "missing-here" || state === "differs" || state === "deleted-remote") enqueueApply(id);
    }
  }

  function retryPending(): void {
    refresh();
    if (!active()) return;
    for (const id of [...retries.keys()]) clearRetry(id);
    enqueuePending();
  }

  function onItemsChanged(keys: string[], senderId?: string): void {
    if (keys.length === 0 || !active()) return;
    for (const id of keys) {
      if (parseExtFileItemId(id)) {
        clearRetry(id);
        enqueueApply(id, senderId);
      } else {
        const enabled = parseExtEnabledItemId(id);
        if (enabled) {
          const remote = senderId !== undefined;
          void queue(() => applyEnabled(enabled.extId, remote).then(notifyRefresh));
        }
      }
    }
  }

  // ---- peer archive --------------------------------------------------------

  async function handlePeerFile(senderId: string, url: URL): Promise<Response> {
    const refuse = (error: string, status: number): Response => Response.json({ error }, { status });
    try {
      const info = deps.getPeerLinkInfo(senderId);
      if (!info.known || !info.online || !info.encrypted) return refuse("encrypted link required", 403);
      if (!deps.isReviewed(senderId)) return refuse("first choice required here", 403);
      const statedReviewed = url.searchParams.get("reviewed") === "1";
      if (!statedReviewed && !deps.isPeerReviewedByThem(senderId)) {
        return refuse("first choice required on the other machine", 403);
      }
      const id = url.searchParams.get("id") ?? "";
      const parsed = parseExtFileItemId(id);
      if (!parsed) return refuse("invalid file item id", 400);
      const item = deps.getItems()[id];
      if (!item || item.localOnly) return refuse("not shared here", 404);
      if (item.deleted) return refuse("file item deleted", 404);
      const value = itemValue(id, item);
      if (!value) return refuse("invalid file item manifest", 409);
      const wanted = url.searchParams.get("hash");
      const canonical = valueHash(parsed.kind, parsed.name, value.files);
      if (wanted && wanted !== value.hash && wanted !== canonical) return refuse("file item changed", 409);
      const current = await readUnit(parsed.kind, parsed.name);
      if (current.state !== "ok" || current.value.hash !== canonical) {
        return refuse("file item not available here yet", 409);
      }
      return await streamUnitArchive(unitPath(parsed.kind, parsed.name), tmpRoot, value);
    } catch (err) {
      return refuse(errText(err), 409);
    }
  }

  // ---- user actions and lifecycle ------------------------------------------

  async function setReplaceGit(replaceGit: boolean): Promise<SharedFilesStatus> {
    meta.replaceGit = replaceGit;
    saveMeta();
    // Write what was only compared before the scan takes it for a local edit.
    if (replaceGit) for (const id of Object.keys(deps.getItems())) enqueueApply(id);
    await scanNow();
    return getStatusPayload();
  }

  async function resolveGone(removeEverywhere: boolean): Promise<SharedFilesStatus> {
    for (const id of Object.keys(meta.gone)) {
      delete meta.gone[id];
      if (present(id)) continue;
      if (removeEverywhere) deps.deleteItem(id);
      else deps.setLocalOnly(id, true);
    }
    notifyRefresh();
    return getStatusPayload();
  }

  async function installDependencies(itemId: string): Promise<{ ok: boolean; output?: string; error?: string }> {
    const parsed = parseExtFileItemId(itemId);
    if (!parsed || !FOLDER_KINDS.has(parsed.kind)) return { ok: false, error: "not a folder file item" };
    const target = unitPath(parsed.kind, parsed.name);
    if (!pathExists(join(target, "package.json"))) return { ok: false, error: "no package.json on this machine yet" };
    let output = "";
    let failure = "";
    try {
      const written = await writeConfig(itemId, async () => {
        const proc = Bun.spawn(["bun", "install"], {
          cwd: target,
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, CI: "1" },
        });
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        output = (stdout || stderr).trim().slice(0, 2000);
        if (code !== 0) failure = (stderr || stdout || `bun install exited ${code}`).trim().slice(0, 2000);
      });
      if (!written) failure = COMPARE_NOTE;
    } catch (err) {
      failure = errText(err);
    }
    if (failure) meta.error[itemId] = failure;
    else {
      delete meta.error[itemId];
      if (parsed.kind === "plugin") meta.restartNeeded[itemId] = true;
    }
    notifyRefresh();
    return failure ? { ok: false, error: failure } : { ok: true, output };
  }

  async function applyNow(itemId: string): Promise<void> {
    if (!parseExtFileItemId(itemId)) throw new SharedItemValidationError("not a file item", 400);
    clearRetry(itemId);
    await queue(() => applyOne(itemId, undefined));
    notifyRefresh();
  }

  function active(): boolean {
    return deps.hasEncryptedPeer();
  }
  function refresh(): void {
    const wanted = deps.autoStart !== false && active();
    if (wanted === running) return;
    running = wanted;
    if (!wanted) {
      if (slowLook) clearInterval(slowLook);
      if (scanTimer) clearTimeout(scanTimer);
      slowLook = scanTimer = null;
      for (const id of [...retries.keys()]) clearRetry(id);
      watchDirs(new Set());
      return;
    }
    slowLook = setInterval(() => void scanNow().catch(() => undefined), SLOW_LOOK_MS);
    slowLook.unref?.();
    void scanNow().catch((err) => console.error("[webui] shared files scan failed:", errText(err)));
  }

  sweep();
  refresh();

  return {
    active,
    refresh,
    onItemsChanged,
    retryPending,
    settle,
    present,
    hasLocalUnits,
    getStatusPayload,
    scanNow,
    setReplaceGit,
    resolveGone,
    installDependencies,
    applyNow,
    handlePeerFile,
    guardConfigWrite,
  };
}
