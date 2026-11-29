import type { FastifyPluginAsync } from 'fastify';
import type { CdnPurger } from '../cdn/purger.js';
import { publishEventSchema, tagsForEvent, type PublishEvent } from '../webhook/events.js';
import { MemoryIdempotencyStore, type IdempotencyStore } from '../webhook/idempotency.js';
import { SIGNATURE_HEADER, verifySignature } from '../webhook/signature.js';

export interface PublishWebhookOptions {
  /** Anything with `purge(tags)`, normally a {@link PublishCache}. */
  cache: { purge(tags: Iterable<string>): Promise<number> };
  cdn: CdnPurger;
  /** Shared HMAC secret, or several during a rotation. */
  secret: string | readonly string[];
  /** Default `/webhooks/publish`. */
  path?: string;
  /** Default: in-memory. Use the Redis store when running more than one instance. */
  idempotency?: IdempotencyStore;
  /** Allowed clock skew for the signature timestamp. Default 300 s. */
  toleranceSec?: number;
  /** How long a claim survives a crashed handler. Default 60 s. */
  lockTtlMs?: number;
  /** How long a processed event id is remembered. Default 24 h. */
  dedupeTtlMs?: number;
  /** Override the event to tags mapping. */
  mapEvent?: (event: PublishEvent) => string[];
  now?: () => number;
}

/**
 * POST endpoint for CMS publish events. Register it with `app.register(publishWebhook, ...)`:
 * it is deliberately not wrapped in fastify-plugin, so its raw-body JSON parser stays scoped
 * to this route.
 *
 * Responses: 200 purged or duplicate, 400 bad payload, 401 bad signature, 409 the same event
 * is being processed right now, 502/503 a purge failed (the CMS should retry).
 */
export const publishWebhook: FastifyPluginAsync<PublishWebhookOptions> = async (app, options) => {
  const secrets = typeof options.secret === 'string' ? [options.secret] : [...options.secret];
  if (secrets.length === 0 || secrets.some((s) => s.length < 16)) {
    throw new Error('publishWebhook: each secret must be at least 16 characters');
  }
  const idempotency = options.idempotency ?? new MemoryIdempotencyStore();
  const now = options.now ?? (() => Date.now());
  const lockTtlMs = options.lockTtlMs ?? 60_000;
  const dedupeTtlMs = options.dedupeTtlMs ?? 24 * 60 * 60_000;
  const mapEvent = options.mapEvent ?? tagsForEvent;

  // The HMAC is over the exact bytes sent, so keep the body as a string.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string', bodyLimit: 64 * 1024 },
    (_request, body, done) => {
      done(null, body);
    },
  );

  app.post(options.path ?? '/webhooks/publish', async (request, reply) => {
    const rawBody = typeof request.body === 'string' ? request.body : '';
    const header = request.headers[SIGNATURE_HEADER];
    const verified = verifySignature({
      secrets,
      header: Array.isArray(header) ? header[0] : header,
      rawBody,
      now: now(),
      ...(options.toleranceSec === undefined ? {} : { toleranceSec: options.toleranceSec }),
    });
    if (!verified.ok) {
      request.log.warn({ reason: verified.reason }, 'publish webhook: signature rejected');
      return reply.code(401).send({ error: 'invalid_signature', reason: verified.reason });
    }

    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      return reply.code(400).send({ error: 'invalid_json' });
    }
    const parsed = publishEventSchema.safeParse(json);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'invalid_event',
        issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }
    const event = parsed.data;

    const state = await idempotency.begin(event.id, lockTtlMs);
    if (state === 'done') return reply.send({ status: 'duplicate', eventId: event.id });
    if (state === 'in-progress') {
      return reply.code(409).send({ error: 'in_progress', eventId: event.id });
    }

    const tags = mapEvent(event);
    try {
      // Origin layers first: if the CDN were purged first it could refetch the old page
      // from our cache before we drop it.
      await options.cache.purge(tags);
    } catch (error) {
      await idempotency.release(event.id);
      request.log.error({ err: error, eventId: event.id }, 'publish webhook: cache purge failed');
      return reply.code(503).send({ error: 'cache_purge_failed', eventId: event.id });
    }
    try {
      await options.cdn.purgeTags(tags);
    } catch (error) {
      // Releasing the claim lets the CMS retry; re-purging the cache is harmless.
      await idempotency.release(event.id);
      request.log.error({ err: error, eventId: event.id }, 'publish webhook: CDN purge failed');
      return reply.code(502).send({ error: 'cdn_purge_failed', eventId: event.id });
    }
    await idempotency.complete(event.id, dedupeTtlMs);
    request.log.info({ eventId: event.id, tags }, 'publish webhook: purged');
    return reply.send({ status: 'purged', eventId: event.id, tags });
  });

  await Promise.resolve();
};
