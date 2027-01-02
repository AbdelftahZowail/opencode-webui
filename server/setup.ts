/**
 * First-run setup — a fast global command and the webui's OpenCode plugins.
 *
 * The webui is a foreground process; `bunx opencode-webui` re-resolves the
 * package each time (slow) and nothing restarts it after a reboot. This module
 * makes the webui self-install, once, into the user's environment:
 *
 *   1. a launcher shim on PATH (`~/.local/bin/opencode-webui`) that execs the
 *      installed entry with bun directly — no bunx resolution, no network;
 *      a bunx install lives in a temp dir the OS can wipe, so it is first
 *      mirrored to `<state>/entry/<version>/` (hardlinks — no disk, no
 *      network) and the shim + plugin launch from the mirror;
 *   2. the built-in OpenCode plugins and every shipped extension's `engine/`
 *      payload in `<config>/opencode/plugins/`: the lifecycle plugin
 *      (`opencode-webui`), shelf tools (`opencode-webui-shelf`), preview hint
 *      (`opencode-webui-preview`), machine tools (`opencode-webui-machines`),
 *      usage limits (`opencode-webui-limits`) and `opencode-webui-ext-<id>`
 *      for shipped extensions with an `engine/` folder (ask-user, status).
 *      All share one marker-gated install/remove path; a shipped extension
 *      that is off has its plugin removed and restored when turned on;
 *   3. `launch.json` in the state dir — the stable handoff the plugin reads;
 *   4. a pidfile so `stop` / `restart` / `update` can find the running server.
 *
 * Gating, one state the user owns (same shape as before): a dev checkout and
 * `WEBUI_SANDBOX=1` never install; `WEBUI_NO_SETUP=1` (or `WEBUI_NO_PLUGIN=1`
 * for just the plugin) skips a run; `uninstall` removes everything and records
 * the decline so the next boot does not resurrect it. Files are only
 * overwritten when they carry our own marker — a foreign file of the same name
 * is left alone and reported.
 *
 * This is a deliberate, documented exception to the "webui never installs
 * engine plugins" rule in docs/reference/engine-payload-convention.md: the
 * webui installs *its own* plugins (lifecycle + shelf tools + preview hint +
 * machine tools + usage limits) and the `engine/` payloads of its shipped
 * extensions, opt-out. The shipped extension engines are copied as real files
 * so installed plugins never depend on a versioned app path an update removes.
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  LIFECYCLE_PLUGIN_PACKAGE_JSON,
  LIFECYCLE_PLUGIN_SOURCE,
} from "./lifecyclePlugin";
import {
  LIMITS_ENGINE_PLUGIN_ID,
  LIMITS_ENGINE_PLUGIN_PACKAGE_JSON,
  LIMITS_ENGINE_PLUGIN_SOURCE,
} from "./limitsEnginePlugin";
import {
  MACHINE_ENGINE_PLUGIN_ID,
  MACHINE_ENGINE_PLUGIN_PACKAGE_JSON,
  MACHINE_ENGINE_PLUGIN_SOURCE,
} from "./machineEnginePlugin";
import {
  PREVIEW_ENGINE_PLUGIN_ID,
  PREVIEW_ENGINE_PLUGIN_PACKAGE_JSON,
  PREVIEW_ENGINE_PLUGIN_SOURCE,
} from "./previewEnginePlugin";
import {
  SHELF_ENGINE_PLUGIN_ID,
  SHELF_ENGINE_PLUGIN_PACKAGE_JSON,
  SHELF_ENGINE_PLUGIN_SOURCE,
} from "./shelfEnginePlugin";
import { runConfigCli } from "./config";
import { discoverShippedEnginePlugins, type ShippedEnginePlugin } from "./shippedEnginePlugins";
import { xdgConfigHome, xdgPath, xdgStateHome } from "./xdg";
import { packageVersion } from "./version";

export const SERVICE_NAME = "opencode-webui";
const REPO_URL = "https://github.com/AbdelftahZowail/opencode-webui";
const RELEASES_URL = `${REPO_URL}/releases/latest`;
const MANAGED_MARK = "managed by opencode-webui";
const PLUGIN_MARKER = ".opencode-webui.json";
const ENTRY_MARKER = ".opencode-webui-entry.json";

function entryMarkerContent(version: string): string {
  return JSON.stringify({ managed: true, managedBy: SERVICE_NAME, version }) + "\n";
}

/** 3.4.2 mirrors had no marker: accept only the exact package layout + version. */
function legacyEntryDirIsOurs(dir: string, version: string): boolean {
  try {
    const nodeModules = join(dir, "node_modules");
    const pkgDir = join(nodeModules, SERVICE_NAME);
    for (const d of [nodeModules, pkgDir]) {
      const st = lstatSync(d);
      if (!st.isDirectory() || st.isSymbolicLink()) return false;
    }
    const pkgPath = join(pkgDir, "package.json");
    const pst = lstatSync(pkgPath);
    if (!pst.isFile() || pst.isSymbolicLink()) return false;
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown; version?: unknown };
    return parsed?.name === SERVICE_NAME && parsed.version === version;
  } catch {
    return false;
  }
}

/** True only for a real directory created by stabilizeEntryUrl for this version. */
function entryVersionDirIsOurs(dir: string, version: string): boolean {
  if (!isRealDir(dir)) return false;
  try {
    const marker = join(dir, ENTRY_MARKER);
    const st = lstatSync(marker);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    const parsed = JSON.parse(readFileSync(marker, "utf8")) as { managed?: unknown; managedBy?: unknown; version?: unknown };
    return parsed?.managed === true && parsed.managedBy === SERVICE_NAME && parsed.version === version;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return legacyEntryDirIsOurs(dir, version);
    return false;
  }
}

export type SetupStatus =
  | "installed"
  | "updated"
  | "present"
  | "declined"
  | "disabled"
  | "dev"
  | "error";

export interface LaunchCommand {
  /** argv for the launcher + plugin (absolute paths — no inherited PATH). */
  cmd: string[];
  /** Human form for hints, e.g. `bunx opencode-webui`. */
  display: string;
}

export interface SetupOptions {
  /** `import.meta.url` of the server entry (index.ts). */
  entryUrl: string;
  port: number;
  version: string;
  /** Explicit `setup`: ignore dev-checkout and declined gates. */
  force?: boolean;
  quiet?: boolean;
  /** Config `autostart` — false skips first-run setup (unless forced). */
  autostart?: boolean;
}

export interface SetupResult {
  status: SetupStatus;
  message: string | null;
  wrapper: string | null;
  plugin: string | null;
}

