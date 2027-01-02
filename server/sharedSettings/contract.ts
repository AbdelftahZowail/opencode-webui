/**
 * Shared-settings item contract, imported by the proxy and the browser.
 * Pure and browser-safe: item ids, limits, value validation and the
 * "only this machine" defaults live only here (one source for both sides).
 */

export const SHARED_ITEM_V = 1;
export const SHARED_FILE_V = 1;
export const MAX_SHARED_ITEM_BYTES = 64 * 1024;
export const MAX_SHARED_FILE_BYTES = 1024 * 1024;
export const MAX_SHARED_PEER_BODY_BYTES = 512 * 1024;
export const MAX_FILE_ITEM_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_FILE_ITEM_TOTAL_BYTES = 256 * 1024 * 1024;
export const MAX_FILE_ITEM_FILES = 2000;

/** Every fixed (non-extension) shared item id, grouped for the UI/fallback. */
export const SHARED_ITEM_IDS = [
  "pref.showReasoning",
  "pref.showToolDetails",
  "pref.showTimestamps",
  "pref.streamMode",
  "pref.autoAcceptPermissions",
  "pref.permissionFullscreen",
  "pref.diffWrap",
  "pref.attention.enabled",
  "pref.attention.notifications",
  "pref.attention.sound",
  "pref.attention.volume",
  "theme.id",
  "theme.mode",
  "sidebar.layout",
  "sidebar.autoSettleDays",
] as const;

const FIXED_IDS = new Set<string>(SHARED_ITEM_IDS);
const EXT_ITEM_RE = /^ext\.([A-Za-z0-9_-]+)\.settings\.([A-Za-z0-9_.-]+)$/;
const EXT_ID_RE = /^[A-Za-z0-9_-]+$/;

export interface SharedExtensionFieldSchema {
  key: string;
  secret?: boolean;
}

const extensionSchemas = new Map<string, Map<string, SharedExtensionFieldSchema>>();

function parseExtensionFields(settings: unknown): Map<string, SharedExtensionFieldSchema> {
  const fields = new Map<string, SharedExtensionFieldSchema>();
  if (!Array.isArray(settings)) return fields;
  for (const raw of settings) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    const key = typeof r.key === "string" ? r.key.trim() : "";
    if (!key || !/^[A-Za-z0-9_.-]+$/.test(key)) continue;
    fields.set(key, { key, ...(r.secret === true ? { secret: true } : {}) });
  }
  return fields;
}

/** Register one extension's known manifest settings schema (browser and proxy). */
export function registerSharedExtensionSchema(extId: string, settings: unknown): void {
  if (typeof extId !== "string" || !EXT_ID_RE.test(extId)) return;
  if (settings === undefined) {
    extensionSchemas.delete(extId);
    return;
  }
  extensionSchemas.set(extId, parseExtensionFields(settings));
}

/** Replace the known extension manifests (server-side discovery snapshot). */
export function setSharedExtensionSchemas(
  manifests: ReadonlyArray<{ id?: unknown; settings?: unknown }>,
): void {
  extensionSchemas.clear();
  for (const manifest of manifests) {
    if (!manifest || typeof manifest !== "object") continue;
    const id = typeof manifest.id === "string" ? manifest.id : "";
    if (!id || !EXT_ID_RE.test(id)) continue;
    extensionSchemas.set(id, parseExtensionFields(manifest.settings));
  }
}

export function isSharedExtensionItemKnown(extId: string, key: string): boolean {
  const fields = extensionSchemas.get(extId);
  return !!fields && fields.has(key);
}

export interface ExtItemParts {
  extId: string;
  key: string;
}

export function parseExtItemId(id: string): ExtItemParts | null {
  const m = EXT_ITEM_RE.exec(id);
  if (!m) return null;
  return { extId: m[1]!, key: m[2]! };
}

export function extSharedItemId(extId: string, key: string): string {
  return `ext.${extId}.settings.${key}`;
}

