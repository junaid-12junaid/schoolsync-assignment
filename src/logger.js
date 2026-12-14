'use strict';
/**
 * JSON logs (pino). Each request gets a child logger carrying its request id and school group;
 * the API key header is never written to the logs.
 */
const pino = require('pino');

function createLogger(level = process.env.LOG_LEVEL || 'info') {
  return pino({
    level,
    base: { service: 'schoolsync' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: ['req.headers["x-api-key"]', 'headers["x-api-key"]', 'apiKey'], censor: '[redacted]' },
  });
}

module.exports = { createLogger };
