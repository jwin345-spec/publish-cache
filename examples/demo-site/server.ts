/**
 * Demo article site.
 *
 *   npm run demo                      # in-memory shared store
 *   REDIS_URL=redis://localhost:6379 npm run demo
 *
 * Open http://localhost:3000, reload a page and watch `x-cache` go MISS -> HIT, then edit a
 * headline at /cms: the article, its old and new section pages, the author page and the
 * homepage are purged; every other page stays cached.
 */
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { Redis } from 'ioredis';
import {
  LoggingCdnPurger,
  MemoryStore,
  PublishCache,
  SIGNATURE_HEADER,
  signPayload,
  tags,
  type SharedStore,
} from '../../src/index.js';
import { publishCache, publishWebhook, type CachedResponse } from '../../src/fastify.js';
import { RedisStore } from '../../src/redis.js';
import { articles, authorName, authors, originDelay, published, sections } from './content.js';
import { articleList, articlePage, cmsPage, layout } from './views.js';

const PORT = Number(process.env.PORT ?? 3000);
const SECRET = process.env.WEBHOOK_SECRET ?? 'demo-webhook-secret-change-me';

const app = Fastify({ logger: { level: 'info' } });

const store: SharedStore<CachedResponse> = process.env.REDIS_URL
  ? new RedisStore<CachedResponse>({ redis: new Redis(process.env.REDIS_URL) })
  : new MemoryStore<CachedResponse>();
const cache = new PublishCache<CachedResponse>({
  store,
  policy: { ttlMs: 10 * 60_000, staleWhileRevalidateMs: 60_000, staleIfErrorMs: 24 * 3600_000 },
  onEvent: (e) => {
    if (e.type === 'purge' || e.type === 'write-skipped') app.log.info({ cache: e }, e.type);
  },
});
await cache.listen();

await app.register(publishCache, {
  cache,
  bypass: (req) => req.headers.cookie?.includes('preview=1') ?? false,
});
await app.register(publishWebhook, {
  cache,
  cdn: new LoggingCdnPurger((msg) => {
    app.log.info(msg);
  }),
  secret: SECRET,
});

app.cachedGet('/', {}, async () => {
  await originDelay();
  const items = published();
  return {
    body: layout('Home', `<h1>Latest</h1>${articleList(items)}`),
    tags: [tags.homepage, ...items.map((a) => tags.article(a.id))],
  };
});

app.cachedGet<{ Params: { slug: string } }>('/articles/:slug', {}, async (req) => {
  await originDelay();
  const article = published().find((a) => a.slug === req.params.slug);
  if (!article) return { status: 404, body: layout('Not found', '<h1>Not found</h1>'), tags: [] };
  return {
    body: articlePage(article),
    tags: [tags.article(article.id), tags.section(article.section), tags.author(article.authorId)],
  };
});

app.cachedGet<{ Params: { slug: string } }>('/sections/:slug', {}, async (req) => {
  await originDelay();
  const name = sections[req.params.slug];
  if (!name) return { status: 404, body: layout('Not found', '<h1>Not found</h1>'), tags: [] };
  const items = published().filter((a) => a.section === req.params.slug);
  return {
    body: layout(name, `<h1>${name}</h1>${articleList(items)}`),
    tags: [tags.section(req.params.slug), ...items.map((a) => tags.article(a.id))],
  };
});

app.cachedGet<{ Params: { id: string } }>('/authors/:id', {}, async (req) => {
  await originDelay();
  if (!authors.some((a) => a.id === req.params.id)) {
    return { status: 404, body: layout('Not found', '<h1>Not found</h1>'), tags: [] };
  }
  const items = published().filter((a) => a.authorId === req.params.id);
  const name = authorName(req.params.id);
  return {
    body: layout(name, `<h1>${name}</h1>${articleList(items)}`),
    tags: [tags.author(req.params.id), ...items.map((a) => tags.article(a.id))],
  };
});

// ---- A toy CMS. Real CMSes live elsewhere and call the webhook over HTTP. ----

app.addContentTypeParser(
  'application/x-www-form-urlencoded',
  { parseAs: 'string' },
  (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  },
);

app.get('/cms', (_req, reply) => {
  void reply.header('cache-control', 'private, no-store').type('text/html').send(cmsPage(articles));
});

app.post<{ Params: { id: string }; Body: Record<string, string> }>(
  '/cms/articles/:id',
  async (req, reply) => {
    const article = articles.find((a) => a.id === req.params.id);
    if (!article) return reply.code(404).send('no such article');
    const previous = { sections: [article.section], authors: [article.authorId] };
    const wasPublished = article.published;

    const headline = req.body.headline?.trim();
    if (headline) article.headline = headline;
    if (req.body.section && req.body.section in sections) article.section = req.body.section;
    article.published = req.body.published === '1';
    article.updatedAt = new Date().toISOString();

    const type = !article.published
      ? 'article.unpublished'
      : wasPublished
        ? 'article.updated'
        : 'article.published';
    const raw = JSON.stringify({
      id: randomUUID(),
      type,
      article: { id: article.id, sections: [article.section], authors: [article.authorId] },
      previous,
    });
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/publish',
      headers: {
        'content-type': 'application/json',
        [SIGNATURE_HEADER]: signPayload(SECRET, raw, Math.floor(Date.now() / 1000)),
      },
      payload: raw,
    });
    req.log.info({ webhook: res.json<unknown>() }, 'CMS sent publish webhook');
    return reply.redirect('/cms', 303);
  },
);

const shutdown = async (): Promise<void> => {
  await app.close();
  await cache.close();
  await store.close?.();
  process.exit(0);
};
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());

await app.listen({ port: PORT, host: '127.0.0.1' });
