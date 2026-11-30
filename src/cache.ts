import { LruCache } from './lru.js';
import { MemoryStore } from './store/memory.js';
import type { SharedStore } from './store/types.js';
import { normalizeTags } from './tags.js';
import type {
  CacheEntry,
  CacheEvent,
  CachePolicy,
  CacheResult,
  LoadResult,
  Loader,
} from './types.js';

export interface LocalLayerOptions<V> {
  /** Default 1000. */
  maxEntries?: number;
  maxBytes?: number;
  sizeOf?: (entry: CacheEntry<V>) => number;
  /**
   * Upper bound on how long an entry lives in process memory. Purges reach other instances
   * through the store's pub/sub when it has one; this cap bounds staleness if a message is
   * lost. Default 60 s.
   */
  maxTtlMs?: number;
}

export interface PublishCacheOptions<V> {
  /** Shared layer. Default: a new {@link MemoryStore}. */
  store?: SharedStore<V>;
  /** In-process LRU in front of the store, or `false` to disable it. */
  local?: LocalLayerOptions<V> | false;
  /** Default policy: 60 s fresh, 5 min stale-while-revalidate, 1 day stale-if-error. */
  policy?: Partial<CachePolicy>;
  now?: () => number;
  onEvent?: (event: CacheEvent) => void;
}

const DEFAULT_POLICY: CachePolicy = {
  ttlMs: 60_000,
  staleWhileRevalidateMs: 5 * 60_000,
  staleIfErrorMs: 24 * 60 * 60_000,
};

/**
 * Tracks tags purged while an operation (an origin fetch, or a read from the shared layer)
 * is in flight, so its result is not written into the local layer after the purge landed.
 */
class PurgeFence {
  private readonly open = new Set<Set<string>>();

  begin(): Set<string> {
    const purged = new Set<string>();
    this.open.add(purged);
    return purged;
  }

  end(token: Set<string>): void {
    this.open.delete(token);
  }

  note(tags: readonly string[]): void {
    for (const token of this.open) for (const tag of tags) token.add(tag);
  }

  static hit(token: Set<string>, tags: readonly string[]): boolean {
    return tags.some((tag) => token.has(tag));
  }
}

type Loaded<V> = CacheEntry<V> | (LoadResult<V> & { tags: string[] });

/**
 * Layered, tag-aware cache: an in-process LRU in front of a shared store, with
 * stale-while-revalidate, stale-if-error and single-flight loading per key.
 */
export class PublishCache<V> {
  readonly store: SharedStore<V>;
  private readonly local: LruCache<CacheEntry<V>> | undefined;
  private readonly localMaxTtlMs: number;
  private readonly policy: CachePolicy;
  private readonly now: () => number;
  private readonly emit: (event: CacheEvent) => void;
  private readonly inflight = new Map<string, Promise<Loaded<V>>>();
  private readonly fence = new PurgeFence();
  private unsubscribe: (() => Promise<void>) | undefined;

  constructor(options: PublishCacheOptions<V> = {}) {
    this.now = options.now ?? (() => Date.now());
    this.store = options.store ?? new MemoryStore<V>({ now: this.now });
    this.policy = resolvePolicy(DEFAULT_POLICY, options.policy);
    this.emit = options.onEvent ?? (() => undefined);
    if (options.local === false) {
      this.local = undefined;
      this.localMaxTtlMs = 0;
    } else {
      const local = options.local ?? {};
      this.localMaxTtlMs = local.maxTtlMs ?? 60_000;
      this.local = new LruCache<CacheEntry<V>>({
        maxEntries: local.maxEntries ?? 1000,
        ...(local.maxBytes === undefined ? {} : { maxBytes: local.maxBytes }),
        ...(local.sizeOf === undefined ? {} : { sizeOf: local.sizeOf }),
        now: this.now,
      });
    }
  }

