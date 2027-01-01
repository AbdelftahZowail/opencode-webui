/**
 * Extension folder discovery — ONE loader, THREE sources (spec §4, §6, §11.3).
 *
 * Sources, highest precedence first (same id = same swap point, higher wins):
 *   1. user:    ~/.config/opencode/webui-extensions/<name>/   (global)
 *   2. project: <cwd>/.opencode/webui-extensions/<name>/      (per project)
 *   3. shipped: <app>/webui-extensions/<name>/                (ours, updates with the app)
 *
 * One extension = one folder. Gating is owned by the folder itself:
 * presence = installed; manifest.json `disabled: true` = paused; delete/move
 * the folder to uninstall. No config.ts list, no per-browser localStorage.
 *
 * Folder anatomy (new format; legacy `main.tsx`-only folders still load):
 *   manifest.json   { id?, name?, version?, description?, disabled?,
 *                     settings?, requires?, capabilities? }
 *   index.tsx       browser stratum entry (preferred)
 *   main.tsx        legacy browser entry (fallback)
 *   dom.ts          DOM stratum entry (spec §7 — post-render DOM changes)
 *
 * They ride the same pipeline as plugin UIs — mtime cache-busting and
 * Bun.build bundling via bundleUIEntry() in index.ts — so an extension is
 * just `{ id, url?, domUrl?, source }` (or `{ id, disabled: true, source }`
 * when paused) in the GET /api/webui/extensions manifest. A dom-only folder
 * (no index/main entry) still lists with only `domUrl`.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, type Dirent } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { embeddedShippedExtensionsDir } from "./shippedExtensions";
import { xdgConfigHome } from "./xdg";
import { isIgnoredWorkDirName } from "./sharedSettings/contract";

export type UIEntry = {
  id: string;
  /** Browser-stratum bundle entry file; "" when none exists (or disabled). */
  entry: string;
  mtimeMs: number;
  /** DOM-stratum bundle entry (`dom.ts`); absent when the folder has none. */
  domEntry?: string;
  domMtimeMs?: number;
  source?: string;
  /** manifest.json display fields, surfaced in Settings › Extensions. */
  name?: string;
  description?: string;
  /**
   * manifest.json `settings` — the declared settings schema (roadmap 5).
   * Opaque here: the browser parses/normalizes it (`src/extensions/manifest.ts`);
   * the proxy only carries it to the manifest so Settings can render it even
   * while the extension is paused.
   */
  settings?: unknown;
  /** manifest.json `requires` — the checkable contract (roadmap 8). Opaque. */
  requires?: unknown;
  /** manifest.json `capabilities` — declared capabilities (roadmap 8). Opaque. */
  capabilities?: unknown;
  /** manifest.json `disabled: true` — paused, never bundled or imported. */
  disabled?: boolean;
  /** Which of the three sources won for this id. */
  origin?: "user" | "project" | "shipped";
};

export const USER_EXT_LIST_TTL_MS = 5_000;

export function globalUserExtensionsDir(): string {
  // WEBUI_EXTENSION_DIR replaces BOTH roots (global + project) with one
  // directory — the sandbox sets this to its scratch dir so WIP extensions
  // stay invisible to the main instance until copied out.
  const override = process.env.WEBUI_EXTENSION_DIR;
  if (override && override.length > 0) return override;
  return join(xdgConfigHome(), "opencode", "webui-extensions");
}

export function projectUserExtensionsDir(): string | null {
  if (process.env.WEBUI_EXTENSION_DIR) return null; // sandbox: scratch only
  return join(process.cwd(), ".opencode", "webui-extensions");
}

/** Shipped extensions live next to the app and update with it. Resolved from
 * this module's location (not cwd — the proxy may be launched from any
 * project directory; only the PROJECT source is cwd-relative). */
export function shippedExtensionsDir(): string {
  const embedded = embeddedShippedExtensionsDir();
  if (embedded) return embedded;
  try {
    return join(dirname(fileURLToPath(import.meta.url)), "..", "webui-extensions");
  } catch {
    return join(process.cwd(), "webui-extensions");
  }
}

/** Every source root the proxy watches (existing or not — watchers attach lazily). */
export function extensionSourceRoots(): string[] {
  const roots = [globalUserExtensionsDir(), projectUserExtensionsDir(), shippedExtensionsDir()];
  return roots.filter((r): r is string => !!r);
}

const warned = new Set<string>();

