# Changelog

## 0.1.0 (unreleased)

- `PublishCache`: in-process LRU in front of a shared store, tag purge, stale-while-revalidate,
  stale-if-error, single-flight loading and a purge fence for in-flight fetches.
- `MemoryStore` and `RedisStore` (atomic Lua write and purge, pub/sub purge notifications).
- Fastify plugin `publishCache` (`app.cachedGet`) and the signed, idempotent `publishWebhook`.
- `LoggingCdnPurger` and `FastlyCdnPurger`.
- Demo article site.