export interface SetupStatusInfo {
  wrapper: string | null;
  wrapperPresent: boolean;
  wrapperOnPath: boolean;
  plugin: string | null;
  pluginPresent: boolean;
  launch: LaunchCommand | null;
  declined: boolean;
  pid: number | null;
  port: number | null;
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function stateDir(): string {
  const fallback =
    process.platform === "win32"
      ? xdgPath(process.env.LOCALAPPDATA, join(homedir(), "AppData", "Local"))
      : join(homedir(), ".local", "state");
  return join(xdgStateHome(fallback), SERVICE_NAME);
}

function configDir(): string {
  return join(xdgConfigHome(), "opencode");
}

function launchFilePath(): string {
  return join(stateDir(), "launch.json");
}

function pidFilePath(): string {
  return join(stateDir(), "webui.pid");
}

function markerPath(): string {
  return join(stateDir(), "setup.json");
}

// ---------------------------------------------------------------------------
// Launch command + version
// ---------------------------------------------------------------------------

/** Compiled binaries get a virtual ($bunfs) entry URL but a real execPath. */
export function resolveLaunchCommand(entryUrl: string): LaunchCommand {
  const exec = process.execPath;
  if (entryUrl.includes("bunfs")) return { cmd: [exec], display: exec };
  const script = fileURLToPath(entryUrl);
  const isBun = /(^|[\\/])bun(\.exe)?$/i.test(exec);
  if (isBun) return { cmd: [exec, script], display: `bunx ${SERVICE_NAME}` };
  return { cmd: [exec, script], display: `${exec} ${script}` };
}

// ---------------------------------------------------------------------------
// Ephemeral bunx installs → stable entry
// ---------------------------------------------------------------------------

export interface StabilizedEntry {
  /** The entry to launch — the mirror URL when one was made, else the input. */
  url: string;
  /** Set only when the mirror was needed and could not be made. */
  detail?: string;
}

/** The install root a script belongs to: the directory before `node_modules`. */
function installRootOf(script: string): { root: string; rel: string } | null {
  const marker = `${sep}node_modules${sep}`;
  const at = script.lastIndexOf(marker);
  if (at <= 0) return null;
  return { root: script.slice(0, at), rel: script.slice(at + sep.length) };
}

/** True when `child` sits inside `parent` (the shell's ancestor test). */
function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Mirror one install tree; hardlinks first (bun's own cache backend), copies as the fallback. */
function mirrorInstall(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    const dest = join(to, name);
    const stats = lstatSync(src);
    if (stats.isSymbolicLink()) {
      try {
        symlinkSync(readlinkSync(src), dest);
      } catch {
        // No symlink rights (Windows). Materialize the target instead.
        if (statSync(src).isDirectory()) mirrorInstall(src, dest);
        else {
          copyFileSync(src, dest);
          chmodSync(dest, statSync(src).mode & 0o777);
        }
      }
    } else if (stats.isDirectory()) {
      mirrorInstall(src, dest);
    } else if (stats.isFile()) {
      try {
        linkSync(src, dest);
      } catch {
        // Cross-device or a filesystem without hardlinks.
        copyFileSync(src, dest);
        chmodSync(dest, stats.mode & 0o777);
      }
    }
  }
}

/** Remove staging leftovers from a killed boot (a live mirror takes seconds). */
function sweepStaleStaging(entryDir: string): void {
  const cutoff = Date.now() - 60 * 60 * 1000;
  try {
    for (const name of readdirSync(entryDir)) {
      if (!name.startsWith(".staging-")) continue;
      try {
        const at = join(entryDir, name);
        if (lstatSync(at).mtimeMs < cutoff) rmSync(at, { recursive: true, force: true });
      } catch {
        /* raced with another boot */
      }
    }
  } catch {
    /* entry dir does not exist yet */
  }
}

/**
 * `bunx` runs the package from a temp dir (`<tmp>/bunx-<uid>-<name>@<ver>/`)
 * that the OS may wipe at any reboot. A wrapper or `launch.json` pointing
 * there then dies with "Module not found" — the command breaks and the webui
 * cannot autostart. Mirror the running install into a stable per-version
 * `<state>/entry/<version>/` and launch from there. Hardlinks keep the mirror
 * free and the whole step offline; stale versions stay behind inertly (they
 * cost only the files that changed between versions).
 */
export function stabilizeEntryUrl(
  entryUrl: string,
  version: string,
  tmpRoot: string = tmpdir(),
): StabilizedEntry {
  if (entryUrl.includes("bunfs")) return { url: entryUrl };
  let script: string;
  try {
    script = fileURLToPath(entryUrl);
  } catch {
    return { url: entryUrl };
  }
  if (!isInside(tmpRoot, script)) return { url: entryUrl };
  const tempName = relative(tmpRoot, script).split(sep)[0] ?? "";
  if (!tempName.startsWith("bunx-")) return { url: entryUrl };
  const layout = installRootOf(script);
  if (!layout) return { url: entryUrl };

  const entryDir = join(stateDir(), "entry");
  const destRoot = join(entryDir, version);
  const dest = join(destRoot, layout.rel);
  if (existsSync(dest)) return { url: pathToFileURL(dest).href };

  const staging = join(entryDir, `.staging-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    mkdirSync(entryDir, { recursive: true, mode: 0o700 });
    sweepStaleStaging(entryDir);
    mirrorInstall(layout.root, staging);
    writeFileSync(join(staging, ENTRY_MARKER), entryMarkerContent(version));
    try {
      renameSync(staging, destRoot);
    } catch (renameErr) {
      // A concurrent boot may have mirrored this version first — use its copy.
      if (!existsSync(dest)) throw renameErr;
      rmSync(staging, { recursive: true, force: true });
    }
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    return { url: entryUrl, detail: `could not mirror the bunx install into ${destRoot}: ${errorText(err)}` };
  }
  if (!existsSync(dest)) return { url: entryUrl, detail: `mirrored entry is missing at ${dest}` };
  return { url: pathToFileURL(dest).href };
}

function readOwnVersion(): string {
  return packageVersion();
}

function isDevCheckout(): boolean {
  try {
    return existsSync(fileURLToPath(new URL("../vite.config.ts", import.meta.url)));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// launch.json — the webui -> plugin handoff
// ---------------------------------------------------------------------------

interface LaunchFile {
  cmd: string[];
  display: string;
  port: number;
  version: string;
  updatedAt: number;
}

/** Meaningful fields only — `updatedAt` must not make a steady state "change". */
function launchSignature(launch: { cmd: string[]; display: string; port: number; version: string }): string {
  return JSON.stringify([launch.cmd, launch.display, launch.port, launch.version]);
}

export function writeLaunchConfig(launch: LaunchCommand, port: number, version: string): boolean {
  try {
    const current = readLaunchConfig();
    if (current && launchSignature(current) === launchSignature({ ...launch, port, version })) return false;
  } catch {
    /* treat unreadable as changed */
  }
  const next: LaunchFile = {
    cmd: launch.cmd,
    display: launch.display,
    port,
    version,
    updatedAt: Date.now(),
  };
  try {
    mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    writeFileSync(launchFilePath(), JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    chmodSync(launchFilePath(), 0o600);
    return true;
  } catch {
    return false;
  }
}

export function readLaunchConfig(): LaunchFile | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(launchFilePath(), "utf8"));
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as LaunchFile).cmd)) {
      return parsed as LaunchFile;
    }
  } catch {
    /* absent/corrupt */
  }
  return null;
}

// ---------------------------------------------------------------------------
// Wrapper + plugin install
// ---------------------------------------------------------------------------

function pathHasDir(dir: string): boolean {
  const target = dir.replace(/[\\/]+$/, "");
  return (process.env.PATH ?? "")
    .split(delimiter)
    .map((p) => p.replace(/[\\/]+$/, ""))
    .some((p) => p === target);
}

/** First existing bin dir we can own: explicit env, then the usual user dirs. */
function wrapperDir(): string | null {
  const explicit = process.env.WEBUI_BIN_DIR;
  if (explicit && explicit.length > 0) return explicit;
  const candidates =
    process.platform === "win32"
      ? [join(homedir(), ".bun", "bin"), join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "npm")]
      : [join(homedir(), ".local", "bin"), join(homedir(), ".bun", "bin")];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isDirectory()) return candidate;
    } catch {
      /* not a directory (yet) */
    }
  }
  // Create the conventional user bin dir rather than skipping setup.
  const fallback = candidates[0] ?? null;
  if (!fallback) return null;
  try {
    mkdirSync(fallback, { recursive: true });
    return fallback;
  } catch {
    return null;
  }
}

function wrapperPath(): string | null {
  const dir = wrapperDir();
  if (!dir) return null;
  return join(dir, process.platform === "win32" ? `${SERVICE_NAME}.cmd` : SERVICE_NAME);
}

function posixShellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function renderWrapper(cmd: string[], windows = process.platform === "win32"): string {
  if (windows) {
    const quoted = cmd.map((arg) => `"${arg.replace(/"/g, '""')}"`).join(" ");
    return [
      "@echo off",
      `rem ${MANAGED_MARK} — do not edit. Remove: ${SERVICE_NAME} uninstall`,
      `${quoted} %*`,
      "",
    ].join("\r\n");
  }
  return [
    "#!/bin/sh",
    `# ${MANAGED_MARK} — regenerated on each boot. Remove: ${SERVICE_NAME} uninstall`,
    `exec ${cmd.map(posixShellQuote).join(" ")} "$@"`,
    "",
  ].join("\n");
}

