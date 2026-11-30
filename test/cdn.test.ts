import RedisMock from 'ioredis-mock';
import { describe, expect, it, vi } from 'vitest';
import { CdnPurgeError, FastlyCdnPurger, LoggingCdnPurger } from '../src/index.js';
import { RedisIdempotencyStore } from '../src/redis.js';

// No network: every test passes a fake fetch.
function fakeFetch(...responses: (Response | Error)[]) {
  return vi.fn<typeof fetch>((_url, _init) => {
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  });
}

const noSleep = vi.fn(() => Promise.resolve());

describe('FastlyCdnPurger', () => {
  it('sends a soft bulk purge by surrogate key', async () => {
    const fetch = fakeFetch(new Response('{}', { status: 200 }));
    const purger = new FastlyCdnPurger({ serviceId: 'svc 1', apiToken: 'tok', fetch });
    await purger.purgeTags(['article:1', 'homepage']);

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://api.fastly.com/service/svc%201/purge');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toMatchObject({ 'fastly-key': 'tok', 'fastly-soft-purge': '1' });
    expect(JSON.parse(init?.body as string)).toEqual({ surrogate_keys: ['article:1', 'homepage'] });
  });

  it('splits more than 256 keys into several requests', async () => {
    const fetch = fakeFetch(new Response('{}'), new Response('{}'));
    const purger = new FastlyCdnPurger({ serviceId: 's', apiToken: 't', fetch, soft: false });
    await purger.purgeTags(Array.from({ length: 300 }, (_, i) => `article:${i}`));
    expect(fetch).toHaveBeenCalledTimes(2);
    const sizes = fetch.mock.calls.map(
      ([, init]) =>
        (JSON.parse(init?.body as string) as { surrogate_keys: string[] }).surrogate_keys.length,
    );
    expect(sizes).toEqual([256, 44]);
    expect(fetch.mock.calls[0]![1]?.headers).not.toHaveProperty('fastly-soft-purge');
  });

  it('retries 429 (honouring Retry-After), 5xx and network errors', async () => {
    const sleep = vi.fn(() => Promise.resolve());
    const fetch = fakeFetch(
      new Response('', { status: 429, headers: { 'retry-after': '2' } }),
      new Error('socket hang up'),
      new Response('', { status: 503 }),
      new Response('{}', { status: 200 }),
    );
    const purger = new FastlyCdnPurger({ serviceId: 's', apiToken: 't', fetch, sleep });
    await purger.purgeTags(['homepage']);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls.map((c: unknown[]) => c[0])).toEqual([2000, 500, 1000]);
  });

  it('fails fast on a 4xx and gives up after maxRetries', async () => {
    const auth = new FastlyCdnPurger({
      serviceId: 's',
      apiToken: 'bad',
      fetch: fakeFetch(new Response('', { status: 401 })),
      sleep: noSleep,
    });
    await expect(auth.purgeTags(['x'])).rejects.toMatchObject({
      name: 'CdnPurgeError',
      status: 401,
    });

    const down = new FastlyCdnPurger({
      serviceId: 's',
      apiToken: 't',
      maxRetries: 1,
      fetch: fakeFetch(new Response('', { status: 500 }), new Response('', { status: 502 })),
      sleep: noSleep,
    });
    await expect(down.purgeTags(['x'])).rejects.toBeInstanceOf(CdnPurgeError);
  });
});

describe('LoggingCdnPurger', () => {
  it('records and logs each purge', async () => {
    const log = vi.fn();
    const purger = new LoggingCdnPurger(log);
    await purger.purgeTags(['a', 'b']);
    expect(purger.calls).toEqual([['a', 'b']]);
    expect(log).toHaveBeenCalledWith('CDN purge: a b');
  });
});

describe('RedisIdempotencyStore', () => {
  it('claims once, reports in-progress, then done; release allows a retry', async () => {
    const redis = new RedisMock();
    await redis.flushall();
    const store = new RedisIdempotencyStore(redis);
    expect(await store.begin('e1', 60_000)).toBe('started');
    expect(await store.begin('e1', 60_000)).toBe('in-progress');
    await store.release('e1');
    expect(await store.begin('e1', 60_000)).toBe('started');
    await store.complete('e1', 60_000);
    expect(await store.begin('e1', 60_000)).toBe('done');
    redis.disconnect();
  });
});
