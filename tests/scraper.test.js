import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { AuthenticatedScraper } from '../src/scraper/authenticated-scraper.js';

const page = (text, next = '') => `<!doctype html><html><body>
  <a href="/logout">Logout</a>
  <div class="quote"><span class="text">${text}</span><small class="author">Test Author</small>
    <a href="/author/Test-Author/">(about)</a><div class="tags"><a class="tag">testing</a></div>
  </div>${next}</body></html>`;

async function withSite(handler, run) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test('authenticates with a fresh CSRF token and cookie, then follows all pages', async () => {
  const seen = { loginGet: 0, loginPost: 0, pages: [], sessionValid: true };
  await withSite(async (request, response) => {
    if (request.url === '/login' && request.method === 'GET') {
      seen.loginGet += 1;
      response.writeHead(200, { 'Set-Cookie': 'session=valid; Path=/; HttpOnly' });
      response.end('<form><input type="hidden" name="csrf_token" value="fresh-value"></form>');
      return;
    }
    if (request.url === '/login' && request.method === 'POST') {
      seen.loginPost += 1;
      let body = '';
      for await (const chunk of request) body += chunk;
      const fields = new URLSearchParams(body);
      seen.sessionValid &&= request.headers.cookie?.includes('session=valid') === true;
      seen.sessionValid &&= fields.get('csrf_token') === 'fresh-value';
      seen.sessionValid &&= fields.get('username') === 'scraper-user';
      seen.sessionValid &&= fields.get('password') === 'scraper-password';
      response.writeHead(302, { Location: '/' });
      response.end();
      return;
    }
    if (request.url === '/') {
      seen.sessionValid &&= request.headers.cookie?.includes('session=valid') === true;
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end(page('First quote', '<li class="next"><a href="/page/2/">Next →</a></li>'));
      return;
    }
    if (request.url === '/page/2/') {
      seen.sessionValid &&= request.headers.cookie?.includes('session=valid') === true;
      seen.pages.push(request.url);
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end(page('Second quote', '<li class="next"><a href="/alias">Next →</a></li>'));
      return;
    }
    if (request.url === '/alias') {
      response.writeHead(302, { Location: '/#top' });
      response.end();
      return;
    }
    response.writeHead(404).end();
  }, async (baseUrl) => {
    const collected = [];
    const scraper = new AuthenticatedScraper({
      baseUrl,
      username: 'scraper-user',
      password: 'scraper-password',
      retries: 0,
      delayMs: 0,
    });
    const stats = await scraper.scrape(async (progress) => {
      collected.push(...progress.quotes);
      return progress.quotes.length;
    });

    assert.deepEqual(stats, { pagesProcessed: 2, recordsFound: 2, recordsUpserted: 2 });
    assert.equal(seen.loginGet, 1);
    assert.equal(seen.loginPost, 1);
    assert.equal(seen.sessionValid, true);
    assert.deepEqual(seen.pages, ['/page/2/']);
    assert.deepEqual(collected.map((quote) => quote.text), ['First quote', 'Second quote']);
  });
});

test('rejects public quote pages after the authenticated session expires', async () => {
  let cookieAfterRedirect;
  await withSite((request, response) => {
    if (request.url === '/login' && request.method === 'GET') {
      response.writeHead(200, { 'Set-Cookie': 'session=valid; Path=/' });
      response.end('<form><input name="csrf_token" value="fresh"></form>');
    } else if (request.url === '/login') {
      response.end('ok');
    } else if (request.url === '/') {
      response.end(page('Authenticated quote', '<li class="next"><a href="/page/2/">Next</a></li>'));
    } else if (request.url === '/page/2/') {
      response.writeHead(302, { 'Set-Cookie': 'session=; Path=/; Max-Age=0', Location: '/public' });
      response.end();
    } else {
      cookieAfterRedirect = request.headers.cookie;
      response.end(page('Public quote').replace('<a href="/logout">Logout</a>', '<a href="/login">Login</a>'));
    }
  }, async (baseUrl) => {
    const scraper = new AuthenticatedScraper({ baseUrl, username: 'user', password: 'password', retries: 0, delayMs: 0 });
    const collected = [];
    await assert.rejects(scraper.scrape(({ quotes }) => collected.push(...quotes)), { code: 'SESSION_EXPIRED' });
    assert.deepEqual(collected.map((quote) => quote.text), ['Authenticated quote']);
    assert.equal(cookieAfterRedirect, undefined);
  });
});

test('retries transient HTTP failures with a finite retry count', async () => {
  const seen = { secondPage: 0 };
  await withSite(async (request, response) => {
    if (request.url === '/login' && request.method === 'GET') {
      response.writeHead(200, { 'Set-Cookie': 'session=valid; Path=/' });
      response.end('<input type="hidden" name="csrf_token" value="fresh">');
      return;
    }
    if (request.url === '/login' && request.method === 'POST') {
      response.writeHead(200).end('ok');
      return;
    }
    if (request.url === '/') {
      response.writeHead(200).end(page('First quote', '<li class="next"><a href="/page/2/">Next →</a></li>'));
      return;
    }
    if (request.url === '/page/2/') {
      seen.secondPage += 1;
      if (seen.secondPage === 1) {
        response.writeHead(503).end('temporarily unavailable');
      } else {
        response.writeHead(200).end(page('Second quote'));
      }
      return;
    }
    response.writeHead(404).end();
  }, async (baseUrl) => {
    const scraper = new AuthenticatedScraper({
      baseUrl,
      username: 'user',
      password: 'password',
      retries: 1,
      delayMs: 0,
    });
    const stats = await scraper.scrape();
    assert.equal(stats.pagesProcessed, 2);
    assert.equal(seen.secondPage, 2);
  });
});

test('fails safely when credentials are absent or the session is not authenticated', async () => {
  const missingCredentials = new AuthenticatedScraper({ baseUrl: 'http://127.0.0.1', username: '', password: '' });
  await assert.rejects(missingCredentials.scrape(), { code: 'CREDENTIALS_MISSING' });

  await withSite((request, response) => {
    if (request.url === '/login' && request.method === 'GET') {
      response.writeHead(200).end('<input type="hidden" name="csrf_token" value="fresh">');
    } else if (request.url === '/login') {
      response.writeHead(200).end('login failed');
    } else {
      response.writeHead(200).end('<a href="/login">Login</a>');
    }
  }, async (baseUrl) => {
    const scraper = new AuthenticatedScraper({ baseUrl, username: 'bad', password: 'bad', retries: 0 });
    await assert.rejects(scraper.scrape(), { code: 'AUTHENTICATION_FAILED' });
  });
});
