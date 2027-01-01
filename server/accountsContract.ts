/**
 * Shared-store contract for key-account metadata (`account.<uid>`), active
 * account switches (`accountactive.<integrationID>`), merge tombstones
 * (`accountmerge.<uid>`) and the machine-local account cache. Pure and
 * browser-safe so proxy and browser register the same prefixes and validators.
 *
 * Item values carry only provider, label, optional last-4 suffix, timestamps
 * and counters — never a key or a fingerprint usable across pairings.
 */

import { registerSharedItemPrefix } from "./sharedSettings/contract";

export const ACCOUNT_SHARED_PREFIX = "account.";
export const ACCOUNT_ACTIVE_PREFIX = "accountactive.";
export const ACCOUNT_MERGE_PREFIX = "accountmerge.";
export const ACCOUNT_SHARED_DEFAULT_LOCAL_ONLY = false;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const ACCOUNT_UID_RE = /^acc_[a-z0-9]{8,64}$/;
const ACCOUNT_FIELDS = new Set(["integrationID", "label", "suffix", "createdAt", "keyRev", "mergedInto"]);
const ACTIVE_FIELDS = new Set(["account", "label", "suffix"]);
const MERGE_FIELDS = new Set(["mergedInto"]);
const MAX_ID = 128;
const MAX_LABEL = 120;

export interface AccountMetaValue {
  integrationID: string;
  label: string;
  suffix?: string;
  createdAt: number;
  keyRev: number;
  mergedInto?: string;
}

export interface AccountActiveValue {
  account: string | null;
  label?: string | null;
  suffix?: string | null;
}

export interface AccountMergeValue {
  mergedInto: string;
}

export interface SigninInfo {
  integrationID: string;
  name: string;
  signedIn: boolean;
}

export interface AccountBinding {
  credentialID: string;
  integrationID: string;
  keyRev: number;
}

export interface AccountPendingDelete {
  credentialID: string;
  uid: string;
  integrationID?: string;
  at: number;
}

export interface AccountSwitchNotice {
  id: string;
  integrationID: string;
  targetUid: string | null;
  targetLabel: string | null;
  targetSuffix: string | null;
  previousUid: string | null;
  previousLabel: string | null;
  previousSuffix: string | null;
  originPeerId: string;
  originName: string;
  message: string;
  at: number;
}

export interface AccountsLocal {
  bindings: Record<string, AccountBinding>;
  peerSignins: Record<string, { at: number; list: SigninInfo[] }>;
  localSignins: SigninInfo[];
  accountsAgreed: Record<string, string>;
  peerAgreed: Record<string, string>;
  pendingDeletes: AccountPendingDelete[];
  retiredCreds: Record<string, string>;
  switchNotices: AccountSwitchNotice[];
  warnings: string[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function accountItemId(uid: string): string {
  return `${ACCOUNT_SHARED_PREFIX}${uid}`;
}

export function parseAccountItemId(id: string): { uid: string } | null {
  if (!id.startsWith(ACCOUNT_SHARED_PREFIX)) return null;
  const uid = id.slice(ACCOUNT_SHARED_PREFIX.length);
  return ACCOUNT_UID_RE.test(uid) ? { uid } : null;
}

export function activeItemId(integrationID: string): string {
  return `${ACCOUNT_ACTIVE_PREFIX}${integrationID}`;
}

export function parseActiveItemId(id: string): { integrationID: string } | null {
  if (!id.startsWith(ACCOUNT_ACTIVE_PREFIX)) return null;
  const integrationID = id.slice(ACCOUNT_ACTIVE_PREFIX.length);
  return ID_RE.test(integrationID) ? { integrationID } : null;
}

export function mergeItemId(loserUid: string): string {
  return `${ACCOUNT_MERGE_PREFIX}${loserUid}`;
}

export function parseMergeItemId(id: string): { loserUid: string } | null {
  if (!id.startsWith(ACCOUNT_MERGE_PREFIX)) return null;
  const loserUid = id.slice(ACCOUNT_MERGE_PREFIX.length);
  return ACCOUNT_UID_RE.test(loserUid) ? { loserUid } : null;
}

export function isAccountSharedItemId(id: string): boolean {
  return parseAccountItemId(id) !== null || parseActiveItemId(id) !== null || parseMergeItemId(id) !== null;
}

export function isAccountItemId(id: string): boolean {
  return id.startsWith(ACCOUNT_SHARED_PREFIX) || id.startsWith(ACCOUNT_ACTIVE_PREFIX) || id.startsWith(ACCOUNT_MERGE_PREFIX);
}

export function safeAccountId(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t && t.length <= MAX_ID && ID_RE.test(t) ? t : null;
}

export function safeAccountLabel(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, MAX_LABEL) : null;
}

export function keySuffix(key: string): string {
  const t = key.trim();
  return t.length <= 4 ? t : t.slice(-4);
}

export function normalizeAccountMetaValue(raw: unknown): AccountMetaValue | null {
  if (typeof raw === "string") {
    const label = raw.trim();
    return label ? { integrationID: "", label: label.slice(0, 120), createdAt: 0, keyRev: 1 } : null;
  }
  if (!isRecord(raw)) return null;
  if (typeof raw.integrationID !== "string" || !ID_RE.test(raw.integrationID)) return null;
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (!label) return null;
  const createdAt =
    typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) && raw.createdAt >= 0
      ? Math.floor(raw.createdAt)
      : 0;
  const keyRev =
    typeof raw.keyRev === "number" && Number.isInteger(raw.keyRev) && raw.keyRev >= 1 ? raw.keyRev : 1;
  return {
    integrationID: raw.integrationID,
    label: label.slice(0, 120),
    ...(typeof raw.suffix === "string" ? { suffix: raw.suffix.slice(0, 8) } : {}),
    createdAt,
    keyRev,
    ...(typeof raw.mergedInto === "string" && ACCOUNT_UID_RE.test(raw.mergedInto)
      ? { mergedInto: raw.mergedInto }
      : {}),
  };
}

