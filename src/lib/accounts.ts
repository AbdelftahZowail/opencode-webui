/**
 * Client bridge for shared key accounts + active-account switching.
 *
 * Local proxy routes own the account state, engine credential calls, key
 * transfer and switching. This module only fetches the public snapshot (no
 * key or fingerprint ever reaches the browser) and calls those routes.
 */

import { useSyncExternalStore } from "react";
import { subscribeEvents } from "./eventBus";
import { registerAccountSharedPrefix } from "../../server/accountsContract";

export interface AccountRev {
  n: number;
  by: string;
}

export interface AccountBackupView {
  label: string;
  suffix: string;
  deleted: boolean;
  origin: string;
  updatedAt: number;
}

export interface AccountView {
  uid: string;
  integrationID: string;
  label: string;
  suffix: string;
  localOnly: boolean;
  active: boolean;
  createdAt?: number;
  keyRev?: number;
  rev: AccountRev;
  origin: string;
  originName: string | null;
  updatedAt: number;
  backups: AccountBackupView[];
}

export interface SwitchBackupView {
  targetLabel: string | null;
  targetSuffix: string | null;
  deleted: boolean;
  origin: string;
  updatedAt: number;
}

export interface SwitchView {
  integrationID: string;
  targetUid: string | null;
  targetLabel: string | null;
  targetSuffix: string | null;
  localOnly: boolean;
  deleted: boolean;
  missing: boolean;
  rev: AccountRev;
  origin: string;
  originName: string | null;
  updatedAt: number;
  backups: SwitchBackupView[];
}

export interface SigninView {
  integrationID: string;
  name: string;
  signedIn: boolean;
}

export interface AccountPeerView {
  id: string;
  name: string;
  online: boolean;
  encrypted: boolean;
  localConsent: boolean;
  peerConsent: boolean;
  needsConsent: boolean;
  status: string;
  settingsReviewPending?: boolean;
  lastSyncAt: number | null;
  signins: SigninView[] | null;
}

