import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LoggingCdnPurger,
  MemoryIdempotencyStore,
  PublishCache,
  SIGNATURE_HEADER,
  signPayload,
  tagsForEvent,
  verifySignature,
  type CdnPurger,
} from '../src/index.js';
import { publishWebhook } from '../src/fastify.js';
import { deferred } from './helpers/entry.js';

const SECRET = 'test-secret-0123456789';
const NOW = Date.parse('2026-01-01T00:00:00Z');
const nowSec = Math.floor(NOW / 1000);

function event(overrides: Record<string, unknown> = {}) {
  return {
    id: 'evt_1',
    type: 'article.updated',
    article: { id: 123, sections: ['style'], authors: ['9'] },
    previous: { sections: ['news'] },
    ...overrides,
  };
}

describe('verifySignature', () => {
  const body = '{"id":"x"}';
  const verify = (header: string | undefined, now = NOW, secrets = [SECRET]) =>
    verifySignature({ secrets, header, rawBody: body, now });

  it('accepts a valid signature, including one from a secret being rotated out', () => {
    expect(verify(signPayload(SECRET, body, nowSec))).toEqual({ ok: true, timestamp: nowSec });
    const old = 'old-secret-0123456789';
    expect(verify(signPayload(old, body, nowSec), NOW, [SECRET, old]).ok).toBe(true);
  });

  it('rejects missing, malformed, wrong-key, tampered and expired signatures', () => {
    expect(verify(undefined)).toEqual({ ok: false, reason: 'missing' });
    expect(verify('garbage')).toEqual({ ok: false, reason: 'malformed' });
    expect(verify(`t=${nowSec},v1=abc`)).toEqual({ ok: false, reason: 'malformed' });
    expect(verify(signPayload('other-secret-0123456789', body, nowSec))).toEqual({
      ok: false,
      reason: 'mismatch',
    });
    expect(
      verifySignature({
        secrets: [SECRET],
        header: signPayload(SECRET, body, nowSec),
        rawBody: '{"id":"y"}',
        now: NOW,
      }),
    ).toEqual({ ok: false, reason: 'mismatch' });
    expect(verify(signPayload(SECRET, body, nowSec - 301))).toEqual({
      ok: false,
      reason: 'expired',
    });
    expect(verify(signPayload(SECRET, body, nowSec + 301))).toEqual({
      ok: false,
      reason: 'expired',
    });
  });
});

describe('tagsForEvent', () => {
  it('maps an update to article, current and previous sections, authors and homepage', () => {
    const tags = tagsForEvent({
      id: 'e',
      type: 'article.updated',
      article: { id: '123', sections: ['style', 'news'], authors: ['9'] },
      previous: { sections: ['news', 'culture'], authors: ['4'] },
    });
    expect(tags).toEqual([
      'article:123',
      'section:style',
      'section:news',
      'section:culture',
      'author:9',
      'author:4',
      'homepage',
    ]);
  });
});

