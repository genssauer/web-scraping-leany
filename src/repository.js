import { createHash, randomUUID } from 'node:crypto';

function normalize(value) {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en');
}

function makeFingerprint(quote) {
  return createHash('sha256')
    .update(`${normalize(quote.author)}\0${normalize(quote.text)}`)
    .digest('hex');
}

export class QuoteRepository {
  constructor(db) {
    this.db = db;
    this.upsertQuoteTransaction = db.transaction((quote) => this.upsertQuote(quote));
    this.savePageTransaction = db.transaction((id, quotes, progress) => {
      for (const quote of quotes) this.upsertQuote(quote);
      this.addPageProgress(id, progress);
    });
  }

  createRun(now = new Date().toISOString()) {
    const id = randomUUID();
    this.db.prepare('INSERT INTO scraping_runs (id, status, created_at) VALUES (?, ?, ?)')
      .run(id, 'queued', now);
    return this.getRun(id);
  }

  markRunStarted(id, now = new Date().toISOString()) {
    this.db.prepare("UPDATE scraping_runs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'")
      .run(now, id);
    return this.getRun(id);
  }

  addPageProgress(id, { pagesProcessed, recordsFound, recordsUpserted }) {
    this.db.prepare(`
      UPDATE scraping_runs
      SET pages_processed = ?, records_found = ?, records_upserted = ?
      WHERE id = ?
    `).run(pagesProcessed, recordsFound, recordsUpserted, id);
  }

  finishRun(id, status, { pagesProcessed, recordsFound, recordsUpserted }, errors = [], now = new Date().toISOString()) {
    this.db.prepare(`
      UPDATE scraping_runs
      SET status = ?, finished_at = ?, errors_json = ?, pages_processed = ?, records_found = ?, records_upserted = ?
      WHERE id = ?
    `).run(status, now, JSON.stringify(errors), pagesProcessed, recordsFound, recordsUpserted, id);
    return this.getRun(id);
  }

  getRun(id) {
    const row = this.db.prepare('SELECT * FROM scraping_runs WHERE id = ?').get(id);
    return row ? this.mapRun(row) : null;
  }

  mapRun(row) {
    return {
      id: row.id,
      status: row.status,
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      pagesProcessed: row.pages_processed,
      recordsFound: row.records_found,
      recordsUpserted: row.records_upserted,
      errors: JSON.parse(row.errors_json),
    };
  }

  upsertQuote(quote) {
    const now = quote.collectedAt || new Date().toISOString();
    const fingerprint = makeFingerprint(quote);
    this.db.prepare(`
      INSERT INTO authors (name, page_url, first_collected_at, last_collected_at)
      VALUES (@author, @authorUrl, @now, @now)
      ON CONFLICT(name) DO UPDATE SET
        page_url = COALESCE(excluded.page_url, authors.page_url),
        last_collected_at = excluded.last_collected_at
    `).run({
      author: quote.author,
      authorUrl: quote.authorUrl || null,
      now,
    });

    const author = this.db.prepare('SELECT id FROM authors WHERE name = ?').get(quote.author);
    this.db.prepare(`
      INSERT INTO quotes (fingerprint, content, author_id, goodreads_url, first_collected_at, last_collected_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(fingerprint) DO UPDATE SET
        content = excluded.content,
        author_id = excluded.author_id,
        goodreads_url = excluded.goodreads_url,
        last_collected_at = excluded.last_collected_at
    `).run(fingerprint, quote.text, author.id, quote.goodreadsUrl ?? null, now, now);

    const savedQuote = this.db.prepare('SELECT id FROM quotes WHERE fingerprint = ?').get(fingerprint);
    this.db.prepare('DELETE FROM quote_tags WHERE quote_id = ?').run(savedQuote.id);
    for (const name of new Set(quote.tags || [])) {
      this.db.prepare('INSERT INTO tags (name) VALUES (?) ON CONFLICT(name) DO NOTHING').run(name);
      const tag = this.db.prepare('SELECT id FROM tags WHERE name = ?').get(name);
      this.db.prepare('INSERT INTO quote_tags (quote_id, tag_id) VALUES (?, ?) ON CONFLICT DO NOTHING')
        .run(savedQuote.id, tag.id);
    }
    return savedQuote.id;
  }