export const FILE_ITEM_KINDS = ["extension", "skill", "plugin", "command", "theme"] as const;
export type ExtFileKind = (typeof FILE_ITEM_KINDS)[number];

const FILE_ITEM_RE = /^extfile\.(extension|skill|plugin|command|theme)\.([A-Za-z0-9][A-Za-z0-9_.-]{0,99})$/;
const EXT_ENABLED_RE = /^ext\.enabled\.([A-Za-z0-9][A-Za-z0-9_.-]{0,99})$/;

export interface ExtFileItemParts {
  kind: ExtFileKind;
  name: string;
}

export function extFileItemId(kind: ExtFileKind, name: string): string {
  return `extfile.${kind}.${name}`;
}

export function parseExtFileItemId(id: string): ExtFileItemParts | null {
  const m = FILE_ITEM_RE.exec(id);
  if (!m) return null;
  return { kind: m[1] as ExtFileKind, name: m[2]! };
}

export function extEnabledItemId(extId: string): string {
  return `ext.enabled.${extId}`;
}

export function parseExtEnabledItemId(id: string): { extId: string } | null {
  const m = EXT_ENABLED_RE.exec(id);
  return m ? { extId: m[1]! } : null;
}

/** A declared extension KV entry shared as an opaque server-held secret. */
const EXT_KV_ITEM_RE = /^extkv\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_.-]+)$/;

export interface ExtKvItemParts {
  extId: string;
  key: string;
}

export function extKvItemId(extId: string, key: string): string {
  return `extkv.${extId}.${key}`;
}

export function parseExtKvItemId(id: string): ExtKvItemParts | null {
  const m = EXT_KV_ITEM_RE.exec(id);
  return m ? { extId: m[1]!, key: m[2]! } : null;
}

/** Opaque items hold a secret only the proxies may see (never the browser). */
export function isOpaqueSharedItem(id: string): boolean {
  return parseExtKvItemId(id) !== null;
}