interface InstallResult {
  path: string | null;
  changed: boolean;
  detail?: string;
}

function installWrapper(launch: LaunchCommand): InstallResult {
  const path = wrapperPath();
  if (!path) return { path: null, changed: false, detail: "no writable bin directory on PATH" };
  const content = renderWrapper(launch.cmd);
  try {
    if (existsSync(path)) {
      const existing = readFileSync(path, "utf8");
      if (!existing.includes(MANAGED_MARK)) {
        return { path, changed: false, detail: `left ${path} untouched (not managed by us)` };
      }
      if (existing === content) return { path, changed: false };
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, { mode: 0o755 });
    chmodSync(path, 0o755);
    return { path, changed: true };
  } catch (err) {
    return { path, changed: false, detail: `could not write ${path}: ${errorText(err)}` };
  }
}

interface ManagedPluginFile {
  /** Relative path inside the managed plugin dir (POSIX separators). */
  rel: string;
  content: Buffer;
}

interface ManagedPluginSpec {
  dirName: string;
  files: ManagedPluginFile[];
  /** False: the extension is off, so our managed copy must be removed. */
  enabled: boolean;
}

function managedPluginDir(dirName: string): string {
  return join(configDir(), "plugins", dirName);
}

function pluginDir(): string {
  return managedPluginDir(SERVICE_NAME);
}

interface ManagedMarker {
  managed?: unknown;
  managedBy?: unknown;
  version?: unknown;
  files?: unknown;
}

function managedMarkerContent(version: string, files: string[]): string {
  return (
    JSON.stringify(
      { managed: true, managedBy: SERVICE_NAME, version, files: [...files].sort() },
      null,
      2,
    ) + "\n"
  );
}

/** True when dir exists as a real directory (never a symlink to another folder). */
function isRealDir(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** True when path is absent or a regular non-symlink file. */
function isRegularFileOrAbsent(file: string): boolean {
  try {
    const st = lstatSync(file);
    return st.isFile() && !st.isSymbolicLink();
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT";
  }
}

const LEGACY_PLUGIN_PACKAGE_NAMES: Record<string, string> = {
  [SERVICE_NAME]: "opencode-webui-lifecycle",
  [SHELF_ENGINE_PLUGIN_ID]: "opencode-webui-shelf",
  [PREVIEW_ENGINE_PLUGIN_ID]: "opencode-webui-preview",
  [MACHINE_ENGINE_PLUGIN_ID]: "opencode-webui-machines",
  [LIMITS_ENGINE_PLUGIN_ID]: "opencode-webui-limits",
};

/** 3.4.2 markers only carried { managed: true, version }; trust that form
 * only when the folder name, package.json and index.js header are ours. */
function legacyPluginLayoutIsOurs(dir: string): boolean {
  const expectedPackage = LEGACY_PLUGIN_PACKAGE_NAMES[basename(dir)];
  if (!expectedPackage) return false;
  try {
    const pkgPath = join(dir, "package.json");
    const index = join(dir, "index.js");
    for (const file of [pkgPath, index]) {
      const st = lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink()) return false;
    }
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown; description?: unknown };
    if (pkg?.name !== expectedPackage) return false;
    if (typeof pkg.description !== "string" || !pkg.description.includes("Managed by opencode-webui")) return false;
    return readFileSync(index, "utf8").slice(0, 1024).includes("Managed by opencode-webui");
  } catch {
    return false;
  }
}

/** Read the marker only when it is a regular file whose content names us. */
function readManagedMarker(dir: string): ManagedMarker | null {
  if (!isRealDir(dir)) return null;
  const marker = join(dir, PLUGIN_MARKER);
  try {
    const st = lstatSync(marker);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const parsed: unknown = JSON.parse(readFileSync(marker, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const rec = parsed as ManagedMarker;
    if (rec.managed !== true) return null;
    if (rec.managedBy === SERVICE_NAME) return rec;
    if (rec.managedBy === undefined && typeof rec.version === "string" && legacyPluginLayoutIsOurs(dir)) return rec;
    return null;
  } catch {
    return null;
  }
}

/** Marker-only dir from an older layout (no code files left to verify). */
function markerOnlyIsOurs(dir: string): boolean {
  try {
    const entries = readdirSync(dir);
    if (entries.length !== 1 || entries[0] !== PLUGIN_MARKER) return false;
    const marker = join(dir, PLUGIN_MARKER);
    const st = lstatSync(marker);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    const parsed: unknown = JSON.parse(readFileSync(marker, "utf8"));
    if (!parsed || typeof parsed !== "object") return false;
    const rec = parsed as ManagedMarker;
    if (rec.managed !== true) return false;
    if (rec.managedBy === SERVICE_NAME) return true;
    return rec.managedBy === undefined && typeof rec.version === "string" && LEGACY_PLUGIN_PACKAGE_NAMES[basename(dir)] !== undefined;
  } catch {
    return false;
  }
}

/**
 * A managed dir is ours when its marker names us, or when it is empty / holds
 * only our marker (a config sync can strip the code files; setup must refill
 * it rather than leave it foreign forever).
 */
function isOwnedManagedDir(dir: string): boolean {
  if (!isRealDir(dir)) return false;
  if (readManagedMarker(dir) !== null) return true;
  try {
    if (readdirSync(dir).length === 0) return true;
  } catch {
    return false;
  }
  return markerOnlyIsOurs(dir);
}

function isManagedPluginDir(dir: string): boolean {
  return readManagedMarker(dir) !== null;
}

function normalizeRelPath(rel: string): string | null {
  if (!rel || isAbsolute(rel)) return null;
  const parts = rel.split(/[\\/]+/);
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  if (parts[0] === PLUGIN_MARKER) return null;
  return parts.join("/");
}

function joinRel(root: string, rel: string): string {
  return join(root, ...rel.split("/"));
}

/** Marker `files` list, filtered to safe relative paths. */
function markerFilesOf(marker: ManagedMarker | null): string[] {
  if (!marker || !Array.isArray(marker.files)) return [];
  const out: string[] = [];
  for (const raw of marker.files) {
    if (typeof raw !== "string") continue;
    const rel = normalizeRelPath(raw);
    if (rel) out.push(rel);
  }
  return out;
}

function readMarkerFiles(dir: string): string[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, PLUGIN_MARKER), "utf8"));
    if (!parsed || typeof parsed !== "object") return [];
    return markerFilesOf(parsed as ManagedMarker);
  } catch {
    return [];
  }
}

/** Every existing component under root must stay a real file/dir (no symlink escape). */
function pathSafeToWrite(root: string, rel: string): boolean {
  const parts = rel.split("/");
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]!);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return true;
      return false;
    }
    if (st.isSymbolicLink()) return false;
    if (i < parts.length - 1) {
      if (!st.isDirectory()) return false;
    } else if (!st.isFile()) {
      return false;
    }
  }
  return true;
}

