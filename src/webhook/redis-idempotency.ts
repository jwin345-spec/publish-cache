import type { Redis } from 'ioredis';
import type { BeginResult, IdempotencyStore } from './idempotency.js';

/** {@link IdempotencyStore} on Redis: `SET NX PX` claims, so concurrent deliveries race safely. */
export class RedisIdempotencyStore implements IdempotencyStore {
  constructor(
    private readonly redis: Redis,
    private readonly prefix = 'pc:evt:',
  ) {}

  async begin(eventId: string, lockTtlMs: number): Promise<BeginResult> {
    const key = this.prefix + eventId;
    // Two attempts: the claim we lost may expire between SET NX and GET.
    for (let attempt = 0; attempt < 2; attempt++) {
      const claimed = await this.redis.set(key, 'in-progress', 'PX', lockTtlMs, 'NX');
      if (claimed === 'OK') return 'started';
      const state = await this.redis.get(key);
      if (state === 'done') return 'done';
      if (state === 'in-progress') return 'in-progress';
    }
    return 'in-progress';
  }

  async complete(eventId: string, ttlMs: number): Promise<void> {
    await this.redis.set(this.prefix + eventId, 'done', 'PX', ttlMs);
  }

  async release(eventId: string): Promise<void> {
    await this.redis.del(this.prefix + eventId);
  }
}
