import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS authors (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    page_url TEXT,
    first_collected_at TEXT NOT NULL,
    last_collected_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS quotes (
    id INTEGER PRIMARY KEY,
    fingerprint TEXT NOT NULL UNIQUE,
    content TEXT NOT NULL,
    author_id INTEGER NOT NULL REFERENCES authors(id) ON DELETE CASCADE,
    goodreads_url TEXT,
    first_collected_at TEXT NOT NULL,
    last_collected_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE
  );

  CREATE TABLE IF NOT EXISTS quote_tags (
    quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (quote_id, tag_id)
  );

  CREATE TABLE IF NOT EXISTS scraping_runs (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    pages_processed INTEGER NOT NULL DEFAULT 0,
    records_found INTEGER NOT NULL DEFAULT 0,
    records_upserted INTEGER NOT NULL DEFAULT 0,
    errors_json TEXT NOT NULL DEFAULT '[]'
  );

  CREATE INDEX IF NOT EXISTS idx_quotes_author_id ON quotes(author_id);
  CREATE INDEX IF NOT EXISTS idx_quote_tags_tag_id ON quote_tags(tag_id);
  CREATE INDEX IF NOT EXISTS idx_runs_created_at ON scraping_runs(created_at DESC);
`;

export function openDatabase(path = './data/scraper.sqlite') {
  if (path !== ':memory:') mkdirSync(dirname(resolve(path)), { recursive: true });
  const db = new Database(path);
  db.function('normalize_search_text', { deterministic: true }, (value) => value.normalize('NFC').toLowerCase().normalize('NFC'));
  db.pragma('foreign_keys = ON');
  if (path !== ':memory:') db.pragma('journal_mode = WAL');
  db.transaction(() => {
    db.exec(SCHEMA);
    if (!db.pragma('table_info(quotes)').some((column) => column.name === 'goodreads_url')) {
      db.exec('ALTER TABLE quotes ADD COLUMN goodreads_url TEXT');
    }
  }).immediate();
  db.prepare(`
    UPDATE scraping_runs
    SET status = 'failed',
        finished_at = ?,
        errors_json = '[{"code":"PROCESS_RESTARTED","message":"The process restarted before this run completed."}]'
    WHERE status IN ('queued', 'running')
  `).run(new Date().toISOString());
  return db;
}
