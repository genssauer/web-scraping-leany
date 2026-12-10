import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/database.js';
import { QuoteRepository } from '../src/repository.js';

const quote = (overrides = {}) => ({
  text: 'A quote about robust systems.',
  author: 'Ada Lovelace',
  authorUrl: 'https://quotes.test/author/Ada-Lovelace/',
  goodreadsUrl: 'https://www.goodreads.com/quotes',
  tags: ['systems', 'engineering'],
  collectedAt: '2026-12-10T12:00:00.000Z',
  ...overrides,
});

test('upserts the same quote without losing its first collection time', () => {
  const repository = new QuoteRepository(openDatabase(':memory:'));
  try {
    const id = repository.saveQuote(quote());
    const duplicateId = repository.saveQuote(quote({
      author: 'ADA LOVELACE',
      text: '  A quote   about robust systems. ',
      tags: ['revisited', 'Revisited'],
      collectedAt: '2026-12-11T12:00:00.000Z',
    }));
    assert.equal(duplicateId, id);

    const saved = repository.getQuote(id);
    assert.equal(saved.firstCollectedAt, '2026-12-10T12:00:00.000Z');
    assert.equal(saved.lastUpdatedAt, '2026-12-11T12:00:00.000Z');
    assert.deepEqual(saved.tags, ['revisited']);
  } finally {
    repository.close();
  }
});

test('keeps Goodreads links on each quote even for a shared author', () => {
  const repository = new QuoteRepository(openDatabase(':memory:'));
  try {
    const withLink = repository.saveQuote(quote());
    const withoutLink = repository.saveQuote(quote({ text: 'Another quote.', goodreadsUrl: null }));
    assert.equal(repository.getQuote(withLink).goodreadsUrl, quote().goodreadsUrl);
    assert.equal(repository.getQuote(withoutLink).goodreadsUrl, null);
    repository.saveQuote(quote({ goodreadsUrl: null }));
    assert.equal(repository.getQuote(withLink).goodreadsUrl, null);
  } finally {
    repository.close();
  }
});

test('migrates a legacy database without reusing Goodreads links from authors', () => {
  const directory = mkdtempSync(join(tmpdir(), 'quotes-migration-'));
  const path = join(directory, 'legacy.sqlite');
  try {
    const legacyDb = openDatabase(path);
    const legacyRepository = new QuoteRepository(legacyDb);
    const id = legacyRepository.saveQuote(quote());
    legacyDb.exec(`
      ALTER TABLE quotes DROP COLUMN goodreads_url;
      ALTER TABLE authors ADD COLUMN goodreads_url TEXT;
      UPDATE authors SET goodreads_url = 'https://www.goodreads.com/author/show/incorrect-link';
    `);
    legacyRepository.close();

    const repository = new QuoteRepository(openDatabase(path));
    try {
      const migrated = repository.getQuote(id);
      assert.equal(migrated.text, quote().text);
      assert.equal(migrated.firstCollectedAt, quote().collectedAt);
      assert.deepEqual(migrated.tags, [...quote().tags].sort());
      assert.equal(migrated.goodreadsUrl, null);

      assert.equal(repository.saveQuote(quote()), id);
      assert.equal(repository.getQuote(id).goodreadsUrl, quote().goodreadsUrl);
    } finally {
      repository.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('filters, paginates and sorts the quote list', () => {
  const repository = new QuoteRepository(openDatabase(':memory:'));
  try {
    repository.saveQuote(quote({ text: 'Zebra systems matter.', author: 'Zed', tags: ['systems'] }));
    repository.saveQuote(quote({ text: 'Alpha systems matter.', author: 'Ada Lovelace', tags: ['systems'] }));
    repository.saveQuote(quote({ text: 'A different thought.', author: 'Grace Hopper', tags: ['history'] }));

    const filtered = repository.listQuotes({ author: 'ada', tag: 'systems', q: 'alpha', page: 1, limit: 10 });
    assert.equal(filtered.pagination.total, 1);
    assert.equal(filtered.data[0].text, 'Alpha systems matter.');

    const sorted = repository.listQuotes({ sort: 'author', order: 'asc', page: 1, limit: 2 });
    assert.equal(sorted.pagination.total, 3);
    assert.deepEqual(sorted.data.map((item) => item.author), ['Ada Lovelace', 'Grace Hopper']);
    assert.equal(sorted.pagination.pages, 2);
  } finally {
    repository.close();
  }
});