export interface SwitchNoticeView {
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

export interface AccountsSnapshot {
  started: boolean;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  selfId: string | null;
  accounts: AccountView[];
  switches: Record<string, SwitchView>;
  peers: AccountPeerView[];
  signins: SigninView[];
  checking: boolean;
  engineReady: boolean;
  warnings: string[];
  switchNotices: SwitchNoticeView[];
  mergedAccounts: Record<string, string>;
}

const EMPTY: AccountsSnapshot = {
  started: false,
  loaded: false,
  loading: false,
  error: null,
  selfId: null,
  accounts: [],
  switches: {},
  peers: [],
  signins: [],
  checking: false,
  engineReady: false,
  warnings: [],
  switchNotices: [],
  mergedAccounts: {},
};

registerAccountSharedPrefix();

let snapshot: AccountsSnapshot = EMPTY;
const listeners = new Set<() => void>();
let started = false;
let loadingPromise: Promise<void> | null = null;
let loadingAgain = false;

function emit(): void {
  for (const fn of listeners) fn();
}

function setSnapshot(next: AccountsSnapshot): void {
  snapshot = next;
  emit();
}

export function getAccountsSnapshot(): AccountsSnapshot {
  return snapshot;
}

export function subscribeAccounts(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useAccounts(): AccountsSnapshot {
  return useSyncExternalStore(subscribeAccounts, getAccountsSnapshot, getAccountsSnapshot);
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      if (body.error) message = body.error;
      else if (body.message) message = body.message;
    } catch {
      /* non-JSON error body */
    }
    throw Object.assign(new Error(message), { status: res.status });
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function post<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(path, {
    method: "POST",
    ...(body !== undefined
      ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      : {}),
  });
}

function normalize(raw: unknown): AccountsSnapshot {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const accounts = Array.isArray(r.accounts) ? (r.accounts as AccountView[]) : [];
  const peers = Array.isArray(r.peers) ? (r.peers as AccountPeerView[]) : [];
  const switches =
    r.switches && typeof r.switches === "object" && !Array.isArray(r.switches)
      ? (r.switches as Record<string, SwitchView>)
      : {};
  const signins = Array.isArray(r.signins) ? (r.signins as SigninView[]) : [];
  const warnings = Array.isArray(r.warnings) ? r.warnings.filter((w): w is string => typeof w === "string") : [];
  const switchNotices = Array.isArray(r.switchNotices)
    ? (r.switchNotices as SwitchNoticeView[]).filter((n) => n && typeof n.id === "string" && typeof n.message === "string")
    : [];
  const mergedAccounts =
    r.mergedAccounts && typeof r.mergedAccounts === "object" && !Array.isArray(r.mergedAccounts)
      ? (r.mergedAccounts as Record<string, string>)
      : {};
  return {
    started: true,
    loaded: true,
    loading: false,
    error: null,
    selfId: typeof r.selfId === "string" ? r.selfId : null,
    accounts,
    switches,
    peers,
    signins,
    checking: r.checking === true,
    engineReady: r.engineReady === true,
    warnings,
    switchNotices,
    mergedAccounts,
  };
}

export function refreshAccounts(): Promise<void> {
  if (!started) return Promise.resolve();
  if (loadingPromise) {
    loadingAgain = true;
    return loadingPromise;
  }
  const run = async (): Promise<void> => {
    do {
      loadingAgain = false;
      if (!snapshot.loaded) setSnapshot({ ...snapshot, loading: true });
      try {
        const raw = await request<unknown>("/api/webui/shared-accounts");
        setSnapshot(normalize(raw));
      } catch (err) {
        setSnapshot({
          ...snapshot,
          loaded: true,
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } while (loadingAgain);
  };
  loadingPromise = run().finally(() => {
    loadingPromise = null;
  });
  return loadingPromise;
}

/** Boot: subscribe to local account events and read the first snapshot. */
export function startAccounts(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  setSnapshot({ ...snapshot, started: true, loading: true });
  subscribeEvents("webui.accounts.changed", (event) => {
    if (event.machine) return;
    void refreshAccounts();
  });
  subscribeEvents("webui.sharedSettings.changed", (event) => {
    if (event.machine) return;
    void refreshAccounts();
  });
  void refreshAccounts();
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function mutate(action: () => Promise<unknown>): Promise<void> {
  try {
    await action();
  } catch (err) {
    setSnapshot({ ...snapshot, error: errorText(err) });
    throw err;
  }
  await refreshAccounts();
}

export function connectAccountKey(
  integrationID: string,
  body: { key: string; label?: string | null; answer?: unknown },
): Promise<void> {
  return mutate(() =>
    post<unknown>("/api/webui/shared-accounts/key", {
      integrationID,
      key: body.key,
      label: body.label ?? null,
      ...(body.answer !== undefined ? { answer: body.answer } : {}),
    }),
  );
}

export function activateAccount(uid: string): Promise<void> {
  return mutate(() => post(`/api/webui/shared-accounts/account/${encodeURIComponent(uid)}/activate`, {}));
}

export function relabelAccount(uid: string, label: string): Promise<void> {
  return mutate(() => post(`/api/webui/shared-accounts/account/${encodeURIComponent(uid)}/relabel`, { label }));
}

export function setAccountLocalOnly(uid: string, localOnly: boolean): Promise<void> {
  return mutate(() =>
    post(`/api/webui/shared-accounts/account/${encodeURIComponent(uid)}/local-only`, { localOnly }),
  );
}

export function removeAccount(uid: string, scope: "here" | "everywhere"): Promise<void> {
  return mutate(() =>
    post(`/api/webui/shared-accounts/account/${encodeURIComponent(uid)}/remove`, { scope }),
  );
}

export function agreeAccounts(peerId: string): Promise<void> {
  return mutate(() => post("/api/webui/shared-accounts/consent", { peerId }));
}

export function undoSwitch(noticeId: string): Promise<void> {
  return mutate(() => post("/api/webui/shared-accounts/switch/undo", { noticeId }));
}

export function setSwitchLocalOnly(integrationID: string, localOnly: boolean): Promise<void> {
  return mutate(() =>
    post("/api/webui/shared-accounts/switch/local-only", { integrationID, localOnly }),
  );
}

export function syncAccountsNow(peerId?: string): Promise<void> {
  return mutate(() => post("/api/webui/shared-accounts/sync", peerId ? { peerId } : {}));
}
