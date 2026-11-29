import type { Redis } from 'ioredis';
import type { CacheEntry } from '../types.js';
import type { PurgeListener, SharedStore, StoreSetOptions } from './types.js';

export interface Codec<V> {
  encode(entry: CacheEntry<V>): string;
  decode(raw: string): CacheEntry<V>;
}

export interface RedisStoreOptions<V> {
  redis: Redis;
  /** Key prefix. Default `pc:`. */
  prefix?: string;
  /** How long a purge fence marker lives. Must exceed your slowest origin fetch. Default 5 min. */
  fenceTtlMs?: number;
  codec?: Codec<V>;
  /** Connection for pub/sub. Default `redis.duplicate()`, created on first subscribe. */
  subscriber?: Redis;
}

/*
 * Layout (prefix "pc:"):
 *   pc:e:<key>    entry payload, with PX = store TTL
 *   pc:t:<tag>    SET of entry keys carrying <tag>; its TTL is stretched to the longest member
 *   pc:f:<tag>    purge fence: the epoch at which <tag> was last purged
 *   pc:epoch      purge counter
 *   pc:purge      pub/sub channel announcing purged tags
 *
 * Both scripts read set members as key names, so this targets standalone Redis (or a cluster
 * where every key shares one hash slot via a prefix like "{pc}:").
 */

// KEYS[1] = entry key, KEYS[2..n+1] = tag sets, KEYS[n+2..2n+1] = fence keys
// ARGV[1] = payload, ARGV[2] = ttl ms, ARGV[3] = notPurgedSince (-1 disables the fence)
const SET_SCRIPT = `
local n = (#KEYS - 1) / 2
local since = tonumber(ARGV[3])
if since >= 0 then
  for i = 1, n do
    local fence = redis.call('GET', KEYS[n + 1 + i])
    if fence and tonumber(fence) > since then return 0 end
  end
end
local ttl = tonumber(ARGV[2])
redis.call('SET', KEYS[1], ARGV[1], 'PX', ttl)
for i = 1, n do
  local tagKey = KEYS[1 + i]
  redis.call('SADD', tagKey, KEYS[1])
  if redis.call('PTTL', tagKey) < ttl then redis.call('PEXPIRE', tagKey, ttl) end
end
return 1
`;

// KEYS[1] = epoch key, KEYS[2..n+1] = tag sets, KEYS[n+2..2n+1] = fence keys
// ARGV[1] = fence ttl ms. Returns { epoch, removed }.
const PURGE_SCRIPT = `
local n = (#KEYS - 1) / 2
local epoch = redis.call('INCR', KEYS[1])
local removed = 0
for i = 1, n do
  local members = redis.call('SMEMBERS', KEYS[1 + i])
  for _, member in ipairs(members) do
    removed = removed + redis.call('DEL', member)
  end
  redis.call('DEL', KEYS[1 + i])
  redis.call('SET', KEYS[n + 1 + i], epoch, 'PX', tonumber(ARGV[1]))
end
return { epoch, removed }
`;

type ScriptedRedis = Redis & {
  pcSet(...args: (string | number)[]): Promise<number>;
  pcPurge(...args: (string | number)[]): Promise<[number, number]>;
};

const jsonCodec = <V>(): Codec<V> => ({
  encode: (entry) => JSON.stringify(entry),
  decode: (raw) => JSON.parse(raw) as CacheEntry<V>,
});

/** {@link SharedStore} on Redis. Writes and purges run as Lua scripts, so each is atomic. */
export class RedisStore<V> implements SharedStore<V> {
  private readonly redis: ScriptedRedis;
  private readonly prefix: string;
  private readonly fenceTtlMs: number;
  private readonly codec: Codec<V>;
  private subscriber: Redis | undefined;
  private readonly ownsSubscriber: boolean;
  private readonly listeners = new Set<PurgeListener>();

  constructor(options: RedisStoreOptions<V>) {
    this.prefix = options.prefix ?? 'pc:';
    this.fenceTtlMs = options.fenceTtlMs ?? 5 * 60_000;
    this.codec = options.codec ?? jsonCodec<V>();
    this.subscriber = options.subscriber;
    this.ownsSubscriber = options.subscriber === undefined;
    const redis = options.redis as ScriptedRedis;
    if (typeof redis.pcSet !== 'function') {
      redis.defineCommand('pcSet', { lua: SET_SCRIPT });
      redis.defineCommand('pcPurge', { lua: PURGE_SCRIPT });
    }
    this.redis = redis;
  }

  private get channel(): string {
    return `${this.prefix}purge`;
  }

  async get(key: string): Promise<CacheEntry<V> | undefined> {
    const raw = await this.redis.get(this.entryKey(key));
    if (raw === null) return undefined;
    try {
      return this.codec.decode(raw);
    } catch {
      // A payload we cannot read (for example after a format change) is just a miss.
      await this.redis.del(this.entryKey(key));
      return undefined;
    }
  }

  async set(key: string, entry: CacheEntry<V>, options: StoreSetOptions): Promise<boolean> {
    const keys = [
      this.entryKey(key),
      ...entry.tags.map((t) => this.tagKey(t)),
      ...entry.tags.map((t) => this.fenceKey(t)),
    ];
    const ttl = Math.max(1, Math.ceil(options.ttlMs));
    const result = await this.redis.pcSet(
      keys.length,
      ...keys,
      this.codec.encode(entry),
      ttl,
      options.notPurgedSince ?? -1,
    );
    return result === 1;
  }

  async delete(key: string): Promise<void> {
    await this.redis.del(this.entryKey(key));
  }

  async purgeTags(tags: readonly string[]): Promise<number> {
    if (tags.length === 0) return 0;
    const keys = [
      this.epochKey(),
      ...tags.map((t) => this.tagKey(t)),
      ...tags.map((t) => this.fenceKey(t)),
    ];
    const [, removed] = await this.redis.pcPurge(keys.length, ...keys, this.fenceTtlMs);
    await this.redis.publish(this.channel, JSON.stringify(tags));
    return removed;
  }

  async purgeEpoch(): Promise<number> {
    const raw = await this.redis.get(this.epochKey());
    return raw === null ? 0 : Number(raw);
  }

  async subscribe(listener: PurgeListener): Promise<() => Promise<void>> {
    this.subscriber ??= this.redis.duplicate();
    const subscriber = this.subscriber;
    if (this.listeners.size === 0) {
      subscriber.on('message', this.onMessage);
      await subscriber.subscribe(this.channel);
    }
    this.listeners.add(listener);
    return async () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        subscriber.off('message', this.onMessage);
        await subscriber.unsubscribe(this.channel);
      }
    };
  }

  async close(): Promise<void> {
    this.listeners.clear();
    if (this.subscriber && this.ownsSubscriber) {
      this.subscriber.disconnect();
      this.subscriber = undefined;
    }
    await Promise.resolve();
  }

  private readonly onMessage = (channel: string, message: string): void => {
    if (channel !== this.channel) return;
    let tags: unknown;
    try {
      tags = JSON.parse(message);
    } catch {
      return;
    }
    if (!Array.isArray(tags) || !tags.every((t) => typeof t === 'string')) return;
    for (const listener of this.listeners) listener(tags);
  };

  private entryKey(key: string): string {
    return `${this.prefix}e:${key}`;
  }
  private tagKey(tag: string): string {
    return `${this.prefix}t:${tag}`;
  }
  private fenceKey(tag: string): string {
    return `${this.prefix}f:${tag}`;
  }
  private epochKey(): string {
    return `${this.prefix}epoch`;
  }
}
