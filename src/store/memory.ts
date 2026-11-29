import type { CacheEntry } from '../types.js';
import type { PurgeListener, SharedStore, StoreSetOptions } from './types.js';

interface Stored<V> {
  entry: CacheEntry<V>;
  expiresAt: number;
}

export interface MemoryStoreOptions {
  now?: () => number;
  /** How long a purge fence marker is kept. Default 5 minutes. */
  fenceTtlMs?: number;
}

/**
 * An in-process {@link SharedStore}. It has the same semantics as the Redis store (tag index,
 * purge fence, purge notifications), which makes it the store for tests, demos and
 * single-instance deployments.
 */
export class MemoryStore<V> implements SharedStore<V> {
  private readonly entries = new Map<string, Stored<V>>();
  private readonly tagIndex = new Map<string, Set<string>>();
  private readonly fences = new Map<string, { epoch: number; expiresAt: number }>();
  private readonly listeners = new Set<PurgeListener>();
  private epoch = 0;
  private readonly now: () => number;
  private readonly fenceTtlMs: number;

  constructor(options: MemoryStoreOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.fenceTtlMs = options.fenceTtlMs ?? 5 * 60_000;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): Promise<CacheEntry<V> | undefined> {
    const stored = this.entries.get(key);
    if (!stored) return Promise.resolve(undefined);
    if (stored.expiresAt <= this.now()) {
      this.remove(key);
      return Promise.resolve(undefined);
    }
    return Promise.resolve(stored.entry);
  }

  set(key: string, entry: CacheEntry<V>, options: StoreSetOptions): Promise<boolean> {
    if (options.notPurgedSince !== undefined && this.fenced(entry.tags, options.notPurgedSince)) {
      return Promise.resolve(false);
    }
    this.remove(key);
    this.entries.set(key, { entry, expiresAt: this.now() + options.ttlMs });
    for (const tag of entry.tags) {
      let keys = this.tagIndex.get(tag);
      if (!keys) {
        keys = new Set();
        this.tagIndex.set(tag, keys);
      }
      keys.add(key);
    }
    return Promise.resolve(true);
  }

  delete(key: string): Promise<void> {
    this.remove(key);
    return Promise.resolve();
  }

  purgeTags(tags: readonly string[]): Promise<number> {
    this.epoch++;
    const expiresAt = this.now() + this.fenceTtlMs;
    let removed = 0;
    for (const tag of tags) {
      this.fences.set(tag, { epoch: this.epoch, expiresAt });
      const keys = this.tagIndex.get(tag);
      if (!keys) continue;
      for (const key of [...keys]) {
        if (this.remove(key)) removed++;
      }
    }
    for (const listener of this.listeners) listener(tags);
    return Promise.resolve(removed);
  }

  purgeEpoch(): Promise<number> {
    return Promise.resolve(this.epoch);
  }

  subscribe(listener: PurgeListener): Promise<() => Promise<void>> {
    this.listeners.add(listener);
    return Promise.resolve(() => {
      this.listeners.delete(listener);
      return Promise.resolve();
    });
  }

  private fenced(tags: readonly string[], since: number): boolean {
    const now = this.now();
    for (const tag of tags) {
      const fence = this.fences.get(tag);
      if (!fence) continue;
      if (fence.expiresAt <= now) {
        this.fences.delete(tag);
        continue;
      }
      if (fence.epoch > since) return true;
    }
    return false;
  }

  private remove(key: string): boolean {
    const stored = this.entries.get(key);
    if (!stored) return false;
    this.entries.delete(key);
    for (const tag of stored.entry.tags) {
      const keys = this.tagIndex.get(tag);
      if (!keys) continue;
      keys.delete(key);
      if (keys.size === 0) this.tagIndex.delete(tag);
    }
    return true;
  }
}