  /** The default policy merged with an override (for example a route's policy). */
  resolvePolicy(override?: Partial<CachePolicy>): CachePolicy {
    return resolvePolicy(this.policy, override);
  }

  /**
   * Subscribe to purges made by other instances (if the store supports it) so this
   * instance's local layer drops the same tags. Call once at startup. This instance's own
   * purges come back too; purging the local layer a second time is a no-op.
   */
  async listen(): Promise<void> {
    if (this.unsubscribe || !this.store.subscribe) return;
    this.unsubscribe = await this.store.subscribe((tags) => {
      this.purgeLocal(tags, 'remote');
    });
  }

  async close(): Promise<void> {
    await this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /**
   * Read `key`, calling `loader` on a miss. Concurrent callers for the same key share one
   * loader call. `policy` overrides the default for the entry this call writes.
   */
  async get(
    key: string,
    loader: Loader<V>,
    policy?: Partial<CachePolicy>,
  ): Promise<CacheResult<V>> {
    const found = await this.lookup(key);
    if (found) {
      const now = this.now();
      if (now < found.freshUntil) {
        return { value: found.value, status: 'HIT', tags: found.tags, entry: found };
      }
      if (now < found.staleWhileRevalidateUntil) {
        this.emit({ type: 'stale', key });
        this.revalidate(key, loader, policy);
        return {
          value: found.value,
          status: 'STALE',
          staleReason: 'revalidating',
          tags: found.tags,
          entry: found,
        };
      }
    }

    this.emit({ type: 'miss', key });
    try {
      const loaded = await this.load(key, loader, policy);
      return isEntry(loaded)
        ? { value: loaded.value, status: 'MISS', tags: loaded.tags, entry: loaded }
        : { value: loaded.value, status: 'MISS', tags: loaded.tags };
    } catch (error) {
      if (found && this.now() < found.staleIfErrorUntil) {
        this.emit({ type: 'stale-if-error', key, error });
        return {
          value: found.value,
          status: 'STALE',
          staleReason: 'origin-error',
          tags: found.tags,
          entry: found,
        };
      }
      throw error;
    }
  }

  /**
   * Purge every entry carrying any of `tags`: shared layer first, then the local layer, so
   * a request in between cannot copy an old shared entry into the local layer. Rejects if
   * the shared store fails, so a webhook can report the failure and be retried.
   */
  async purge(tagList: Iterable<string>): Promise<number> {
    const tags = normalizeTags(tagList);
    if (tags.length === 0) return 0;
    this.fence.note(tags);
    const removed = await this.store.purgeTags(tags);
    this.purgeLocal(tags, 'local');
    return removed;
  }

  async delete(key: string): Promise<void> {
    this.local?.delete(key);
    await this.store.delete(key);
  }

  /** Number of keys with an origin fetch in flight. */
  get inflightCount(): number {
    return this.inflight.size;
  }

  private purgeLocal(tags: readonly string[], source: 'local' | 'remote'): void {
    this.fence.note(tags);
    const removed = this.local?.purgeTags(tags) ?? 0;
    this.emit({ type: 'purge', tags, source, removed });
  }

  private async lookup(key: string): Promise<CacheEntry<V> | undefined> {
    const local = this.local?.get(key);
    if (local && this.now() < local.freshUntil) {
      this.emit({ type: 'hit', key, layer: 'local' });
      return local;
    }
    // Local copy missing or stale: another instance may already have refreshed the shared one.
    const token = this.fence.begin();
    try {
      const shared = await this.store.get(key);
      if (PurgeFence.hit(token, local?.tags ?? [])) return undefined;
      if (!shared || (local && shared.storedAt <= local.storedAt)) return local;
      if (PurgeFence.hit(token, shared.tags)) return undefined;
      this.emit({ type: 'hit', key, layer: 'shared' });
      this.writeLocal(key, shared);
      return shared;
    } catch (error) {
      // The shared layer is an optimisation: when it is down, fall through to the origin
      // (or to the local copy, which stale-if-error may still serve).
      this.emit({ type: 'store-error', key, operation: 'get', error });
      return local;
    } finally {
      this.fence.end(token);
    }
  }

  private revalidate(key: string, loader: Loader<V>, policy?: Partial<CachePolicy>): void {
    this.load(key, loader, policy).catch((error: unknown) => {
      this.emit({ type: 'revalidate-error', key, error });
    });
  }

  /** Single-flight: at most one loader call per key at a time. */
  private load(key: string, loader: Loader<V>, policy?: Partial<CachePolicy>): Promise<Loaded<V>> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const promise = this.fill(key, loader, policy).finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, promise);
    return promise;
  }

  private async fill(
    key: string,
    loader: Loader<V>,
    override?: Partial<CachePolicy>,
  ): Promise<Loaded<V>> {
    const token = this.fence.begin();
    try {
      const epoch = await this.readEpoch();
      const result = await loader();
      const tags = normalizeTags(result.tags);

      if (result.cacheable === false) {
        // Do not let an older version keep being served as stale.
        this.local?.delete(key);
        await this.store.delete(key).catch((error: unknown) => {
          this.emit({ type: 'store-error', key, operation: 'delete', error });
        });
        return { ...result, tags };
      }

      const policy = resolvePolicy(resolvePolicy(this.policy, override), result.policy);
      const storedAt = this.now();
      const entry: CacheEntry<V> = {
        value: result.value,
        tags,
        storedAt,
        freshUntil: storedAt + policy.ttlMs,
        staleWhileRevalidateUntil: storedAt + policy.ttlMs + policy.staleWhileRevalidateMs,
        staleIfErrorUntil: storedAt + policy.ttlMs + policy.staleIfErrorMs,
      };

      if (PurgeFence.hit(token, tags)) {
        this.emit({ type: 'write-skipped', key, reason: 'purged-during-fetch' });
        return entry;
      }
      const ttlMs = Math.max(entry.staleWhileRevalidateUntil, entry.staleIfErrorUntil) - storedAt;
      let accepted = true;
      try {
        accepted = await this.store.set(key, entry, {
          ttlMs,
          ...(epoch === undefined ? {} : { notPurgedSince: epoch }),
        });
      } catch (error) {
        this.emit({ type: 'store-error', key, operation: 'set', error });
      }
      // Re-check: a purge may have landed while the shared write was in flight.
      if (!accepted || PurgeFence.hit(token, tags)) {
        this.emit({ type: 'write-skipped', key, reason: 'purged-during-fetch' });
        return entry;
      }
      this.writeLocal(key, entry);
      return entry;
    } finally {
      this.fence.end(token);
    }
  }

  private async readEpoch(): Promise<number | undefined> {
    try {
      return await this.store.purgeEpoch();
    } catch (error) {
      this.emit({ type: 'store-error', operation: 'purgeEpoch', error });
      return undefined;
    }
  }

  private writeLocal(key: string, entry: CacheEntry<V>): void {
    if (!this.local) return;
    const remaining =
      Math.max(entry.staleWhileRevalidateUntil, entry.staleIfErrorUntil) - this.now();
    this.local.set(key, entry, {
      ttlMs: Math.min(remaining, this.localMaxTtlMs),
      tags: entry.tags,
    });
  }
}

function resolvePolicy(base: CachePolicy, override?: Partial<CachePolicy>): CachePolicy {
  const policy = { ...base };
  if (override) {
    for (const k of ['ttlMs', 'staleWhileRevalidateMs', 'staleIfErrorMs'] as const) {
      const v = override[k];
      if (v !== undefined) policy[k] = v;
    }
  }
  for (const [k, v] of Object.entries(policy)) {
    if (!Number.isFinite(v) || v < 0) throw new RangeError(`${k} must be a non-negative number`);
  }
  return policy;
}

function isEntry<V>(value: Loaded<V>): value is CacheEntry<V> {
  return 'storedAt' in value;
}
