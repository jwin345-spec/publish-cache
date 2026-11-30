import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  InvalidTagError,
  MemoryStore,
  PublishCache,
  type CacheEntry,
  type CacheEvent,
  type LoadResult,
  type SharedStore,
} from '../src/index.js';
import { deferred } from './helpers/entry.js';

const POLICY = { ttlMs: 1_000, staleWhileRevalidateMs: 5_000, staleIfErrorMs: 60_000 };

function advance(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

/** Let promise chains (background revalidation) run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r));
}

function loaderOf(value: string, tags: string[] = ['article:1']) {
  return vi.fn(() => Promise.resolve<LoadResult<string>>({ value, tags }));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('PublishCache basics', () => {
  it('misses once, then hits from the local layer', async () => {
    const cache = new PublishCache<string>({ policy: POLICY });
    const load = loaderOf('v1');
    expect((await cache.get('/a', load)).status).toBe('MISS');
    const second = await cache.get('/a', load);
    expect(second).toMatchObject({ status: 'HIT', value: 'v1', tags: ['article:1'] });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('serves from the shared layer when the local one is cold (another instance)', async () => {
    const store = new MemoryStore<string>();
    const a = new PublishCache<string>({ store, policy: POLICY });
    const b = new PublishCache<string>({ store, policy: POLICY });
    await a.get('/a', loaderOf('from-a'));
    const load = loaderOf('from-b');
    expect(await b.get('/a', load)).toMatchObject({ status: 'HIT', value: 'from-a' });
    expect(load).not.toHaveBeenCalled();
  });

  it('rejects invalid tags from a loader', async () => {
    const cache = new PublishCache<string>();
    await expect(cache.get('/a', loaderOf('v', ['has space']))).rejects.toBeInstanceOf(
      InvalidTagError,
    );
  });
});

describe('tag purge', () => {
  it('invalidates every entry with the tag in both layers and leaves the rest', async () => {
    const cache = new PublishCache<string>({ policy: POLICY });
    await cache.get('/article/1', loaderOf('a1', ['article:1', 'section:style']));
    await cache.get('/style', loaderOf('style', ['section:style']));
    await cache.get('/news', loaderOf('news', ['section:news']));

    expect(await cache.purge(['section:style'])).toBe(2);

    const reload = loaderOf('a1-v2', ['article:1', 'section:style']);
    expect((await cache.get('/article/1', reload)).status).toBe('MISS');
    expect(reload).toHaveBeenCalledTimes(1);
    expect((await cache.get('/news', loaderOf('unused'))).status).toBe('HIT');
  });

  it('does not write back a fetch that was in flight when its tag was purged', async () => {
    const events: CacheEvent[] = [];
    const cache = new PublishCache<string>({ policy: POLICY, onEvent: (e) => events.push(e) });
    const gate = deferred<LoadResult<string>>();
    const pending = cache.get('/a', () => gate.promise);
    await flush();

    await cache.purge(['article:1']); // publish happens while the old page is rendering
    gate.resolve({ value: 'old content', tags: ['article:1'] });
    expect((await pending).value).toBe('old content'); // the waiting request is still answered

    expect(events).toContainEqual({
      type: 'write-skipped',
      key: '/a',
      reason: 'purged-during-fetch',
    });
    const next = loaderOf('new content');
    expect(await cache.get('/a', next)).toMatchObject({ status: 'MISS', value: 'new content' });
  });

  it('the shared-store fence blocks a write after a purge made by another instance', async () => {
    const store = new MemoryStore<string>();
    const a = new PublishCache<string>({ store, policy: POLICY });
    const b = new PublishCache<string>({ store, policy: POLICY });
    const gate = deferred<LoadResult<string>>();
    const pending = a.get('/a', () => gate.promise);
    await flush();

    await b.purge(['article:1']); // a never hears about this purge directly
    gate.resolve({ value: 'old', tags: ['article:1'] });
    await pending;

    expect(await store.get('/a')).toBeUndefined();
    expect((await a.get('/a', loaderOf('new'))).value).toBe('new');
  });

  it('does not promote a shared entry into the local layer if a purge lands during the read', async () => {
    const inner = new MemoryStore<string>();
    const gate = deferred<undefined>();
    let holdNextGet = false;
    const store: SharedStore<string> = {
      get: async (key) => {
        const value = await inner.get(key);
        if (holdNextGet) {
          holdNextGet = false;
          await gate.promise;
        }
        return value;
      },
      set: (k, e, o) => inner.set(k, e, o),
      delete: (k) => inner.delete(k),
      purgeTags: (t) => inner.purgeTags(t),
      purgeEpoch: () => inner.purgeEpoch(),
    };
    const writer = new PublishCache<string>({ store: inner, policy: POLICY });
    await writer.get('/a', loaderOf('old'));

    const cache = new PublishCache<string>({ store, policy: POLICY });
    holdNextGet = true;
    const reading = cache.get('/a', loaderOf('new'));
    await flush();
    await cache.purge(['article:1']);
    gate.resolve(undefined);

    expect(await reading).toMatchObject({ status: 'MISS', value: 'new' });
  });

  it('drops the local copy on other instances when they listen() to the store', async () => {
    const store = new MemoryStore<string>();
    const listening = new PublishCache<string>({ store, policy: POLICY });
    const deaf = new PublishCache<string>({ store, policy: POLICY });
    await listening.listen();
    await listening.get('/a', loaderOf('v1'));
    await deaf.get('/a', loaderOf('v1'));

    const editor = new PublishCache<string>({ store, policy: POLICY });
    await editor.purge(['article:1']);

    expect((await listening.get('/a', loaderOf('v2'))).value).toBe('v2');
    // Without a subscription the local layer keeps serving until its own TTL.
    expect((await deaf.get('/a', loaderOf('v2'))).value).toBe('v1');
    await listening.close();
  });
});

describe('stale-while-revalidate and stale-if-error', () => {
  it('serves STALE inside the SWR window and refreshes once in the background', async () => {
    const cache = new PublishCache<string>({ policy: POLICY });
    await cache.get('/a', loaderOf('v1'));
    advance(1_500);

    const refresh = loaderOf('v2');
    const results = await Promise.all([1, 2, 3].map(() => cache.get('/a', refresh)));
    expect(results.map((r) => [r.status, r.value, r.staleReason])).toEqual([
      ['STALE', 'v1', 'revalidating'],
      ['STALE', 'v1', 'revalidating'],
      ['STALE', 'v1', 'revalidating'],
    ]);
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(await cache.get('/a', refresh)).toMatchObject({ status: 'HIT', value: 'v2' });
  });

  it('keeps serving the stale copy when background revalidation fails', async () => {
    const events: CacheEvent[] = [];
    const cache = new PublishCache<string>({ policy: POLICY, onEvent: (e) => events.push(e) });
    await cache.get('/a', loaderOf('v1'));
    advance(2_000);

    const failing = vi.fn(() => Promise.reject(new Error('origin down')));
    expect((await cache.get('/a', failing)).status).toBe('STALE');
    await flush();
    expect(events.some((e) => e.type === 'revalidate-error')).toBe(true);
    expect((await cache.get('/a', failing)).value).toBe('v1');
  });

  it('past the SWR window it blocks on the origin, falling back to stale-if-error', async () => {
    const cache = new PublishCache<string>({ policy: POLICY });
    await cache.get('/a', loaderOf('v1'));
    advance(1_000 + 5_000); // just past SWR

    const failing = vi.fn(() => Promise.reject(new Error('origin down')));
    expect(await cache.get('/a', failing)).toMatchObject({
      status: 'STALE',
      staleReason: 'origin-error',
      value: 'v1',
    });
    expect(failing).toHaveBeenCalledTimes(1);

    // A healthy origin past the SWR window gives a synchronous MISS, not a stale copy.
    expect(await cache.get('/a', loaderOf('v2'))).toMatchObject({ status: 'MISS', value: 'v2' });
  });

  it('past the stale-if-error window the origin error propagates', async () => {
    const cache = new PublishCache<string>({ policy: POLICY });
    await cache.get('/a', loaderOf('v1'));
    advance(1_000 + 60_000);
    await expect(cache.get('/a', () => Promise.reject(new Error('origin down')))).rejects.toThrow(
      'origin down',
    );
  });

  it('honours per-call and per-result policy overrides', async () => {
    const cache = new PublishCache<string>({ policy: POLICY });
    const r = await cache.get(
      '/a',
      () => Promise.resolve({ value: 'v', tags: [], policy: { ttlMs: 10_000 } }),
      { staleWhileRevalidateMs: 0 },
    );
    const e = r.entry!;
    expect(e.freshUntil - e.storedAt).toBe(10_000);
    expect(e.staleWhileRevalidateUntil).toBe(e.freshUntil);
    advance(10_001);
    expect((await cache.get('/a', loaderOf('v2'))).status).toBe('MISS');
  });

  it('a non-cacheable result evicts the old entry so it is not served as stale', async () => {
    const cache = new PublishCache<string>({ policy: POLICY });
    await cache.get('/a', loaderOf('article'));
    advance(1_500);
    // Background revalidation finds the article was unpublished.
    const gone = vi.fn(() =>
      Promise.resolve<LoadResult<string>>({ value: 'not found', tags: [], cacheable: false }),
    );
    expect((await cache.get('/a', gone)).value).toBe('article');
    await flush();
    expect(await cache.get('/a', gone)).toMatchObject({ status: 'MISS', value: 'not found' });
    expect(gone).toHaveBeenCalledTimes(2);
  });
});

describe('single-flight', () => {
  it('coalesces concurrent misses into one origin call', async () => {
    const cache = new PublishCache<string>({ policy: POLICY });
    const gate = deferred<LoadResult<string>>();
    const load = vi.fn(() => gate.promise);

    const all = Promise.all(Array.from({ length: 50 }, () => cache.get('/hot', load)));
    await flush();
    expect(cache.inflightCount).toBe(1);
    gate.resolve({ value: 'page', tags: ['homepage'] });

    const results = await all;
    expect(load).toHaveBeenCalledTimes(1);
    expect(new Set(results.map((r) => r.value))).toEqual(new Set(['page']));
    expect(cache.inflightCount).toBe(0);
  });

  it('shares a failure with every waiter, then lets the next request retry', async () => {
    const cache = new PublishCache<string>({ policy: POLICY });
    const gate = deferred<LoadResult<string>>();
    const load = vi.fn(() => gate.promise);
    const all = Promise.allSettled(Array.from({ length: 10 }, () => cache.get('/x', load)));
    await flush();
    gate.reject(new Error('boom'));
    const settled = await all;
    expect(settled.every((s) => s.status === 'rejected')).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    expect((await cache.get('/x', loaderOf('ok'))).value).toBe('ok');
  });

  it('keys are independent', async () => {
    const cache = new PublishCache<string>({ policy: POLICY });
    const load = vi.fn((v: string) => Promise.resolve({ value: v, tags: [] }));
    await Promise.all([cache.get('/a', () => load('a')), cache.get('/b', () => load('b'))]);
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe('shared store failures', () => {
  function brokenStore(): SharedStore<string> {
    const fail = () => Promise.reject(new Error('redis down'));
    return { get: fail, set: fail, delete: fail, purgeTags: fail, purgeEpoch: fail };
  }

  it('reads fall through to the origin and the local layer still caches', async () => {
    const events: CacheEvent[] = [];
    const cache = new PublishCache<string>({
      store: brokenStore(),
      policy: POLICY,
      onEvent: (e) => events.push(e),
    });
    const load = loaderOf('v1');
    expect((await cache.get('/a', load)).status).toBe('MISS');
    expect((await cache.get('/a', load)).status).toBe('HIT');
    expect(load).toHaveBeenCalledTimes(1);
    const ops = events.flatMap((e) => (e.type === 'store-error' ? [e.operation] : []));
    expect(ops).toEqual(expect.arrayContaining(['get', 'purgeEpoch', 'set']));
  });

  it('purge rejects so the caller (webhook) can report failure and be retried', async () => {
    const cache = new PublishCache<string>({ store: brokenStore() });
    await expect(cache.purge(['article:1'])).rejects.toThrow('redis down');
  });

  it('a stale local copy is still served when the store and origin both fail', async () => {
    const inner = new MemoryStore<string>();
    let broken = false;
    const store: SharedStore<string> = {
      get: (k) => (broken ? Promise.reject(new Error('down')) : inner.get(k)),
      set: (k, e: CacheEntry<string>, o) => inner.set(k, e, o),
      delete: (k) => inner.delete(k),
      purgeTags: (t) => inner.purgeTags(t),
      purgeEpoch: () => inner.purgeEpoch(),
    };
    const cache = new PublishCache<string>({ store, policy: POLICY, local: { maxTtlMs: 120_000 } });
    await cache.get('/a', loaderOf('v1'));
    broken = true;
    advance(10_000);
    const result = await cache.get('/a', () => Promise.reject(new Error('origin down')));
    expect(result).toMatchObject({ status: 'STALE', staleReason: 'origin-error', value: 'v1' });
  });
});
