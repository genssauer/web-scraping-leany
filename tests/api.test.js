import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { buildApp } from '../src/app.js';
import { openDatabase } from '../src/database.js';
import { QuoteRepository } from '../src/repository.js';
import { ScrapingQueue } from '../src/scraping-queue.js';

const logger = { info() {}, error() {} };

async function waitForRun(app, statusUrl) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const status = await app.inject({ method: 'GET', url: statusUrl });
    const run = status.json();
    if (run.status === 'completed' || run.status === 'failed') return run;
    await delay(5);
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
  } finally {
    await app.close();
    repository.close();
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
