/**
 * Mesh introduction cryptography and identity helpers.
 *
 * Each machine keeps one long-term Ed25519 identity key pair in its 0600 state
 * file. A pair that was made directly by the user (invite/join) has a shared
 * secret only the two sides know; an introduced pair derives a NEW secret from
 * ephemeral X25519 keys exchanged through the middle machine. The middle
 * machine only forwards public values and signatures; it never sees either
 * private key or the derived secret.
 *
 * The transcript is bound to both machine ids, both identity public keys and
 * the introducer id, so a link key belongs to those exact machines. What trust
 * in the introducer remains: it chooses whom to introduce, it could lie about
 * a peer's identity key at introduction time (before the two sides have met),
 * and it can withhold or delay an introduction. After an honest introduction
 * it cannot derive the secret, read traffic, or pose as either side on the new
 * link. The UI/docs state this; see docs/reference/machines.md.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";

export interface SelfIdentityKeys {
  privateKey: string;
  publicKey: string;
}

/**
 * Which introduction declines stop retrying. Only an explicit decline by the
 * receiving user or an unpaired block is final; busy, unavailable and already
 * are transient and must keep the normal retry backoff.
 */
export function isFinalIntroductionDecline(error: string | undefined): boolean {
  if (typeof error !== "string") return false;
  const prefix = "introduction declined: ";
  if (!error.startsWith(prefix)) return false;
  const reason = error.slice(prefix.length).trim();
  return reason === "declined" || reason === "unpaired";
}

function publicFromPrivate(privateKeyB64: string): string | null {
  try {
    const priv = createPrivateKey({
      key: Buffer.from(privateKeyB64, "base64url"),
      format: "der",
      type: "pkcs8",
    });
    const pub = createPublicKey(priv);
    return pub.export({ format: "der", type: "spki" }).toString("base64url");
  } catch {
    return null;
  }
}

export function ensureSelfIdentity(privateKeyB64?: string): SelfIdentityKeys {
  if (typeof privateKeyB64 === "string" && privateKeyB64.length > 0) {
    const pub = publicFromPrivate(privateKeyB64);
    if (pub) return { privateKey: privateKeyB64, publicKey: pub };
  }
  const pair = generateKeyPairSync("ed25519");
  const privateKey = pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url");
  const publicKey = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  return { privateKey, publicKey };
}

export function signIdentity(privateKeyB64: string, payload: string): string {
  try {
    const priv = createPrivateKey({
      key: Buffer.from(privateKeyB64, "base64url"),
      format: "der",
      type: "pkcs8",
    });
    return sign(null, Buffer.from(payload, "utf8"), priv).toString("base64url");
  } catch {
    return "";
  }
}

export function verifyIdentity(publicKeyB64: string, payload: string, signatureB64: string): boolean {
  try {
    const pub = createPublicKey({
      key: Buffer.from(publicKeyB64, "base64url"),
      format: "der",
      type: "spki",
    });
    return verify(
      null,
      Buffer.from(payload, "utf8"),
      pub,
      Buffer.from(signatureB64, "base64url"),
    );
  } catch {
    return false;
  }
}

export interface EphemeralKey {
  privateKeyB64: string;
  publicKeyB64: string;
}

export function newIntroductionEphemeral(): EphemeralKey {
  const pair = generateKeyPairSync("x25519");
  return {
    privateKeyB64: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
    publicKeyB64: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
  };
}

export function newNonce(): string {
  return randomBytes(32).toString("base64url");
}

export function introContributionPayload(input: {
  introId: string;
  introducerId: string;
  selfId: string;
  peerId: string;
  selfIdentityKey: string;
  peerIdentityKey: string;
  ephemeralKey: string;
  nonce: string;
}): string {
  return [
    "ocm-intro-v1-contrib",
    input.introId,
    input.introducerId,
    input.selfId,
    input.peerId,
    input.selfIdentityKey,
    input.peerIdentityKey,
    input.ephemeralKey,
    input.nonce,
  ].join("|");
}

export function introSidePayload(input: {
  introId: string;
  introducerId: string;
  id: string;
  identityKey: string;
  ephemeralKey: string;
  nonce: string;
}): string {
  return [
    "ocm-intro-v1-side",
    input.introId,
    input.introducerId,
    input.id,
    input.identityKey,
    input.ephemeralKey,
    input.nonce,
  ].join("|");
}

export function introSecretTranscript(input: {
  introId: string;
  introducerId: string;
  lowId: string;
  lowKey: string;
  lowEphemeral: string;
  lowNonce: string;
  highId: string;
  highKey: string;
  highEphemeral: string;
  highNonce: string;
}): string {
  return [
    "ocm-intro-v1-secret",
    input.introId,
    input.introducerId,
    input.lowId,
    input.highId,
    input.lowKey,
    input.highKey,
    input.lowEphemeral,
    input.highEphemeral,
    input.lowNonce,
    input.highNonce,
  ].join("|");
}

/** X25519 + transcript hash; the result is the new shared link secret. */
export function deriveIntroductionSecret(input: {
  ownPrivateKeyB64: string;
  peerPublicKeyB64: string;
  transcript: string;
}): string | null {
  try {
    const privateKey: KeyObject = createPrivateKey({
      key: Buffer.from(input.ownPrivateKeyB64, "base64url"),
      format: "der",
      type: "pkcs8",
    });
    const publicKey = createPublicKey({
      key: Buffer.from(input.peerPublicKeyB64, "base64url"),
      format: "der",
      type: "spki",
    });
    const shared = diffieHellman({ privateKey, publicKey });
    return createHash("sha256")
      .update("ocm-intro-shared-v1|")
      .update(shared)
      .update("|")
      .update(input.transcript)
      .digest()
      .toString("base64url");
  } catch {
    return null;
  }
}
