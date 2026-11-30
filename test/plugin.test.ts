import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PublishCache } from '../src/index.js';
import { defaultCacheKey, publishCache, type CachedResponse } from '../src/fastify.js';
import { deferred } from './helpers/entry.js';

const POLICY = { ttlMs: 60_000, staleWhileRevalidateMs: 30_000, staleIfErrorMs: 3_600_000 };

let app: FastifyInstance;
let cache: PublishCache<CachedResponse>;
let articleStatus: number;
let render: ReturnType<typeof vi.fn<(slug: string) => Promise<string>>>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00Z') });
  cache = new PublishCache<CachedResponse>({ policy: POLICY });
  articleStatus = 200;
  render = vi.fn((slug: string) => Promise.resolve(`<h1>${slug}</h1>`));
  app = Fastify();
  await app.register(publishCache, {
    cache,
    bypass: (req) => req.headers.cookie?.includes('preview=1') ?? false,
  });
  app.cachedGet<{ Params: { slug: string } }>(
    '/articles/:slug',
    { policy: { ttlMs: 120_000 } },
    async (req) => ({
      body: await render(req.params.slug),
      status: articleStatus,
      tags: ['article:1', 'section:style', 'author:9'],
    }),
  );
  app.cachedGet('/api/home', {}, () =>
    Promise.resolve({ body: { items: [1, 2] }, tags: ['homepage'] }),
  );
  await app.ready();
});

afterEach(async () => {
  await app.close();
  vi.useRealTimers();
});

describe('publishCache plugin', () => {
  it('sets status, Cache-Control, Surrogate-Key and Age headers on MISS then HIT', async () => {
    const miss = await app.inject('/articles/hello');
    expect(miss.statusCode).toBe(200);
    expect(miss.body).toBe('<h1>hello</h1>');
    expect(miss.headers['x-cache']).toBe('MISS');
    expect(miss.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(miss.headers['cache-control']).toBe(
      'public, max-age=0, s-maxage=120, stale-while-revalidate=30, stale-if-error=3600',
    );
    expect(miss.headers['surrogate-key']).toBe('article:1 section:style author:9');
    expect(miss.headers.age).toBe('0');

    vi.setSystemTime(Date.now() + 5_000);
    const hit = await app.inject('/articles/hello');
    expect(hit.headers['x-cache']).toBe('HIT');
    expect(hit.headers.age).toBe('5');
    expect(hit.body).toBe('<h1>hello</h1>');
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('serves JSON bodies with a JSON content type', async () => {
    const res = await app.inject('/api/home');
    expect(res.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(res.json()).toEqual({ items: [1, 2] });
    expect(res.headers['surrogate-key']).toBe('homepage');
  });

  it('reports STALE during stale-while-revalidate', async () => {
    await app.inject('/articles/hello');
    vi.setSystemTime(Date.now() + 125_000);
    const res = await app.inject('/articles/hello');
    expect(res.headers['x-cache']).toBe('STALE');
    expect(Number(res.headers.age)).toBeGreaterThan(120);
  });

  it('purging a tag makes the next request a MISS', async () => {
    await app.inject('/articles/hello');
    await cache.purge(['author:9']);
    const res = await app.inject('/articles/hello');
    expect(res.headers['x-cache']).toBe('MISS');
    expect(render).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent requests for the same URL into one render', async () => {
    const gate = deferred<string>();
    render.mockImplementation(() => gate.promise);
    const responses = Promise.all(Array.from({ length: 20 }, () => app.inject('/articles/hot')));
    await new Promise((r) => setTimeout(r, 20));
    gate.resolve('<h1>hot</h1>');
    const all = await responses;
    expect(render).toHaveBeenCalledTimes(1);
    expect(all.every((r) => r.body === '<h1>hot</h1>')).toBe(true);
  });

  it('normalises query parameter order in the cache key', async () => {
    await app.inject('/articles/q?b=2&a=1');
    const res = await app.inject('/articles/q?a=1&b=2');
    expect(res.headers['x-cache']).toBe('HIT');
    expect(defaultCacheKey({ url: '/x?b=2&a=1' } as never)).toBe('GET /x?a=1&b=2');
  });

  it('bypasses the cache for previews with private, no-store', async () => {
    await app.inject('/articles/hello');
    const res = await app.inject({ url: '/articles/hello', headers: { cookie: 'preview=1' } });
    expect(res.headers['x-cache']).toBe('BYPASS');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(render).toHaveBeenCalledTimes(2);
  });

  it('does not cache a 404 and evicts the previously cached page', async () => {
    await app.inject('/articles/hello');
    vi.setSystemTime(Date.now() + 200_000); // past SWR, so the origin is consulted inline
    articleStatus = 404;
    const res = await app.inject('/articles/hello');
    expect(res.statusCode).toBe(404);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['x-cache']).toBe('MISS');
    await app.inject('/articles/hello');
    expect(render).toHaveBeenCalledTimes(3);
  });

  it('serves the cached copy when the origin returns 5xx (stale-if-error)', async () => {
    await app.inject('/articles/hello');
    vi.setSystemTime(Date.now() + 200_000);
    articleStatus = 503;
    const stale = await app.inject('/articles/hello');
    expect(stale.statusCode).toBe(200);
    expect(stale.headers['x-cache']).toBe('STALE');

    // With nothing cached, the 5xx itself is passed through, uncached.
    const fresh = await app.inject('/articles/other');
    expect(fresh.statusCode).toBe(503);
    expect(fresh.headers['cache-control']).toBe('private, no-store');
  });

  it('a throwing loader becomes a 500 with no-store', async () => {
    render.mockRejectedValueOnce(new Error('template crashed'));
    const res = await app.inject('/articles/broken');
    expect(res.statusCode).toBe(500);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });
});
