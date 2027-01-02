/**
 * Per-machine network mode for machine connections (pair, link, requests).
 *
 * "all" (default) = today's behaviour; "tailscale" = loopback + Tailscale
 * addresses only; "local" = loopback + this network's private LAN addresses
 * only. Incoming decisions use the real socket address (or the forwarded one
 * only when trustProxy is on); outgoing decisions use the resolved address of
 * the URL, never a request header. Loopback always works. This governs machine
 * connections only — the WebUI login and its port are unchanged. The setting
 * is local to this machine and is never exchanged with peers.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname } from "node:path";
import {
  checkPeerUrl,
  isLoopbackHost,
  isPrivateLanHost,
  isTailscaleHost,
} from "./transport";

export type NetworkMode = "all" | "tailscale" | "local";

export const NETWORK_MODES: readonly NetworkMode[] = ["all", "tailscale", "local"];

export function parseNetworkMode(raw: unknown): NetworkMode | null {
  if (raw === "all" || raw === "tailscale" || raw === "local") return raw;
  return null;
}

export function networkModeLabel(mode: NetworkMode): string {
  if (mode === "tailscale") return "Tailscale only";
  if (mode === "local") return "This network only";
  return "All";
}

export function networkRefusal(mode: NetworkMode): string {
  return mode === "tailscale"
    ? "this machine only accepts machine connections from loopback or Tailscale"
    : "this machine only accepts machine connections from loopback or this network";
}

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/** Normalize an IP address as reported by a socket/server. */
export function normalizeAddress(raw: string): string {
  let a = String(raw ?? "").trim();
  if (a.length === 0) return "";
  if (a.startsWith("[")) {
    const end = a.indexOf("]");
    if (end > 0) a = a.slice(1, end);
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(a)) {
    a = a.slice(0, a.lastIndexOf(":"));
  }
  a = a.split("%")[0] ?? a;
  return stripBrackets(a).toLowerCase();
}

export type AddressKind = "loopback" | "tailscale" | "local" | "public" | "unknown";

export function classifyAddress(raw: string): AddressKind {
  const addr = normalizeAddress(raw);
  if (!addr || addr === "unknown") return "unknown";
  if (isLoopbackHost(addr)) return "loopback";
  // Tailscale ULA fd7a:115c:a1e0::/48 is inside fc00::/7 (private), so test
  // Tailscale before the private LAN check.
  if (isTailscaleHost(addr)) return "tailscale";
  if (isPrivateLanHost(addr)) return "local";
  if (isIP(addr) !== 0) return "public";
  return "unknown";
}

/** Whether a socket address is allowed by the machine's network mode. */
export function addressAllowed(mode: NetworkMode, raw: string): boolean {
  const kind = classifyAddress(raw);
  if (kind === "loopback") return true;
  if (mode === "all") return true;
  if (mode === "tailscale") return kind === "tailscale";
  return kind === "local";
}

/** Incoming connection check: tunnel-originated traffic never counts as loopback. */
export function incomingAllowed(mode: NetworkMode, tunnel: boolean, raw: string): boolean {
  if (tunnel) return mode === "all";
  return addressAllowed(mode, raw);
}

export interface LinkOrigin {
  /** This link came through OpenTunnel (or is going through it). */
  tunnel: boolean;
  /** Socket/resolved peer addresses this link was checked against. */
  addresses: string[];
}

export function originAllowed(mode: NetworkMode, origin: LinkOrigin | undefined): boolean {
  if (!origin) return mode === "all";
  if (origin.tunnel) return mode === "all";
  if (origin.addresses.length === 0) return mode === "all";
  return origin.addresses.every((a) => addressAllowed(mode, a));
}

export function isOpenTunnelHostname(hostname: string): boolean {
  const h = stripBrackets(String(hostname ?? "").trim().toLowerCase()).replace(/\.$/, "");
  return h.endsWith(".opentunnel.xyz");
}

