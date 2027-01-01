/**
 * Client bridge for shared key accounts + active-account switching.
 *
 * Local proxy routes own the account state, engine credential calls, key
 * transfer and switching. This module only fetches the public snapshot (no
 * key or fingerprint ever reaches the browser) and calls those routes.
 */

import { useSyncExternalStore } from "react";
import { subscribeEvents } from "./eventBus";
import { api } from "../api/client";
import { dismissToast, notify } from "./notify";
import { registerAccountSharedPrefix } from "../../server/accountsContract";

export interface AccountRev {
  n: number;
  by: string;
}

export interface AccountView {
  uid: string;
  integrationID: string;
  label: string;
  suffix: string;
  localOnly: boolean;
  active: boolean;
  keyMissing?: boolean;
  createdAt?: number;
  rev: AccountRev;
  origin: string;
  originName: string | null;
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
  keyMissing?: boolean;
  rev: AccountRev;
  origin: string;
  originName: string | null;
  updatedAt: number;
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

export interface RemovedAccountView {
  uid: string;
  integrationID: string;
  label: string;
  suffix: string;
  removedAt: number;
}

export interface LeftoverKeyView {
  uid: string;
  integrationID: string;
  label: string;
  suffix: string;
  removedAt: number;
  removedHere?: boolean;
  machine: string;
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
  removedAccounts: RemovedAccountView[];
  leftoverKeys: LeftoverKeyView[];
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
  removedAccounts: [],
  leftoverKeys: [],
};

registerAccountSharedPrefix();

// ---- provider display names (page-only cache; falls back to a readable id) --

const providerNames = new Map<string, string>();
const providerNameListeners = new Set<() => void>();
let providerNamesRevision = 0;
let integrationNamesLoaded = false;
let integrationNamesInFlight: Promise<void> | null = null;
let lastIntegrationNamesAttempt = 0;

const PROVIDER_WORDS: Record<string, string> = {
  opencode: "OpenCode",
  openai: "OpenAI",
  anthropic: "Anthropic",
  openrouter: "OpenRouter",
  deepseek: "DeepSeek",
  github: "GitHub",
  gitlab: "GitLab",
  google: "Google",
  azure: "Azure",
  aws: "AWS",
  gcp: "GCP",
  xai: "xAI",
  ai: "AI",
  api: "API",
  llm: "LLM",
  mcp: "MCP",
  go: "Go",
};

export function rememberIntegrationNames(raw: unknown): void {
  if (!Array.isArray(raw)) return;
  let changed = false;
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const name = typeof e.name === "string" ? e.name.trim() : "";
    if (!name) continue;
    for (const value of [e.id, e.integrationID]) {
      if (typeof value !== "string" || !value.trim()) continue;
      const id = value.trim();
      if (providerNames.get(id) === name) continue;
      providerNames.set(id, name);
      changed = true;
    }
  }
  if (!changed) return;
  providerNamesRevision++;
  for (const fn of providerNameListeners) fn();
}

function subscribeProviderNames(listener: () => void): () => void {
  providerNameListeners.add(listener);
  return () => providerNameListeners.delete(listener);
}

function providerNamesVersion(): number {
  return providerNamesRevision;
}

export function useProviderNamesRevision(): number {
  return useSyncExternalStore(subscribeProviderNames, providerNamesVersion, providerNamesVersion);
}

/** Fetch the engine's integration names once (throttled), page-side only. */
export function ensureIntegrationNames(force = false): Promise<void> {
  if (!force && integrationNamesLoaded) return Promise.resolve();
  if (integrationNamesInFlight) return integrationNamesInFlight;
  if (!force && Date.now() - lastIntegrationNamesAttempt < 30_000) return Promise.resolve();
  lastIntegrationNamesAttempt = Date.now();
  integrationNamesInFlight = api
    .integrationList()
    .then((res) => {
      rememberIntegrationNames(res.data);
      integrationNamesLoaded = true;
    })
    .catch(() => {
      /* keep the readable-id fallback; Settings or a later call can retry */
    })
    .finally(() => {
      integrationNamesInFlight = null;
    });
  return integrationNamesInFlight;
}