export type EngineItemKind = "model" | "small_model" | "permission" | "agent" | "agent-permission" | "mcp" | "plugin";
export interface EngineItemParts { kind: EngineItemKind; name?: string }
const ENGINE_SIMPLE_RE = /^engine\.(model|small_model|permission)$/;
const ENGINE_NAMED_RE = /^engine\.(agent|mcp)\.([A-Za-z0-9][A-Za-z0-9_.-]{0,99})$/;
const ENGINE_AGENT_PERMISSION_RE = /^engine\.agent-permission\.([A-Za-z0-9][A-Za-z0-9_.-]{0,99})$/;
const ENGINE_PLUGIN_RE = /^engine\.plugin\.([A-Za-z0-9_.:-]{1,181})$/;
export function parseEngineItemId(id: string): EngineItemParts | null {
  const simple = ENGINE_SIMPLE_RE.exec(id);
  if (simple) return { kind: simple[1] as EngineItemKind };
  const agentPermission = ENGINE_AGENT_PERMISSION_RE.exec(id);
  if (agentPermission) return { kind: "agent-permission", name: agentPermission[1]! };
  const named = ENGINE_NAMED_RE.exec(id);
  if (named) return { kind: named[1] as "agent" | "mcp", name: named[2]! };
  const plugin = ENGINE_PLUGIN_RE.exec(id);
  return plugin ? { kind: "plugin", name: decodeEnginePluginName(plugin[1]!) } : null;
}
export const isEngineItemId = (id: string): boolean => parseEngineItemId(id) !== null;
export function encodeEnginePluginName(pkg: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(pkg)) return pkg;
  return encodeURIComponent(pkg)
    .replace(/[!'()*~]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%/g, ":");
}
function decodeEnginePluginName(encoded: string): string {
  if (!encoded.includes(":")) return encoded;
  try { return decodeURIComponent(encoded.replace(/:/g, "%")); } catch { return encoded; }
}
export function engineItemId(kind: EngineItemKind, nameOrPackage?: string): string {
  if (kind === "agent-permission") return `engine.agent-permission.${nameOrPackage}`;
  if (kind === "plugin") return `engine.plugin.${encodeEnginePluginName(nameOrPackage ?? "")}`;
  return kind === "agent" || kind === "mcp" ? `engine.${kind}.${nameOrPackage}` : `engine.${kind}`;
}
export interface EngineItemValue { kind: EngineItemKind; config: unknown; needsKey?: boolean; name?: string; package?: string }
export interface EnginePermissionRule { action: string; resource: string; effect: "allow" | "deny" | "ask" }
/** Kinds that can run code or loosen a rule: always offered, only written by a click here. */
export function isEngineOfferedKind(kind: EngineItemKind): boolean {
  return kind === "agent" || kind === "agent-permission" || kind === "plugin" || kind === "permission" || kind === "mcp";
}
export const ENGINE_BUILTIN_AGENTS = ["build", "general", "explore", "compaction", "title", "summary", "plan"] as const;
function decodePunycodeLabel(encoded: string): string {
  const base = 36, tmin = 1, tmax = 26, skew = 38, damp = 700, initialBias = 72, initialN = 128;
  const output: string[] = [];
  const basic = encoded.indexOf("-");
  let n = initialN, i = 0, bias = initialBias, index = 0;
  if (basic > 0) {
    for (let j = 0; j < basic; j++) {
      const c = encoded.charCodeAt(j);
      if (c >= 128) throw new Error("bad punycode");
      output.push(String.fromCharCode(c));
    }
    index = basic + 1;
  }
  const adapt = (delta: number, numPoints: number, firstTime: boolean): number => {
    let k = 0;
    delta = firstTime ? Math.floor(delta / damp) : delta >> 1;
    delta += Math.floor(delta / numPoints);
    for (; delta > ((base - tmin) * tmax) >> 1; k += base) delta = Math.floor(delta / (base - tmin));
    return Math.floor(k + ((base - tmin + 1) * delta) / (delta + skew));
  };
  while (index < encoded.length) {
    const oldi = i;
    let w = 1;
    for (let k = base; ; k += base) {
      if (index >= encoded.length) throw new Error("bad punycode");
      const c = encoded.charCodeAt(index++);
      const digit = c >= 48 && c <= 57 ? c - 22 : c >= 65 && c <= 90 ? c - 65 : c >= 97 && c <= 122 ? c - 97 : -1;
      if (digit < 0) throw new Error("bad punycode");
      i += digit * w;
      const t = k <= bias ? tmin : k >= bias + tmax ? tmax : k - bias;
      if (digit < t) break;
      w *= base - t;
      if (i > 0x7fffffff || w > 0x7fffffff) throw new Error("bad punycode");
    }
    const outLen = output.length + 1;
    bias = adapt(i - oldi, outLen, oldi === 0);
    n += Math.floor(i / outLen);
    i %= outLen;
    if (n > 0x10ffff) throw new Error("bad punycode");
    output.splice(i, 0, String.fromCodePoint(n));
    i++;
  }
  return output.join("");
}
export function decodePunycodeHost(host: string): string {
  return host.split(".").map((label) => {
    const low = label.toLowerCase();
    if (!low.startsWith("xn--")) return label;
    try { return decodePunycodeLabel(low.slice(4)); } catch { return label; }
  }).join(".");
}
export function mcpAddressLabel(raw: string): string {
  try {
    const u = new URL(raw);
    const rawHost = u.hostname;
    const decoded = decodePunycodeHost(rawHost);
    const shown = decoded !== rawHost ? `${decoded} (${rawHost})` : rawHost;
    const port = u.port && u.port !== "443" ? `:${u.port}` : "";
    return `${shown}${port}`;
  } catch { return raw; }
}
export function engineItemSummary(kind: EngineItemKind, config: unknown): string {
  const obj = config && typeof config === "object" && !Array.isArray(config) ? (config as Record<string, unknown>) : null;
  const modelText = (v: unknown): string => {
    if (typeof v === "string") return v;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const m = v as Record<string, unknown>;
      if (typeof m.providerID === "string" && typeof m.model === "string") {
        return `${m.providerID}/${m.model}${typeof m.variant === "string" ? `#${m.variant}` : ""}`;
      }
    }
    return "(unsupported)";
  };
  if (kind === "model") return `default model ${modelText(config)}`;
  if (kind === "small_model") return `small model ${modelText(config)}`;
  if (kind === "mcp") return obj && typeof obj.url === "string" ? `gives agents new tools from ${mcpAddressLabel(obj.url)}` : "remote MCP server";
  if (kind === "plugin") {
    const pkg = obj && typeof obj.package === "string" ? obj.package : "";
    return `runs code from npm${pkg ? ` (${pkg})` : ""}`;
  }
  if (kind === "permission" || kind === "agent-permission") {
    if (!Array.isArray(config)) return "permission rules (not supported)";
    const groups: Record<string, string[]> = { allow: [], ask: [], deny: [] };
    for (const raw of config) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const r = raw as Record<string, unknown>;
      if (typeof r.action !== "string" || typeof r.effect !== "string" || !(r.effect in groups)) continue;
      const action = r.action;
      if (!groups[r.effect]!.includes(action)) groups[r.effect]!.push(action);
    }
    const parts: string[] = [];
    if (groups.allow!.length) parts.push(`allows: ${groups.allow!.join(", ")}`);
    if (groups.ask!.length) parts.push(`asks: ${groups.ask!.join(", ")}`);
    if (groups.deny!.length) parts.push(`denies: ${groups.deny!.join(", ")}`);
    return parts.length ? parts.join("; ") : "no permission rules";
  }
  const bits: string[] = [];
  if (obj) {
    if (typeof obj.system === "string" && obj.system.trim()) bits.push("sets a system prompt");
    if (typeof obj.description === "string" && obj.description.trim()) bits.push("sets a description");
    if (obj.model !== undefined) bits.push(`model ${modelText(obj.model)}`);
    if (typeof obj.mode === "string") bits.push(`mode ${obj.mode}`);
    if (typeof obj.steps === "number") bits.push(`steps ${obj.steps}`);
    if (obj.hidden === true) bits.push("hidden");
    if (obj.disabled === true) bits.push("disabled");
  }
  return bits.length ? bits.join(", ") : "empty agent";
}
export interface EngineItemStatus {
  id: string; kind: EngineItemKind; name: string | null; offered: boolean; localOnly: boolean; kept: boolean;
  fromName: string | null; summary: string; differs: boolean; offerPending: boolean;
  replacesLocal?: boolean;
  replacesNote?: string;
  cannotAdd?: boolean;
  notAvailableModel?: string; localReasons: string[]; restartNeeded: boolean; error?: string;
}
export interface EngineSettingsStatus { file: string | null; error?: string; machineName?: string; entries: Record<string, EngineItemStatus> }
export function validateEngineItemValue(id: string, value: unknown): value is EngineItemValue {
  const parsed = parseEngineItemId(id);
  if (!parsed || !value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.kind !== parsed.kind || !Object.prototype.hasOwnProperty.call(v, "config") || v.config === undefined) return false;
  if (v.needsKey !== undefined && typeof v.needsKey !== "boolean") return false;
  if (v.name !== undefined && typeof v.name !== "string") return false;
  if (v.package !== undefined && typeof v.package !== "string") return false;
  return true;
}

