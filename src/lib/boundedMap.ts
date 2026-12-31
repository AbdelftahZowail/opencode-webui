/**
 * Insertion-ordered Map with a hard entry cap: setting beyond the cap evicts
 * the oldest key. Used for per-session request sequences, inbox baselines
 * and similar long-lived caches whose session ids accumulate in a long-lived
 * tab without a natural per-session teardown.
 *
 * Live state must never be evicted while it is in use: callers can pass an
 * `isProtected(key)` predicate (open panes / running sessions / pending
 * sends) and/or `pin(key)` an entry for the duration of an in-flight request
 * (load in flight). When every entry is protected the map may temporarily
 * exceed its cap instead of dropping live state; `unpin` prunes back toward
 * the cap as soon as entries are released.
 */
const registry = new Map<string, BoundedMap<unknown, unknown>>();

export class BoundedMap<K, V> extends Map<K, V> {
  private readonly pinned = new Map<K, number>();
  private readonly isProtected: ((key: K) => boolean) | undefined;

  constructor(
    private readonly maxEntries: number,
    name?: string,
    isProtected?: (key: K) => boolean,
  ) {
    super();
    this.isProtected = isProtected;
    if (name) registry.set(name, this as unknown as BoundedMap<unknown, unknown>);
  }

  /** Hold this key in the map while an in-flight request/unconfirmed action uses it. */
  pin(key: K): void {
    this.pinned.set(key, (this.pinned.get(key) ?? 0) + 1);
  }

  /** Release a pin; may prune previously protected entries once back over cap. */
  unpin(key: K): void {
    const n = this.pinned.get(key) ?? 0;
    if (n <= 1) this.pinned.delete(key);
    else this.pinned.set(key, n - 1);
    this.prune();
  }

  private held(key: K): boolean {
    return (this.pinned.get(key) ?? 0) > 0 || this.isProtected?.(key) === true;
  }

  private prune(): void {
    const limit = Math.max(1, this.maxEntries);
    while (this.size > limit) {
      let victim: K | undefined;
      for (const key of this.keys()) {
        if (!this.held(key)) {
          victim = key;
          break;
        }
      }
      if (victim === undefined) break;
      super.delete(victim);
    }
  }

  override set(key: K, value: V): this {
    if (this.has(key)) super.delete(key);
    super.set(key, value);
    this.prune();
    return this;
  }

  override delete(key: K): boolean {
    this.pinned.delete(key);
    return super.delete(key);
  }
}

/** Test/diagnostic view of a named bounded map's current size. */
export function boundedMapSize(name: string): number | undefined {
  return registry.get(name)?.size;
}
