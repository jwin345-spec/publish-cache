import { authorName, sections, type Article } from './content.js';

const escape = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function layout(title: string, content: string): string {
  const nav = Object.entries(sections)
    .map(([slug, name]) => `<a href="/sections/${slug}">${name}</a>`)
    .join(' · ');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} | The Demo Gazette</title>
<style>
  body { font: 17px/1.5 Georgia, serif; max-width: 42rem; margin: 2rem auto; padding: 0 1rem; color: #222; }
  header a, footer a { color: inherit; }
  h1 { line-height: 1.2; }
  .dek { color: #555; font-style: italic; }
  .meta, footer { font: 13px system-ui, sans-serif; color: #777; }
  li { margin: .5rem 0; }
  form { font: 14px system-ui, sans-serif; border: 1px solid #ddd; padding: 1rem; margin: 1rem 0; }
  input[type=text] { width: 100%; }
</style>
</head>
<body>
<header><strong><a href="/">The Demo Gazette</a></strong> · ${nav} · <a href="/cms">CMS</a></header>
<main>${content}</main>
<footer>Rendered by the origin at ${new Date().toISOString()}. Compare with the
<code>x-cache</code> and <code>age</code> response headers.</footer>
</body>
</html>`;
}

export function articleList(items: Article[]): string {
  return `<ul>${items
    .map(
      (a) =>
        `<li><a href="/articles/${a.slug}">${escape(a.headline)}</a>
         <span class="meta">${sections[a.section] ?? a.section} · ${escape(authorName(a.authorId))}</span></li>`,
    )
    .join('')}</ul>`;
}

export function articlePage(a: Article): string {
  return layout(
    a.headline,
    `<article>
      <p class="meta"><a href="/sections/${a.section}">${sections[a.section] ?? a.section}</a></p>
      <h1>${escape(a.headline)}</h1>
      <p class="dek">${escape(a.dek)}</p>
      <p class="meta">By <a href="/authors/${a.authorId}">${escape(authorName(a.authorId))}</a>
        · updated ${a.updatedAt}</p>
      <p>${escape(a.body)}</p>
    </article>`,
  );
}

export function cmsPage(items: Article[]): string {
  const forms = items
    .map(
      (a) => `<form method="post" action="/cms/articles/${a.id}">
        <p class="meta">#${a.id} · <a href="/articles/${a.slug}">view</a></p>
        <label>Headline <input type="text" name="headline" value="${escape(a.headline)}"></label>
        <p><label>Section <select name="section">${Object.entries(sections)
          .map(
            ([slug, name]) =>
              `<option value="${slug}"${slug === a.section ? ' selected' : ''}>${name}</option>`,
          )
          .join('')}</select></label>
        <label><input type="checkbox" name="published" value="1"${a.published ? ' checked' : ''}> Published</label>
        <button>Save and publish</button></p>
      </form>`,
    )
    .join('');
  return layout(
    'CMS',
    `<h1>CMS</h1><p>Saving sends a signed webhook to <code>/webhooks/publish</code>, which purges
    exactly the pages this article appears on.</p>${forms}`,
  );
}