export interface FileItemEntry {
  path: string;
  sha256: string;
  size: number;
  mode: number;
}

/**
 * Across machines only the owner's executable bit may count: permission bits
 * differ by umask (0600 vs 0664). Every manifest/hash normalizes to 0644/0755.
 */
export function normalizeFileItemMode(mode: number): number {
  return (mode & 0o100) !== 0 ? 0o755 : 0o644;
}

export interface FileItemSkipped {
  path: string;
  reason: string;
}

export interface FileItemRequirements {
  api?: number;
  platforms?: string[];
  programs?: string[];
  targets?: string[];
  slots?: string[];
  services?: string[];
}


export interface SharedFileItemStatus {
  id: string;
  kind: ExtFileKind;
  name: string;
  state:
    | "synced"
    | "differs"
    | "missing-here"
    | "deleted-here"
    | "deleted-remote"
    | "only-this-machine"
    | "compare-blocked";
  localPresent: boolean;
  localHash: string | null;
  itemHash: string | null;
  localOnly: boolean;
  origin: string | null;
  originName: string | null;
  tracked: boolean;
  compareBlocked: boolean;
  skipped: FileItemSkipped[];
  missingRequirements: string[];
  needsBunInstall: boolean;
  restartNeeded: boolean;
  error?: string;
}

