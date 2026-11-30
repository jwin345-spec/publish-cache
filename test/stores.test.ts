import RedisMock from 'ioredis-mock';
import type { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryStore, type SharedStore } from '../src/index.js';
import { RedisStore } from '../src/redis.js';
import { entry } from './helpers/entry.js';

interface Harness {
  store: SharedStore<string>;
  /** A second store on the same backend, as another app instance would have. */
  peer: SharedStore<string>;
  cleanup: () => Promise<void>;
}

const backends: [string, () => Promise<Harness>][] = [
  [
    'MemoryStore',
    () => {
      const store = new MemoryStore<string>();
      return Promise.resolve({ store, peer: store, cleanup: () => Promise.resolve() });
    },
  ],
  [
    'RedisStore (ioredis-mock)',
    async () => {
      const redis = new RedisMock();
      await redis.flushall();
      const store = new RedisStore<string>({ redis });
      const peer = new RedisStore<string>({ redis: new RedisMock() });
      return {
        store,
        peer,
        cleanup: async () => {
          await store.close();
          await peer.close();
          redis.disconnect();
        },
      };
    },
  ],
];

describe.each(backends)('%s conformance', (_name, create) => {
  let h: Harness;
  beforeEach(async () => {
    h = await create();
  });
  afterEach(async () => {
    await h.cleanup();
  });

  it('round-trips an entry', async () => {
    const e = entry('<h1>hi</h1>', ['article:1']);
    expect(await h.store.set('/a', e, { ttlMs: 10_000 })).toBe(true);
    expect(await h.peer.get('/a')).toEqual(e);
    expect(await h.store.get('/missing')).toBeUndefined();
  });

  it('purges every entry carrying any of the tags, and only those', async () => {
    await h.store.set('/article/1', entry('a1', ['article:1', 'section:style']), { ttlMs: 10_000 });
    await h.store.set('/article/2', entry('a2', ['article:2', 'section:news']), { ttlMs: 10_000 });
    await h.store.set('/style', entry('s', ['section:style', 'article:1']), { ttlMs: 10_000 });
    await h.store.set('/', entry('home', ['homepage']), { ttlMs: 10_000 });

    expect(await h.store.purgeTags(['article:1', 'homepage'])).toBe(3);

    expect(await h.store.get('/article/1')).toBeUndefined();
    expect(await h.store.get('/style')).toBeUndefined();
    expect(await h.store.get('/')).toBeUndefined();
    expect(await h.store.get('/article/2')).toEqual(
      entry('a2', ['article:2', 'section:news'], (await h.store.get('/article/2'))!.storedAt),
    );
    expect(await h.store.purgeTags(['article:1'])).toBe(0);
  });

  it('overwriting a key keeps it purgeable by its new tags', async () => {
    await h.store.set('/a', entry('v1', ['article:1']), { ttlMs: 10_000 });
    await h.store.set('/a', entry('v2', ['article:2']), { ttlMs: 10_000 });
    expect(await h.store.purgeTags(['article:2'])).toBe(1);
    expect(await h.store.get('/a')).toBeUndefined();
  });

  it('increments the purge epoch on every purge', async () => {
    const e0 = await h.store.purgeEpoch();
    await h.store.purgeTags(['x']);
    await h.peer.purgeTags(['y']);
    expect(await h.store.purgeEpoch()).toBe(e0 + 2);
  });

  it('rejects a write whose tags were purged after the fence epoch', async () => {
    const before = await h.store.purgeEpoch();
    await h.peer.purgeTags(['article:1']);
    const ok = await h.store.set('/a', entry('old', ['article:1', 'homepage']), {
      ttlMs: 10_000,
      notPurgedSince: before,
    });
    expect(ok).toBe(false);
    expect(await h.store.get('/a')).toBeUndefined();

    // Unrelated tags and a fresh epoch are accepted.
    const after = await h.store.purgeEpoch();
    expect(
      await h.store.set('/b', entry('b', ['article:2']), { ttlMs: 10_000, notPurgedSince: before }),
    ).toBe(true);
    expect(
      await h.store.set('/a', entry('new', ['article:1']), {
        ttlMs: 10_000,
        notPurgedSince: after,
      }),
    ).toBe(true);
  });

  it('announces purges to subscribers on other instances', async () => {
    const seen: string[][] = [];
    const unsubscribe = await h.peer.subscribe!((tags) => seen.push([...tags]));
    await h.store.purgeTags(['article:7', 'homepage']);
    await expect.poll(() => seen).toEqual([['article:7', 'homepage']]);
    await unsubscribe();
  });
});

describe('RedisStore specifics', () => {
  let redis: Redis;
  beforeEach(async () => {
    redis = new RedisMock();
    await redis.flushall();
  });
  afterEach(() => {
    redis.disconnect();
  });

  it('sets the entry TTL and stretches tag-set TTLs to the longest member', async () => {
    const store = new RedisStore<string>({ redis, prefix: 't:' });
    await store.set('/long', entry('l', ['homepage']), { ttlMs: 60_000 });
    await store.set('/short', entry('s', ['homepage']), { ttlMs: 1_000 });
    const entryTtl = await redis.pttl('t:e:/short');
    const tagTtl = await redis.pttl('t:t:homepage');
    expect(entryTtl).toBeGreaterThan(0);
    expect(entryTtl).toBeLessThanOrEqual(1_000);
    expect(tagTtl).toBeGreaterThan(30_000);
  });

  it('treats an undecodable payload as a miss and deletes it', async () => {
    const store = new RedisStore<string>({ redis });
    await redis.set('pc:e:/bad', '{not json');
    expect(await store.get('/bad')).toBeUndefined();
    expect(await redis.exists('pc:e:/bad')).toBe(0);
  });
});