function regularFileExists(file: string): boolean {
  try {
    const st = lstatSync(file);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function fileHasContent(file: string, content: Buffer): boolean {
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    return readFileSync(file).equals(content);
  } catch {
    return false;
  }
}

function pruneEmptyParents(root: string, startDir: string): void {
  let cur = startDir;
  const rootWithSep = root.endsWith(sep) ? root : root + sep;
  while (cur !== root && (cur + sep).startsWith(rootWithSep)) {
    try {
      if (readdirSync(cur).length === 0) rmdirSync(cur);
      else break;
    } catch {
      break;
    }
    cur = dirname(cur);
  }
}

/** Install one marker-gated managed engine-plugin dir (contents compared byte-for-byte). */
function installManagedPluginDir(
  dir: string,
  rawFiles: ManagedPluginFile[],
  version: string,
): InstallResult {
  try {
    let exists = false;
    try {
      const st = lstatSync(dir);
      exists = true;
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { path: dir, changed: false, detail: `left ${dir} untouched (not a regular directory)` };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        return { path: dir, changed: false, detail: `could not inspect ${dir}: ${errorText(err)}` };
      }
    }
    if (exists && !isOwnedManagedDir(dir)) {
      return { path: dir, changed: false, detail: `left ${dir} untouched (not managed by us)` };
    }
    const files: ManagedPluginFile[] = [];
    const seen = new Set<string>();
    for (const file of rawFiles) {
      const rel = normalizeRelPath(file.rel);
      if (!rel) return { path: dir, changed: false, detail: `left ${dir} untouched (invalid file path)` };
      if (seen.has(rel)) continue;
      seen.add(rel);
      files.push({ rel, content: file.content });
    }
    const marker = join(dir, PLUGIN_MARKER);
    for (const file of files) {
      if (!pathSafeToWrite(dir, file.rel)) {
        return { path: dir, changed: false, detail: `left ${dir} untouched (symlinked file)` };
      }
    }
    if (!isRegularFileOrAbsent(marker)) {
      return { path: dir, changed: false, detail: `left ${dir} untouched (symlinked file)` };
    }
    const markerContent = managedMarkerContent(
      version,
      files.map((file) => file.rel),
    );
    const oldMarker = exists ? readManagedMarker(dir) : null;
    const stale = markerFilesOf(oldMarker).filter((rel) => !seen.has(rel));
    const unchanged =
      exists &&
      regularFileExists(marker) &&
      readFileSync(marker, "utf8") === markerContent &&
      files.every((file) => fileHasContent(joinRel(dir, file.rel), file.content)) &&
      stale.every((rel) => !regularFileExists(joinRel(dir, rel)));
    if (unchanged) return { path: dir, changed: false };
    if (!exists) mkdirSync(dir, { recursive: true });
    if (!isRealDir(dir)) {
      return { path: dir, changed: false, detail: `left ${dir} untouched (not a regular directory)` };
    }
    for (const file of files) {
      const target = joinRel(dir, file.rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.content);
    }
    for (const rel of stale) {
      const target = joinRel(dir, rel);
      if (regularFileExists(target) && pathSafeToWrite(dir, rel)) {
        rmSync(target, { force: true });
        pruneEmptyParents(dir, dirname(target));
      }
    }
    writeFileSync(marker, markerContent);
    return { path: dir, changed: true };
  } catch (err) {
    return { path: dir, changed: false, detail: `could not write ${dir}: ${errorText(err)}` };
  }
}

/** Remove our managed files from a managed dir, leaving foreign files alone. */
function removeManagedPluginDir(
  dir: string,
  expectedFiles: ManagedPluginFile[],
): InstallResult & { removed?: string[] } {
  try {
    let st;
    try {
      st = lstatSync(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { path: dir, changed: false };
      return { path: dir, changed: false, detail: `could not inspect ${dir}: ${errorText(err)}` };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { path: dir, changed: false, detail: `left ${dir} untouched (not a regular directory)` };
    }
    if (!isOwnedManagedDir(dir)) {
      let markerExists = false;
      try {
        markerExists = lstatSync(join(dir, PLUGIN_MARKER)).isFile();
      } catch {
        /* no marker */
      }
      return markerExists
        ? { path: dir, changed: false, detail: `left ${dir} untouched (not managed by us)` }
        : { path: dir, changed: false };
    }
    const marker = readManagedMarker(dir);
    const rels = new Set<string>(["index.js", "package.json"]);
    for (const rel of markerFilesOf(marker)) rels.add(rel);
    for (const rel of readMarkerFiles(dir)) rels.add(rel);
    for (const file of expectedFiles) {
      const rel = normalizeRelPath(file.rel);
      if (rel) rels.add(rel);
    }
    const removed: string[] = [];
    let leftUnrelated = false;
    for (const rel of [...rels].sort()) {
      const file = joinRel(dir, rel);
      let fst;
      try {
        fst = lstatSync(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
        throw err;
      }
      if (fst.isSymbolicLink() || !fst.isFile()) {
        leftUnrelated = true;
        continue;
      }
      rmSync(file, { force: true });
      removed.push(file);
      pruneEmptyParents(dir, dirname(file));
    }
    const markerFile = join(dir, PLUGIN_MARKER);
    try {
      const mst = lstatSync(markerFile);
      if (mst.isSymbolicLink() || !mst.isFile()) {
        leftUnrelated = true;
      } else {
        rmSync(markerFile, { force: true });
        removed.push(markerFile);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
    const remaining = readdirSync(dir);
    if (remaining.length === 0) {
      rmdirSync(dir);
      return { path: dir, changed: true, removed: [dir] };
    }
    return {
      path: dir,
      changed: removed.length > 0,
      removed,
      detail:
        leftUnrelated || remaining.some((name) => name !== PLUGIN_MARKER)
          ? `left ${dir} (kept files we did not write: ${remaining.join(", ")})`
          : undefined,
    };
  } catch (err) {
    return { path: dir, changed: false, detail: `could not remove ${dir}: ${errorText(err)}` };
  }
}

function sourceFiles(indexSource: string, pkgSource: string): ManagedPluginFile[] {
  return [
    { rel: "index.js", content: Buffer.from(indexSource) },
    { rel: "package.json", content: Buffer.from(pkgSource) },
  ];
}

function builtinPluginSpecs(): ManagedPluginSpec[] {
  return [
    {
      dirName: SERVICE_NAME,
      files: sourceFiles(LIFECYCLE_PLUGIN_SOURCE, LIFECYCLE_PLUGIN_PACKAGE_JSON),
      enabled: true,
    },
    {
      dirName: SHELF_ENGINE_PLUGIN_ID,
      files: sourceFiles(SHELF_ENGINE_PLUGIN_SOURCE, SHELF_ENGINE_PLUGIN_PACKAGE_JSON),
      enabled: true,
    },
    {
      dirName: PREVIEW_ENGINE_PLUGIN_ID,
      files: sourceFiles(PREVIEW_ENGINE_PLUGIN_SOURCE, PREVIEW_ENGINE_PLUGIN_PACKAGE_JSON),
      enabled: true,
    },
    {
      dirName: MACHINE_ENGINE_PLUGIN_ID,
      files: sourceFiles(MACHINE_ENGINE_PLUGIN_SOURCE, MACHINE_ENGINE_PLUGIN_PACKAGE_JSON),
      enabled: true,
    },
    {
      dirName: LIMITS_ENGINE_PLUGIN_ID,
      files: sourceFiles(LIMITS_ENGINE_PLUGIN_SOURCE, LIMITS_ENGINE_PLUGIN_PACKAGE_JSON),
      enabled: true,
    },
  ];
}

/** Shipped extension engine payloads use the same managed-plugin mechanism. */
function shippedEnginePluginDirName(plugin: ShippedEnginePlugin): string {
  const id = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(plugin.id) ? plugin.id : plugin.folder;
  return `opencode-webui-ext-${id}`;
}

function shippedPluginSpecs(): ManagedPluginSpec[] {
  return discoverShippedEnginePlugins().map((plugin) => ({
    dirName: shippedEnginePluginDirName(plugin),
    files: plugin.files.map((file) => ({ rel: file.rel, content: file.content })),
    enabled: plugin.active && !plugin.listedInConfig,
  }));
}

function managedPluginSpecs(): ManagedPluginSpec[] {
  return [...builtinPluginSpecs(), ...shippedPluginSpecs()];
}

function applyManagedPluginSpecs(specs: ManagedPluginSpec[], version: string): InstallResult {
  const results = specs.map((spec) => {
    const dir = managedPluginDir(spec.dirName);
    return spec.enabled
      ? installManagedPluginDir(dir, spec.files, version)
      : removeManagedPluginDir(dir, spec.files);
  });
  const primary = results[0];
  return {
    path: primary?.path ?? pluginDir(),
    changed: results.some((result) => result.changed),
    detail: results.map((result) => result.detail).filter(Boolean).join("; ") || undefined,
  };
}

/**
 * Install/refresh (or remove, when a shipped extension is off) the webui's
 * managed engine plugins: the lifecycle, shelf, preview, machine and limits
 * payloads plus every shipped extension's `engine/` payload. Separate
 * marker-gated dirs, engine-discovered at boot; never touches a dir we don't
 * own.
 */
function installPlugin(version: string): InstallResult {
  return applyManagedPluginSpecs(managedPluginSpecs(), version);
}

function setupAllowsLivePluginSync(): boolean {
  if (
    process.env.WEBUI_NO_SETUP === "1" ||
    process.env.WEBUI_NO_PLUGIN === "1" ||
    process.env.WEBUI_SANDBOX === "1"
  ) {
    return false;
  }
  if (isDevCheckout() && process.env.WEBUI_SETUP !== "1") return false;
  const marker = readMarker();
  return marker.installedAt !== undefined && marker.declined !== true;
}

/**
 * Re-run only the shipped-extension engine plugin half after an extension was
 * turned on/off or shadowed. Add/remove in plugins/ is picked up by a running
 * engine without a restart (OpenCode 2.7.0). Respects the same gates as setup.
 */
export function reconcileShippedEnginePlugins(version: string = readOwnVersion()): InstallResult | null {
  if (!setupAllowsLivePluginSync()) return null;
  return applyManagedPluginSpecs(shippedPluginSpecs(), version);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Marker (declined state)
// ---------------------------------------------------------------------------

interface Marker {
  declined?: boolean;
  installedAt?: number;
  version?: string;
}

function readMarker(): Marker {
  try {
    const parsed: unknown = JSON.parse(readFileSync(markerPath(), "utf8"));
    if (parsed && typeof parsed === "object") return parsed as Marker;
  } catch {
    /* absent/corrupt */
  }
  return {};
}

function writeMarker(marker: Marker): void {
  try {
    mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    writeFileSync(markerPath(), JSON.stringify(marker, null, 2) + "\n", { mode: 0o600 });
  } catch {
    /* read-only state dir must not break boot */
  }
}

// ---------------------------------------------------------------------------
// pidfile
// ---------------------------------------------------------------------------

export function writePidFile(port: number): void {
  try {
    mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    const content = JSON.stringify({ pid: process.pid, port, startedAt: Date.now() }, null, 2) + "\n";
    writeFileSync(pidFilePath(), content, { mode: 0o600 });
  } catch {
    /* best-effort */
  }
}

export function clearPidFile(): void {
  try {
    const raw = readFileSync(pidFilePath(), "utf8");
    const parsed = JSON.parse(raw) as { pid?: number };
    if (parsed.pid !== process.pid) return; // a newer instance owns it
    rmSync(pidFilePath(), { force: true });
  } catch {
    /* absent */
  }
}

export function readPidFile(): { pid: number; port: number | null } | null {
  try {
    const parsed = JSON.parse(readFileSync(pidFilePath(), "utf8")) as { pid?: unknown; port?: unknown };
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      const port =
        typeof parsed.port === "number" && Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port <= 65535
          ? parsed.port
          : null;
      return { pid: parsed.pid, port };
    }
  } catch {
    /* absent/corrupt */
  }
  return null;
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close >= 0 && stat.charAt(close + 2) === "Z") return false;
    } catch {
      /* raced with exit; keep the conservative answer below */
    }
  }
  return true;
}

/** Path-shape check for an entry whose folder disappeared after the process started. */
function entryScriptPathLooksOurs(scriptPath: string): boolean {
  const normalized = resolve(scriptPath);
  return (
    basename(normalized) === "index.ts" &&
    basename(dirname(normalized)) === "server" &&
    basename(dirname(dirname(normalized))) === SERVICE_NAME
  );
}

/** True when the path is an opencode-webui package's server/index.ts. */
function isOurEntryScript(scriptPath: string, port: number | null): boolean {
  let resolved: string | null = null;
  try {
    resolved = realpathSync(scriptPath);
  } catch {
    resolved = null;
  }
  if (resolved === null) {
    // The running version's own folder was replaced or removed: the path form
    // alone is not enough — the pidfile port must answer as our webui too.
    return entryScriptPathLooksOurs(scriptPath) && portAnswersAsOurWebui(port);
  }
  if (basename(resolved) !== "index.ts" || basename(dirname(resolved)) !== "server") return false;
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(dirname(resolved)), "package.json"), "utf8")) as { name?: unknown };
    return pkg?.name === SERVICE_NAME;
  } catch {
    return false;
  }
}

