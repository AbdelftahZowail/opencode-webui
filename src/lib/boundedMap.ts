/**
 * Insertion-ordered Map with a hard entry cap: setting beyond the cap evicts
 * the oldest key. Used for per-session request sequences, inbox baselines
 * and similar long-lived caches whose session ids accumulate in a long-lived
 * tab without a natural per-session teardown.
 */
const registry = new Map<string, BoundedMap<unknown, unknown>>();

export class BoundedMap<K, V> extends Map<K, V> {
  constructor(
    private readonly maxEntries: number,
    name?: string,
  ) {
    super();
    if (name) registry.set(name, this as unknown as BoundedMap<unknown, unknown>);
  }

  override set(key: K, value: V): this {
    if (this.has(key)) this.delete(key);
    super.set(key, value);
    const limit = Math.max(1, this.maxEntries);
    while (this.size > limit) {
      const oldest = this.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
    return this;
  }
}

/** Test/diagnostic view of a named bounded map's current size. */
export function boundedMapSize(name: string): number | undefined {
  return registry.get(name)?.size;
}
