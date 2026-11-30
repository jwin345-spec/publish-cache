/** A stand-in for the CMS database. */

export interface Author {
  id: string;
  name: string;
}

export interface Article {
  id: string;
  slug: string;
  headline: string;
  dek: string;
  body: string;
  section: string;
  authorId: string;
  published: boolean;
  updatedAt: string;
}

export const sections: Record<string, string> = {
  style: 'Style',
  culture: 'Culture',
  news: 'News',
};

export const authors: Author[] = [
  { id: '9', name: 'Rae Okafor' },
  { id: '12', name: 'Sam Lindqvist' },
];

export const articles: Article[] = [
  {
    id: '101',
    slug: 'the-return-of-the-trench-coat',
    headline: 'The return of the trench coat',
    dek: 'Why a 100-year-old design keeps coming back.',
    body: 'Every autumn the trench coat reappears in shop windows...',
    section: 'style',
    authorId: '9',
    published: true,
    updatedAt: new Date().toISOString(),
  },
  {
    id: '102',
    slug: 'a-week-of-small-concerts',
    headline: 'A week of small concerts',
    dek: 'Seven nights, seven rooms under 200 capacity.',
    body: 'The best shows this week fit in a living room...',
    section: 'culture',
    authorId: '12',
    published: true,
    updatedAt: new Date().toISOString(),
  },
  {
    id: '103',
    slug: 'city-council-passes-bike-plan',
    headline: 'City council passes bike lane plan',
    dek: 'Forty kilometres of protected lanes by 2028.',
    body: 'After two years of debate the council voted 9 to 4...',
    section: 'news',
    authorId: '9',
    published: true,
    updatedAt: new Date().toISOString(),
  },
];

export const published = (): Article[] => articles.filter((a) => a.published);
export const authorName = (id: string): string => authors.find((a) => a.id === id)?.name ?? id;

/** Simulated slow origin: a database query plus template rendering. */
export const originDelay = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 250);
  });