/** Console.warn at most once per key per process — discovery re-runs often. */
export function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[webui] ${message}`);
}

/** Pass a malformed manifest field through as absent, warning once (roadmap 8). */
function malformed(value: unknown, id: string, field: string): undefined {
  if (value !== undefined) {
    warnOnce(
      `ext-manifest:${id}:${field}`,
      `extension "${id}" manifest.json \`${field}\` has the wrong shape — ignored`,
    );
  }
  return undefined;
}

let cache: { at: number; entries: UIEntry[] } | null = null;

/** Drop the discovery cache so the next read re-scans disk (watcher path). */
export function invalidateExtensionCache(): void {
  cache = null;
}

export type ExtensionManifest =
  | { status: "ok"; manifest: Record<string, unknown> }
  | { status: "missing" }
  | { status: "unreadable" };

/** Strict manifest read: separates absent from present-but-unreadable. */
export function readExtensionManifest(dir: string): ExtensionManifest {
  const path = join(dir, "manifest.json");
  if (!existsSync(path)) return { status: "missing" };
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { status: "ok", manifest: parsed as Record<string, unknown> };
    }
    return { status: "unreadable" };
  } catch {
    return { status: "unreadable" };
  }
}

/** One canonical byte form for manifest.json: `disabled` is stored separately. */
export function canonicalExtensionManifest(raw: Record<string, unknown>): string {
  const copy: Record<string, unknown> = { ...raw };
  delete copy.disabled;
  return `${JSON.stringify(copy, null, 2)}\n`;
}

/** True when `.opencode-webui.json` marks this directory managed by us. */
export function hasManagedMarker(dir: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(join(dir, ".opencode-webui.json"), "utf8")) as Record<string, unknown>;
    return raw.managed === true;
  } catch {
    return false;
  }
}

function readManifest(dir: string): Record<string, unknown> | null {
  const r = readExtensionManifest(dir);
  return r.status === "ok" ? r.manifest : null;
}

/** DOM-stratum entry: exactly `dom.ts` — one method per concern. */
function folderDomEntry(dir: string): string | null {
  const candidate = join(dir, "dom.ts");
  try {
    if (existsSync(candidate)) return candidate;
  } catch {
    /* unreadable — no DOM stratum */
  }
  return null;
}

function mtimeOf(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null; // vanished mid-scan
  }
}

/** Source files whose mtime can change a bundle. */
const SOURCE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json"]);

/**
 * Max mtime across an extension folder's SOURCE files.
 *
 * Keying a bundle on the ENTRY file alone is wrong: an extension's entry
 * imports its siblings, so editing a sibling data-layer or helper module
 * changes the bundle while `index.tsx` stays byte-identical. The old
 * entry-only key served
 * a stale bundle until the entry happened to be touched, which reads as "hot
 * reload is broken" and — worse — as "my edit did nothing".
 *
 * Folder-wide, not dependency-graph-accurate: a walk of a handful of small
 * files is far cheaper than a build, and over-invalidation only ever costs one
 * rebuild. The fingerprint is the max mtime, so it is monotonic and cheap to
 * compare.
 */
export function folderSourceMtime(dir: string): number {
  let newest = 0;
  const walk = (current: string, depth: number): void => {
    if (depth > 3) return; // extension folders are shallow; engine payloads nest one or two
    let items: Dirent[];
    try {
      items = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const full = join(current, item.name);
      if (item.isDirectory()) {
        if (isIgnoredWorkDirName(item.name)) continue;
        walk(full, depth + 1);
        continue;
      }
      const dot = item.name.lastIndexOf(".");
      if (dot < 0 || !SOURCE_EXT.has(item.name.slice(dot))) continue;
      const mtime = mtimeOf(full);
      if (mtime !== null && mtime > newest) newest = mtime;
    }
  };
  walk(dir, 0);
  return newest;
}

/** Preferred-first browser entry candidates for one extension folder. */
function folderEntry(dir: string): string | null {
  for (const name of ["index.tsx", "index.ts", "main.tsx", "main.ts"]) {
    const candidate = join(dir, name);
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      /* unreadable — try the next */
    }
  }
  return null;
}

