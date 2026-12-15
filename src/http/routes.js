'use strict';
/**
 * The API routes under /v1/tenants/{tenant}. The router is mounted behind tenantScope, so every
 * handler reads the caller's school group from req.tenantId and never from the path.
 * Handlers are thin: parse, call a service, send. Express 5 passes async errors to errorHandler.
 */
const express = require('express');
const suggestions = require('../services/suggestions');
const builds = require('../services/builds');
const reads = require('../services/reads');
const joins = require('../services/joins');
const activation = require('../services/activation');
const { uuidParam } = require('./validate');

function tenantRoutes({ db, jobs }) {
  const router = express.Router({ mergeParams: true });
  const ctx = (req) => ({ db, jobs, log: req.log });
  /** Pages built as JSON text by PostgreSQL (exact numbers); see services/reads.js. */
  const sendJsonText = (res, text) => res.type('application/json').send(text);

  router.post('/suggestions', async (req, res) => {
    res.status(201).json(await suggestions.submit(ctx(req), req.tenantId, req.body));
  });
  router.get('/suggestions/:suggestion_id', async (req, res) => {
    res.json(await suggestions.get(ctx(req), req.tenantId, uuidParam(req.params.suggestion_id)));
  });
  router.post('/suggestions/:suggestion_id/approve', async (req, res) => {
    res.json(await suggestions.approve(ctx(req), req.tenantId, uuidParam(req.params.suggestion_id), req.body));
  });

  router.get('/datasets/:dataset/versions', async (req, res) => {
    res.json(await reads.listVersions(ctx(req), req.tenantId, req.params.dataset));
  });
  router.get('/datasets/:dataset/versions/:version', async (req, res) => {
    res.json(await reads.getVersion(ctx(req), req.tenantId, req.params.dataset, req.params.version));
  });
  router.post('/datasets/:dataset/versions/:version/activate', async (req, res) => {
    res.json(await activation.activate(ctx(req), req.tenantId, req.params.dataset, req.params.version));
  });
  router.post('/datasets/:dataset/versions/:version/rollback', async (req, res) => {
    res.json(await activation.rollback(ctx(req), req.tenantId, req.params.dataset, req.params.version));
  });

  router.post('/datasets/:dataset/builds', async (req, res) => {
    res.status(202).json(await builds.requestBuild(ctx(req), req.tenantId, req.params.dataset, req.body));
  });
  router.get('/jobs/:job_id', async (req, res) => {
    res.json(await builds.getJob(ctx(req), req.tenantId, uuidParam(req.params.job_id)));
  });

  router.get('/datasets/:dataset/rows', async (req, res) => {
    sendJsonText(res, await reads.rows(ctx(req), req.tenantId, req.params.dataset, req.query));
  });
  router.get('/datasets/:dataset/rejected', async (req, res) => {
    sendJsonText(res, await reads.rejected(ctx(req), req.tenantId, req.params.dataset, req.query));
  });

  router.post('/joins/check', async (req, res) => {
    res.json(await joins.check(ctx(req), req.tenantId, req.body));
  });

  return router;
}

module.exports = { tenantRoutes };
