/**
 * Shared-settings item registry: the stable item-id contract, value caps and
 * the "starts as only this machine" defaults (Section 9 bindings).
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

export interface ExtItemParts {
  extId: string;
  key: string;
}

export function parseExtItemId(id: string): ExtItemParts | null {
  const m = EXT_ITEM_RE.exec(id);
  if (!m) return null;
  return { extId: m[1]!, key: m[2]! };
}

const ID_SHAPE_RE = /^[A-Za-z0-9_.:-]+$/;

/** Shape-valid item id (includes inert items from a newer app). */
export function isSharedIdShape(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 200 && ID_SHAPE_RE.test(id);
}

export function isSharedItemId(id: string): boolean {
  if (!isSharedIdShape(id)) return false;
  return FIXED_IDS.has(id) || EXT_ITEM_RE.test(id);
}

export function extSharedItemId(extId: string, key: string): string {
  return `ext.${extId}.settings.${key}`;
}

const SECRET_WORD_RE =
  /(?:^|[._-])(secret|secrets|token|tokens|key|keys|apikey|api_key|api-key|password|passwd|credential|credentials|private|privatekey|auth)(?:[._-]|$)/i;
const SECRET_SUBSTR_RE = /(?:secret|token|password|passwd|credential|apikey|api_key|privatekey)/i;
const PATH_WORD_RE =
  /(?:^|[._-])(path|paths|dir|dirs|directory|directories|folder|folders|root|cwd|workspace|home|file|files|filename|filepath)(?:[._-]|$)/i;

/** True when an extension setting key looks like a secret, path or key. */
export function looksSecretOrPathKey(key: string): boolean {
  const k = key.trim();
  if (!k) return false;
  return SECRET_WORD_RE.test(k) || SECRET_SUBSTR_RE.test(k) || PATH_WORD_RE.test(k.toLowerCase());
}

/**
 * Items that start as "only this machine": auto-accept permissions can never
 * be switched on elsewhere by default, and extension fields that look like a
 * secret, path or key stay local unless the user deliberately shares them.
 */
export function defaultLocalOnlyForItem(id: string): boolean {
  if (id === "pref.autoAcceptPermissions") return true;
  const ext = parseExtItemId(id);
  if (ext) return looksSecretOrPathKey(ext.key);
  return false;
}

export function valueBytes(value: unknown): number {
  try {
    const json = JSON.stringify(value);
    if (json === undefined) return Infinity;
    return Buffer.byteLength(json, "utf8");
  } catch {
    return Infinity;
  }
}

export function isJsonValue(value: unknown): boolean {
  try {
    const json = JSON.stringify(value);
    return json !== undefined;
  } catch {
    return false;
  }
}
