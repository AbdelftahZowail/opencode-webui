/**
 * Shared stale-while-revalidate catalog cache.
 *
 * One module-level entry per catalog key. Renderers subscribe to the cached
 * snapshot (shown at once); refreshes are requested when a menu opens (at most
 * once per 5 s), on window focus, and when the engine emits a catalog/config
 * change event. A refresh keeps the previous value visible while it runs, and
 * a failed refresh leaves the cached rows untouched.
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
  load: () => Promise<T>;
}

const MIN_REFRESH_MS = 5_000;
const entries = new Map<string, Entry<unknown>>();

function emit<T>(entry: Entry<T>) {
  for (const fn of [...entry.listeners]) fn();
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
      load,
    };
    entries.set(key, entry as Entry<unknown>);
  } else {
    for (const ev of opts.events ?? []) entry.events.add(ev);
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
      return () => owned.listeners.delete(listener);
    },
    refresh(force = false) {
      if (!force && owned.has && Date.now() - owned.lastFetch < MIN_REFRESH_MS) {
        return Promise.resolve(owned.value);
      }
      if (owned.inflight) return owned.inflight;
      owned.state = "loading";
      emit(owned);
      owned.inflight = owned.load()
        .then((value) => {
          owned.value = value;
          owned.has = true;
          owned.state = "ready";
          owned.lastFetch = Date.now();
          emit(owned);
          return value;
        })
        .catch(() => {
          // Keep any cached rows; report error only when nothing is cached.
          owned.state = owned.has ? "ready" : "error";
          owned.lastFetch = Date.now();
          emit(owned);
          return owned.value;
        })
        .finally(() => {
          owned.inflight = null;
        });
      return owned.inflight;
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
    const onFocus = () => {
      if (catalog.hasValue() || opts.eager) void catalog.refresh(true);
    };
    window.addEventListener("focus", onFocus);
    const eventOffs = catalog.events.map((ev) =>
      subscribeEvents(ev, () => {
        if (catalog.hasValue() || opts.eager) void catalog.refresh(true);
      }),
    );
    if (opts.eager) void catalog.refresh(false);
    return () => {
      off();
      window.removeEventListener("focus", onFocus);
      for (const offEvent of eventOffs) offEvent();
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
