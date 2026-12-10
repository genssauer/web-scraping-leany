const quoteSortValues = ['collectedAt', 'author', 'text'];
const maxPageSize = 100;
const maxPage = Math.floor(Number.MAX_SAFE_INTEGER / maxPageSize) + 1;

export async function registerRoutes(app, { repository, queue }) {
  app.post('/scraping', {
    schema: {
      summary: 'Start a scraping run',
      tags: ['Scraping'],
      response: {
        202: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            status: { type: 'string', enum: ['queued'] },
            statusUrl: { type: 'string' },
          },
          required: ['id', 'status', 'statusUrl'],
        },
      },
    },
  }, async (_request, reply) => {
    const run = repository.createRun();
    queue.enqueue(run.id);
    return reply.code(202).send({ id: run.id, status: 'queued', statusUrl: `/scraping/${run.id}` });
  });

  app.get('/scraping/:id', {
    schema: {
      summary: 'Get a scraping run status',
      tags: ['Scraping'],
      params: {
        type: 'object',
        properties: { id: { type: 'string', format: 'uuid' } },
        required: ['id'],
      },
    },
  }, async (request, reply) => {
    const run = repository.getRun(request.params.id);
    if (!run) return reply.code(404).send({ error: 'SCRAPING_NOT_FOUND', message: 'Scraping run not found.' });
    return run;
  });

  app.get('/quotes', {
    schema: {
      summary: 'List scraped quotes',
      tags: ['Quotes'],
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          page: { type: 'integer', minimum: 1, maximum: maxPage, default: 1 },
          limit: { type: 'integer', minimum: 1, maximum: maxPageSize, default: 20 },
          author: { type: 'string', minLength: 1, maxLength: 120 },
          tag: { type: 'string', minLength: 1, maxLength: 80 },
          q: { type: 'string', minLength: 1, maxLength: 300 },
          sort: { type: 'string', enum: quoteSortValues, default: 'collectedAt' },
          order: { type: 'string', enum: ['asc', 'desc'], default: 'desc' },
        },
      },
    },
  }, async (request) => repository.listQuotes({
    page: Number(request.query.page || 1),
    limit: Number(request.query.limit || 20),
    author: request.query.author,
    tag: request.query.tag,
    q: request.query.q,
    sort: request.query.sort || 'collectedAt',
    order: request.query.order || 'desc',
  }));

  app.get('/quotes/:id', {
    schema: {
      summary: 'Get a quote by ID',
      tags: ['Quotes'],
      params: {
        type: 'object',
        properties: { id: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } },
        required: ['id'],
      },
    },
  }, async (request, reply) => {
    const quote = repository.getQuote(request.params.id);
    if (!quote) return reply.code(404).send({ error: 'QUOTE_NOT_FOUND', message: 'Quote not found.' });
    return quote;
  });

  app.get('/health', {
    schema: { summary: 'Check application and database availability', tags: ['System'] },
  }, async (_request, reply) => {
    try {
      if (!repository.healthCheck()) throw new Error('Database check failed');
      return { status: 'ok', database: 'ok' };
    } catch {
      return reply.code(503).send({ status: 'unavailable', database: 'unavailable' });
    }
  });
}
