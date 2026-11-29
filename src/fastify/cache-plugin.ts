import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  FastifySchema,
  RouteGenericInterface,
} from 'fastify';
import fp from 'fastify-plugin';
import type { PublishCache } from '../cache.js';
import type { CacheEntry, CachePolicy, CacheStatus } from '../types.js';

/** What the plugin stores per URL. Plain JSON, so it works with the Redis store. */
export interface CachedResponse {
  status: number;
  body: string;
  contentType: string;
  headers: Record<string, string>;
}

/** What a cached route's loader returns. */
export interface CachedRouteResult {
  /** A string is sent as is; anything else is serialised as JSON. */
  body: unknown;
  status?: number;
  contentType?: string;
  headers?: Record<string, string>;
  /** Surrogate keys this page depends on, for example `article:42`, `section:style`. */
  tags: readonly string[];
  policy?: Partial<CachePolicy>;
}

export type CachedRouteLoader<T extends RouteGenericInterface> = (
  request: FastifyRequest<T>,
) => Promise<CachedRouteResult>;

export interface CachedRouteOptions {
  policy?: Partial<CachePolicy>;
  schema?: FastifySchema;
}

export interface PublishCachePluginOptions {
  cache: PublishCache<CachedResponse>;
  /** Header that reports HIT / MISS / STALE / BYPASS. Default `x-cache`. */
  statusHeader?: string;
  /** Default `surrogate-key` (Fastly). */
  surrogateKeyHeader?: string;
  /** `max-age` for browsers. Default 0: browsers revalidate, the CDN holds the copy. */
  browserMaxAgeSec?: number;
  /** Statuses worth caching. Others are served with `no-store` and evict the old entry. */
  cacheableStatuses?: readonly number[];
  /** Skip the cache for a request, for example editors with a preview cookie. */
  bypass?: (request: FastifyRequest) => boolean;
  /** Cache key. Default: path plus query string with parameters sorted. */
  key?: (request: FastifyRequest) => string;
  now?: () => number;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Register a GET route whose response is cached and tagged for purge. */
    cachedGet<T extends RouteGenericInterface = RouteGenericInterface>(
      path: string,
      options: CachedRouteOptions,
      loader: CachedRouteLoader<T>,
    ): void;
  }
}

/** Thrown inside the cache loader for 5xx results so stale-if-error can serve the old copy. */
class OriginResponseError extends Error {
  constructor(readonly response: CachedResponse) {
    super(`Origin responded ${response.status}`);
  }
}

export function defaultCacheKey(request: FastifyRequest): string {
  const url = new URL(request.url, 'http://cache.local');
  url.searchParams.sort();
  return `GET ${url.pathname}${url.search}`;
}

const plugin: FastifyPluginAsync<PublishCachePluginOptions> = async (app, options) => {
  const { cache } = options;
  const statusHeader = options.statusHeader ?? 'x-cache';
  const surrogateHeader = options.surrogateKeyHeader ?? 'surrogate-key';
  const browserMaxAge = options.browserMaxAgeSec ?? 0;
  const cacheable = new Set(options.cacheableStatuses ?? [200, 301, 308]);
  const keyOf = options.key ?? defaultCacheKey;
  const now = options.now ?? (() => Date.now());

  const send = (
    reply: FastifyReply,
    response: CachedResponse,
    status: CacheStatus | 'BYPASS',
    tags: readonly string[],
    entry: CacheEntry<CachedResponse> | undefined,
  ): void => {
    reply.code(response.status).headers(response.headers).type(response.contentType);
    reply.header(statusHeader, status);
    if (tags.length > 0) reply.header(surrogateHeader, tags.join(' '));
    if (entry && status !== 'BYPASS') {
      const sec = (ms: number): number => Math.max(0, Math.round(ms / 1000));
      reply.header(
        'cache-control',
        [
          'public',
          `max-age=${browserMaxAge}`,
          `s-maxage=${sec(entry.freshUntil - entry.storedAt)}`,
          `stale-while-revalidate=${sec(entry.staleWhileRevalidateUntil - entry.freshUntil)}`,
          `stale-if-error=${sec(entry.staleIfErrorUntil - entry.freshUntil)}`,
        ].join(', '),
      );
      reply.header('age', String(Math.max(0, Math.floor((now() - entry.storedAt) / 1000))));
    } else {
      reply.header('cache-control', 'private, no-store');
    }
    void reply.send(response.body);
  };

  app.decorate(
    'cachedGet',
    function cachedGet<T extends RouteGenericInterface>(
      this: FastifyInstance,
      path: string,
      routeOptions: CachedRouteOptions,
      loader: CachedRouteLoader<T>,
    ): void {
      this.get(
        path,
        routeOptions.schema === undefined ? {} : { schema: routeOptions.schema },
        async (request, reply) => {
          const typed = request as unknown as FastifyRequest<T>;
          if (options.bypass?.(request)) {
            const result = await loader(typed);
            send(reply, toResponse(result), 'BYPASS', result.tags, undefined);
            return;
          }
          try {
            const result = await cache.get(
              keyOf(request),
              async () => {
                const loaded = await loader(typed);
                const response = toResponse(loaded);
                if (response.status >= 500) throw new OriginResponseError(response);
                return {
                  value: response,
                  tags: loaded.tags,
                  cacheable: cacheable.has(response.status),
                  ...(loaded.policy === undefined ? {} : { policy: loaded.policy }),
                };
              },
              routeOptions.policy,
            );
            send(reply, result.value, result.status, result.tags, result.entry);
            return;
          } catch (error) {
            if (error instanceof OriginResponseError) {
              send(reply, error.response, 'MISS', [], undefined);
              return;
            }
            reply.header('cache-control', 'private, no-store');
            throw error;
          }
        },
      );
    },
  );
  await Promise.resolve();
};

function toResponse(result: CachedRouteResult): CachedResponse {
  const isString = typeof result.body === 'string';
  return {
    status: result.status ?? 200,
    body: isString ? (result.body as string) : JSON.stringify(result.body),
    contentType:
      result.contentType ?? (isString ? 'text/html; charset=utf-8' : 'application/json'),
    headers: result.headers ?? {},
  };
}

/** Fastify plugin that adds `app.cachedGet(...)`. */
export const publishCache = fp(plugin, { fastify: '5.x', name: 'publish-cache' });
