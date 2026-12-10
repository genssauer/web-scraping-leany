import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { buildApp } from '../src/app.js';
import { openDatabase } from '../src/database.js';
import { QuoteRepository } from '../src/repository.js';
import { ScrapingQueue } from '../src/scraping-queue.js';
import { AuthenticatedScraper } from '../src/scraper/authenticated-scraper.js';

const logger = { info() {}, error() {} };

async function waitForRun(app, statusUrl) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = await app.inject({ method: 'GET', url: statusUrl });
    const run = status.json();
    if (run.status === 'completed' || run.status === 'failed') return run;
    await delay(20);
  }
  assert.fail('Scraping run did not finish');
}

test('serves health, validates filters and reports completed background runs', async () => {
  const repository = new QuoteRepository(openDatabase(':memory:'));
  const scraper = {
    async scrape(onPage) {
      const quotes = [{
        text: 'An API test quote.',
        author: 'Test Author',
        authorUrl: 'https://quotes.test/author/Test-Author/',
        goodreadsUrl: null,
        tags: ['testing'],
        collectedAt: '2026-12-10T12:00:00.000Z',
      }];
      const recordsUpserted = await onPage({ quotes, pagesProcessed: 1, recordsFound: 1 });
      return { pagesProcessed: 1, recordsFound: 1, recordsUpserted };
    },
  };
  const queue = new ScrapingQueue({ repository, scraper, logger });
  const app = await buildApp({ repository, queue, logger: false });

  try {
    const health = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), { status: 'ok', database: 'ok' });

    const invalid = await app.inject({ method: 'GET', url: '/quotes?limit=1000' });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().error, 'VALIDATION_ERROR');
    assert.equal((await app.inject('/quotes?page=1e20')).statusCode, 400);
    assert.equal((await app.inject('/quotes/9007199254740993')).statusCode, 400);
    const invalidJson = await app.inject({
      method: 'POST',
      url: '/scraping',
      headers: { 'content-type': 'application/json' },
      payload: '{',
    });
    assert.equal(invalidJson.statusCode, 400);
    assert.equal(invalidJson.json().error, 'VALIDATION_ERROR');
    const unsupported = await app.inject({
      method: 'POST',
      url: '/scraping',
      headers: { 'content-type': 'application/xml' },
      payload: '<request/>',
    });
    assert.equal(unsupported.statusCode, 415);

    const started = await app.inject({ method: 'POST', url: '/scraping' });
    assert.equal(started.statusCode, 202);
    assert.equal(started.json().status, 'queued');

    const run = await waitForRun(app, started.json().statusUrl);
    assert.equal(run.status, 'completed');
    assert.equal(run.pagesProcessed, 1);
    assert.equal(run.recordsFound, 1);
    assert.equal(run.recordsUpserted, 1);

    const quotes = await app.inject({ method: 'GET', url: '/quotes?author=test&tag=testing&q=API' });
    assert.equal(quotes.statusCode, 200);
    assert.equal(quotes.json().pagination.total, 1);
    assert.deepEqual(quotes.json().data[0].tags, ['testing']);

    const quoteId = quotes.json().data[0].id;
    const quoteDetail = await app.inject({ method: 'GET', url: `/quotes/${quoteId}` });
    assert.equal(quoteDetail.json().text, 'An API test quote.');
    assert.equal((await app.inject({ method: 'GET', url: '/quotes/9999' })).statusCode, 404);

    const docs = await app.inject({ method: 'GET', url: '/docs/json' });
    assert.equal(docs.statusCode, 200);
    assert.equal(docs.json().info.title, 'Web Scraping API');
    assert.deepEqual(docs.json().servers, [{ url: '/' }]);
  } finally {
    await app.close();
    repository.close();
  }
});

test('matches Unicode case and equivalent accents in quote filters and search', async () => {
  const repository = new QuoteRepository(openDatabase(':memory:'));
  const app = await buildApp({ repository, queue: { enqueue() {} }, logger: false });
  try {
    const id = repository.saveQuote({ text: 'Ótima citação. 100% certa.', author: 'Émile Zola', tags: ['Ética'] });
    repository.saveQuote({ text: 'Otima citacao. 1000 certezas.', author: 'Emile Zola', tags: ['Etica'] });

    for (const filters of [
      { author: 'Émile' },
      { author: 'e\u0301mile' },
      { tag: 'ética' },
      { q: 'ótima' },
      { q: 'émile' },
      { q: '100%' },
    ]) {
      const response = await app.inject(`/quotes?${new URLSearchParams(filters)}`);
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json().data.map((quote) => quote.id), [id]);
    }
  } finally {
    await app.close();
    repository.close();
  }
});

