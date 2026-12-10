import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isAuthenticatedHtml, parseLoginPage, parseQuotePage } from '../src/scraper/parser.js';

const fixture = await readFile(new URL('./fixtures/quote-page.html', import.meta.url), 'utf8');

test('extracts quote fields and resolves relative links', () => {
  const collectedAt = '2026-12-10T12:00:00.000Z';
  const result = parseQuotePage(fixture, 'https://quotes.test/', collectedAt);

  assert.equal(result.quotes.length, 3);
  assert.deepEqual(result.quotes[0], {
    text: '“A thoughtful quote & a pause.”',
    author: 'Ada Lovelace',
    tags: ['ideas', 'logic'],
    authorUrl: 'https://quotes.test/author/Ada-Lovelace/',
    goodreadsUrl: 'https://www.goodreads.com/author/show/1.Ada_Lovelace',
    collectedAt,
  });
  assert.equal(result.quotes[1].goodreadsUrl, 'https://www.goodreads.com/author/show/2.Grace_Hopper');
  assert.equal(result.quotes[2].goodreadsUrl, null);
  assert.equal(result.nextUrl, 'https://quotes.test/page/2/');
});

test('rejects a partially malformed page and a missing next-page URL', () => {
  const missingAuthorLink = fixture.replace('href="/author/Grace-Hopper/"', '');
  assert.throws(() => parseQuotePage(missingAuthorLink, 'https://quotes.test/'), /author link/);
  const invalidNext = fixture.replace('href="/page/2/#top"', '');
  assert.throws(() => parseQuotePage(invalidNext, 'https://quotes.test/'), /next page link/);
});

test('finds the CSRF field name and value from the login page', () => {
  assert.deepEqual(
    parseLoginPage('<form><input type="hidden" name="csrf_token" value="fresh-token"></form>'),
    { csrfName: 'csrf_token', csrfToken: 'fresh-token' },
  );
  assert.throws(() => parseLoginPage('<form><input name="username"></form>'), /CSRF token/);
});

test('recognizes an authenticated page and rejects a login page', () => {
  assert.equal(isAuthenticatedHtml('<a href="/logout">Logout</a>'), true);
  assert.equal(isAuthenticatedHtml('<a href="/login">Login</a>'), false);
  assert.equal(isAuthenticatedHtml('<blockquote>Click Logout when done</blockquote>'), false);
});
