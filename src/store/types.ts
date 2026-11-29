import type { CacheEntry } from '../types.js';

export interface StoreSetOptions {
  /** How long the store keeps the entry (fresh time plus the longest stale window). */
  ttlMs: number;
  /**
   * Purge fence. When set, the write is rejected if any of the entry's tags was purged after
   * this epoch (see {@link SharedStore.purgeEpoch}). This stops a slow origin fetch that
   * started before a publish from writing the old content back after the purge.
   */
  notPurgedSince?: number;
}

export type PurgeListener = (tags: readonly string[]) => void;

/** The cache layer shared by every app instance (Redis in production). */
export interface SharedStore<V> {
  get(key: string): Promise<CacheEntry<V> | undefined>;
  /** Resolves `false` when the purge fence rejected the write. */
  set(key: string, entry: CacheEntry<V>, options: StoreSetOptions): Promise<boolean>;
  delete(key: string): Promise<void>;
  /** Atomically delete every entry carrying any of `tags`. Resolves the number removed. */
  purgeTags(tags: readonly string[]): Promise<number>;
  /** A counter that increases on every purge. Read it before an origin fetch. */
  purgeEpoch(): Promise<number>;
  /**
   * Optional: be told about purges made by other instances, so their in-process caches can
   * drop the same tags. Returns an unsubscribe function.
   */
  subscribe?(listener: PurgeListener): Promise<() => Promise<void>>;
  close?(): Promise<void>;
}