  saveQuote(quote) {
    return this.upsertQuoteTransaction(quote);
  }

  savePage(id, quotes, progress) {
    this.savePageTransaction(id, quotes, progress);
  }

  getQuote(id) {
    const row = this.db.prepare(`
      SELECT q.id, q.content, q.first_collected_at, q.last_collected_at,
             a.name AS author, a.page_url AS author_url, q.goodreads_url
      FROM quotes q JOIN authors a ON a.id = q.author_id
      WHERE q.id = ?
    `).get(Number(id));
    if (!row) return null;
    const tags = this.db.prepare(`
      SELECT t.name FROM tags t JOIN quote_tags qt ON qt.tag_id = t.id
      JOIN quotes q ON q.id = qt.quote_id WHERE q.id = ? ORDER BY t.name COLLATE NOCASE
    `).all(Number(id)).map((tag) => tag.name);
    return { ...this.mapQuoteRow(row), tags };
  }

  listQuotes({ page = 1, limit = 20, author, tag, q, sort = 'collectedAt', order = 'desc' }) {
    const conditions = [];
    const params = [];
    if (author) {
      conditions.push("normalize_search_text(a.name) LIKE normalize_search_text(?) ESCAPE '\\'");
      params.push(`%${this.escapeLike(author)}%`);
    }
    if (tag) {
      conditions.push(`EXISTS (
        SELECT 1 FROM quote_tags qt JOIN tags t ON t.id = qt.tag_id
        WHERE qt.quote_id = q.id AND normalize_search_text(t.name) = normalize_search_text(?)
      )`);
      params.push(tag);
    }
    if (q) {
      const pattern = `%${this.escapeLike(q)}%`;
      conditions.push(`(
        normalize_search_text(q.content) LIKE normalize_search_text(?) ESCAPE '\\'
        OR normalize_search_text(a.name) LIKE normalize_search_text(?) ESCAPE '\\'
      )`);
      params.push(pattern, pattern);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const total = this.db.prepare(`
      SELECT COUNT(*) AS count FROM quotes q JOIN authors a ON a.id = q.author_id ${where}
    `).get(...params).count;
    const sortColumns = {
      collectedAt: 'q.last_collected_at',
      author: 'a.name COLLATE NOCASE',
      text: 'q.content COLLATE NOCASE',
    };
    const direction = order === 'asc' ? 'ASC' : 'DESC';
    const offset = (page - 1) * limit;
    const rows = this.db.prepare(`
      SELECT q.id, q.content, q.first_collected_at, q.last_collected_at,
             a.name AS author, a.page_url AS author_url, q.goodreads_url,
             (SELECT group_concat(t.name, char(31))
              FROM quote_tags qt JOIN tags t ON t.id = qt.tag_id
              WHERE qt.quote_id = q.id) AS tag_names
      FROM quotes q JOIN authors a ON a.id = q.author_id
      ${where}
      ORDER BY ${sortColumns[sort]} ${direction}, q.id ASC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset);

    return {
      data: rows.map((row) => ({
        ...this.mapQuoteRow(row),
        tags: row.tag_names ? row.tag_names.split(String.fromCharCode(31)) : [],
      })),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    };
  }

  escapeLike(value) {
    return value.replace(/[\\%_]/g, '\\$&');
  }

  mapQuoteRow(row) {
    return {
      id: row.id,
      text: row.content,
      author: row.author,
      tags: [],
      authorUrl: row.author_url,
      goodreadsUrl: row.goodreads_url,
      collectedAt: row.last_collected_at,
      firstCollectedAt: row.first_collected_at,
      lastUpdatedAt: row.last_collected_at,
    };
  }

  healthCheck() {
    return this.db.prepare('SELECT 1 AS ok').get().ok === 1;
  }

  close() {
    this.db.close();
  }
}
