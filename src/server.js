import { loadConfig } from './config.js';
import { openDatabase } from './database.js';
import { QuoteRepository } from './repository.js';
import { AuthenticatedScraper } from './scraper/authenticated-scraper.js';
import { ScrapingQueue } from './scraping-queue.js';
import { buildApp } from './app.js';

const config = loadConfig();
const repository = new QuoteRepository(openDatabase(config.dbPath));
const logger = appLogger();
const app = await buildApp({
  repository,
  queue: new ScrapingQueue({
    repository,
    scraper: new AuthenticatedScraper({ ...config.scraper, logger }),
    logger,
  }),
});

function appLogger() {
  return {
    info: (bindings, message) => app.log.info(bindings, message),
    warn: (bindings, message) => app.log.warn(bindings, message),
    error: (bindings, message) => app.log.error(bindings, message),
  };
}

try {
  await app.listen({ host: config.host, port: config.port });
} catch (error) {
  app.log.error({ err: error }, 'Failed to start API server');
  repository.close();
  process.exitCode = 1;
}

async function shutdown(signal) {
  app.log.info({ signal }, 'Shutting down API server');
  await app.close();
  repository.close();
  process.exit(0);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