describe('publish webhook route', () => {
  let app: FastifyInstance;
  let cache: PublishCache<string>;
  let cdn: LoggingCdnPurger;
  let idempotency: MemoryIdempotencyStore;

  async function build(cdnPurger: CdnPurger = cdn) {
    app = Fastify();
    await app.register(publishWebhook, {
      cache,
      cdn: cdnPurger,
      secret: SECRET,
      idempotency,
      now: () => NOW,
    });
    await app.ready();
  }

  function send(payload: unknown, opts: { secret?: string; raw?: string } = {}) {
    const raw = opts.raw ?? JSON.stringify(payload);
    return app.inject({
      method: 'POST',
      url: '/webhooks/publish',
      headers: {
        'content-type': 'application/json',
        [SIGNATURE_HEADER]: signPayload(opts.secret ?? SECRET, raw, nowSec),
      },
      payload: raw,
    });
  }

  beforeEach(async () => {
    cache = new PublishCache<string>();
    cdn = new LoggingCdnPurger();
    idempotency = new MemoryIdempotencyStore({ now: () => NOW });
    await cache.get('/articles/123', () =>
      Promise.resolve({ value: 'old', tags: ['article:123', 'section:style'] }),
    );
    await cache.get('/sections/news', () =>
      Promise.resolve({ value: 'news', tags: ['section:news'] }),
    );
    await cache.get('/authors/1', () => Promise.resolve({ value: 'a', tags: ['author:1'] }));
  });

  afterEach(async () => {
    await app.close();
  });

  it('purges the cache layers first, then the CDN, and reports the tags', async () => {
    await build();
    const order: string[] = [];
    const realPurge = cache.purge.bind(cache);
    vi.spyOn(cache, 'purge').mockImplementation((t) => {
      order.push('cache');
      return realPurge(t);
    });
    vi.spyOn(cdn, 'purgeTags').mockImplementation(() => {
      order.push('cdn');
      return Promise.resolve();
    });

    const res = await send(event());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: 'purged',
      eventId: 'evt_1',
      tags: ['article:123', 'section:style', 'section:news', 'author:9', 'homepage'],
    });
    expect(order).toEqual(['cache', 'cdn']);

    const reload = vi.fn(() => Promise.resolve({ value: 'new', tags: ['article:123'] }));
    expect((await cache.get('/articles/123', reload)).value).toBe('new');
    expect((await cache.get('/sections/news', reload)).status).toBe('MISS'); // previous section
    expect((await cache.get('/authors/1', reload)).status).toBe('HIT'); // unrelated
  });

  it('acknowledges a redelivered event without purging again', async () => {
    await build();
    expect((await send(event())).json()).toMatchObject({ status: 'purged' });
    const again = await send(event());
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ status: 'duplicate', eventId: 'evt_1' });
    expect(cdn.calls).toHaveLength(1);
  });

  it('answers 409 to a duplicate that arrives while the first is still purging', async () => {
    const gate = deferred<undefined>();
    const slowCdn: CdnPurger = { purgeTags: () => gate.promise };
    await build(slowCdn);
    // light-my-request is lazy: .then() dispatches the request.
    const first = send(event()).then((r) => r);
    await vi.waitFor(async () => {
      expect((await send(event())).statusCode).toBe(409);
    });
    gate.resolve(undefined);
    expect((await first).statusCode).toBe(200);
    expect((await send(event())).json()).toMatchObject({ status: 'duplicate' });
  });

  it('releases the claim when the CDN purge fails, so the retry is processed', async () => {
    const purgeTags = vi
      .fn<CdnPurger['purgeTags']>()
      .mockRejectedValueOnce(new Error('fastly 503'))
      .mockResolvedValue(undefined);
    await build({ purgeTags });
    const failed = await send(event());
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toMatchObject({ error: 'cdn_purge_failed' });
    const retried = await send(event());
    expect(retried.json()).toMatchObject({ status: 'purged' });
    expect(purgeTags).toHaveBeenCalledTimes(2);
  });

  it('returns 503 and skips the CDN when the cache purge fails', async () => {
    await build();
    vi.spyOn(cache, 'purge').mockRejectedValueOnce(new Error('redis down'));
    const res = await send(event());
    expect(res.statusCode).toBe(503);
    expect(cdn.calls).toHaveLength(0);
    expect((await send(event())).statusCode).toBe(200);
  });

  it('rejects bad signatures before parsing or claiming the event', async () => {
    await build();
    const res = await send(event(), { secret: 'wrong-secret-0123456789' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ reason: 'mismatch' });
    expect(await idempotency.begin('evt_1', 1000)).toBe('started'); // never claimed

    // The signature covers the exact bytes, so an edited body is refused.
    const raw = JSON.stringify(event({ id: 'evt_2' }));
    const tampered = await app.inject({
      method: 'POST',
      url: '/webhooks/publish',
      headers: {
        'content-type': 'application/json',
        [SIGNATURE_HEADER]: signPayload(SECRET, raw, nowSec),
      },
      payload: raw.replace('evt_2', 'evt_3'),
    });
    expect(tampered.statusCode).toBe(401);
  });

  it('rejects invalid JSON and invalid events with 400', async () => {
    await build();
    expect((await send(null, { raw: '{oops' })).json()).toEqual({ error: 'invalid_json' });
    const bad = await send(event({ type: 'article.deleted', article: { id: '' } }));
    expect(bad.statusCode).toBe(400);
    expect(bad.json<{ issues: string[] }>().issues.length).toBeGreaterThan(0);
    expect(cdn.calls).toHaveLength(0);
  });

  it('refuses to start with a short secret', async () => {
    app = Fastify();
    await expect(
      app.register(publishWebhook, { cache, cdn, secret: 'short' }).ready(),
    ).rejects.toThrow('at least 16 characters');
  });
});
