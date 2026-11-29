export interface LruOptions<V> {
  /** Maximum number of entries. */
  maxEntries: number;
  /** Optional byte budget, measured with `sizeOf`. */
  maxBytes?: number;
  sizeOf?: (value: V) => number;
  now?: () => number;
}

interface Node<V> {
  value: V;
  tags: readonly string[];
  expiresAt: number;
  size: number;
}

/**
 * A size and TTL bounded LRU with a tag index. A `Map` keeps insertion order, so the first
 * key is always the least recently used one; a read re-inserts the key at the end.
 */
export class LruCache<V> {
  private readonly entries = new Map<string, Node<V>>();
  private readonly tagIndex = new Map<string, Set<string>>();
  private bytes = 0;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly sizeOf: (value: V) => number;
  private readonly now: () => number;

  constructor(options: LruOptions<V>) {
    if (!Number.isInteger(options.maxEntries) || options.maxEntries < 1) {
      throw new RangeError('maxEntries must be a positive integer');
    }
    this.maxEntries = options.maxEntries;
    this.maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY;
    this.sizeOf = options.sizeOf ?? (() => 0);
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  get byteSize(): number {
    return this.bytes;
  }

  has(key: string): boolean {
    return this.peekNode(key) !== undefined;
  }

  get(key: string): V | undefined {
    const node = this.peekNode(key);
    if (!node) return undefined;
    // Move to the most recently used position.
    this.entries.delete(key);
    this.entries.set(key, node);
    return node.value;
  }

  /** Returns false when the value is larger than the whole byte budget and was not stored. */
  set(key: string, value: V, options: { ttlMs: number; tags?: readonly string[] }): boolean {
    this.delete(key);
    if (options.ttlMs <= 0) return false;
    const size = this.sizeOf(value);
    if (size > this.maxBytes) return false;

    const tags = options.tags ?? [];
    this.entries.set(key, { value, tags, expiresAt: this.now() + options.ttlMs, size });
    this.bytes += size;
    for (const tag of tags) {
      let keys = this.tagIndex.get(tag);
      if (!keys) {
        keys = new Set();
        this.tagIndex.set(tag, keys);
      }
      keys.add(key);
    }
    this.evict();
    return true;
  }

  delete(key: string): boolean {
    const node = this.entries.get(key);
    if (!node) return false;
    this.entries.delete(key);
    this.bytes -= node.size;
    for (const tag of node.tags) {
      const keys = this.tagIndex.get(tag);
      if (!keys) continue;
      keys.delete(key);
      if (keys.size === 0) this.tagIndex.delete(tag);
    }
    return true;
  }

  /** Remove every entry carrying any of `tags`. Returns how many entries were removed. */
  purgeTags(tags: readonly string[]): number {
    let removed = 0;
    for (const tag of tags) {
      const keys = this.tagIndex.get(tag);
      if (!keys) continue;
      for (const key of [...keys]) {
        if (this.delete(key)) removed++;
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
    this.tagIndex.clear();
    this.bytes = 0;
  }

  private peekNode(key: string): Node<V> | undefined {
    const node = this.entries.get(key);
    if (!node) return undefined;
    if (node.expiresAt <= this.now()) {
      this.delete(key);
      return undefined;
    }
    return node;
  }

  private evict(): void {
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.entries.keys().next();
      if (oldest.done) return;
      this.delete(oldest.value);
    }
  }
}
