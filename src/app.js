'use strict';
/**
 * The Express application: middleware, routes and the error handler. No listening, no globals:
 * server.js wires it to a pool and a port, and tests can build one against a test database.
 */
const express = require('express');
const { requestContext, tenantScope, errorHandler } = require('./http/middleware');
const { notFound } = require('./http/problem');

function createApp({ db, logger }) {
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
  const tenantRouter = express.Router({ mergeParams: true });
  // Day 2: suggestions, versions, builds, jobs, rows, rejected and joins routes mount here.
  app.use('/v1/tenants/:tenant', tenantScope(db), tenantRouter);

  app.use((req, res, next) => next(notFound('There is no such endpoint. See openapi.yaml for the API.')));
  app.use(errorHandler());
  return app;
}

module.exports = { createApp };