export function useAccountProviderNames(): number {
  return useProviderNamesRevision();
}

function humanizeIntegrationID(integrationID: string): string {
  const id = integrationID.trim();
  if (!id) return integrationID;
  const words = id.split(/[-_\s]+/).filter(Boolean);
  if (words.length === 0) return integrationID;
  return words
    .map((word) => {
      const mapped = PROVIDER_WORDS[word.toLowerCase()];
      if (mapped) return mapped;
      if (/^[A-Z0-9]+$/.test(word)) return word;
      return word[0]!.toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(" ");
}

export function providerDisplayName(integrationID: string): string {
  return providerNames.get(integrationID) ?? humanizeIntegrationID(integrationID);
}

/** Account label with the always-four-dot suffix. */
export function accountDisplayLabel(label: string | null | undefined, suffix?: string | null): string {
  const text = (label ?? "").trim();
  const tail = (suffix ?? "").trim();
  if (!text) return tail ? `••••${tail}` : "";
  return tail ? `${text} ••••${tail}` : text;
}

/** The quiet Settings/toast sentence for a foreign switch notice. */
export function switchNoticeText(
  notice: Pick<SwitchNoticeView, "integrationID" | "targetLabel" | "targetSuffix" | "originName">,
): string {
  const provider = providerDisplayName(notice.integrationID);
  const account = notice.targetLabel ? accountDisplayLabel(notice.targetLabel, notice.targetSuffix) : "an account";
  const on = notice.originName || "another machine";
  return `${provider} now uses ${account} (switched on ${on})`;
}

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
  rememberIntegrationNames(signins);
  const warnings = Array.isArray(r.warnings) ? r.warnings.filter((w): w is string => typeof w === "string") : [];
  const switchNotices = Array.isArray(r.switchNotices)
    ? (r.switchNotices as SwitchNoticeView[]).filter((n) => n && typeof n.id === "string" && typeof n.message === "string")
    : [];
  const removedAccounts = Array.isArray(r.removedAccounts)
    ? (r.removedAccounts as RemovedAccountView[]).filter((x) => x && typeof x.uid === "string" && typeof x.label === "string")
    : [];
  const leftoverKeys = Array.isArray(r.leftoverKeys)
    ? (r.leftoverKeys as LeftoverKeyView[]).filter((x) => x && typeof x.uid === "string" && typeof x.label === "string" && typeof x.machine === "string")
    : [];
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
    removedAccounts,
    leftoverKeys,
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

// ---- foreign-switch toast (uses the existing notify()/Toasts surface) -----

const SWITCH_TOAST_MS = 10_000;
const SWITCH_TOAST_SEEN_KEY = "webui.accounts.switchToastSeen";
const SWITCH_TOAST_LOCK = "webui.accounts.switchToast";
const SWITCH_SEEN_LIMIT = 64;

const handledNoticeIds = new Set<string>();
let switchToastId: string | null = null;
let switchToastNoticeId: string | null = null;
let switchToastTimer: ReturnType<typeof setTimeout> | null = null;

function readSeenNoticeIds(): string[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = JSON.parse(localStorage.getItem(SWITCH_TOAST_SEEN_KEY) ?? "[]") as unknown;
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function writeSeenNoticeIds(ids: string[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(SWITCH_TOAST_SEEN_KEY, JSON.stringify(ids.slice(-SWITCH_SEEN_LIMIT)));
  } catch {
    /* private mode / quota — localStorage coordination is best-effort */
  }
}

async function withSwitchToastLock(fn: () => void): Promise<void> {
  const locks = typeof navigator !== "undefined"
    ? (navigator as Navigator & { locks?: { request: (name: string, cb: () => void) => Promise<void> } }).locks
    : undefined;
  if (locks && typeof locks.request === "function") {
    try {
      await locks.request(SWITCH_TOAST_LOCK, fn);
      return;
    } catch {
      /* fall through to the localStorage-only claim */
    }
  }
  fn();
}

function dismissSwitchToast(): void {
  if (switchToastTimer) {
    clearTimeout(switchToastTimer);
    switchToastTimer = null;
  }
  if (switchToastId) {
    dismissToast(switchToastId);
    switchToastId = null;
  }
  switchToastNoticeId = null;
}

function showSwitchToast(notice: SwitchNoticeView): void {
  // Several switches in a row replace each other: drop the previous toast.
  if (switchToastTimer) {
    clearTimeout(switchToastTimer);
    switchToastTimer = null;
  }
  if (switchToastId) {
    dismissToast(switchToastId);
    switchToastId = null;
  }
  const id = notify({
    title: switchNoticeText(notice),
    action: {
      label: "Undo",
      onClick: () => {
        void undoSwitch(notice.id).catch(() => undefined);
      },
    },
  });
  switchToastId = id;
  switchToastNoticeId = notice.id;
  switchToastTimer = setTimeout(() => {
    switchToastTimer = null;
    if (switchToastId !== id) return;
    dismissToast(id);
    switchToastId = null;
    switchToastNoticeId = null;
  }, SWITCH_TOAST_MS);
}

function maybeShowSwitchToast(): void {
  if (!snapshot.loaded) return;
  const notices = snapshot.switchNotices;
  if (switchToastNoticeId && !notices.some((n) => n.id === switchToastNoticeId)) {
    dismissSwitchToast();
  }
  const pending = notices.filter((n) => !handledNoticeIds.has(n.id));
  if (pending.length === 0) return;
  for (const n of pending) handledNoticeIds.add(n.id);
  const eligible = pending.filter((n) => !!n.originPeerId && n.originPeerId !== snapshot.selfId);
  const latest = eligible.length > 0 ? eligible[eligible.length - 1]! : null;
  if (!latest) return;
  void withSwitchToastLock(() => {
    const seen = new Set(readSeenNoticeIds());
    if (seen.has(latest.id)) return;
    for (const n of pending) seen.add(n.id);
    writeSeenNoticeIds([...seen]);
    showSwitchToast(latest);
  });
}

/** Boot: subscribe to local account events and read the first snapshot. */
export function startAccounts(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  setSnapshot({ ...snapshot, started: true, loading: true });
  subscribeAccounts(() => {
    if (snapshot.loaded && snapshot.peers.length > 0) void ensureIntegrationNames();
    maybeShowSwitchToast();
  });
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

/** Read the engine once (Settings › Providers asks for this with no peers). */
let engineRefreshInFlight: Promise<void> | null = null;
export function refreshAccountsEngine(): Promise<void> {
  if (engineRefreshInFlight) return engineRefreshInFlight;
  engineRefreshInFlight = mutate(() => post("/api/webui/shared-accounts/refresh", {}))
    .catch(() => undefined)
    .finally(() => {
      engineRefreshInFlight = null;
    });
  return engineRefreshInFlight;
}

export function requestAccountKey(uid: string, peerId?: string | null): Promise<void> {
  return mutate(() =>
    post(`/api/webui/shared-accounts/account/${encodeURIComponent(uid)}/get-key`, peerId ? { peerId } : {}),
  );
}

export function addBackAccount(uid: string): Promise<void> {
  return mutate(() => post(`/api/webui/shared-accounts/account/${encodeURIComponent(uid)}/add-back`, {}));
}

export function deleteHereAccount(uid: string): Promise<void> {
  return mutate(() => post(`/api/webui/shared-accounts/account/${encodeURIComponent(uid)}/delete-here`, {}));
}
