/**
 * Shared stale-while-revalidate catalog cache.
 *
 * One module-level entry per catalog key. Renderers subscribe to the cached
 * snapshot (shown at once); refreshes are requested when a menu opens, on
 * window focus, and when the engine emits a catalog/config change event. A
 * refresh keeps the previous value visible while it runs, and a failed refresh
 * leaves the cached rows untouched.
 *
 * Focus and engine events are wired ONCE per catalog entry (shared by every
 * subscriber), coalesce a burst of events into one refresh, and obey the same
 * 5 s throttle as menu-open refreshes — an idle page asks for each list at
 * most once inside the window. Explicit user actions may still pass
 * `refresh(true)` to skip the throttle.
 */
import { useEffect, useState } from "react";
import { subscribeEvents } from "./eventBus";

export type CatalogStatus = "idle" | "loading" | "ready" | "error";

export interface CatalogOptions<T> {
  /** Engine event types that invalidate this catalog. */
  events?: string[];
  /** Initial value before any fetch (defaults to undefined). */
  initial?: T;
}

export interface Catalog<T> {
  readonly key: string;
  readonly events: readonly string[];
  get(): T | undefined;
  hasValue(): boolean;
  status(): CatalogStatus;
  subscribe(listener: () => void): () => void;
  /** Refresh unless throttled; `force` skips the 5 s window. */
  refresh(force?: boolean): Promise<T | undefined>;
  /** Fetch only if nothing is cached yet (share the single in-flight load). */
  ensure(): Promise<T | undefined>;
}

interface Entry<T> {
  key: string;
  value: T | undefined;
  has: boolean;
  state: CatalogStatus;
  lastFetch: number;
  inflight: Promise<T | undefined> | null;
  listeners: Set<() => void>;
  events: Set<string>;
  eventOffs: Map<string, () => void>;
  attached: boolean;
  onFocus: (() => void) | null;
  scheduled: ReturnType<typeof setTimeout> | null;
  load: () => Promise<T>;
}

const MIN_REFRESH_MS = 5_000;
/** Coalesce a burst of invalidation events into one refresh. */
const EVENT_SETTLE_MS = 50;
const entries = new Map<string, Entry<unknown>>();

function emit<T>(entry: Entry<T>) {
  for (const fn of [...entry.listeners]) fn();
}

function refreshEntry<T>(entry: Entry<T>, force = false): Promise<T | undefined> {
  if (!force && entry.has && Date.now() - entry.lastFetch < MIN_REFRESH_MS) {
    return Promise.resolve(entry.value);
  }
  if (entry.inflight) return entry.inflight;
  entry.state = "loading";
  emit(entry);
  entry.inflight = entry.load()
    .then((value) => {
      entry.value = value;
      entry.has = true;
      entry.state = "ready";
      entry.lastFetch = Date.now();
      emit(entry);
      return value;
    })
    .catch(() => {
      // Keep any cached rows; report error only when nothing is cached.
      entry.state = entry.has ? "ready" : "error";
      entry.lastFetch = Date.now();
      emit(entry);
      return entry.value;
    })
    .finally(() => {
      entry.inflight = null;
    });
  return entry.inflight;
}

function scheduleEventRefresh<T>(entry: Entry<T>) {
  if (entry.scheduled !== null) clearTimeout(entry.scheduled);
  entry.scheduled = setTimeout(() => {
    entry.scheduled = null;
    // Lazy catalogs with no cached rows stay idle until something asks.
    if (!entry.has) return;
    void refreshEntry(entry, false);
  }, EVENT_SETTLE_MS);
}

function attach<T>(entry: Entry<T>) {
  if (entry.attached) return;
  entry.attached = true;
  if (typeof window !== "undefined") {
    const onFocus = () => {
      if (entry.has) void refreshEntry(entry, false);
    };
    entry.onFocus = onFocus;
    window.addEventListener("focus", onFocus);
  }
  for (const ev of entry.events) subscribeEntryEvent(entry, ev);
}

function subscribeEntryEvent<T>(entry: Entry<T>, ev: string) {
  if (entry.eventOffs.has(ev)) return;
  const off = subscribeEvents(ev, () => scheduleEventRefresh(entry));
  entry.eventOffs.set(ev, off);
}

function detach<T>(entry: Entry<T>) {
  if (!entry.attached) return;
  entry.attached = false;
  if (entry.onFocus && typeof window !== "undefined") {
    window.removeEventListener("focus", entry.onFocus);
  }
  entry.onFocus = null;
  for (const off of entry.eventOffs.values()) off();
  entry.eventOffs.clear();
  if (entry.scheduled !== null) {
    clearTimeout(entry.scheduled);
    entry.scheduled = null;
  }
}

export function catalogFor<T>(
  key: string,
  load: () => Promise<T>,
  opts: CatalogOptions<T> = {},
): Catalog<T> {
  let entry = entries.get(key) as Entry<T> | undefined;
  if (!entry) {
    entry = {
      key,
      value: opts.initial,
      has: opts.initial !== undefined,
      state: "idle",
      lastFetch: 0,
      inflight: null,
      listeners: new Set(),
      events: new Set(opts.events ?? []),
      eventOffs: new Map(),
      attached: false,
      onFocus: null,
      scheduled: null,
      load,
    };
    entries.set(key, entry as Entry<unknown>);
  } else {
    for (const ev of opts.events ?? []) {
      if (entry.events.has(ev)) continue;
      entry.events.add(ev);
      if (entry.attached) subscribeEntryEvent(entry, ev);
    }
  }
  const owned = entry;
  return {
    key,
    get events() {
      return [...owned.events];
    },
    get: () => owned.value,
    hasValue: () => owned.has,
    status: () => owned.state,
    subscribe(listener) {
      owned.listeners.add(listener);
      if (owned.listeners.size === 1) attach(owned);
      return () => {
        if (!owned.listeners.delete(listener)) return;
        if (owned.listeners.size === 0) detach(owned);
      };
    },
    refresh(force = false) {
      return refreshEntry(owned, force);
    },
    ensure() {
      if (owned.has) return Promise.resolve(owned.value);
      return refreshEntry(owned, false);
    },
  };
}

export interface UseCatalogOptions {
  /** Fetch on mount (otherwise the first fetch waits for `active`). */
  eager?: boolean;
  /** Menu open/visible: triggers a throttled refresh. */
  active?: boolean;
}

export function useCatalogState<T>(
  catalog: Catalog<T>,
  fallback: T,
  opts: UseCatalogOptions = {},
): { value: T; status: CatalogStatus } {
  const [snap, setSnap] = useState(() => ({
    value: catalog.get() ?? fallback,
    status: catalog.status(),
  }));
  useEffect(() => {
    const sync = () => setSnap({ value: catalog.get() ?? fallback, status: catalog.status() });
    sync();
    const off = catalog.subscribe(sync);
    if (opts.eager) void catalog.refresh(false);
    return () => {
      off();
    };
    // catalog identity is stable per key; fallback callers pass a constant.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog, fallback, opts.eager]);
  useEffect(() => {
    if (opts.active) void catalog.refresh(false);
  }, [catalog, opts.active]);
  return snap;
}

export function useCatalog<T>(
  catalog: Catalog<T>,
  fallback: T,
  opts: UseCatalogOptions = {},
): T {
  return useCatalogState(catalog, fallback, opts).value;
}