const RELEASE_BINARY_NAMES = new Set([
  SERVICE_NAME,
  `${SERVICE_NAME}.exe`,
  `${SERVICE_NAME}-linux-x64`,
  `${SERVICE_NAME}-linux-arm64`,
  `${SERVICE_NAME}-darwin-x64`,
  `${SERVICE_NAME}-darwin-arm64`,
  `${SERVICE_NAME}-windows-x64.exe`,
]);

/** The compiled executable itself (or a launch.json binary with no script arg). */
function isOurBinary(exe: string): boolean {
  let resolved = exe;
  try {
    resolved = realpathSync(exe);
  } catch {
    /* keep the given path */
  }
  const base = basename(resolved).toLowerCase();
  if (RELEASE_BINARY_NAMES.has(base)) return true;
  const launch = readLaunchConfig();
  const cmd0 = launch && launch.cmd.length === 1 ? launch.cmd[0] : undefined;
  if (cmd0) {
    try {
      return resolve(cmd0) === resolve(resolved);
    } catch {
      return false;
    }
  }
  return false;
}

/** The script argument of a JS runtime command line, not just any argument. */
function runtimeScriptArg(argv: string[]): string | null {
  const rejectsEval = (arg: string): boolean =>
    arg === "-e" ||
    arg === "--eval" ||
    arg.startsWith("--eval=") ||
    arg === "-p" ||
    arg === "--print" ||
    arg.startsWith("--print=");
  let i = 1;
  for (;;) {
    const arg = argv[i];
    if (!arg || !arg.startsWith("-")) break;
    if (arg === "--") { i++; break; }
    if (rejectsEval(arg)) return null;
    i++;
  }
  if (argv[i] === "run") {
    i++;
    for (;;) {
      const arg = argv[i];
      if (!arg || !arg.startsWith("-")) break;
      if (arg === "--") { i++; break; }
      if (rejectsEval(arg)) return null;
      i++;
    }
  }
  const script = argv[i];
  if (!script || script.startsWith("-")) return null;
  return script;
}

function stripDeletedSuffix(path: string): string {
  const suffix = " (deleted)";
  return path.endsWith(suffix) ? path.slice(0, -suffix.length) : path;
}

/** Linux: verify the executable/script argument, not a substring of any arg. */
function linuxProcessLooksLikeOurs(pid: number, port: number | null): boolean {
  let exe: string;
  try {
    exe = stripDeletedSuffix(readlinkSync(`/proc/${pid}/exe`));
  } catch {
    return false;
  }
  if (isOurBinary(exe)) return true;
  if (!/^(bun|bunx|node|nodejs|deno)(?:[._-].*)?$/i.test(basename(exe))) return false;
  let argv: string[];
  try {
    argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
  } catch {
    return false;
  }
  if (argv.length > 0 && argv[argv.length - 1] === "") argv.pop();
  if (argv.length === 0) return false;
  const script = runtimeScriptArg(argv);
  if (!script) return false;
  let scriptPath = script;
  if (!isAbsolute(scriptPath)) {
    try {
      scriptPath = resolve(stripDeletedSuffix(readlinkSync(`/proc/${pid}/cwd`)), scriptPath);
    } catch {
      return false;
    }
  }
  return isOurEntryScript(scriptPath, port);
}

/** macOS/Windows fallback: the pidfile port must answer as our webui. */
function portAnswersAsOurWebui(port: number | null): boolean {
  if (port === null || !Number.isInteger(port) || port <= 0 || port > 65535) return false;
  try {
    const res = Bun.spawnSync(
      ["curl", "--noproxy", "*", "-fsS", "--max-time", "1", `http://127.0.0.1:${port}/login`],
      { stdout: "pipe", stderr: "ignore", timeout: 2000 },
    );
    if (res.exitCode !== 0) return false;
    return res.stdout.toString().includes("opencode webui");
  } catch {
    return false;
  }
}

