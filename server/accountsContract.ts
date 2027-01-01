/**
 * Shared-store contract for key-account metadata (`account.<uid>`) and active
 * account switches (`accountactive.<integrationID>`). Pure and browser-safe so
 * proxy and browser register the same prefixes, validators and defaults.
 *
 * Item values carry only provider, label, optional last-4 suffix and the target
 * account uid — never a key or a fingerprint usable across pairings.
 */

import { registerSharedItemPrefix } from "./sharedSettings/contract";

export const ACCOUNT_SHARED_PREFIX = "account.";
export const ACCOUNT_ACTIVE_PREFIX = "accountactive.";
export const ACCOUNT_SHARED_DEFAULT_LOCAL_ONLY = false;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const UID_RE = /^acc_[a-z0-9]{8,64}$/;
const ACCOUNT_FIELDS = new Set(["integrationID", "label", "suffix"]);
const ACTIVE_FIELDS = new Set(["account", "label", "suffix"]);

export interface AccountMetaValue {
  integrationID: string;
  label: string;
  suffix?: string;
}

export interface AccountActiveValue {
  account: string | null;
  label?: string | null;
  suffix?: string | null;
}

export interface SigninInfo {
  integrationID: string;
  name: string;
  signedIn: boolean;
}

export function accountItemId(uid: string): string {
  return `${ACCOUNT_SHARED_PREFIX}${uid}`;
}

export function parseAccountItemId(id: string): { uid: string } | null {
  if (!id.startsWith(ACCOUNT_SHARED_PREFIX)) return null;
  const uid = id.slice(ACCOUNT_SHARED_PREFIX.length);
  return UID_RE.test(uid) ? { uid } : null;
}

export function activeItemId(integrationID: string): string {
  return `${ACCOUNT_ACTIVE_PREFIX}${integrationID}`;
}

export function parseActiveItemId(id: string): { integrationID: string } | null {
  if (!id.startsWith(ACCOUNT_ACTIVE_PREFIX)) return null;
  const integrationID = id.slice(ACCOUNT_ACTIVE_PREFIX.length);
  return ID_RE.test(integrationID) ? { integrationID } : null;
}

export function isAccountSharedItemId(id: string): boolean {
  return parseAccountItemId(id) !== null || parseActiveItemId(id) !== null;
}

export function normalizeAccountMetaValue(raw: unknown): AccountMetaValue | null {
  if (typeof raw === "string") {
    const label = raw.trim();
    return label ? { integrationID: "", label: label.slice(0, 120) } : null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.integrationID !== "string" || !ID_RE.test(r.integrationID)) return null;
  const label = typeof r.label === "string" ? r.label.trim() : "";
  if (!label) return null;
  return {
    integrationID: r.integrationID,
    label: label.slice(0, 120),
    ...(typeof r.suffix === "string" ? { suffix: r.suffix.slice(0, 8) } : {}),
  };
}

export function normalizeAccountActiveValue(raw: unknown): AccountActiveValue | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const account =
    r.account === null ? null : typeof r.account === "string" && UID_RE.test(r.account) ? r.account : undefined;
  if (account === undefined) return null;
  return {
    account,
    label: typeof r.label === "string" ? r.label.slice(0, 120) : null,
    suffix: typeof r.suffix === "string" ? r.suffix.slice(0, 8) : null,
  };
}

export function normalizeSignins(raw: unknown, max: number): SigninInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: SigninInfo[] = [];
  for (const s of raw.slice(0, max)) {
    if (!s || typeof s !== "object" || Array.isArray(s)) continue;
    const r = s as Record<string, unknown>;
    if (typeof r.integrationID !== "string" || !ID_RE.test(r.integrationID)) continue;
    out.push({
      integrationID: r.integrationID,
      name: typeof r.name === "string" && r.name ? r.name.slice(0, 120) : r.integrationID,
      signedIn: r.signedIn === true,
    });
  }
  return out;
}

export function validateAccountSharedItemValue(value: unknown): boolean {
  if (typeof value === "string") {
    const label = value.trim();
    return label.length > 0 && label.length <= 120;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ACCOUNT_FIELDS.has(key)) return false;
  }
  if (typeof record.integrationID !== "string" || !ID_RE.test(record.integrationID)) return false;
  if (typeof record.label !== "string" || !record.label.trim() || record.label.length > 120) return false;
  if (record.suffix !== undefined && (typeof record.suffix !== "string" || record.suffix.length > 8)) {
    return false;
  }
  return true;
}

export function validateAccountActiveValue(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ACTIVE_FIELDS.has(key)) return false;
  }
  if (record.account !== null && (typeof record.account !== "string" || !UID_RE.test(record.account))) {
    return false;
  }
  if (
    record.label !== undefined &&
    record.label !== null &&
    (typeof record.label !== "string" || record.label.length > 120)
  ) {
    return false;
  }
  if (
    record.suffix !== undefined &&
    record.suffix !== null &&
    (typeof record.suffix !== "string" || record.suffix.length > 8)
  ) {
    return false;
  }
  return true;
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
}
