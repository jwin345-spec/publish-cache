import Fastify, { type FastifyInstance } from 'fastify';
import RedisMock from 'ioredis-mock';
import { afterEach, describe, expect, it } from 'vitest';
import { LoggingCdnPurger, PublishCache, SIGNATURE_HEADER, signPayload } from '../src/index.js';
import { publishCache, publishWebhook, type CachedResponse } from '../src/fastify.js';
import { RedisIdempotencyStore, RedisStore } from '../src/redis.js';

const SECRET = 'e2e-secret-0123456789';

/** Two app instances sharing one (mock) Redis, as behind a load balancer. */
async function instance(headline: { text: string }, cdn: LoggingCdnPurger) {
  const redis = new RedisMock();
  const store = new RedisStore<CachedResponse>({ redis });
  const cache = new PublishCache<CachedResponse>({ store });
  await cache.listen();
  const app = Fastify();
  await app.register(publishCache, { cache });
  await app.register(publishWebhook, {
    cache,
    cdn,
    secret: SECRET,
    idempotency: new RedisIdempotencyStore(redis),
  });
  app.cachedGet('/articles/1', {}, () =>
    Promise.resolve({ body: `<h1>${headline.text}</h1>`, tags: ['article:1', 'section:style'] }),
  );
  await app.ready();
  return { app, cache, store, redis };
}

describe('end to end over Redis', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.map((a) => a.close()));
    apps.length = 0;
  });

  it('a publish on one instance invalidates both instances and the CDN', async () => {
    await new RedisMock().flushall();
    const headline = { text: 'Old headline' };
    const cdn = new LoggingCdnPurger();
    const a = await instance(headline, cdn);
    const b = await instance(headline, cdn);
    apps.push(a.app, b.app);

    expect((await a.app.inject('/articles/1')).headers['x-cache']).toBe('MISS');
    expect((await b.app.inject('/articles/1')).headers['x-cache']).toBe('HIT'); // shared layer

    headline.text = 'New headline';
    const raw = JSON.stringify({
      id: 'evt_e2e',
      type: 'article.updated',
      article: { id: '1', sections: ['style'], authors: ['9'] },
    });
    const hook = await a.app.inject({
      method: 'POST',
      url: '/webhooks/publish',
      headers: {
        'content-type': 'application/json',
        [SIGNATURE_HEADER]: signPayload(SECRET, raw, Math.floor(Date.now() / 1000)),
      },
      payload: raw,
    });
    expect(hook.statusCode).toBe(200);
    expect(cdn.calls).toEqual([['article:1', 'section:style', 'author:9', 'homepage']]);

    // Instance B hears about the purge over pub/sub and drops its local copy.
    await expect
      .poll(async () => (await b.app.inject('/articles/1')).body)
      .toBe('<h1>New headline</h1>');
    expect((await a.app.inject('/articles/1')).body).toBe('<h1>New headline</h1>');

    // The same event delivered to the other instance is a duplicate (shared idempotency).
    const dup = await b.app.inject({
      method: 'POST',
      url: '/webhooks/publish',
      headers: {
        'content-type': 'application/json',
        [SIGNATURE_HEADER]: signPayload(SECRET, raw, Math.floor(Date.now() / 1000)),
      },
      payload: raw,
    });
    expect(dup.json()).toMatchObject({ status: 'duplicate' });

    await Promise.all([a.cache.close(), b.cache.close(), a.store.close(), b.store.close()]);
    a.redis.disconnect();
    b.redis.disconnect();
  });
});
