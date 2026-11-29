/** Purges CDN objects by surrogate key. */
export interface CdnPurger {
  purgeTags(tags: readonly string[]): Promise<void>;
}

/** Records purges and optionally logs them. For development, demos and tests. */
export class LoggingCdnPurger implements CdnPurger {
  readonly calls: string[][] = [];

  constructor(private readonly log?: (message: string) => void) {}

  purgeTags(tags: readonly string[]): Promise<void> {
    this.calls.push([...tags]);
    this.log?.(`CDN purge: ${tags.join(' ')}`);
    return Promise.resolve();
  }
}
