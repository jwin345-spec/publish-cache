const MAX_TAG_LENGTH = 256;
// Surrogate-Key is a space separated header, so tags must be visible ASCII without spaces.
const TAG_PATTERN = /^[\x21-\x7e]+$/;

export class InvalidTagError extends Error {
  constructor(tag: string) {
    super(`Invalid cache tag ${JSON.stringify(tag)}: use 1-${MAX_TAG_LENGTH} visible ASCII chars`);
    this.name = 'InvalidTagError';
  }
}

/** Validate tags and return them de-duplicated, in first-seen order. */
export function normalizeTags(tags: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const tag of tags) {
    if (tag.length === 0 || tag.length > MAX_TAG_LENGTH || !TAG_PATTERN.test(tag)) {
      throw new InvalidTagError(tag);
    }
    out.add(tag);
  }
  return [...out];
}

/** Helpers for the tag vocabulary used by the publish webhook and the demo site. */
export const tags = {
  article: (id: string | number): string => `article:${id}`,
  section: (slug: string): string => `section:${slug}`,
  author: (id: string | number): string => `author:${id}`,
  homepage: 'homepage',
} as const;