export interface SharedFilesStatus {
  replaceGit: boolean;
  gitRepo: string | null;
  gitRemote: boolean;
  compareMode: boolean;
  /** Items whose folder disappeared here, waiting for the user's answer. */
  gone: string[];
  entries: Record<string, SharedFileItemStatus>;
}

export interface FileItemValue {
  format: 1;
  kind: ExtFileKind;
  name: string;
  hash: string;
  size: number;
  files: FileItemEntry[];
  skipped: FileItemSkipped[];
  packageDeps?: boolean;
  requirements?: FileItemRequirements;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
/** One ignored-directory list for extension discovery, file items and source mtime. */
export const IGNORED_WORK_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".cache",
  ".vite",
  "coverage",
  "out",
]);

export function isIgnoredWorkDirName(name: string): boolean {
  return IGNORED_WORK_DIRS.has(name);
}

const SENSITIVE_ENV_TEMPLATES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
  ".env.defaults",
]);

/** Any path component starting with `.env` is sensitive, except the templates. Shared with moveFiles. */
export function isSensitivePath(path: string): boolean {
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (!part || part === "." || part === "..") continue;
    if (part.startsWith(".env") && !SENSITIVE_ENV_TEMPLATES.has(part)) return true;
  }
  return false;
}

/** Key-like files that never travel unencrypted. Shared with moveFiles. */
export function isKeyLikePath(path: string): boolean {
  const base = path.replace(/\\/g, "/").split("/").pop() ?? "";
  if (!base) return false;
  const lower = base.toLowerCase();
  if (lower.endsWith(".pub")) return false;
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(lower)) return true;
  if (/\.(pem|key|p12|pfx|keystore|jks)$/.test(lower)) return true;
  return (
    lower === "credentials.json" ||
    lower === ".netrc" ||
    lower === ".npmrc" ||
    lower === ".pypirc" ||
    lower === ".git-credentials"
  );
}

/** Safe relative POSIX path inside a unit (no absolute, dot-dot, NUL or backslash escapes). */
export function isSafeFileItemRelPath(path: unknown): path is string {
  if (typeof path !== "string" || path.length === 0 || path.length > 1024) return false;
  if (path.includes("\0") || path.includes("\\") || path.startsWith("/") || /^[A-Za-z]:/.test(path)) return false;
  const parts = path.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === ".." || part.length > 255) return false;
  }
  return true;
}

/** Reason a directory is never copied, or null when it is followed. */
export function fileItemIgnoredDirReason(name: string): string | null {
  if (name === "node_modules") return "node_modules";
  if (name === ".git") return ".git";
  if (IGNORED_WORK_DIRS.has(name)) return "build output";
  return null;
}

/** Reason a file is never copied, or null when it is included. */
export function fileItemSkippedFileReason(kind: ExtFileKind, path: string): string | null {
  const base = path.split("/").pop() ?? "";
  const lower = base.toLowerCase();
  if (isSensitivePath(path)) return "env file";
  if (isKeyLikePath(path)) return "key file";
  if (kind === "extension" || kind === "plugin") {
    if (lower === "config.json" || lower === "state.json" || /^\.state(?:[.-]|$)/.test(lower) || /\.state\.json$/.test(lower)) {
      return "extension config/state";
    }
    if (lower === ".opencode-webui.json" || lower === ".opencode-webui-entry.json") return "extension state";
  }
  if (lower === ".ds_store" || lower === "thumbs.db") return "system file";
  return null;
}