/** Confirm the pid is really our webui before ever signaling it. */
function pidLooksLikeOurs(pid: number, port: number | null): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === "linux") return linuxProcessLooksLikeOurs(pid, port);
  return portAnswersAsOurWebui(port);
}

export type StopResult = {
  status: "not-running" | "stopped" | "still-running";
  pid?: number;
  removedPidFile?: string;
  keptPidFile?: string;
  unverified?: boolean;
};

function removePidFileIfPresent(expectedPid?: number): string | undefined {
  const file = pidFilePath();
  if (!existsSync(file)) return undefined;
  if (expectedPid !== undefined) {
    const current = readPidFile();
    if (!current || current.pid !== expectedPid) return undefined;
  }
  try {
    rmSync(file, { force: true });
    return file;
  } catch {
    return undefined;
  }
}

/**
 * Stop the running server (verified pidfile), if any. A pidfile is removed only
 * once its process is confirmed gone or the file is stale (dead pid / not our
 * process); a process still alive after SIGTERM keeps its pidfile.
 */
export function stopServer(): StopResult {
  const file = pidFilePath();
  const info = readPidFile();
  if (!info) {
    const removed = removePidFileIfPresent();
    return { status: "not-running", ...(removed ? { removedPidFile: removed } : {}) };
  }
  if (!isAlive(info.pid)) {
    const removed = removePidFileIfPresent(info.pid);
    return { status: "not-running", ...(removed ? { removedPidFile: removed } : {}) };
  }
  if (!pidLooksLikeOurs(info.pid, info.port)) {
    // Alive but not recognisably our webui (for example a renamed binary or a
    // reused pid): do not signal it and never drop the pidfile.
    return { status: "still-running", pid: info.pid, keptPidFile: file, unverified: true };
  }
  try {
    process.kill(info.pid, "SIGTERM");
  } catch {
    /* re-checked below: it may have exited just before the signal */
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isAlive(info.pid)) Bun.sleepSync(50);
  // Still alive after the wait (even if it no longer matches): keep the pidfile.
  if (isAlive(info.pid)) {
    return { status: "still-running", pid: info.pid, keptPidFile: file };
  }
  // Confirmed gone. A newer instance may have claimed the pidfile meanwhile.
  const current = readPidFile();
  if (current && current.pid !== info.pid) {
    if (isAlive(current.pid)) return { status: "stopped", pid: info.pid };
    const removed = removePidFileIfPresent(current.pid);
    return { status: "stopped", pid: info.pid, ...(removed ? { removedPidFile: removed } : {}) };
  }
  const removed = removePidFileIfPresent(info.pid);
  return { status: "stopped", pid: info.pid, ...(removed ? { removedPidFile: removed } : {}) };
}

/** Boolean form of stopServer: true when no live server remains. */
export function stopRunning(): boolean {
  return stopServer().status !== "still-running";
}

/**
 * Spawn the given launch command detached so it outlives this process and a
 * terminal hangup/logout. `detached: true` starts a new session on POSIX
 * (`setsid()`) or a detached process on Windows — a plain Bun.spawn().unref()
 * stays in the terminal's session and dies when that terminal closes.
 */
