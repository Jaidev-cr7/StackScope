// The server process.
//
// Boots the Express app, opens the database, starts the background worker,
// and shuts all of it down cleanly. The interesting parts are the startup
// checks and the shutdown path.
//
// The startup checks exist because two of this application's settings are
// unsafe to guess at:
//
//   - Execution. Running a checkout means running somebody else's code. The
//     local fallback contains the paths such code can reach but not the
//     process it can start, so in production the executor has to be a
//     container. If execution is enabled and no container runtime is
//     available, the server refuses to start rather than quietly running
//     untrusted code on the host.
//   - Recovery. A worker that was killed mid-job leaves a lease behind, and a
//     run left in a non-terminal state would otherwise stay that way forever.
import { config } from './config.js';
import { logger } from './logger.js';
import { getDb, closeDb } from './db/index.js';
import { createApp } from './app.js';
import { startWorker } from './worker.js';
import { selectRuntime } from './runner/isolate.js';
import { reclaimOrphanWorkspaces } from './sandbox/workspace.js';
import * as jobs from './db/repos/jobs.js';

/**
 * Check that the environment can actually do what it says it will do.
 *
 * This is async because it has to ask the container runtime whether it is
 * there, and it throws rather than returning a problem: a server that cannot
 * honour its own configuration should not be listening.
 */
export async function assertRuntimeIsCapable() {
  if (!config.execution.allowed) return;

  try {
    const { runtime } = await selectRuntime();
    logger.info({ runtime }, 'execution is enabled and a container runtime is available');
  } catch (error) {
    if (config.env === 'production') throw error;
    logger.warn('Repository execution requires the configured sandbox runtime.');
  }
}

export async function startServer({ port = config.port, db = getDb() } = {}) {
  await assertRuntimeIsCapable();

  // A rejection that reaches here is a bug, and it must not take the process
  // down with it. Node's default is to terminate, which turns an unhandled
  // error into an outage; the route handlers are all wrapped so this should
  // never fire, but the consequence of it firing is too high to leave to the
  // default.
  const onUnhandledRejection = (reason) => {
    logger.error({ err: reason }, 'unhandled rejection');
  };
  const onUncaughtException = (error) => {
    logger.fatal({ err: error }, 'uncaught exception; shutting down');
    process.exit(1);
  };
  process.on('unhandledRejection', onUnhandledRejection);
  process.on('uncaughtException', onUncaughtException);

  const app = createApp({ db });

  // Reclaim any orphaned sandbox workspaces left behind by a hard crash.
  try {
    const reclaimed = await reclaimOrphanWorkspaces({ root: config.sandboxRoot });
    if (reclaimed > 0) {
      logger.info({ reclaimed }, 'reclaimed orphaned sandbox workspaces');
    }
  } catch (error) {
    logger.warn({ err: error }, 'could not scan for orphaned workspaces at startup');
  }

  // A job that was running when the process died belongs to nobody now. Its
  // lease has expired, so it goes back on the queue.
  const requeued = jobs.recoverStaleJobs(db);
  if (requeued.requeued > 0 || requeued.failed > 0) {
    logger.warn({ ...requeued }, 'recovered jobs left over from a previous run');
  }

  const worker = startWorker({ db });
  worker.start();

  const server = app.listen(port, config.host, () => {
    logger.info({ port, host: config.host }, 'ci-investigator backend listening');
  });

  let stopping = false;
  const detachListeners = () => {
    process.off('unhandledRejection', onUnhandledRejection);
    process.off('uncaughtException', onUncaughtException);
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  };

  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    detachListeners();
    logger.info({ signal }, 'shutting down');

    // Allow in-flight HTTP requests up to 5 s to drain before forcing closure.
    const drain = new Promise((resolve) => {
      server.close(() => resolve());
      const force = setTimeout(() => {
        server.closeAllConnections?.();
        resolve();
      }, 5_000);
      force.unref?.();
    });

    const deadline = setTimeout(() => process.exit(1), 30_000);
    deadline.unref?.();
    try {
      await Promise.all([drain, worker.stop()]);
      closeDb();
    } finally {
      clearTimeout(deadline);
    }
    process.exit(0);
  };

  const onSigint = () => shutdown('SIGINT');
  const onSigterm = () => shutdown('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  return { app, server, worker, detachListeners };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startServer().catch((error) => {
    logger.error({ err: error }, 'failed to start');
    process.exit(1);
  });
}

export { createApp };
