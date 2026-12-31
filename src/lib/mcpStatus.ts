/**
 * Global MCP status cache.
 *
 * The MCP indicator sits in the per-session conversation header, which is
 * remounted on every session switch (and once per split pane). Fetching from
 * the component meant a network round-trip — and a loading flash — on every
 * switch/refresh. This module owns ONE snapshot and ONE scheduler poller; the
 * indicator is a pure subscriber, so switching sessions paints instantly from
 * cache and the network is touched on a single cadence app-wide.
 */
import type { McpServerConfig, McpServer } from "../api/client";
import { api } from "../api/client";
import { registerPoller } from "./scheduler";
import { getFocusedMachine, remoteMachineId, subscribeMachineFocus } from "./machines";

export interface McpStatusSnapshot {
  servers: McpServer[] | null;
  error: string | null;
  /** 0 = never loaded. */
  updatedAt: number;
}

const EMPTY_SNAPSHOT: McpStatusSnapshot = { servers: null, error: null, updatedAt: 0 };
const snapshots = new Map<string, McpStatusSnapshot>();
const listeners = new Set<() => void>();
const inFlightByMachine = new Map<string, Promise<void>>();
let started = false;

function keyFor(machine?: string | null): string {
  if (machine !== undefined) return remoteMachineId(machine) ?? "";
  return getFocusedMachine() ?? "";
}

function targetFor(key: string): string | null {
  return key === "" ? null : key;
}

/** Render-from-cache window; beyond this a remount kicks a background refresh. */
const STALE_MS = 20_000;

function emit(): void {
  for (const fn of listeners) fn();
}

export function subscribeMcpStatus(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Stable reference between refreshes (useSyncExternalStore contract). */
export function getMcpStatus(machine?: string | null): McpStatusSnapshot {
  return snapshots.get(keyFor(machine)) ?? EMPTY_SNAPSHOT;
}

/** Fetch once per machine; concurrent callers share the in-flight request. */
export function refreshMcpStatus(machine?: string | null): Promise<void> {
  const key = keyFor(machine);
  const existing = inFlightByMachine.get(key);
  if (existing) return existing;
  const prev = snapshots.get(key) ?? EMPTY_SNAPSHOT;
  const p = (async () => {
    try {
      const res = await api.mcpList({ machine: targetFor(key) });
      snapshots.set(key, { servers: res.data, error: null, updatedAt: Date.now() });
    } catch (e: unknown) {
      // Keep the last good list; surface the error alongside it.
      snapshots.set(key, {
        servers: prev.servers,
        error: e instanceof Error ? e.message : String(e),
        updatedAt: prev.updatedAt,
      });
    } finally {
      inFlightByMachine.delete(key);
      emit();
    }
  })();
  inFlightByMachine.set(key, p);
  return p;
}

/**
 * Idempotent global setup: warms the cache and starts ONE poller for the app
 * lifetime. Safe to call from anywhere (boot + every indicator mount).
 */
// Focus changes repaint the per-machine snapshot; only a real machine change
// refreshes (and only when that machine's snapshot is missing/stale). With no
// paired machines the resolved key never changes, so no extra request fires.
let lastFocusKey = keyFor();
subscribeMachineFocus(() => {
  emit();
  const key = keyFor();
  if (key === lastFocusKey) return;
  lastFocusKey = key;
  if (!started) return;
  const snap = snapshots.get(key);
  if (!snap || snap.updatedAt === 0 || Date.now() - snap.updatedAt > STALE_MS) {
    void refreshMcpStatus();
  }
});

export function ensureMcpStatus(): void {
  if (started) return;
  started = true;
  void refreshMcpStatus();
  // Cadence rides the shared LIVE/IDLE/HIDDEN tiers: quick while a run is
  // active, gentle when idle, quiet when the tab is hidden.
  registerPoller({
    name: "mcp-status",
    minInterval: 10_000,
    intervals: { live: 10_000, idle: 30_000, hidden: 60_000 },
    run: () => refreshMcpStatus(),
  });
}

/** Refetch only when the cache is missing or stale — never on a plain remount. */
export function ensureMcpStatusFresh(): void {
  const snap = getMcpStatus();
  if (snap.updatedAt === 0 || Date.now() - snap.updatedAt > STALE_MS) {
    void refreshMcpStatus();
  }
}

// ---- write operations -----------------------------------------------------
//
// Add/edit/remove live here rather than in the indicator so the ONE cache and
// the ONE poller stay the single source of truth: every mutation refreshes
// the snapshot, and every subscriber repaints.

/** Add or replace an MCP server (PUT /api/mcp/{server}), then re-read. */
export async function putMcpServer(server: string, config: McpServerConfig): Promise<void> {
  await api.mcpPut(server, config);
  await refreshMcpStatus();
}

/** Remove an MCP server (DELETE), then re-read. */
export async function deleteMcpServer(server: string): Promise<void> {
  await api.mcpDelete(server);
  await refreshMcpStatus();
}
