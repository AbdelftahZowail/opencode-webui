/**
 * Shared-settings contract for account metadata items (`account.*`).
 *
 * Pure and browser-safe so both the proxy and the browser register the same
 * prefix, validator and "only this machine" default with
 * `server/sharedSettings/contract.ts`. This metadata carries only provider,
 * label and optional last-4 suffix — never a key, fingerprint or secret.
 * The key-account transfer/consent flow still owns the secret itself.
 */

import { registerSharedItemPrefix } from "./sharedSettings/contract";

export const ACCOUNT_SHARED_PREFIX = "account.";
export const ACCOUNT_SHARED_DEFAULT_LOCAL_ONLY = false;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const ALLOWED_FIELDS = new Set(["integrationID", "label", "suffix", "active"]);

export function validateAccountSharedItemValue(value: unknown): boolean {
  if (typeof value === "string") {
    const label = value.trim();
    return label.length > 0 && label.length <= 120;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_FIELDS.has(key)) return false;
  }
  if (typeof record.integrationID !== "string" || !ID_RE.test(record.integrationID)) return false;
  if (typeof record.label !== "string" || !record.label.trim() || record.label.length > 120) return false;
  if (record.suffix !== undefined && (typeof record.suffix !== "string" || record.suffix.length > 8)) {
    return false;
  }
  if (record.active !== undefined && typeof record.active !== "boolean") return false;
  return true;
}

export function registerAccountSharedPrefix(): void {
  registerSharedItemPrefix(ACCOUNT_SHARED_PREFIX, {
    validate: validateAccountSharedItemValue,
    defaultLocalOnly: ACCOUNT_SHARED_DEFAULT_LOCAL_ONLY,
  });
}
