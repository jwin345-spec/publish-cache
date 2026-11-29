/**
 * Freshness policy for a cached value. All durations are in milliseconds.
 *
 * - `ttlMs`: how long the entry is fresh and served as a HIT.
 * - `staleWhileRevalidateMs`: after it goes stale, how long it may still be served (STALE)
 *   while one background fetch refreshes it.
 * - `staleIfErrorMs`: after it goes stale, how long it may be served if the origin fails.
 */
export interface CachePolicy {
  ttlMs: number;
  staleWhileRevalidateMs: number;
  staleIfErrorMs: number;
}

/** A cached value plus the metadata needed to decide freshness and purge it. */
export interface CacheEntry<V> {
  value: V;
  /** Surrogate keys. Purging any one of them removes the entry. */
  tags: string[];
  /** Wall-clock ms when the value was produced. */
  storedAt: number;
  freshUntil: number;
  staleWhileRevalidateUntil: number;
  staleIfErrorUntil: number;
}

export type CacheStatus = 'HIT' | 'MISS' | 'STALE';

/** What a loader returns: the value, the tags it depends on, and optional policy overrides. */
export interface LoadResult<V> {
  value: V;
  tags: readonly string[];
  policy?: Partial<CachePolicy>;
  /**
   * `false` means "serve this, but do not cache it" (for example a 404 after unpublish).
   * Any existing entry for the key is removed so an old version is not served as stale.
   */
  cacheable?: boolean;
}

export type Loader<V> = () => Promise<LoadResult<V>>;

export interface CacheResult<V> {
  value: V;
  status: CacheStatus;
  tags: readonly string[];
  /** Why a STALE response was served. */
  staleReason?: 'revalidating' | 'origin-error';
  /** The entry the value came from, if it was (or now is) cached. */
  entry?: CacheEntry<V>;
}

export type CacheEvent =
  | { type: 'hit' | 'miss' | 'stale'; key: string; layer?: 'local' | 'shared' }
  | { type: 'revalidate-error'; key: string; error: unknown }
  | { type: 'stale-if-error'; key: string; error: unknown }
  | { type: 'store-error'; key?: string; operation: string; error: unknown }
  | { type: 'write-skipped'; key: string; reason: 'purged-during-fetch' }
  | { type: 'purge'; tags: readonly string[]; source: 'local' | 'remote'; removed: number };