/** A "never here" marker: the user chose "this machine's" for an item absent here. Not a deletion. */
export function isNeverHereMarker(item: { deleted: boolean; localOnly: boolean; rev: { n: number } } | null | undefined): boolean {
  return !!item && item.deleted && item.localOnly && item.rev.n === 0;
}

export function isFileItemPathExcluded(kind: ExtFileKind, path: string): boolean {
  if (!isSafeFileItemRelPath(path)) return true;
  const parts = path.split("/");
  for (let i = 0; i < parts.length - 1; i++) {
    if (fileItemIgnoredDirReason(parts[i]!) !== null) return true;
  }
  return fileItemSkippedFileReason(kind, path) !== null;
}

function isStringArray(raw: unknown, max = 32): raw is string[] {
  return (
    Array.isArray(raw) &&
    raw.length <= max &&
    raw.every((x) => typeof x === "string" && x.length > 0 && x.length <= 200)
  );
}

function normalizeRequirementsField(raw: unknown): FileItemRequirements | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out: FileItemRequirements = {};
  if (typeof r.api === "number" && Number.isFinite(r.api)) out.api = r.api;
  if (typeof r.platform === "string") out.platforms = [r.platform];
  else if (isStringArray(r.platforms)) out.platforms = [...r.platforms];
  const programs = Array.isArray(r.programs)
    ? r.programs
    : Array.isArray(r.bins)
      ? r.bins
      : Array.isArray(r.executables)
        ? r.executables
        : undefined;
  if (isStringArray(programs)) out.programs = [...programs];
  if (isStringArray(r.targets)) out.targets = [...r.targets];
  if (isStringArray(r.slots)) out.slots = [...r.slots];
  if (isStringArray(r.services)) out.services = [...r.services];
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Validate a file-item manifest value for the given id kind/name (same rule both sides). */
export function validateFileItemValue(kind: ExtFileKind, name: string, value: unknown): value is FileItemValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.format !== 1 || v.kind !== kind || v.name !== name) return false;
  if (typeof v.hash !== "string" || !SHA256_RE.test(v.hash)) return false;
  if (typeof v.size !== "number" || !Number.isInteger(v.size) || v.size < 0 || v.size > MAX_FILE_ITEM_TOTAL_BYTES) return false;
  if (!Array.isArray(v.files) || v.files.length > MAX_FILE_ITEM_FILES) return false;
  const seen = new Set<string>();
  let total = 0;
  for (const raw of v.files) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const f = raw as Record<string, unknown>;
    if (!isSafeFileItemRelPath(f.path) || isFileItemPathExcluded(kind, f.path)) return false;
    if (seen.has(f.path)) return false;
    seen.add(f.path);
    if (typeof f.sha256 !== "string" || !SHA256_RE.test(f.sha256)) return false;
    if (typeof f.size !== "number" || !Number.isInteger(f.size) || f.size < 0 || f.size > MAX_FILE_ITEM_FILE_BYTES) return false;
    if (typeof f.mode !== "number" || !Number.isInteger(f.mode) || f.mode < 0 || f.mode > 0o7777) return false;
    total += f.size;
  }
  if (total !== v.size || total > MAX_FILE_ITEM_TOTAL_BYTES) return false;
  if (!Array.isArray(v.skipped) || v.skipped.length > 500) return false;
  for (const raw of v.skipped) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const s = raw as Record<string, unknown>;
    if (typeof s.path !== "string" || s.path.length === 0 || s.path.length > 1024) return false;
    if (typeof s.reason !== "string" || s.reason.length === 0 || s.reason.length > 120) return false;
  }
  if (v.packageDeps !== undefined && typeof v.packageDeps !== "boolean") return false;
  if (v.requirements !== undefined) {
    const req = normalizeRequirementsField(v.requirements);
    if (!req) return false;
  }
  return true;
}

export { normalizeRequirementsField };