export function normalizeAccountActiveValue(raw: unknown): AccountActiveValue | null {
  if (!isRecord(raw)) return null;
  const account =
    raw.account === null ? null : typeof raw.account === "string" && ACCOUNT_UID_RE.test(raw.account) ? raw.account : undefined;
  if (account === undefined) return null;
  return {
    account,
    label: typeof raw.label === "string" ? raw.label.slice(0, 120) : null,
    suffix: typeof raw.suffix === "string" ? raw.suffix.slice(0, 8) : null,
  };
}

export function normalizeAccountMergeValue(raw: unknown): AccountMergeValue | null {
  if (!isRecord(raw) || typeof raw.mergedInto !== "string" || !ACCOUNT_UID_RE.test(raw.mergedInto)) return null;
  return { mergedInto: raw.mergedInto };
}

export function normalizeSignins(raw: unknown, max: number): SigninInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: SigninInfo[] = [];
  for (const s of raw.slice(0, max)) {
    if (!isRecord(s)) continue;
    if (typeof s.integrationID !== "string" || !ID_RE.test(s.integrationID)) continue;
    out.push({
      integrationID: s.integrationID,
      name: typeof s.name === "string" && s.name ? s.name.slice(0, 120) : s.integrationID,
      signedIn: s.signedIn === true,
    });
  }
  return out;
}

export function validateAccountSharedItemValue(value: unknown): boolean {
  if (typeof value === "string") {
    const label = value.trim();
    return label.length > 0 && label.length <= 120;
  }
  if (!isRecord(value)) return false;
  for (const key of Object.keys(value)) if (!ACCOUNT_FIELDS.has(key)) return false;
  if (typeof value.integrationID !== "string" || !ID_RE.test(value.integrationID)) return false;
  if (typeof value.label !== "string" || !value.label.trim() || value.label.length > 120) return false;
  if (value.suffix !== undefined && (typeof value.suffix !== "string" || value.suffix.length > 8)) return false;
  if (
    value.createdAt !== undefined &&
    (typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt) || value.createdAt < 0)
  ) {
    return false;
  }
  if (value.keyRev !== undefined && (typeof value.keyRev !== "number" || !Number.isInteger(value.keyRev) || value.keyRev < 1)) {
    return false;
  }
  if (
    value.mergedInto !== undefined &&
    (typeof value.mergedInto !== "string" || !ACCOUNT_UID_RE.test(value.mergedInto))
  ) {
    return false;
  }
  return true;
}

export function validateAccountActiveValue(value: unknown): boolean {
  if (!isRecord(value)) return false;
  for (const key of Object.keys(value)) if (!ACTIVE_FIELDS.has(key)) return false;
  if (value.account !== null && (typeof value.account !== "string" || !ACCOUNT_UID_RE.test(value.account))) {
    return false;
  }
  if (value.label !== undefined && value.label !== null && (typeof value.label !== "string" || value.label.length > 120)) {
    return false;
  }
  if (value.suffix !== undefined && value.suffix !== null && (typeof value.suffix !== "string" || value.suffix.length > 8)) {
    return false;
  }
  return true;
}

export function validateAccountMergeValue(value: unknown): boolean {
  if (!isRecord(value)) return false;
  for (const key of Object.keys(value)) if (!MERGE_FIELDS.has(key)) return false;
  return typeof value.mergedInto === "string" && ACCOUNT_UID_RE.test(value.mergedInto);
}

export function registerAccountSharedPrefix(): void {
  registerSharedItemPrefix(ACCOUNT_SHARED_PREFIX, {
    validate: validateAccountSharedItemValue,
    defaultLocalOnly: ACCOUNT_SHARED_DEFAULT_LOCAL_ONLY,
  });
  registerSharedItemPrefix(ACCOUNT_ACTIVE_PREFIX, {
    validate: validateAccountActiveValue,
    defaultLocalOnly: ACCOUNT_SHARED_DEFAULT_LOCAL_ONLY,
  });
  registerSharedItemPrefix(ACCOUNT_MERGE_PREFIX, {
    validate: validateAccountMergeValue,
    defaultLocalOnly: ACCOUNT_SHARED_DEFAULT_LOCAL_ONLY,
  });
}

