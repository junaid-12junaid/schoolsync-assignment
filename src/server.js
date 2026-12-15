'use strict';
const config = require('./config').load();
const { createLogger } = require('./logger');
const { createPool } = require('./db/pool');
const { createApp } = require('./app');
const { createJobRunner } = require('./jobs/runner');

const logger = createLogger(config.logLevel);
const pool = createPool(config);
pool.on('error', (err) => logger.error({ err }, 'idle database client error'));

const jobs = createJobRunner({ db: pool, logger, concurrency: config.buildWorkers });
jobs.start();

const server = createApp({ db: pool, logger, jobs }).listen(config.port, config.host, () => {
  logger.info({ port: config.port }, `SchoolSync listening on http://localhost:${config.port}`);
});

function shutdown(signal) {
  logger.info({ signal }, 'shutting down');
  // Stop taking requests, let running builds finish (their transaction commits or rolls back), then exit.
  server.close(() => jobs.stop().then(() => pool.end()).finally(() => process.exit(0)));
  setTimeout(() => process.exit(1), 60_000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