export function spawnDetached(launch: LaunchCommand): boolean {
  try {
    const child = Bun.spawn(launch.cmd, {
      stdio: ["ignore", "ignore", "ignore"],
      env: { ...process.env, WEBUI_SPAWNED_BY: "cli" },
      detached: true,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Wait for a freshly spawned server to claim the pidfile (it writes it on
 * boot). A live pid different from `prev` means the respawn came up; a timeout
 * means it died — commonly EADDRINUSE against an orphaned instance the stale
 * pidfile didn't name. Port-independent and works regardless of auth mode.
 */
async function waitForNewPid(prev: number | null, timeoutMs = 10_000): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  do {
    const info = readPidFile();
    if (info && info.pid !== prev && isAlive(info.pid) && pidLooksLikeOurs(info.pid, info.port)) return info.pid;
    await Bun.sleep(250);
  } while (Date.now() < deadline);
  return null;
}

// ---------------------------------------------------------------------------
// Install / uninstall
// ---------------------------------------------------------------------------

function installArtifacts(launch: LaunchCommand, port: number, version: string): {
  changed: boolean;
  wrapper: InstallResult;
  plugin: InstallResult | null;
  problems: string[];
} {
  const launchChanged = writeLaunchConfig(launch, port, version);
  const wrapper = installWrapper(launch);
  const plugin = process.env.WEBUI_NO_PLUGIN === "1" ? null : installPlugin(version);
  const problems: string[] = [];
  if (wrapper.detail) problems.push(wrapper.detail);
  if (plugin?.detail) problems.push(plugin.detail);
  return {
    changed: launchChanged || wrapper.changed || (plugin?.changed ?? false),
    wrapper,
    plugin,
    problems,
  };
}

function setupMessage(result: {
  wrapper: InstallResult;
  plugin: InstallResult | null;
  first: boolean;
  problems: string[];
}): string {
  const lines: string[] = [];
  const at = result.wrapper.path ? ` at ${result.wrapper.path}` : "";
  lines.push(
    result.first
      ? `[webui] setup: installed the \`${SERVICE_NAME}\` command${at} and the OpenCode plugins (lifecycle + shelf tools + preview hint + machine tools + usage limits + shipped extension tools).`
      : `[webui] setup: refreshed the \`${SERVICE_NAME}\` command and OpenCode plugins.`,
  );
  lines.push(`[webui]   the webui now starts with OpenCode · undo: ${SERVICE_NAME} uninstall`);
  const dir = result.wrapper.path ? dirname(result.wrapper.path) : null;
  if (dir && !pathHasDir(dir)) {
    lines.push(`[webui]   note: ${dir} is not on PATH — add it: export PATH="${dir}:$PATH"`);
  }
  for (const problem of result.problems) lines.push(`[webui]   ${problem}`);
  return lines.join("\n");
}

/**
 * Ensure the global command + OpenCode plugins exist and match this build.
 * Called after the server binds; a matching install is a no-op. Never throws.
 */
export function ensureSetup(opts: SetupOptions): SetupResult {
  const marker = readMarker();
  const forced = opts.force === true;
  // WEBUI_SETUP=1 forces setup from a dev checkout (testing / power users);
  // it does NOT override an explicit uninstall — only `opencode-webui setup` does.
  const forceEnv = process.env.WEBUI_SETUP === "1";

  if (!forced) {
    if (opts.autostart === false || process.env.WEBUI_NO_SETUP === "1" || process.env.WEBUI_SANDBOX === "1") {
      return { status: "disabled", message: null, wrapper: null, plugin: null };
    }
    if (!forceEnv && isDevCheckout()) {
      return { status: "dev", message: null, wrapper: null, plugin: null };
    }
    if (marker.declined) {
      return { status: "declined", message: null, wrapper: null, plugin: null };
    }
  }

  const entry = stabilizeEntryUrl(opts.entryUrl, opts.version);
  const launch = resolveLaunchCommand(entry.url);
  const first = marker.installedAt === undefined;
  const result = installArtifacts(launch, opts.port, opts.version);
  if (entry.detail) result.problems.push(entry.detail);
  writeMarker({ declined: false, installedAt: marker.installedAt ?? Date.now(), version: opts.version });

  const status: SetupStatus = result.changed ? (first ? "installed" : "updated") : "present";
  const message =
    opts.quiet || status === "present"
      ? status === "present" && result.problems.length > 0
        ? result.problems.map((p) => `[webui] setup: ${p}`).join("\n")
        : null
      : setupMessage({ wrapper: result.wrapper, plugin: result.plugin, first, problems: result.problems });

  return {
    status,
    message,
    wrapper: result.wrapper.path,
    plugin: result.plugin?.path ?? null,
  };
}

export interface UninstallResult {
  removed: string[];
  problems: string[];
}

/** Remove the wrapper, plugin, and launch handoff; remember the choice. */
export function uninstallSetup(): UninstallResult {
  const removed: string[] = [];
  const problems: string[] = [];
  const stop = stopServer();
  if (stop.status === "still-running") {
    problems.push(
      stop.unverified
        ? `pid ${stop.pid} is alive but not recognised as this webui — kept ${stop.keptPidFile ?? pidFilePath()}`
        : `process ${stop.pid} is still running — kept ${stop.keptPidFile ?? pidFilePath()}`,
    );
  } else if (stop.removedPidFile) {
    removed.push(stop.removedPidFile);
  }
  const path = wrapperPath();
  if (path && existsSync(path)) {
    try {
      if (readFileSync(path, "utf8").includes(MANAGED_MARK)) {
        rmSync(path, { force: true });
        removed.push(path);
      } else {
        problems.push(`left ${path} untouched (not managed by us)`);
      }
    } catch (err) {
      problems.push(errorText(err));
    }
  }
  for (const spec of managedPluginSpecs()) {
    const dir = managedPluginDir(spec.dirName);
    const result = removeManagedPluginDir(dir, spec.files);
    if (result.removed && result.removed.length > 0) removed.push(...result.removed);
    if (result.detail) problems.push(result.detail);
  }
  try {
    rmSync(launchFilePath(), { force: true });
  } catch {
    /* absent */
  }
  const entry = join(stateDir(), "entry");
  if (existsSync(entry)) {
    try {
      const est = lstatSync(entry);
      if (est.isSymbolicLink() || !est.isDirectory()) {
        problems.push(`left ${entry} untouched (not a regular directory)`);
      } else {
        for (const name of readdirSync(entry)) {
          const dir = join(entry, name);
          if (!entryVersionDirIsOurs(dir, name)) continue;
          rmSync(dir, { recursive: true, force: true });
          removed.push(dir);
        }
        const remaining = readdirSync(entry);
        if (remaining.length === 0) {
          rmdirSync(entry);
          removed.push(entry);
        } else {
          problems.push(`left ${entry} (kept entries not ours: ${remaining.join(", ")})`);
        }
      }
    } catch (err) {
      problems.push(errorText(err));
    }
  }
  writeMarker({ declined: true, installedAt: Date.now(), version: readOwnVersion() });
  return { removed, problems };
}

export function setupStatus(): SetupStatusInfo {
  const wrapper = wrapperPath();
  const plugin = pluginDir();
  const launchFile = readLaunchConfig();
  const marker = readMarker();
  const info = readPidFile();
  const enabledSpecs = managedPluginSpecs().filter((spec) => spec.enabled);
  return {
    wrapper,
    wrapperPresent: wrapper !== null && existsSync(wrapper),
    wrapperOnPath: wrapper !== null ? pathHasDir(dirname(wrapper)) : false,
    plugin,
    pluginPresent: enabledSpecs.every((spec) => isManagedPluginDir(managedPluginDir(spec.dirName))),
    launch: launchFile ? { cmd: launchFile.cmd, display: launchFile.display } : null,
    declined: marker.declined === true,
    pid: info && isAlive(info.pid) ? info.pid : null,
    port: info?.port ?? null,
  };
}

// ---------------------------------------------------------------------------
// CLI — `opencode-webui <setup|update|uninstall|status|stop|restart>`
// ---------------------------------------------------------------------------

const USAGE = `${SERVICE_NAME} [command]

  (none)      start the webui (starting the OpenCode service first if needed)
  update      update to the latest published version and restart
  status      show the command, OpenCode plugins, launch command, and pid
  config      show/edit serve + security settings (host, port, auth, hosts, …)
  stop        stop the running webui
  restart     restart the running webui
  uninstall   remove the global command + OpenCode plugins (remembered; no auto-reinstall)
  sandbox     start an isolated second instance (loopback, no password, port 4099)
  testkit     run the real-client test harness: example | run <spec> | list
  --install-skill   copy the agent skills and exit

Environment:
  WEBUI_NO_SETUP=1    skip first-run setup for one run (CI, one-offs)
  WEBUI_NO_PLUGIN=1   install the command but not the OpenCode plugins
  WEBUI_SETUP=1       force setup even in a dev checkout (testing)`;

function printStatus(): number {
  const info = setupStatus();
  console.log(`${SERVICE_NAME} setup`);
  console.log(`  command:  ${info.wrapper ?? "(none)"} ${info.wrapperPresent ? "(present)" : "(missing)"}${info.wrapperOnPath ? "" : " — not on PATH"}`);
  console.log(`  plugin:   ${info.plugin} ${info.pluginPresent ? "(present)" : "(missing)"}`);
  console.log(`  launch:   ${info.launch ? info.launch.cmd.join(" ") : "(none)"}`);
  console.log(`  running:  ${info.pid ? `pid ${info.pid} :${info.port ?? "?"}` : "no"}`);
  if (info.declined) console.log("  declined: yes — `opencode-webui setup` re-enables auto-install");
  return 0;
}

/** Parse the `WEBUI_LAUNCH_JSON=` line a spawned `internal:setup` prints. */
function parseLaunchJson(stdout: string): { version: string; cmd: string[]; display: string; port: number } | null {
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("WEBUI_LAUNCH_JSON=")) continue;
    try {
      const parsed = JSON.parse(line.slice("WEBUI_LAUNCH_JSON=".length)) as {
        version?: string;
        cmd?: string[];
        display?: string;
        port?: number;
      };
      if (typeof parsed.version === "string" && Array.isArray(parsed.cmd) && parsed.cmd.length > 0) {
        return {
          version: parsed.version,
          cmd: parsed.cmd,
          display: parsed.display ?? parsed.cmd.join(" "),
          port: typeof parsed.port === "number" ? parsed.port : 0,
        };
      }
    } catch {
      /* not the line */
    }
  }
  return null;
}

async function runUpdate(entryUrl: string): Promise<number> {
  if (entryUrl.includes("bunfs")) {
    console.log(`${SERVICE_NAME}: this is a compiled binary — download the latest from ${RELEASES_URL}`);
    return 1;
  }
  if (isDevCheckout()) {
    console.log(`${SERVICE_NAME}: dev checkout — update with \`git pull\` (nothing to fetch)`);
    return 1;
  }
  const bun = process.execPath;
  // `@latest` forces a fresh resolve + cache install. The timeout guards the
  // transition case: a published version without `internal:setup` would
  // otherwise start a server and block the probe.
  const probe = Bun.spawnSync([bun, "x", `${SERVICE_NAME}@latest`, "internal:setup"], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const parsed = parseLaunchJson(probe.stdout.toString());
  if (!parsed) {
    console.error(`${SERVICE_NAME}: update failed — could not resolve the latest version`);
    const err = probe.stderr.toString().trim();
    if (err) console.error(err.split("\n").slice(0, 5).join("\n"));
    return 1;
  }
  const current = readOwnVersion();
  const launch: LaunchCommand = { cmd: parsed.cmd, display: parsed.display };
  const previous = readPidFile()?.pid ?? null;
  const stop = stopServer();
  if (stop.status === "still-running") {
    console.error(
      stop.unverified
        ? `${SERVICE_NAME}: update cannot stop pid ${stop.pid} (not recognised as this webui) — pidfile kept`
        : `${SERVICE_NAME}: update could not stop process ${stop.pid} — pidfile kept`,
    );
    return 1;
  }
  spawnDetached(launch);
  // Never claim a restart we didn't get. The respawned server claims the
  // pidfile on boot, so if a new live pid never appears it died silently —
  // typically EADDRINUSE against an orphaned instance the pidfile didn't name.
  if (!(await waitForNewPid(previous))) {
    console.error(
      `${SERVICE_NAME}: the new server did not come up — another instance may still hold the port (run \`${SERVICE_NAME} status\`)`,
    );
    return 1;
  }
  if (parsed.version === current) {
    console.log(`${SERVICE_NAME}: already on the latest version (v${current}) — restarted`);
    return 0;
  }
  console.log(`${SERVICE_NAME}: updated v${current} → v${parsed.version} — restarted`);
  return 0;
}

/** The hidden `internal:setup`: install from the *new* version and report it. */
function runInternalSetup(entryUrl: string): number {
  const version = readOwnVersion();
  const port = Number(process.env.WEBUI_PROXY_PORT ?? 4097);
  // Stabilize FIRST. This runs from the newly resolved `bunx` install, so
  // `entryUrl` is an ephemeral /tmp path — and this launch command is what
  // `update` respawns the server with (and what `installArtifacts` writes into
  // launch.json + the global command). Resolving it from the raw URL left the
  // running server living in a temp dir the OS wipes, while the mirror sat
  // there telling every later boot to use the stable copy.
  const launch = resolveLaunchCommand(stabilizeEntryUrl(entryUrl, version).url);
  installArtifacts(launch, port, version);
  writeMarker({ declined: false, installedAt: readMarker().installedAt ?? Date.now(), version });
  console.log(
    `WEBUI_LAUNCH_JSON=${JSON.stringify({ version, cmd: launch.cmd, display: launch.display, port })}`,
  );
  return 0;
}

// ---------------------------------------------------------------------------
// testkit CLI — a launch surface over the shipped real-client test harness
// ---------------------------------------------------------------------------

/** The shipped testkit dir (this package's `scripts/testkit/`). */
function testkitDir(): string {
  return fileURLToPath(new URL("../scripts/testkit/", import.meta.url));
}

/**
 * `opencode-webui testkit example|run <spec>|list`.
 *
 * SPAWNS the harness with bun; it never imports it. The harness pulls
 * playwright-core, which must stay OUT of the server's static import graph —
 * importing it here would drag playwright-core (and the whole harness) into the
 * compiled binary. A binary therefore reports how to run testkit from an install.
 */
function runTestkitCli(rest: string[]): number {
  const dir = testkitDir();
  if (dir.includes("bunfs") || !existsSync(dir)) {
    console.error(
      `${SERVICE_NAME}: testkit is not available in a compiled binary — it needs the shipped source.\n` +
        `  install it, then run:  bunx ${SERVICE_NAME} testkit example`,
    );
    return 1;
  }
  const spawnSpec = (entry: string, args: string[] = []): number => {
    const res = Bun.spawnSync([process.execPath, "run", entry, ...args], {
      stdio: ["inherit", "inherit", "inherit"],
      cwd: process.cwd(),
      env: { ...process.env },
    });
    return res.exitCode ?? 1;
  };

  switch (rest[0] ?? "help") {
    case "example":
      console.log(`[webui] testkit: running the worked example (from ${dir})`);
      return spawnSpec(join(dir, "example.test.ts"));
    case "run": {
      const spec = rest[1];
      if (!spec) {
        console.error(`usage: ${SERVICE_NAME} testkit run <spec.ts>`);
        return 1;
      }
      const path = isAbsolute(spec) ? spec : resolve(process.cwd(), spec);
      if (!existsSync(path)) {
        console.error(`${SERVICE_NAME}: spec not found: ${path}`);
        return 1;
      }
      return spawnSpec(path);
    }
    case "list":
      console.log(
        `${SERVICE_NAME} testkit — shipped files:
  ${dir}
    harness.ts             start(), the API client, Reporter, expect, waitFor
    browser.ts             resolves the environment's Chromium (or degrades)
    ui.ts                  real Chromium driver
    tui.ts                 real tmux + opencode driver
    tuiRender.ts           xterm.js → PNG renderer (human-facing)
    example.test.ts        the worked example
    fixtures/testkit-echo/ four-strata fixture

Run:    ${SERVICE_NAME} testkit example | run <spec.ts> | list
Import: ${SERVICE_NAME}/scripts/testkit/harness  (from a spec file)
Manual: ${resolve(dir, "..", "..", "skills", "testkit", "SKILL.md")}`,
      );
      return 0;
    case "help":
    case "--help":
    case "-h":
      console.log(
        `${SERVICE_NAME} testkit <command>

  example        run the shipped worked example (boots an isolated engine + webui)
  run <spec.ts>  run your own spec file against the shipped harness
  list           show the shipped testkit files and the harness import path`,
      );
      return 0;
    default:
      console.error(`unknown testkit command: ${rest[0]}\n`);
      console.error(`usage: ${SERVICE_NAME} testkit example | run <spec.ts> | list`);
      return 1;
  }
}

export async function runSetupCli(action: string | undefined, entryUrl: string, rest: string[] = []): Promise<number> {
  switch (action) {
    case "config":
      return runConfigCli(rest);
    case "testkit":
      return runTestkitCli(rest);
    case "internal:setup":
      return runInternalSetup(entryUrl);
    case "update":
      return runUpdate(entryUrl);
    case "status":
      return printStatus();
    case "stop": {
      const stop = stopServer();
      if (stop.status === "still-running") {
        console.error(
          stop.unverified
            ? `${SERVICE_NAME}: pid ${stop.pid} is alive but not recognised as this webui — pidfile kept`
            : `${SERVICE_NAME}: process ${stop.pid} is still running — pidfile kept`,
        );
        return 1;
      }
      console.log(
        stop.status === "stopped"
          ? `${SERVICE_NAME}: stopped`
          : `${SERVICE_NAME}: not running${stop.removedPidFile ? " (removed stale pidfile)" : ""}`,
      );
      return 0;
    }
    case "restart": {
      const launch = readLaunchConfig();
      const previous = readPidFile()?.pid ?? null;
      const stop = stopServer();
      if (stop.status === "still-running") {
        console.error(
          stop.unverified
            ? `${SERVICE_NAME}: could not restart — pid ${stop.pid} is alive but not recognised as this webui (pidfile kept)`
            : `${SERVICE_NAME}: could not restart — process ${stop.pid} is still running (pidfile kept)`,
        );
        return 1;
      }
      const command: LaunchCommand = launch
        ? { cmd: launch.cmd, display: launch.display }
        : resolveLaunchCommand(entryUrl);
      if (!spawnDetached(command)) {
        console.log(`${SERVICE_NAME}: could not restart`);
        return 1;
      }
      if (!(await waitForNewPid(previous))) {
        console.error(
          `${SERVICE_NAME}: the new server did not come up — another instance may still hold the port`,
        );
        return 1;
      }
      console.log(`${SERVICE_NAME}: restarted`);
      return 0;
    }
    case "uninstall": {
      const result = uninstallSetup();
      console.log(
        result.removed.length > 0
          ? `${SERVICE_NAME}: removed ${result.removed.join(", ")}`
          : `${SERVICE_NAME}: nothing to remove`,
      );
      for (const problem of result.problems) console.error(`  ${problem}`);
      console.log("  the next boot will NOT reinstall (declined); `opencode-webui setup` re-enables");
      return result.problems.length > 0 ? 1 : 0;
    }
    case "setup": {
      const version = readOwnVersion();
      const port = Number(process.env.WEBUI_PROXY_PORT ?? 4097);
      const result = ensureSetup({ entryUrl, port, version, force: true, quiet: true });
      if (result.status === "disabled") {
        console.log(`${SERVICE_NAME}: skipped (sandbox mode)`);
        return 0;
      }
      if (result.status === "error") {
        console.error(`${SERVICE_NAME}: setup failed — ${result.message ?? ""}`);
        return 1;
      }
      console.log(`${SERVICE_NAME}: setup ${result.status}${result.wrapper ? ` → ${result.wrapper}` : ""}`);
      return 0;
    }
    case "help":
    case "--help":
    case "-h":
      console.log(USAGE);
      return 0;
    default:
      if (!action) {
        console.log(USAGE);
        return 1;
      }
      console.error(`unknown command: ${action}\n`);
      console.error(USAGE);
      return 1;
  }
}