function scanRoot(root: string, origin: UIEntry["origin"], entries: UIEntry[], seen: Set<string>): void {
  let names: string[];
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return; // absent root is the normal case
  }
  for (const name of names.sort()) {
    if (seen.has(name)) {
      warnOnce(
        `ext-dup:${name}`,
        `extension "${name}" shadowed — keeping the higher-precedence copy`,
      );
      continue;
    }
    const dir = join(root, name);
    let manifest: {
      id?: unknown;
      disabled?: unknown;
      name?: unknown;
      description?: unknown;
      settings?: unknown;
      requires?: unknown;
      capabilities?: unknown;
    } | null = null;
    try {
      manifest = readManifest(dir);
    } catch {
      /* unreadable entry — skip */
      continue;
    }
    const id = typeof manifest?.id === "string" && manifest.id.length > 0 ? manifest.id : name;
    if (seen.has(id)) {
      warnOnce(`ext-dup:${id}`, `extension "${id}" shadowed — keeping the higher-precedence copy`);
      continue;
    }
    const displayName = typeof manifest?.name === "string" && manifest.name.length > 0 ? manifest.name : undefined;
    const description =
      typeof manifest?.description === "string" && manifest.description.length > 0 ? manifest.description : undefined;
    const disabled = manifest?.disabled === true;
    // Roadmap 5/8: carry the declared settings schema / requires / capabilities
    // through to the manifest. Malformed shapes are dropped with one warning
    // (never a silent no-op) — validation proper happens browser-side.
    const settings = Array.isArray(manifest?.settings) ? manifest.settings : malformed(manifest?.settings, id, "settings");
    const requires =
      manifest?.requires && typeof manifest.requires === "object" && !Array.isArray(manifest.requires)
        ? manifest.requires
        : malformed(manifest?.requires, id, "requires");
    const capabilities = Array.isArray(manifest?.capabilities)
      ? manifest.capabilities
      : malformed(manifest?.capabilities, id, "capabilities");
    const entry = disabled ? null : folderEntry(dir);
    const dom = disabled ? null : folderDomEntry(dir);
    // A paused extension needs no entry file; an enabled one without any
    // entry file is skipped silently (mid-write folder, or server-only —
    // note a dom-only folder DOES list, with only `domEntry` set).
    if (!disabled && !entry && !dom) continue;
    let mtimeMs = 0;
    if (entry) {
      const mtime = mtimeOf(entry);
      if (mtime === null) continue; // vanished mid-scan
      // Folder-wide, not entry-only: the bundle includes every module the entry
      // imports, so `?v=` has to move when ANY of them does — otherwise the
      // page keeps the stale URL and the user edits in vain.
      mtimeMs = Math.max(mtime, folderSourceMtime(dir));
    }
    let domEntry: string | undefined;
    let domMtimeMs: number | undefined;
    if (dom) {
      const mtime = mtimeOf(dom);
      if (mtime !== null) {
        domEntry = dom;
        domMtimeMs = mtime;
      }
    }
    entries.push({
      id,
      entry: entry ?? "",
      mtimeMs,
      domEntry,
      domMtimeMs,
      source: `webui-extensions:${dir}`,
      name: displayName,
      description,
      settings,
      requires,
      capabilities,
      disabled: disabled || undefined,
      origin,
    });
    seen.add(name);
    seen.add(id);
  }
}

/**
 * All three sources merged, user root first. Absent roots and unreadable
 * entries are skipped silently; duplicate ids across roots warn once and
 * keep the higher-precedence copy (user > project > shipped).
 */
export function discoverUserUIEntries(): UIEntry[] {
  const now = Date.now();
  if (cache && now - cache.at < USER_EXT_LIST_TTL_MS) return cache.entries;

  const entries: UIEntry[] = [];
  const seen = new Set<string>();
  scanRoot(globalUserExtensionsDir(), "user", entries, seen);
  const projectRoot = projectUserExtensionsDir();
  if (projectRoot) scanRoot(projectRoot, "project", entries, seen);
  scanRoot(shippedExtensionsDir(), "shipped", entries, seen);
  cache = { at: now, entries };
  return entries;
}

// ---------------------------------------------------------------------------
// Enable / pause from the webui (Settings › Extensions toggle).
//
// Gating stays owned by the folder: we only edit the winning source's
// manifest.json `disabled` field. Shipped extensions are never edited in place
// (an app update would clobber the flag) — disabling one writes a tiny
// user-level shadow folder with the same id, which wins by precedence and
// vanishes again when it is re-enabled.
// ---------------------------------------------------------------------------

const EXT_ID_RE = /^[A-Za-z0-9._-]+$/;
const SOURCE_PREFIX = "webui-extensions:";

