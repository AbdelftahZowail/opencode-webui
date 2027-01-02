/**
 * Shipped extension `engine/` payload discovery for first-run setup.
 *
 * Every shipped extension folder that carries an `engine/` directory is an
 * OpenCode plugin payload. Setup copies that payload into its own marker-gated
 * directory under `<config>/opencode/plugins/` (like the built-in managed
 * plugins), never symlinking to the app/version install path: an update can
 * remove the old versioned path, while the installed copy stays put.
 *
 * This module only decides WHICH shipped payloads exist, whether each shipped
 * extension is currently enabled, and whether the user's global
 * `opencode.jsonc` already points the engine at the same `engine/` folder.
 * `server/setup.ts` owns the shared install/remove/uninstall path.
 */

import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { shippedExtensionsDir, globalUserExtensionsDir, projectUserExtensionsDir } from "./userExtensions";
import { xdgConfigHome } from "./xdg";

export interface ShippedEnginePluginFile {
  /** Path relative to the engine/ folder, POSIX separators. */
  rel: string;
  content: Buffer;
}

export interface ShippedEnginePlugin {
  /** Extension id (manifest.id, else folder name). */
  id: string;
  /** Shipped extension folder name. */
  folder: string;
  /** Absolute path of the shipped `engine/` folder. */
  sourceDir: string;
  /** The payload files, read from sourceDir. */
  files: ShippedEnginePluginFile[];
  /** True when the shipped folder is the active, non-disabled copy for its id. */
  active: boolean;
  /** True when the user's opencode config already lists sourceDir explicitly. */
  listedInConfig: boolean;
}

function isRealDir(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function readManifest(dir: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    /* absent/corrupt — caller falls back */
  }
  return null;
}

function extensionIdOf(dir: string, manifest: Record<string, unknown> | null): string {
  const id = manifest?.id;
  return typeof id === "string" && id.length > 0 ? id : basename(dir);
}

function hasFile(dir: string, name: string): boolean {
  try {
    const st = lstatSync(join(dir, name));
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Same acceptance rule as userExtensions discovery: paused or has an entry. */
function folderIsDiscoverable(dir: string, manifest: Record<string, unknown> | null): boolean {
  if (manifest?.disabled === true) return true;
  if (["index.tsx", "index.ts", "main.tsx", "main.ts", "dom.ts"].some((name) => hasFile(dir, name))) return true;
  return false;
}

/** Any higher-precedence discoverable folder owning this id (or folder name) shadows shipped. */
function hasHigherSourceShadow(folder: string, id: string): boolean {
  const roots = [globalUserExtensionsDir(), projectUserExtensionsDir()].filter((r): r is string => !!r);
  for (const root of roots) {
    let names: string[];
    try {
      names = readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const dir = join(root, name);
      const manifest = readManifest(dir);
      if (!folderIsDiscoverable(dir, manifest)) continue;
      if (name === folder) return true;
      if (extensionIdOf(dir, manifest) === id) return true;
    }
  }
  return false;
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function expandConfigPath(raw: string): string | null {
  let value = raw.trim();
  if (!value) return null;
  if (/^file:\/\//i.test(value)) {
    try {
      return fileURLToPath(value);
    } catch {
      return null;
    }
  }
  if (value === "~") value = homedir();
  else if (value.startsWith("~/") || value.startsWith("~\\")) value = join(homedir(), value.slice(2));
  return value;
}

function sameFolder(targetDir: string, rawEntry: string, bases: string[]): boolean {
  const expanded = expandConfigPath(rawEntry);
  if (!expanded) return false;
  const target = safeRealpath(targetDir);
  const targetResolved = resolve(targetDir);
  const candidates = isAbsolute(expanded)
    ? [resolve(expanded)]
    : bases.map((base) => resolve(base, expanded));
  for (const candidate of candidates) {
    if (candidate === target || candidate === targetResolved) return true;
    if (existsSync(candidate) && safeRealpath(candidate) === target) return true;
  }
  return false;
}

/** Paths from `plugin` and `plugins` arrays in the user's opencode config file. */
function configuredPluginPaths(): string[] {
  const dir = join(xdgConfigHome(), "opencode");
  const jsonc = join(dir, "opencode.jsonc");
  const json = join(dir, "opencode.json");
  const file = existsSync(jsonc) ? jsonc : existsSync(json) ? json : null;
  if (!file) return [];
  let value: unknown;
  try {
    const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const errors: ParseError[] = [];
    value = parseJsonc(text, errors, { allowTrailingComma: true });
    if (errors.length > 0) return [];
  } catch {
    return [];
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const cfg = value as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ["plugin", "plugins"]) {
    const list = cfg[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (typeof entry === "string") out.push(entry);
      else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const pkg = (entry as { package?: unknown }).package;
        if (typeof pkg === "string") out.push(pkg);
      }
    }
  }
  return out;
}

function collectEngineFiles(sourceDir: string): ShippedEnginePluginFile[] {
  const files: ShippedEnginePluginFile[] = [];
  const walk = (current: string, relDir: string): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = join(current, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full, rel);
      else if (st.isFile()) {
        try {
          files.push({ rel, content: readFileSync(full) });
        } catch {
          /* vanished/unreadable — skip */
        }
      }
    }
  };
  walk(sourceDir, "");
  return files;
}

/** Every shipped extension carrying an engine/ payload, with its current state. */
export function discoverShippedEnginePlugins(): ShippedEnginePlugin[] {
  const root = shippedExtensionsDir();
  let names: string[];
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules")
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
  const configPaths = configuredPluginPaths();
  const configBases = [join(xdgConfigHome(), "opencode"), process.cwd()];
  const out: ShippedEnginePlugin[] = [];
  for (const folder of names) {
    const extensionDir = join(root, folder);
    const sourceDir = join(extensionDir, "engine");
    if (!isRealDir(sourceDir)) continue;
    const files = collectEngineFiles(sourceDir);
    if (files.length === 0) continue;
    const manifest = readManifest(extensionDir);
    const id = extensionIdOf(extensionDir, manifest);
    const disabled = manifest?.disabled === true;
    const shadowed = hasHigherSourceShadow(folder, id);
    const listedInConfig = configPaths.some((entry) => sameFolder(sourceDir, entry, configBases));
    out.push({
      id,
      folder,
      sourceDir,
      files,
      active: !disabled && !shadowed,
      listedInConfig,
    });
  }
  return out;
}
