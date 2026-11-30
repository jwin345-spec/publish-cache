# publish-cache

[![CI](https://github.com/jwin345-spec/publish-cache/actions/workflows/ci.yml/badge.svg)](https://github.com/jwin345-spec/publish-cache/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Publish-aware caching for content sites: long cache lifetimes for readers, and an edit shows up
right away because publishing purges exactly the pages that article appears on.

## Why

News and magazine sites are read far more than they are written, so you want article pages
cached for minutes or hours, at the CDN and at the origin. Then an editor fixes a typo in a
headline and the old headline keeps showing on the article, its section front, the author
page and the homepage until each TTL runs out. Short TTLs fix that by giving up most of the
caching. Purging everything on each publish also works, but it throws away the whole cache
many times a day.

The alternative is tag-based invalidation (Fastly calls the tags surrogate keys). Every cached
response records what it depends on (`article:123`, `section:style`, `author:9`, `homepage`).
When the CMS publishes, a webhook turns the event into those tags and purges just the matching
entries, in the origin cache and at the CDN. This library implements that approach and
handles the races it comes with.

## Features

- **Tag-based purge** across every layer: in-process LRU, shared store (Redis or in-memory),
  and the CDN.
- **Layered cache**: a size- and TTL-bounded LRU in front of a shared store. A local copy that
  has gone stale is checked against the shared one before going to the origin, so a refresh
  made by another instance is picked up.
- **Redis store** built on `ioredis`: entry writes and tag purges each run as a single Lua
  script, so they are atomic. Purges are announced over pub/sub so other instances drop their
  in-process copies.
- **stale-while-revalidate**: inside the SWR window the stale copy is served right away and
  one background fetch refreshes it.
- **stale-if-error**: if the origin throws (or a page returns 5xx), the last good copy is
  served for the configured window.
- **Single-flight**: N concurrent misses for a key trigger one origin call. A failure is shared
  with every waiter, and the next request tries again.
- **Purge fence**: an origin fetch that started before a publish cannot write the old content
  back after the purge (see [design decisions](#key-design-decisions-and-trade-offs)).
- **Fastify plugin**: `app.cachedGet(path, options, loader)` caches a GET route and sets
  `Cache-Control` (`s-maxage`, `stale-while-revalidate`, `stale-if-error`), `Surrogate-Key`,
  `Age` and an `x-cache: HIT | MISS | STALE | BYPASS` header. Includes a bypass hook (for
  editor previews), normalised query-string keys, and no caching of 404s or errors.
- **Publish webhook**: HMAC-SHA256 signed with a timestamp (replay window, several secrets for
  rotation), idempotent by event id, maps publish / update / unpublish events to tags,
  including the sections and authors the article had _before_ the edit.
- **CDN purgers**: a `CdnPurger` interface, a logging implementation, and a Fastly bulk
  surrogate-key purger (soft purge, 256-key batching, retries with backoff and
  `Retry-After`).
- A **demo article site** with a toy CMS that shows it working end to end.

## Architecture

```mermaid
flowchart LR
  Reader((Reader)) --> CDN[CDN<br/>caches by Surrogate-Key]
  CDN --> Route["Fastify app.cachedGet()"]
  subgraph Instance[App instance]
    Route --> Cache[PublishCache]
    Cache --> LRU[(In-process LRU)]
    Hook[POST /webhooks/publish] --> Cache
  end
  Cache --> Store[(Shared store<br/>Redis / memory)]
  Cache -. miss, single-flight .-> Origin[Loader: DB + template]
  CMS((CMS)) -- signed event --> Hook
  Hook -- after the origin layers --> Purger[CdnPurger<br/>Fastly / logging]
  Purger --> CDN
  Store -. pub/sub purge .-> Other[Other instances' LRUs]
```

A request for a page goes through these steps:

1. Local LRU. A fresh entry is a HIT.
2. Otherwise the shared store. If it holds a newer copy, that copy is promoted into the LRU.
3. Then freshness decides: fresh is a HIT. Inside SWR the stale copy is served and a background
   refresh starts. Past that, the request waits on the loader, and if the loader fails inside
   the stale-if-error window, the stale copy is served.
4. A loader result is written to the shared store (fenced, see below) and then to the LRU.

A publish goes through these steps:

1. The webhook checks the signature, validates the event and claims its id.
2. It computes the tags and purges the shared store, then the local LRU, then the CDN.
3. The store's pub/sub message makes other instances purge their LRUs.

## Key design decisions and trade-offs

**Purge order: shared store, then local, then CDN.** If the CDN were purged first, its next
request could reach an origin that still had the old page and cache it again. If the local
layer were purged before the shared one, a request in between could copy the old shared entry
back into it.

**Purge fence against in-flight renders.** Say a request starts rendering an article, the
editor publishes a fix, the purge runs, and then the render (which read the old data) finishes
and writes the old page back for its full TTL. To prevent that, every purge increments a
store-wide epoch and records it on each purged tag. A fill reads the epoch before calling the
loader, and the store refuses the write if any of the entry's tags was purged after that epoch.
In Redis this check and the write happen in one Lua script. In-process, the cache also tracks
tags purged while each fetch or shared-store read is in flight. The requester still gets its
response; it just is not cached. Fence markers expire (default 5 minutes), so a fetch slower
than that is not fenced.

**Over-purge rather than under-purge.** In Redis, an entry's key stays in the sets of tags it
no longer carries until those sets expire. Purging such a tag deletes the newer entry too. That
costs an extra origin fetch and never serves stale content. In return, a write never has to
read and clean up the previous entry's tags.

**Origin errors and non-cacheable results are treated differently.** A 5xx (or a thrown error)
falls back to the stale copy. A non-cacheable result such as a 404 removes the existing entry,
so an unpublished article does not live on as stale content.

**Single-flight is per process.** Concurrent misses on one instance coalesce. Across instances,
each instance may fetch once. A distributed lock would remove that, but it adds a round trip
and a failure mode to every miss, and the CDN in front already collapses most requests.

**Webhook idempotency has three states.** The states are `started`, `in-progress` and `done`.
A duplicate that arrives while the first delivery is still purging gets `409`, so the CMS
retries it later. Acknowledging it right away would be wrong if the first attempt then failed.
A failed purge releases the claim, which lets the retry run. Purges are idempotent, so doing
one twice is harmless.

**Local layer TTL cap.** Pub/sub messages can be lost (a dropped connection, for example), so
in-process entries also have a maximum lifetime (`local.maxTtlMs`, default 60 s). That caps how
long another instance can serve a purged page.

## Quickstart

```sh
npm install publish-cache fastify ioredis
```

```ts
import Fastify from 'fastify';
import { Redis } from 'ioredis';
import { FastlyCdnPurger, PublishCache, tags } from 'publish-cache';
import { publishCache, publishWebhook, type CachedResponse } from 'publish-cache/fastify';
import { RedisIdempotencyStore, RedisStore } from 'publish-cache/redis';

const redis = new Redis(process.env.REDIS_URL);
const cache = new PublishCache<CachedResponse>({
  store: new RedisStore({ redis }),
  policy: { ttlMs: 10 * 60_000, staleWhileRevalidateMs: 60_000, staleIfErrorMs: 86_400_000 },
});
await cache.listen(); // drop local copies when another instance purges

const app = Fastify();
await app.register(publishCache, { cache });
await app.register(publishWebhook, {
  cache,
  secret: process.env.WEBHOOK_SECRET!,
  idempotency: new RedisIdempotencyStore(redis),
  cdn: new FastlyCdnPurger({ serviceId: '...', apiToken: process.env.FASTLY_TOKEN! }),
});

app.cachedGet<{ Params: { slug: string } }>('/articles/:slug', {}, async (req) => {
  const article = await db.articleBySlug(req.params.slug);
  if (!article) return { status: 404, body: renderNotFound(), tags: [] };
  return {
    body: renderArticle(article),
    tags: [tags.article(article.id), tags.section(article.section), tags.author(article.authorId)],
  };
});
```

The CMS signs each event as `x-publish-signature: t=<unix>,v1=<hex hmac-sha256 of "t.body">`
(see `signPayload`) and posts:

```json
{
  "id": "evt_8f2c",
  "type": "article.updated",
  "article": { "id": "123", "sections": ["culture"], "authors": ["9"] },
  "previous": { "sections": ["style"] }
}
```

That event purges `article:123 section:culture section:style author:9 homepage`.

The core cache also works without Fastify:

```ts
const result = await cache.get('/feed.json', async () => ({
  value: await buildFeed(),
  tags: ['homepage'],
}));
result.status; // 'HIT' | 'MISS' | 'STALE'
```

### Demo site

```sh
npm install
npm run demo                                  # in-memory store
REDIS_URL=redis://localhost:6379 npm run demo # or a real Redis
```

Open http://localhost:3000 and look at the `x-cache` and `age` headers in the browser's
network tab. Pages take about 250 ms on a MISS (simulated origin) and are instant on a HIT.
Change a headline or section at `/cms`. The article, its old and new section pages, the author
page and the homepage become MISS on the next request. Other pages stay HIT. The server log
shows the webhook and the (logged) CDN purge.

## Running tests

```sh
npm test          # vitest, no Redis or network needed
npm run lint      # eslint (strict type-checked) + prettier
npm run typecheck
npm run build     # tsup: ESM + CJS + .d.ts for ".", "./fastify", "./redis"
```

Redis tests run against `ioredis-mock`, which runs the real Lua scripts. The Fastly purger is
tested with a fake `fetch` and never touches the network. Time-dependent tests (TTL, SWR,
stale-if-error) use fake timers.

The suites cover:

- tag purge across layers
- LRU eviction by count and bytes, and TTL expiry
- SWR and stale-if-error windows
- single-flight under 50 concurrent misses
- the purge fence (in-process and across instances)
- shared-store outages
- webhook signature, replay window, idempotency (duplicate, in-progress, release after failure)
- plugin headers via `fastify.inject`
- an end-to-end run with two app instances sharing one Redis

## Project layout

```
src/
  cache.ts               PublishCache: layering, SWR, stale-if-error, single-flight, purge fence
  lru.ts                 Size/TTL bounded LRU with a tag index
  tags.ts                Tag validation and helpers
  store/memory.ts        In-memory SharedStore
  store/redis.ts         Redis SharedStore (Lua write/purge, pub/sub)
  fastify/cache-plugin.ts  app.cachedGet(), response headers
  fastify/webhook-plugin.ts  POST /webhooks/publish
  webhook/               Signature, event schema and tag mapping, idempotency stores
  cdn/                   CdnPurger, logging and Fastly implementations
  index.ts, fastify.ts, redis.ts   package entry points
examples/demo-site/      Demo article site and toy CMS
test/                    Vitest suites
```

## Limitations and what's not done

- The Redis scripts treat set members as key names, so they need standalone Redis or a cluster
  where all keys share one hash slot (for example a `{pc}:` prefix).
- Scripts are sent with `EVAL` each time rather than cached with `EVALSHA`.
- Bodies are stored as strings (HTML or JSON). Binary responses and streaming are not
  supported. There is no ETag / `304 Not Modified` handling.
- No `Vary` support beyond the cache key function. Pages that differ per user should use
  `bypass`.
- The Fastly purger has only been tested against a fake `fetch`, never the real Fastly API.
  Other CDNs (Cloudflare cache tags, Akamai) would need their own `CdnPurger`.
- Single-flight does not span instances (see trade-offs).
- `MemoryStore` cleans up expired entries lazily. It is meant for tests, demos and single-instance
  use, not as a production cache with millions of keys.
- No metrics exporter. The `onEvent` hook reports hits, misses, purges and store errors so
  you can wire up your own.

## License

[MIT](./LICENSE)
