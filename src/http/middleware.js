'use strict';
const crypto = require('node:crypto');
const { Problem, notFound, sendProblem } = require('./problem');
const { tenantForKey } = require('../db/apiKeys');

/** A request id (taken from X-Request-Id when it looks sane) and a child logger for every request. */
function requestContext(logger) {
  return (req, res, next) => {
    const incoming = req.get('x-request-id');
    req.id = incoming && /^[\w.-]{1,64}$/.test(incoming) ? incoming : crypto.randomUUID();
    res.set('X-Request-Id', req.id);
    req.log = logger.child({ req_id: req.id });
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      req.log.info({
        tenant: req.tenantId ?? null,
        method: req.method,
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
        ms: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
      }, 'request');
    });
    next();
  };
}

/**
 * The one place a request is tied to a school group (brief rule 17).
 *
 * - No key, or a key we don't know: 401.
 * - A valid key on another group's path: 404, exactly like a dataset that does not exist, so the
 *   answer never confirms that the other group or its data exists.
 * Every handler below reads `req.tenantId`; the {tenant} path value is never used again.
 */
function tenantScope(db) {
  return async (req, res, next) => {
    const key = req.get('x-api-key');
    if (!key) {
      throw new Problem(401, 'unauthorized', 'API key required', 'Send your school group\'s API key in the X-Api-Key header.');
    }
    const tenantId = await tenantForKey(db, key);
    if (!tenantId) {
      throw new Problem(401, 'unauthorized', 'Unknown API key', 'The X-Api-Key header does not match any active key. Check the key and try again.');
    }
    if (req.params.tenant !== tenantId) throw notFound();
    req.tenantId = tenantId;
    req.log = req.log.child({ tenant: tenantId });
    next();
  };
}

/** Last handler: every error becomes problem+json; unexpected ones are logged, never echoed. */
function errorHandler() {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, next) => {
    if (err instanceof Problem) return sendProblem(res, err);
    if (err.type === 'entity.parse.failed') {
      return sendProblem(res, new Problem(400, 'invalid_json', 'Request body is not valid JSON', 'Send a JSON body with Content-Type: application/json.'));
    }
    if (err.type === 'entity.too.large') {
      return sendProblem(res, new Problem(413, 'too_large', 'Request body too large', 'The request body is larger than the service accepts.'));
    }
    (req.log ?? console).error({ err }, 'unhandled error');
    return sendProblem(res, new Problem(500, 'internal', 'Internal error',
      `Something went wrong on our side. Quote request id ${req.id} when you report it.`));
  };
}

module.exports = { requestContext, tenantScope, errorHandler };