/** The on-disk folder for a discovery entry, if it has one. */
function entryDir(entry: UIEntry): string | null {
  if (entry.source?.startsWith(SOURCE_PREFIX)) return entry.source.slice(SOURCE_PREFIX.length);
  if (entry.entry) return dirname(entry.entry);
  if (entry.domEntry) return dirname(entry.domEntry);
  return null;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** True when a folder holds only a manifest.json — our pause marker, no code. */
function isPureShadowDir(dir: string): boolean {
  try {
    return readdirSync(dir).every((n) => n === "manifest.json");
  } catch {
    return false;
  }
}

/** Remove a user-level shadow folder we created, or clear its flag. */
function removeShippedShadow(shadowDir: string): void {
  try {
    const manifestPath = join(shadowDir, "manifest.json");
    if (!existsSync(manifestPath)) return;
    const others = readdirSync(shadowDir).filter((n) => n !== "manifest.json");
    if (others.length > 0) {
      // Not our pure marker — don't delete user files, just clear the flag.
      const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      if (raw.disabled !== true) return;
      delete raw.disabled;
      writeFileSync(manifestPath, `${JSON.stringify(raw, null, 2)}\n`);
      return;
    }
    rmSync(shadowDir, { recursive: true, force: true });
  } catch {
    /* best-effort — a stale shadow is harmless (it just keeps it paused) */
  }
}

/**
 * Pause/resume one extension by id. Writes the higher-precedence user folder
 * for a shipped id, or edits the winning folder's own manifest otherwise.
 * The caller should invalidate caches / push the manifest after this.
 */
export function setExtensionDisabled(
  id: string,
  disabled: boolean,
): { ok: true; reload?: boolean } | { ok: false; error: string } {
  if (!EXT_ID_RE.test(id)) return { ok: false, error: "invalid extension id" };
  invalidateExtensionCache();
  const entry = discoverUserUIEntries().find((e) => e.id === id);
  if (!entry) return { ok: false, error: `unknown extension: ${id}` };
  const dir = entryDir(entry);
  if (!dir) return { ok: false, error: "extension folder not found" };
  const shadowDir = join(globalUserExtensionsDir(), id);

  if (entry.origin === "shipped") {
    const shadowDir = join(globalUserExtensionsDir(), id);
    const shadow = readExtensionManifest(shadowDir);
    try {
      if (disabled) {
        if (shadow.status === "ok" && shadow.manifest.disabled === true) {
          return { ok: true };
        }
        mkdirSync(shadowDir, { recursive: true });
        writeFileSync(
          join(shadowDir, "manifest.json"),
          `${JSON.stringify({ id, name: entry.name, disabled: true }, null, 2)}\n`,
        );
      } else {
        if (shadow.status !== "ok" && shadow.status !== "missing") return { ok: true, reload: true };
        if (shadow.status === "missing") return { ok: true, reload: true };
        if (shadow.manifest.disabled !== true) return { ok: true, reload: true };
        removeShippedShadow(shadowDir);
      }
    } catch (err) {
      return { ok: false, error: errText(err) };
    }
    invalidateExtensionCache();
    // Re-enabling needs a reload: the shipped browser bundle is owned by the
    // in-repo Vite glob, which cannot re-register after being unregistered.
    return { ok: true, reload: !disabled };
  }

  // A pure user-level shadow (manifest only, no code files) is our own pause
  // marker for a shipped extension — removing it re-exposes the shipped copy,
  // which again needs a reload to re-run the in-repo glob. A real user
  // extension that happens to live at <global>/<id> is NOT a shadow and falls
  // through to the normal manifest edit below.
  if (!disabled && dir === shadowDir && isPureShadowDir(dir)) {
    removeShippedShadow(dir);
    invalidateExtensionCache();
    return { ok: true, reload: true };
  }

  // user/project: edit the folder's own manifest.json, preserving its fields.
  const manifestPath = join(dir, "manifest.json");
  let raw: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (parsed && typeof parsed === "object") raw = parsed as Record<string, unknown>;
  } catch {
    raw = {};
  }
  if ((raw.disabled === true) === disabled) {
    invalidateExtensionCache();
    return { ok: true };
  }
  raw.id ??= id;
  if (disabled) raw.disabled = true;
  else delete raw.disabled;
  try {
    writeFileSync(manifestPath, `${JSON.stringify(raw, null, 2)}\n`);
  } catch (err) {
    return { ok: false, error: errText(err) };
  }
  invalidateExtensionCache();
  return { ok: true };
}
