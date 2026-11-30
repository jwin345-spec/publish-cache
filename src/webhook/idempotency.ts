/**
 * Tracks webhook event ids so a redelivered event is not processed twice.
 *
 * `begin` atomically claims an id. A claim held by a crashed handler expires after
 * `lockTtlMs`, so the CMS's next retry can process it.
 */
export type BeginResult = 'started' | 'in-progress' | 'done';

export interface IdempotencyStore {
  begin(eventId: string, lockTtlMs: number): Promise<BeginResult>;
  /** Mark the event processed. Redeliveries within `ttlMs` are acknowledged as duplicates. */
  complete(eventId: string, ttlMs: number): Promise<void>;
  /** Drop a claim after a failure so a retry can run. */
  release(eventId: string): Promise<void>;
}

export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly records = new Map<
    string,
    { state: 'in-progress' | 'done'; expiresAt: number }
  >();
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  begin(eventId: string, lockTtlMs: number): Promise<BeginResult> {
    const now = this.now();
    if (this.records.size >= 10_000) this.sweep(now);
    const record = this.records.get(eventId);
    if (record && record.expiresAt > now) return Promise.resolve(record.state);
    this.records.set(eventId, { state: 'in-progress', expiresAt: now + lockTtlMs });
    return Promise.resolve('started');
  }

  complete(eventId: string, ttlMs: number): Promise<void> {
    this.records.set(eventId, { state: 'done', expiresAt: this.now() + ttlMs });
    return Promise.resolve();
  }

  release(eventId: string): Promise<void> {
    this.records.delete(eventId);
    return Promise.resolve();
  }

  private sweep(now: number): void {
    for (const [id, record] of this.records) if (record.expiresAt <= now) this.records.delete(id);
  }
}
