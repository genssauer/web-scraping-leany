import { selectAll, selectOne } from 'css-select';
import { DomUtils, parseDocument } from 'htmlparser2';

function readText(element) {
  return element ? DomUtils.textContent(element).trim() : '';
}

function absoluteUrl(href, baseUrl) {
  if (!href) return null;
  try {
    const url = new URL(href, baseUrl);
    return ['http:', 'https:'].includes(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

export function parseQuotePage(html, pageUrl, collectedAt = new Date().toISOString()) {
  const document = parseDocument(html);
  const pageOrigin = new URL(pageUrl).origin;

  const quotes = selectAll('.quote', document).map((quote) => {
    const text = readText(selectOne('.text', quote));
    const author = readText(selectOne('.author', quote));
    const links = selectAll('a[href]', quote)
      .map((link) => absoluteUrl(link.attribs.href, pageUrl)).filter(Boolean);
    const authorUrl = links.find((url) => url.origin === pageOrigin && url.pathname.startsWith('/author/'));
    if (!text || !author || !authorUrl) throw new Error('A quote is missing its text, author or author link');

    const goodreadsUrl = links.find((url) => url.hostname === 'goodreads.com' || url.hostname.endsWith('.goodreads.com'));

    return {
      text,
      author,
      tags: selectAll('.tags a.tag', quote).map(readText).filter(Boolean),
      authorUrl: authorUrl.href,
      goodreadsUrl: goodreadsUrl?.href ?? null,
      collectedAt,
    };
  });

  if (quotes.length === 0) {
    throw new Error(`No quotes were found in the expected HTML structure at ${new URL(pageUrl).pathname}`);
  }

  const next = selectOne('li.next, a[rel="next"]', document);
  if (!next) return { quotes, nextUrl: null };

  const nextLink = next.name === 'a' ? next : selectOne('a', next);
  const nextUrl = absoluteUrl(nextLink?.attribs.href, pageUrl);
  if (!nextUrl) throw new Error('The next page link is invalid');
  nextUrl.hash = '';
  return { quotes, nextUrl: nextUrl.href };
}

export function parseLoginPage(html) {
  const document = parseDocument(html);
  const csrfInput = selectOne('input[name="csrf_token"], input[name="_csrf_token"], input[name="csrf"]', document);
  const csrfName = csrfInput?.attribs.name;
  const csrfToken = csrfInput?.attribs.value;
  if (!csrfName || !csrfToken) throw new Error('CSRF token was not found on the login page');
  return { csrfName, csrfToken };
}

export function isAuthenticatedHtml(html) {
  return Boolean(selectOne('a[href="/logout"], a[href="/logout/"]', parseDocument(html)));
}
