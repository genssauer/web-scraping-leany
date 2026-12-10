import { ScraperError } from './scraper/authenticated-scraper.js';

function describeRunError(error) {
  if (error instanceof ScraperError) return { code: error.code, message: error.message };
  if (error?.code?.startsWith('SQLITE_')) {
    return { code: 'PERSISTENCE_FAILED', message: 'Could not persist scraping data or execution status.' };
  }
  return { code: 'SCRAPING_FAILED', message: 'An unexpected scraping error occurred.' };
}

export class ScrapingQueue {
  constructor({ repository, scraper, logger }) {
    this.repository = repository;
    this.scraper = scraper;
    this.logger = logger;
    this.pending = [];
    this.running = false;
  }

  enqueue(runId) {
    this.pending.push(runId);
    if (!this.running) {
      this.running = true;
      setImmediate(() => this.drain());
    }
  }

  async drain() {
    while (this.pending.length > 0) {
      const id = this.pending.shift();
      const startedAt = Date.now();
      let progress = { pagesProcessed: 0, recordsFound: 0, recordsUpserted: 0 };
      const errors = [];
      try {
        this.repository.markRunStarted(id);
        this.logger.info({ runId: id }, 'Scraping run started');
        const result = await this.scraper.scrape(async ({ quotes, pagesProcessed, recordsFound }) => {
          progress = { ...progress, recordsFound };
          const savedProgress = { pagesProcessed, recordsFound, recordsUpserted: progress.recordsUpserted + quotes.length };
          this.repository.savePage(id, quotes, savedProgress);
          progress = savedProgress;
          this.logger.info({ runId: id, ...progress }, 'Scraping page processed');
          return quotes.length;
        }, { runId: id, onRetry: (event) => errors.push(event) });
        this.repository.finishRun(id, 'completed', result, errors);
        this.logger.info({ runId: id, durationMs: Date.now() - startedAt, ...result }, 'Scraping run completed');
      } catch (error) {
        const safeError = { ...describeRunError(error), at: new Date().toISOString() };
        try {
          this.repository.finishRun(id, 'failed', progress, [...errors, safeError]);
        } catch {
          this.logger.error({ runId: id }, 'Could not persist the failed scraping run status');
        }
        this.logger.error({ runId: id, code: safeError.code, durationMs: Date.now() - startedAt }, 'Scraping run failed');
      }
    }
    this.running = false;
  }
}