test('reports recovered errors, exhausted retries and pagination loops in the run history', async () => {
  const renderPage = (text, next = '') => `<a href="/logout">Logout</a>
    <div class="quote"><span class="text">${text}</span><small class="author">Author</small>
      <a href="/author/Author/">About</a>
    </div>
    ${next && `<li class="next"><a href="${next}">Next</a></li>`}`;
  let scenario;
  let pageRequests;
  const upstream = createServer((request, response) => {
    if (request.url === '/login') {
      return response.end(request.method === 'GET' ? '<input name="csrf_token" value="fresh">' : 'ok');
    }
    if (request.url === '/') return response.end(renderPage('First quote', '/page/2/'));
    if (request.url === '/alias') return response.writeHead(302, { Location: '/#top' }).end();
    if (request.url === '/page/2/') {
      pageRequests += 1;
      if (scenario === 'exhausted' || (scenario === 'recovered' && pageRequests === 1)) {
        return response.writeHead(503).end('Temporary failure');
      }
      return response.end(renderPage('Second quote', scenario === 'loop' ? '/alias' : ''));
    }
    response.writeHead(404).end();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const repository = new QuoteRepository(openDatabase(':memory:'));
  const scraper = new AuthenticatedScraper({
    baseUrl: `http://127.0.0.1:${upstream.address().port}`,
    username: 'test',
    password: 'test',
    delayMs: 0,
    retries: 1,
  });
  const queue = new ScrapingQueue({ repository, scraper, logger });
  const app = await buildApp({ repository, queue, logger: false });
  try {
    for (const expected of [
      { scenario: 'recovered', status: 'completed', counts: 2, errors: ['EXTERNAL_REQUEST_RETRIED'], requests: 2 },
      { scenario: 'exhausted', status: 'failed', counts: 1, errors: ['EXTERNAL_REQUEST_RETRIED', 'PAGE_UNAVAILABLE'], requests: 2 },
      { scenario: 'loop', status: 'failed', counts: 2, errors: ['PAGINATION_LOOP'], requests: 1 },
    ]) {
      scenario = expected.scenario;
      pageRequests = 0;
      const started = await app.inject({ method: 'POST', url: '/scraping' });
      const run = await waitForRun(app, started.json().statusUrl);
      assert.equal(run.status, expected.status, scenario);
      assert.equal(run.pagesProcessed, expected.counts, scenario);
      assert.equal(run.recordsFound, expected.counts, scenario);
      assert.equal(run.recordsUpserted, expected.counts, scenario);
      assert.deepEqual(run.errors.map((error) => error.code), expected.errors, scenario);
      assert.equal(pageRequests, expected.requests, scenario);
      if (scenario !== 'loop') {
        assert.equal(run.errors[0].status, 503);
        assert.equal(run.errors[0].attempt, 1);
        assert.ok(run.errors[0].at);
      }
    }
    const quotes = (await app.inject('/quotes')).json();
    assert.equal(quotes.pagination.total, 2);
  } finally {
    await app.close();
    repository.close();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('rolls back a failed page and preserves the counts and data from earlier pages', async () => {
  const db = openDatabase(':memory:');
  db.exec(`
    CREATE TRIGGER reject_quote BEFORE INSERT ON quotes
    WHEN NEW.content = 'Rejected'
    BEGIN SELECT RAISE(ABORT, 'Simulated write failure'); END;
  `);
  const repository = new QuoteRepository(db);
  const quote = (text) => ({ text, author: 'Test Author', tags: ['testing'] });
  const scraper = {
    async scrape(onPage) {
      await onPage({ quotes: [quote('Saved')], pagesProcessed: 1, recordsFound: 1 });
      await onPage({ quotes: [quote('Rolled back'), quote('Rejected')], pagesProcessed: 2, recordsFound: 3 });
    },
  };
  const queue = new ScrapingQueue({ repository, scraper, logger });
  const app = await buildApp({ repository, queue, logger: false });
  try {
    const started = await app.inject({ method: 'POST', url: '/scraping' });
    const run = await waitForRun(app, started.json().statusUrl);
    assert.equal(run.status, 'failed');
    assert.equal(run.pagesProcessed, 1);
    assert.equal(run.recordsFound, 3);
    assert.equal(run.recordsUpserted, 1);
    assert.equal(run.errors[0].code, 'PERSISTENCE_FAILED');

    const quotes = (await app.inject('/quotes')).json();
    assert.deepEqual(quotes.data.map((item) => item.text), ['Saved']);
  } finally {
    await app.close();
    repository.close();
  }
});

test('returns 404 for an unknown scraping execution', async () => {
  const repository = new QuoteRepository(openDatabase(':memory:'));
  const app = await buildApp({ repository, queue: { enqueue() {} }, logger: false });
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/scraping/00000000-0000-4000-8000-000000000000',
    });
    assert.equal(response.statusCode, 404);
  } finally {
    await app.close();
    repository.close();
  }
});
