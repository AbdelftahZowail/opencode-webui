import { createHash } from "node:crypto";
import { MIN_SHARE_KEY_LENGTH } from "./accountsContract";

/** Deterministic account id: integrationID + first 32 hex of the key hash. */
export function accountUid(integrationID: string, key: string): string {
  const digest = createHash("sha256")
    .update(`opencode-webui-account\0${integrationID}\0${key}`)
    .digest("hex")
    .slice(0, 32);
  return `${integrationID}${digest}`;
}

export function isShareableKeyString(key: string): boolean {
  return key.trim().length >= MIN_SHARE_KEY_LENGTH;
}