export interface SharedPrefixType {
  validate: (value: unknown) => boolean;
  defaultLocalOnly?: boolean;
}

const prefixTypes = new Map<string, SharedPrefixType>();

/**
 * Register a future feature's own item-id prefix (for example accounts) with
 * its value validator and default-local-only rule. Items under a registered
 * prefix are known to this app; anything else is "unknown here" and never
 * stored. Both the proxy and browser processes must register the same prefix.
 */
export function registerSharedItemPrefix(prefix: string, type: SharedPrefixType): void {
  if (
    typeof prefix !== "string" ||
    prefix.length === 0 ||
    prefix.length > 100 ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(prefix) ||
    RESERVED_IDS.has(prefix)
  ) {
    throw new Error("invalid shared item prefix");
  }
  prefixTypes.set(prefix, type);
}

export function parsedPrefixType(id: string): { prefix: string; type: SharedPrefixType } | null {
  let match: { prefix: string; type: SharedPrefixType } | null = null;
  for (const [prefix, type] of prefixTypes) {
    if (!id.startsWith(prefix)) continue;
    if (!match || prefix.length > match.prefix.length) match = { prefix, type };
  }
  return match;
}

const ID_SHAPE_RE = /^[A-Za-z0-9_.:-]+$/;
const RESERVED_IDS = new Set<string>([
  ...Object.getOwnPropertyNames(Object.prototype),
  "prototype",
  "__proto__",
]);

/** Shape-valid item id (non-reserved; may belong to a newer app). */
export function isSharedIdShape(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= 200 &&
    ID_SHAPE_RE.test(id) &&
    !RESERVED_IDS.has(id)
  );
}

/** An item id this app knows: fixed, a declared extension setting, or a registered prefix. */
export function isSharedItemId(id: string): boolean {
  if (!isSharedIdShape(id)) return false;
  if (FIXED_IDS.has(id)) return true;
  if (FILE_ITEM_RE.test(id) || EXT_ENABLED_RE.test(id) || parseEngineItemId(id) !== null) return true;
  if (parseExtKvItemId(id) !== null) return true;
  const ext = parseExtItemId(id);
  if (ext) return isSharedExtensionItemKnown(ext.extId, ext.key);
  return parsedPrefixType(id) !== null;
}

const SECRET_SUBSTR_RE = /(?:secret|token|password|passwd|credential|apikey|api_key|privatekey)/i;
const SECRET_WORDS = new Set([
  "secret",
  "secrets",
  "token",
  "tokens",
  "key",
  "keys",
  "apikey",
  "password",
  "passwd",
  "credential",
  "credentials",
  "private",
  "privatekey",
  "auth",
]);
const LOCAL_WORDS = new Set([
  "path",
  "paths",
  "dir",
  "dirs",
  "directory",
  "directories",
  "folder",
  "folders",
  "root",
  "cwd",
  "workspace",
  "home",
  "file",
  "files",
  "filename",
  "filepath",
  "url",
  "urls",
  "uri",
  "uris",
  "host",
  "hosts",
  "hostname",
  "hostnames",
  "endpoint",
  "endpoints",
  "webhook",
  "webhooks",
  "command",
  "commands",
  "cmd",
  "cmds",
  "exec",
  "script",
  "scripts",
  "binary",
  "binaries",
  "shell",
  "args",
  "arg",
  "argument",
  "arguments",
]);