export function isOpenTunnelUrl(raw: string): boolean {
  try {
    return isOpenTunnelHostname(new URL(raw).hostname);
  } catch {
    return false;
  }
}

async function resolveHostAddresses(hostname: string): Promise<string[] | null> {
  const h = stripBrackets(hostname).split("%")[0] ?? hostname;
  if (isIP(h) !== 0) return [normalizeAddress(h)];
  try {
    // The system resolver honors the OS hosts/NSS setup (like Node's
    // dns.lookup); Bun's default c-ares backend bypasses it on Linux.
    const rows = await Bun.dns.lookup(h, { backend: "system" });
    const out = rows
      .map((r) => normalizeAddress(r.address))
      .filter((a) => a.length > 0);
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

export type OutgoingFailureReason = "invalid" | "network-mode" | "lookup";

export interface OutgoingCheck {
  ok: boolean;
  url?: string;
  /** Transport classification for the handshake bit; tunnel links are never encrypted. */
  encrypted?: boolean;
  tunnel?: boolean;
  addresses?: string[];
  error?: string;
  /**
   * Why a check failed. "lookup" is transient (DNS was not ready) and must
   * be retried with the normal backoff; "invalid" and "network-mode" mean
   * retrying cannot succeed until something changes.
   */
  reason?: OutgoingFailureReason;
}

export interface OutgoingOptions {
  testLoopbackEncrypted?: boolean;
}

/**
 * Check an outgoing machine URL for transport safety and the current network
 * mode. The decision is made from the resolved socket address(es), not from a
 * Host header. Loopback always works; OpenTunnel is refused outside "all".
 */
export async function checkOutgoingUrl(
  raw: string,
  mode: NetworkMode,
  opts: OutgoingOptions = {},
): Promise<OutgoingCheck> {
  const base = checkPeerUrl(raw, { testLoopbackEncrypted: opts.testLoopbackEncrypted === true });
  if (!base.ok || !base.url) return { ok: false, reason: "invalid", error: base.error ?? "invalid url" };
  let hostname = "";
  try {
    hostname = new URL(base.url).hostname;
  } catch {
    return { ok: false, reason: "invalid", error: "invalid url" };
  }
  const tunnel = isOpenTunnelHostname(hostname);
  if (tunnel && mode !== "all") {
    return {
      ok: false,
      reason: "network-mode",
      tunnel: true,
      error: `OpenTunnel is refused with ${networkModeLabel(mode)}`,
    };
  }
  const addresses = await resolveHostAddresses(hostname);
  if (!addresses) {
    return { ok: false, reason: "lookup", tunnel, error: `could not resolve ${hostname}` };
  }
  if (mode !== "all" && addresses.some((a) => !addressAllowed(mode, a))) {
    return {
      ok: false,
      reason: "network-mode",
      tunnel,
      addresses,
      error: `that address is not allowed by ${networkModeLabel(mode)}`,
    };
  }
  return {
    ok: true,
    url: base.url,
    encrypted: tunnel ? false : base.encrypted === true,
    tunnel,
    addresses,
  };
}

export function networkStorePath(stateFile: string): string {
  return stateFile.endsWith(".json")
    ? stateFile.slice(0, -5) + ".network.json"
    : stateFile + ".network.json";
}

export function loadNetworkMode(stateFile: string): NetworkMode {
  try {
    const parsed = JSON.parse(readFileSync(networkStorePath(stateFile), "utf8")) as Record<string, unknown>;
    return parseNetworkMode(parsed?.mode) ?? "all";
  } catch {
    return "all";
  }
}

export function saveNetworkMode(stateFile: string, mode: NetworkMode): void {
  const path = networkStorePath(stateFile);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  } catch {
    /* best effort */
  }
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ version: 1, mode }, null, 2) + "\n", { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      /* best effort */
    }
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    console.error("[webui] could not save network mode:", err instanceof Error ? err.message : err);
  }
}
