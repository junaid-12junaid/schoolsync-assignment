'use strict';
/**
 * In-process workers for the build queue in PostgreSQL (build_jobs).
 *
 * - `kick()` after a job is queued starts it at once; a slow poll picks up anything else (jobs
 *   queued by another process, or put back by recovery).
 * - Workers claim jobs with FOR UPDATE SKIP LOCKED, so several processes can share the queue.
 * - Jobs whose worker stopped (no heartbeat) are queued again, up to a few attempts.
 */
const jobsDb = require('../db/jobs');
const { runBuild } = require('../services/builds');

function createJobRunner({ db, logger, concurrency = 2, pollMs = 2000, staleSeconds = 60 }) {
  const log = logger.child({ component: 'jobs' });
  let active = 0;
  let stopped = true;
  let draining = false;
  let timer = null;
  const running = new Set();

  async function drain() {
    if (stopped || draining) return;
    draining = true;
    try {
      while (!stopped && active < concurrency) {
        const job = await jobsDb.claimNext(db);
        if (!job) break;
        active++;
        const p = runBuild({ db, log }, job).finally(() => {
          active--;
          running.delete(p);
          kick();
        });
        running.add(p);
      }
    } catch (err) {
      log.error({ err }, 'could not claim a build job');
    } finally {
      draining = false;
    }
  }

  function kick() {
    if (!stopped) setImmediate(drain);
  }

  async function tick() {
    try {
      const recovered = await jobsDb.recoverStale(db, { staleSeconds });
      if (recovered.length) log.warn({ jobs: recovered }, 'recovered build jobs left running by a stopped worker');
    } catch (err) {
      log.error({ err }, 'could not recover stale build jobs');
    }
    await drain();
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      timer = setInterval(tick, pollMs);
      timer.unref?.();
      tick();
    },
    kick,
    /** Stop claiming jobs and wait for the running ones to finish. */
    async stop() {
      stopped = true;
      clearInterval(timer);
      await Promise.allSettled([...running]);
    },
  };
}

module.exports = { createJobRunner };
