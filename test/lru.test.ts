import { describe, expect, it } from 'vitest';
import { LruCache } from '../src/index.js';

function clock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('LruCache', () => {
  it('evicts the least recently used entry when over maxEntries', () => {
    const lru = new LruCache<string>({ maxEntries: 2 });
    lru.set('a', 'A', { ttlMs: 1000 });
    lru.set('b', 'B', { ttlMs: 1000 });
    expect(lru.get('a')).toBe('A'); // a is now most recent
    lru.set('c', 'C', { ttlMs: 1000 });
    expect(lru.has('b')).toBe(false);
    expect(lru.get('a')).toBe('A');
    expect(lru.get('c')).toBe('C');
    expect(lru.size).toBe(2);
  });

  it('evicts by byte budget and refuses a value larger than the budget', () => {
    const lru = new LruCache<string>({ maxEntries: 100, maxBytes: 10, sizeOf: (v) => v.length });
    lru.set('a', 'xxxx', { ttlMs: 1000 });
    lru.set('b', 'yyyy', { ttlMs: 1000 });
    lru.set('c', 'zzzz', { ttlMs: 1000 });
    expect(lru.has('a')).toBe(false);
    expect(lru.byteSize).toBe(8);

    expect(lru.set('huge', 'x'.repeat(11), { ttlMs: 1000 })).toBe(false);
    expect(lru.has('huge')).toBe(false);
    expect(lru.byteSize).toBe(8);
  });

  it('expires entries after their TTL', () => {
    const c = clock();
    const lru = new LruCache<string>({ maxEntries: 10, now: c.now });
    lru.set('a', 'A', { ttlMs: 100, tags: ['t'] });
    c.advance(99);
    expect(lru.get('a')).toBe('A');
    c.advance(1);
    expect(lru.get('a')).toBeUndefined();
    expect(lru.size).toBe(0);
    // Expired entries leave the tag index too.
    expect(lru.purgeTags(['t'])).toBe(0);
  });

  it('purges by tag and keeps the tag index consistent across overwrite and eviction', () => {
    const lru = new LruCache<string>({ maxEntries: 2 });
    lru.set('a', 'A', { ttlMs: 1000, tags: ['x', 'y'] });
    lru.set('a', 'A2', { ttlMs: 1000, tags: ['z'] }); // re-tagged
    lru.set('b', 'B', { ttlMs: 1000, tags: ['x'] });
    expect(lru.purgeTags(['x'])).toBe(1);
    expect(lru.get('a')).toBe('A2');
    expect(lru.purgeTags(['z', 'y'])).toBe(1);
    expect(lru.size).toBe(0);
  });

  it('rejects a non-positive maxEntries and ignores a non-positive TTL', () => {
    expect(() => new LruCache({ maxEntries: 0 })).toThrow(RangeError);
    const lru = new LruCache<string>({ maxEntries: 1 });
    expect(lru.set('a', 'A', { ttlMs: 0 })).toBe(false);
    expect(lru.has('a')).toBe(false);
  });
});
