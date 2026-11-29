import { z } from 'zod';
import { tags } from '../tags.js';

const id = z.union([z.string().min(1).max(128), z.number().int().nonnegative()]).transform(String);
const slug = z.string().regex(/^[\w.-]{1,128}$/, 'must be a slug');

const articleRef = z.object({
  id,
  sections: z.array(slug).max(50).default([]),
  authors: z.array(id).max(50).default([]),
});

/** A CMS event as received by the publish webhook. */
export const publishEventSchema = z.object({
  /** Unique per delivery attempt group: retries of the same event reuse the id. */
  id: z.string().min(1).max(200),
  type: z.enum(['article.published', 'article.updated', 'article.unpublished']),
  article: articleRef,
  /**
   * The article's sections and authors before this change. Needed when an update moves an
   * article to another section or changes its byline: the old section page still lists it.
   */
  previous: articleRef.omit({ id: true }).partial().optional(),
});

export type PublishEvent = z.infer<typeof publishEventSchema>;

/**
 * The tags a CMS event invalidates: the article page, every section and author listing it
 * appears (or appeared) on, and the homepage.
 */
export function tagsForEvent(event: PublishEvent): string[] {
  const sections = new Set([...event.article.sections, ...(event.previous?.sections ?? [])]);
  const authors = new Set([...event.article.authors, ...(event.previous?.authors ?? [])]);
  return [
    tags.article(event.article.id),
    ...[...sections].map(tags.section),
    ...[...authors].map(tags.author),
    tags.homepage,
  ];
}
