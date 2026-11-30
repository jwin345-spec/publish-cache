import type { CdnPurger } from './purger.js';

export interface FastlyPurgerOptions {
  serviceId: string;
  apiToken: string;
  /** Soft purge marks objects stale instead of evicting them, so the CDN can still serve
   * them under stale-while-revalidate / stale-if-error. Default true. */
  soft?: boolean;
  baseUrl?: string;
  /** Retries after the first attempt for 429, 5xx and network errors. Default 3. */
  maxRetries?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Per-request timeout. Default 10 s. */
  timeoutMs?: number;
}

export class CdnPurgeError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'CdnPurgeError';
  }
}

/** Fastly accepts at most 256 surrogate keys per bulk purge request. */
const MAX_KEYS_PER_REQUEST = 256;

/**
 * Bulk purge by surrogate key against the Fastly API
 * (`POST /service/{id}/purge` with a `surrogate_keys` body).
 */
export class FastlyCdnPurger implements CdnPurger {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;

  constructor(private readonly options: FastlyPurgerOptions) {
    this.baseUrl = (options.baseUrl ?? 'https://api.fastly.com').replace(/\/+$/, '');
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep =
      options.sleep ??
      ((ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms);
        }));
    this.maxRetries = options.maxRetries ?? 3;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async purgeTags(tags: readonly string[]): Promise<void> {
    for (let i = 0; i < tags.length; i += MAX_KEYS_PER_REQUEST) {
      await this.purgeBatch(tags.slice(i, i + MAX_KEYS_PER_REQUEST));
    }
  }

  private async purgeBatch(keys: string[]): Promise<void> {
    const url = `${this.baseUrl}/service/${encodeURIComponent(this.options.serviceId)}/purge`;
    const headers: Record<string, string> = {
      'fastly-key': this.options.apiToken,
      'content-type': 'application/json',
      accept: 'application/json',
    };
    if (this.options.soft ?? true) headers['fastly-soft-purge'] = '1';
    const body = JSON.stringify({ surrogate_keys: keys });

    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        if (attempt >= this.maxRetries) {
          throw new CdnPurgeError(`Fastly purge failed: ${(error as Error).message}`);
        }
        await this.sleep(backoff(attempt));
        continue;
      }
      if (response.ok) return;
      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable || attempt >= this.maxRetries) {
        throw new CdnPurgeError(
          `Fastly purge failed with HTTP ${response.status}`,
          response.status,
        );
      }
      await this.sleep(retryAfterMs(response) ?? backoff(attempt));
    }
  }
}

function backoff(attempt: number): number {
  return Math.min(250 * 2 ** attempt, 5_000);
}

function retryAfterMs(response: Response): number | undefined {
  const value = response.headers.get('retry-after');
  if (value === null) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, 30_000) : undefined;
}
