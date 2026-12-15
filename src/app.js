'use strict';
/**
 * The Express application: middleware, routes and the error handler. No listening, no globals:
 * server.js wires it to a pool and a port, and tests can build one against a test database.
 */
const express = require('express');
const { requestContext, tenantScope, errorHandler } = require('./http/middleware');
const { notFound } = require('./http/problem');
const { tenantRoutes } = require('./http/routes');

/**
 * @param {object} deps
 * @param {import('pg').Pool} deps.db
 * @param {import('pino').Logger} deps.logger
 * @param {{kick: () => void}} [deps.jobs] the build job runner; without one, queued builds wait for a worker
 */
function createApp({ db, logger, jobs }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.use(requestContext(logger));
  app.use(express.json({ limit: '1mb' }));

  app.get('/healthz', async (req, res) => {
    await db.query('SELECT 1');
    res.json({ status: 'ok' });
  });

  // Everything under /v1/tenants/{tenant} is scoped to the caller's school group, in one place.
  app.use('/v1/tenants/:tenant', tenantScope(db), tenantRoutes({ db, jobs }));

  app.use((req, res, next) => next(notFound('There is no such endpoint. See openapi.yaml for the API.')));
  app.use(errorHandler());
  return app;
}

module.exports = { createApp };
