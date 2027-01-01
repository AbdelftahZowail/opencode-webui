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

/** True when an extension setting key looks like a secret, path or address/command. */
export function looksSecretOrPathKey(key: string): boolean {
  const k = key.trim();
  if (!k) return false;
  if (SECRET_SUBSTR_RE.test(k)) return true;
  for (const token of keyTokens(k)) {
    if (SECRET_WORDS.has(token) || LOCAL_WORDS.has(token)) return true;
  }
  return false;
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

/** A "never here" marker: the user chose "this machine's" for an item absent here. Not a deletion. */
export function isNeverHereMarker(item: { deleted: boolean; localOnly: boolean; rev: { n: number; by?: string } } | null | undefined): boolean {
  return !!item && item.deleted && item.localOnly && item.rev.n === 0;
}

/** Items that start as "only this machine" unless the user shares them. */
export function defaultLocalOnlyForItem(
  id: string,
  hints?: readonly string[] | Record<string, true>,
): boolean {
  if (hasLocalOnlyHint(id, hints)) return true;
  if (id === "pref.autoAcceptPermissions") return true;
  const ext = parseExtItemId(id);
  if (ext) {
    if (looksSecretOrPathKey(ext.key)) return true;
    const fields = extensionSchemas.get(ext.extId);
    return fields?.get(ext.key)?.secret === true;
  }
  const registered = parsedPrefixType(id);
  if (registered) return registered.type.defaultLocalOnly === true;
  return false;
}
