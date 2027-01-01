/**
 * Shared-store contract for deterministic key-account metadata
 * (`account.<integrationID><hash32>`), active switches
 * (`accountactive.<integrationID>` -> account id) and the machine-local
 * account cache. Pure and browser-safe: keys and fingerprints never live here.
 */
import { registerSharedItemPrefix } from "./sharedSettings/contract";

export const ACCOUNT_SHARED_PREFIX = "account.";
export const ACCOUNT_ACTIVE_PREFIX = "accountactive.";
export const ACCOUNT_SHARED_DEFAULT_LOCAL_ONLY = false;
export const ACCOUNT_LIMIT = 200;
export const MIN_SHARE_KEY_LENGTH = 16;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const ACCOUNT_UID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const ACCOUNT_FIELDS = new Set(["integrationID", "label", "suffix", "createdAt"]);
const ACTIVE_FIELDS = new Set(["account"]);
const MAX_ID = 128; const MAX_LABEL = 120;

export interface AccountMetaValue { integrationID: string; label: string; suffix?: string; createdAt: number; }
export interface AccountActiveValue { account: string | null; }
export interface SigninInfo { integrationID: string; name: string; signedIn: boolean; }
export interface AccountPendingDelete { credentialID?: string; uid: string; integrationID?: string; at: number; }
export interface AccountSwitchNotice {
  id: string; integrationID: string; originPeerId: string; originName: string; message: string; at: number;
  targetUid: string | null; targetLabel: string | null; targetSuffix: string | null;
  previousUid: string | null; previousLabel: string | null; previousSuffix: string | null;
}
export interface AccountsLocal {
  peerSignins: Record<string, { at: number; list: SigninInfo[] }>;
  localSignins: SigninInfo[];
  accountsAgreed: Record<string, string>; peerAgreed: Record<string, string>;
  pendingDeletes: AccountPendingDelete[];
  /** Removal timestamps for "removed here on <date>" consent rows. */
  removed: Record<string, number>;
  switchNotices: AccountSwitchNotice[]; warnings: string[];
  heldIds: string[]; // account ids held by the local engine at the last successful reading
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function accountItemId(uid: string): string { return `${ACCOUNT_SHARED_PREFIX}${uid}`; }
export function parseAccountItemId(id: string): { uid: string } | null {
  if (!id.startsWith(ACCOUNT_SHARED_PREFIX)) return null;
  const uid = id.slice(ACCOUNT_SHARED_PREFIX.length); return ACCOUNT_UID_RE.test(uid) ? { uid } : null;
}
export function activeItemId(integrationID: string): string { return `${ACCOUNT_ACTIVE_PREFIX}${integrationID}`; }
export function parseActiveItemId(id: string): { integrationID: string } | null {
  if (!id.startsWith(ACCOUNT_ACTIVE_PREFIX)) return null;
  const integrationID = id.slice(ACCOUNT_ACTIVE_PREFIX.length); return ID_RE.test(integrationID) ? { integrationID } : null;
}
export function isAccountItemId(id: string): boolean { return id.startsWith(ACCOUNT_SHARED_PREFIX) || id.startsWith(ACCOUNT_ACTIVE_PREFIX); }
export function safeAccountId(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim(); return t && t.length <= MAX_ID && ID_RE.test(t) ? t : null;
}
export function safeUid(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim(); return t && t.length <= 160 && ACCOUNT_UID_RE.test(t) ? t : null;
}
export function safeAccountLabel(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim(); return t ? t.slice(0, MAX_LABEL) : null;
}
export function keySuffix(key: string): string { const t = key.trim(); return t.length <= 4 ? t : t.slice(-4); }

export function normalizeAccountMetaValue(raw: unknown): AccountMetaValue | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.integrationID !== "string" || !ID_RE.test(raw.integrationID)) return null;
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (!label) return null;
  const createdAt = typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) && raw.createdAt >= 0 ? Math.floor(raw.createdAt) : 0;
  return {
    integrationID: raw.integrationID,
    label: label.slice(0, MAX_LABEL),
    ...(typeof raw.suffix === "string" ? { suffix: raw.suffix.slice(0, 8) } : {}),
    createdAt,
  };
}
export function normalizeAccountActiveValue(raw: unknown): AccountActiveValue | null {
  if (!isRecord(raw)) return null;
  const account = raw.account === null ? null : typeof raw.account === "string" && ACCOUNT_UID_RE.test(raw.account) ? raw.account : undefined;
  return account === undefined ? null : { account };
}
export function normalizeSignins(raw: unknown, max: number): SigninInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: SigninInfo[] = [];
  for (const s of raw.slice(0, max)) {
    if (!isRecord(s) || typeof s.integrationID !== "string" || !ID_RE.test(s.integrationID)) continue;
    out.push({
      integrationID: s.integrationID,
      name: typeof s.name === "string" && s.name ? s.name.slice(0, 120) : s.integrationID,
      signedIn: s.signedIn === true,
    });
  }
  return out;
}