/** Negative when a wins: older createdAt, then smaller uid. */
export function compareAccountWinner(aUid: string, a: AccountMetaValue, bUid: string, b: AccountMetaValue): number {
  if ((a.createdAt ?? 0) !== (b.createdAt ?? 0)) return (a.createdAt ?? 0) - (b.createdAt ?? 0);
  return aUid < bUid ? -1 : aUid > bUid ? 1 : 0;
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
  return {
    bindings: {},
    peerSignins: {},
    localSignins: [],
    accountsAgreed: {},
    peerAgreed: {},
    pendingDeletes: [],
    retiredCreds: {},
    switchNotices: [],
    warnings: [],
  };
}

export function normalizeAccountsLocal(raw: unknown, maxPeers: number, maxSignins: number): AccountsLocal {
  const out = emptyAccountsLocal();
  if (!isRecord(raw)) return out;
  if (isRecord(raw.bindings)) {
    for (const [uid, b] of Object.entries(raw.bindings)) {
      if (!ACCOUNT_UID_RE.test(uid) || !isRecord(b)) continue;
      const credentialID = safeAccountId(b.credentialID);
      const integrationID = safeAccountId(b.integrationID);
      const keyRev = typeof b.keyRev === "number" && Number.isInteger(b.keyRev) && b.keyRev >= 1 ? b.keyRev : 1;
      if (credentialID && integrationID) out.bindings[uid] = { credentialID, integrationID, keyRev };
    }
  }
  if (isRecord(raw.peerSignins)) {
    for (const [peerId, p] of Object.entries(raw.peerSignins).slice(0, maxPeers)) {
      if (safeAccountId(peerId) && isRecord(p)) {
        out.peerSignins[peerId] = { at: typeof p.at === "number" ? p.at : 0, list: normalizeSignins(p.list, maxSignins) };
      }
    }
  }
  out.localSignins = normalizeSignins(raw.localSignins, maxSignins);
  if (isRecord(raw.accountsAgreed)) {
    for (const [peerId, digest] of Object.entries(raw.accountsAgreed)) {
      if (safeAccountId(peerId) && typeof digest === "string" && digest) out.accountsAgreed[peerId] = digest;
    }
  }
  if (isRecord(raw.peerAgreed)) {
    for (const [peerId, digest] of Object.entries(raw.peerAgreed)) {
      if (safeAccountId(peerId) && typeof digest === "string" && digest) out.peerAgreed[peerId] = digest;
    }
  }
  if (Array.isArray(raw.pendingDeletes)) {
    for (const p of raw.pendingDeletes) {
      if (!isRecord(p)) continue;
      const credentialID = safeAccountId(p.credentialID);
      const uid = typeof p.uid === "string" && ACCOUNT_UID_RE.test(p.uid) ? p.uid : null;
      if (!credentialID || !uid) continue;
      const integrationID = safeAccountId(p.integrationID) ?? undefined;
      out.pendingDeletes.push({
        credentialID,
        uid,
        ...(integrationID ? { integrationID } : {}),
        at: typeof p.at === "number" ? p.at : 0,
      });
    }
  }
  if (isRecord(raw.retiredCreds)) {
    for (const [credId, uid] of Object.entries(raw.retiredCreds)) {
      if (safeAccountId(credId) && typeof uid === "string" && ACCOUNT_UID_RE.test(uid)) out.retiredCreds[credId] = uid;
    }
  }
  if (Array.isArray(raw.switchNotices)) {
    for (const n of raw.switchNotices.slice(0, 8)) {
      if (!isRecord(n)) continue;
      const integrationID = safeAccountId(n.integrationID);
      if (!integrationID || typeof n.id !== "string" || typeof n.message !== "string") continue;
      out.switchNotices.push({
        id: n.id,
        integrationID,
        targetUid: typeof n.targetUid === "string" ? n.targetUid : null,
        targetLabel: typeof n.targetLabel === "string" ? n.targetLabel : null,
        targetSuffix: typeof n.targetSuffix === "string" ? n.targetSuffix : null,
        previousUid: typeof n.previousUid === "string" ? n.previousUid : null,
        previousLabel: typeof n.previousLabel === "string" ? n.previousLabel : null,
        previousSuffix: typeof n.previousSuffix === "string" ? n.previousSuffix : null,
        originPeerId: typeof n.originPeerId === "string" ? n.originPeerId : "",
        originName: typeof n.originName === "string" ? n.originName : "",
        message: n.message.slice(0, 300),
        at: typeof n.at === "number" ? n.at : 0,
      });
    }
  }
  if (Array.isArray(raw.warnings)) {
    for (const w of raw.warnings) {
      if (typeof w === "string" && w.trim()) out.warnings.push(w.trim().slice(0, 240));
    }
  }
  return out;
}
