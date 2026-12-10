import * as cheerio from 'cheerio';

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
  const $ = cheerio.load(html);
  const pageOrigin = new URL(pageUrl).origin;
  const quotes = [];

  $('.quote').each((_, element) => {
    const quote = $(element);
    const text = quote.find('.text').first().text().trim();
    const author = quote.find('.author').first().text().trim();
    const links = quote.find('a[href]').toArray()
      .map((link) => absoluteUrl($(link).attr('href'), pageUrl)).filter(Boolean);
    const authorUrl = links.find((url) => url.origin === pageOrigin && url.pathname.startsWith('/author/'));
    if (!text || !author || !authorUrl) throw new Error('A quote is missing its text, author or author link');

    const goodreadsUrl = links.find((url) => url.hostname === 'goodreads.com' || url.hostname.endsWith('.goodreads.com'));

    quotes.push({
      text,
      author,
      tags: quote.find('.tags a.tag').map((__, tag) => $(tag).text().trim()).get().filter(Boolean),
      authorUrl: authorUrl.href,
      goodreadsUrl: goodreadsUrl?.href ?? null,
      collectedAt,
    });
  });

  if (quotes.length === 0) {
    throw new Error(`No quotes were found in the expected HTML structure at ${new URL(pageUrl).pathname}`);
  }

  const nextLink = $('li.next, a[rel="next"]').first();
  if (!nextLink.length) return { quotes, nextUrl: null };

  const nextHref = nextLink.is('a') ? nextLink.attr('href') : nextLink.find('a').first().attr('href');
  const nextUrl = absoluteUrl(nextHref, pageUrl);
  if (!nextUrl) throw new Error('The next page link is invalid');
  nextUrl.hash = '';
  return { quotes, nextUrl: nextUrl.href };
}

export function parseLoginPage(html) {
  const $ = cheerio.load(html);
  const csrfInput = $('input[name="csrf_token"], input[name="_csrf_token"], input[name="csrf"]')
    .first();
  const csrfName = csrfInput.attr('name');
  const csrfToken = csrfInput.attr('value');
  if (!csrfName || !csrfToken) throw new Error('CSRF token was not found on the login page');
  return { csrfName, csrfToken };
}

export function isAuthenticatedHtml(html) {
  const $ = cheerio.load(html);
  return $('a[href="/logout"], a[href="/logout/"]').length > 0;
}