export function validateAccountSharedItemValue(value: unknown): boolean {
  if (!isRecord(value)) return false;
  for (const key of Object.keys(value)) if (!ACCOUNT_FIELDS.has(key)) return false;
  if (typeof value.integrationID !== "string" || !ID_RE.test(value.integrationID)) return false;
  if (typeof value.label !== "string" || !value.label.trim() || value.label.length > 120) return false;
  if (value.suffix !== undefined && (typeof value.suffix !== "string" || value.suffix.length > 8)) return false;
  if (value.createdAt !== undefined && (typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt) || value.createdAt < 0)) return false;
  return true;
}
export function validateAccountActiveValue(value: unknown): boolean {
  if (!isRecord(value)) return false;
  for (const key of Object.keys(value)) if (!ACTIVE_FIELDS.has(key)) return false;
  return value.account === null || (typeof value.account === "string" && ACCOUNT_UID_RE.test(value.account));
}

export function registerAccountSharedPrefix(): void {
  registerSharedItemPrefix(ACCOUNT_SHARED_PREFIX, { validate: validateAccountSharedItemValue, defaultLocalOnly: ACCOUNT_SHARED_DEFAULT_LOCAL_ONLY });
  registerSharedItemPrefix(ACCOUNT_ACTIVE_PREFIX, { validate: validateAccountActiveValue, defaultLocalOnly: ACCOUNT_SHARED_DEFAULT_LOCAL_ONLY });
}

const OAUTH_FIELDS = new Set(["refresh", "access", "methodid", "expires"]);
/** True when a credential value looks like an OAuth/sign-in secret, even if its type says key. */
export function hasOAuthLikeFields(value: unknown, depth = 0): boolean {
  if (!isRecord(value) || depth > 4) return false;
  for (const [k, v] of Object.entries(value)) {
    if (OAUTH_FIELDS.has(k.toLowerCase())) return true;
    if (isRecord(v) && hasOAuthLikeFields(v, depth + 1)) return true;
  }
  return false;
}
export function isShareableKeyValue(value: unknown): value is { type: "key"; key: string } & Record<string, unknown> {
  if (!isRecord(value) || value.type !== "key" || typeof value.key !== "string" || !value.key) return false;
  return !hasOAuthLikeFields(value);
}

export function emptyAccountsLocal(): AccountsLocal {
  return { peerSignins: {}, localSignins: [], accountsAgreed: {}, peerAgreed: {}, pendingDeletes: [], removed: {}, switchNotices: [], warnings: [], heldIds: [] };
}

export function normalizeAccountsLocal(raw: unknown, maxPeers: number, maxSignins: number): AccountsLocal {
  const out = emptyAccountsLocal();
  if (!isRecord(raw)) return out;
  if (isRecord(raw.peerSignins)) {
    for (const [peerId, p] of Object.entries(raw.peerSignins).slice(0, maxPeers)) {
      if (safeAccountId(peerId) && isRecord(p)) {
        out.peerSignins[peerId] = { at: typeof p.at === "number" ? p.at : 0, list: normalizeSignins(p.list, maxSignins) };
      }
    }
  }
  out.localSignins = normalizeSignins(raw.localSignins, maxSignins);
  for (const name of ["accountsAgreed", "peerAgreed"] as const) {
    const src = raw[name];
    if (!isRecord(src)) continue;
    for (const [peerId, digest] of Object.entries(src)) if (safeAccountId(peerId) && typeof digest === "string" && digest) out[name][peerId] = digest;
  }
  if (Array.isArray(raw.pendingDeletes)) {
    for (const p of raw.pendingDeletes) {
      if (!isRecord(p)) continue;
      const uid = safeUid(p.uid);
      const credentialID = p.credentialID === undefined ? undefined : safeAccountId(p.credentialID);
      if (!uid || (p.credentialID !== undefined && !credentialID)) continue;
      const integrationID = safeAccountId(p.integrationID) ?? undefined;
      out.pendingDeletes.push({
        ...(credentialID ? { credentialID } : {}),
        uid,
        ...(integrationID ? { integrationID } : {}),
        at: typeof p.at === "number" ? p.at : 0,
      });
    }
  }
  if (isRecord(raw.removed)) {
    for (const [uid, at] of Object.entries(raw.removed)) if (ACCOUNT_UID_RE.test(uid) && typeof at === "number" && Number.isFinite(at)) out.removed[uid] = at;
  }
  if (Array.isArray(raw.heldIds)) {
    const seen = new Set<string>();
    for (const id of raw.heldIds) { const uid = safeUid(id); if (uid && !seen.has(uid)) { seen.add(uid); out.heldIds.push(uid); } }
  }
  if (Array.isArray(raw.switchNotices)) {
    for (const n of raw.switchNotices.slice(-8)) {
      if (!isRecord(n)) continue;
      const integrationID = safeAccountId(n.integrationID);
      if (!integrationID || typeof n.id !== "string" || typeof n.message !== "string") continue;
      const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
      out.switchNotices.push({
        id: n.id, integrationID,
        targetUid: str(n.targetUid), targetLabel: str(n.targetLabel), targetSuffix: str(n.targetSuffix),
        previousUid: str(n.previousUid), previousLabel: str(n.previousLabel), previousSuffix: str(n.previousSuffix),
        originPeerId: typeof n.originPeerId === "string" ? n.originPeerId : "",
        originName: typeof n.originName === "string" ? n.originName : "",
        message: n.message.slice(0, 300),
        at: typeof n.at === "number" ? n.at : 0,
      });
    }
  }
  if (Array.isArray(raw.warnings)) for (const w of raw.warnings) if (typeof w === "string" && w.trim()) out.warnings.push(w.trim().slice(0, 240));
  return out;
}