function keyTokens(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** True when an extension setting key looks like a secret name. */
export function looksSecretKey(key: string): boolean {
  const k = key.trim();
  if (!k) return false;
  if (SECRET_SUBSTR_RE.test(k)) return true;
  return keyTokens(k).some((token) => SECRET_WORDS.has(token));
}

/** True when an extension setting key looks like a path, address or command. */
export function looksLocalKey(key: string): boolean {
  const k = key.trim();
  if (!k) return false;
  return keyTokens(k).some((token) => LOCAL_WORDS.has(token));
}

/** True when an extension setting key looks like a secret, path or address/command. */
export function looksSecretOrPathKey(key: string): boolean {
  return looksSecretKey(key) || looksLocalKey(key);
}

/**
 * True when an extension setting is secret (manifest `secret: true` or a
 * secret-looking key). Secret values are shared over encrypted links but
 * never shown readable in compare/review lists, history, notices or events.
 */
export function isSecretSharedItem(id: string): boolean {
  if (isOpaqueSharedItem(id)) return true;
  const ext = parseExtItemId(id);
  if (!ext) return false;
  if (looksSecretKey(ext.key)) return true;
  return extensionSchemas.get(ext.extId)?.get(ext.key)?.secret === true;
}

function valueIsJson(value: unknown): boolean {
  try {
    return JSON.stringify(value) !== undefined;
  } catch {
    return false;
  }
}

export function valueBytes(value: unknown): number {
  try {
    const json = JSON.stringify(value);
    if (json === undefined) return Infinity;
    return new TextEncoder().encode(json).length;
  } catch {
    return Infinity;
  }
}

export function isJsonValue(value: unknown): boolean {
  return valueIsJson(value);
}

const BOOLEAN_IDS = new Set([
  "pref.showReasoning",
  "pref.showToolDetails",
  "pref.showTimestamps",
  "pref.autoAcceptPermissions",
  "pref.permissionFullscreen",
  "pref.diffWrap",
  "pref.attention.enabled",
  "pref.attention.notifications",
  "pref.attention.sound",
]);

function isScalarValue(value: unknown): boolean {
  if (typeof value === "boolean" || typeof value === "string") return true;
  return typeof value === "number" && Number.isFinite(value);
}

/** Per-item value validation (same rule on server and browser). */
export function validateSharedItemValue(id: string, value: unknown): boolean {
  if (BOOLEAN_IDS.has(id)) return typeof value === "boolean";
  if (id === "pref.streamMode") return value === "full" || value === "relaxed" || value === "off";
  if (id === "pref.attention.volume") {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
  }
  if (id === "theme.id") return typeof value === "string" && value.length > 0 && value.length <= 200;
  if (id === "theme.mode") return value === "dark" || value === "light" || value === "system";
  if (id === "sidebar.layout") return value === "sessions" || value === "workspaces";
  if (id === "sidebar.autoSettleDays") return value === null || value === 7 || value === 14 || value === 30;
  if (parseExtItemId(id)) return isScalarValue(value);
  if (parseExtKvItemId(id)) return isJsonValue(value);
  const extFile = parseExtFileItemId(id);
  if (extFile) return validateFileItemValue(extFile.kind, extFile.name, value);
  if (parseExtEnabledItemId(id)) return typeof value === "boolean";
  if (parseEngineItemId(id)) return validateEngineItemValue(id, value);
  const registered = parsedPrefixType(id);
  if (registered) {
    try {
      return registered.type.validate(value);
    } catch {
      return false;
    }
  }
  return false;
}

function hasLocalOnlyHint(
  id: string,
  hints: readonly string[] | Record<string, true> | undefined,
): boolean {
  if (!hints) return false;
  if (Array.isArray(hints)) return (hints as readonly string[]).includes(id);
  return Object.prototype.hasOwnProperty.call(hints, id) && (hints as Record<string, true>)[id] === true;
}

/** Items that start as "only this machine" unless the user shares them. */
export function defaultLocalOnlyForItem(
  id: string,
  hints?: readonly string[] | Record<string, true>,
): boolean {
  if (hasLocalOnlyHint(id, hints)) return true;
  // Path/address/command names always stay local; secret settings (manifest
  // `secret: true` or secret-looking name) start shared. A name that is both
  // stays local. pref.autoAcceptPermissions starts shared too. Opaque
  // extension KV entries are explicitly declared as shared.
  if (isOpaqueSharedItem(id)) return false;
  const ext = parseExtItemId(id);
  if (ext) return looksLocalKey(ext.key);
  const registered = parsedPrefixType(id);
  if (registered) return registered.type.defaultLocalOnly === true;
  return false;
}
