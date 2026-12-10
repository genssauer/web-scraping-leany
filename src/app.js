import Fastify from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { loggerOptions } from './logger.js';
import { registerRoutes } from './routes.js';

export async function buildApp({ repository, queue, logger = loggerOptions }) {
  const app = Fastify({ logger });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Web Scraping API',
        description: 'Authenticated quote collection and query API.',
        version: '1.0.0',
      },
      servers: [{ url: 'http://localhost:3000' }],
      tags: [
        { name: 'Scraping', description: 'Scraping execution control' },
        { name: 'Quotes', description: 'Collected quote queries' },
        { name: 'System', description: 'Application health' },
      ],
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  await registerRoutes(app, { repository, queue });

  app.setErrorHandler((error, request, reply) => {
    if (error.validation || error.statusCode === 400) {
      return reply.code(400).send({ error: 'VALIDATION_ERROR', message: 'Request parameters are invalid.' });
    }
    if (error.statusCode >= 400 && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ error: 'REQUEST_ERROR', message: 'The request could not be processed.' });
    }
    request.log.error({ err: error }, 'Unhandled request error');
    return reply.code(500).send({ error: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' });
  });

  return app;
}
