// Tracking a workflow run that has not finished yet.
//
// A GitHub workflow that is still running has no logs to investigate, so
// there is nothing to do but wait. A run in that state is *tracked*: it
// sits in the TRACKING state with a `track_workflow` job that checks back
// periodically.
//
// The rule this module exists to enforce: **a tracked run never stays in
// TRACKING for ever.** The job has an attempt budget, and when the budget is
// spent the run moves to TRACKING_EXPIRED, which says "we waited and it
// never finished" rather than leaving the run in a state that looks like
// work in progress.
import { config } from '../config.js';
import { logger } from '../logger.js';
import * as runs from '../db/repos/runs.js';
import * as events from '../db/repos/events.js';
import * as steps from '../db/repos/steps.js';
import * as jobs from '../db/repos/jobs.js';
import { fromJson } from '../db/repos/helpers.js';
import { requireRepositoryAccess } from '../routes/repositories.js';
import { classifyRun } from '../github/resolve.js';
import { createGitHubClient, GitHubError } from '../github/client.js';

/** How long to wait before checking again. */
export const TRACK_RETRY_DELAY_MS = 30_000;
export const TRACK_MAX_DELAY_MS = 120_000;
export const TRACK_MAX_ATTEMPTS = 180;

/**
 * Check one tracked run.
 *
 * @returns {Promise<{ok: boolean, outcome: 'still_running'|'finished'|'expired'|'failed', error?: Error}>}
 */
export async function trackWorkflowRun(db, { runId, userId, job = null, client = null, signal = null, write = (callback) => db.transaction(callback).immediate() }) {
  signal?.throwIfAborted();
  const run = runs.getRun(db, userId, runId);
  if (!run) {
    const error = new Error('Run not found');
    error.code = 'NOT_FOUND';
    return { ok: false, outcome: 'failed', error };
  }

  if (run.state !== 'TRACKING') return { ok: true, outcome: 'finished' };

  const tracking = fromJson(run.tracking, null);
  if (!tracking?.workflowRunId) {
    // Nothing to track. The run cannot stay in TRACKING.
    write(() => transitionTo(db, { runId, userId, state: 'TRACKING_EXPIRED', title: 'There was nothing to track' }));
    return { ok: true, outcome: 'expired' };
  }

  if (!client && config.github.mode !== 'live') {
    // Without a live connection the run cannot be watched. That is not a
    // failure of the investigation - it is a run that cannot be tracked -
    // and it is reported as an expiry rather than as an error.
    write(() => transitionTo(db, {
      runId,
      userId,
      state: 'TRACKING_EXPIRED',
      title: 'The run could not be tracked because GitHub is not reachable',
    }));
    return { ok: true, outcome: 'expired' };
  }

  const github = client ?? createGitHubClient();

  let workflowRun;
  try {
    if (!client || github.getRepository) {
      const repository = await github.getRepository({ ...tracking, signal });
      signal?.throwIfAborted();
      requireRepositoryAccess(userId, repository);
      if (run.github_repository_id && String(repository.id) !== run.github_repository_id) {
        throw new GitHubError('The original GitHub repository is unavailable.', { code: 'not_found' });
      }
    }
    workflowRun = await github.getWorkflowRun({
      owner: tracking.owner,
      repo: tracking.repo,
      workflowRunId: tracking.workflowRunId,
      instanceId: tracking.instanceId,
      signal,
    });
    signal?.throwIfAborted();
    if (String(workflowRun.id) !== String(tracking.workflowRunId) ||
        (run.github_repository_id && String(workflowRun.repositoryId) !== run.github_repository_id) ||
        (tracking.runAttempt != null && workflowRun.runAttempt !== tracking.runAttempt) ||
        (tracking.headSha && workflowRun.headSha !== tracking.headSha)) {
      write(() => transitionTo(db, {
        runId, userId, state: 'TRACKING_EXPIRED',
        title: 'The selected workflow attempt changed',
        detail: 'Resolve the workflow link again to see its current attempt.',
        errorCode: 'workflow_attempt_changed',
      }));
      return { ok: true, outcome: 'expired' };
    }
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') throw error;
    if (error instanceof GitHubError && (error.code === 'not_found' || error.code === 'forbidden')) {
      write(() => transitionTo(db, {
        runId,
        userId,
        state: 'TRACKING_EXPIRED',
        title: 'The workflow run is no longer available',
        detail: error.message,
      }));
      return { ok: true, outcome: 'expired' };
    }
    return { ok: false, outcome: 'failed', error };
  }

  const status = String(workflowRun.status ?? '').toLowerCase();
  const classification = classifyRun(workflowRun).classification;
  if (classification === 'in_progress') {
    // Still running. The job is retried; when the attempt budget is spent
    // the run is expired rather than left in TRACKING.
    const attempts = job?.attempts ?? 0;
    const maxAttempts = job?.max_attempts ?? TRACK_MAX_ATTEMPTS;
    if (attempts >= maxAttempts) {
      write(() => transitionTo(db, {
        runId,
        userId,
        state: 'TRACKING_EXPIRED',
        title: 'The workflow run did not finish in time',
        detail: `It was still "${status}" after ${attempts} checks.`,
      }));
      return { ok: true, outcome: 'expired' };
    }
    return { ok: true, outcome: 'still_running' };
  }

  return write(() => {
    // It has finished. The run goes back on the queue and is investigated
    // like any other import.
    events.appendEvent(db, {
      runId,
      userId,
      type: 'tracking.updated',
      payload: { status: workflowRun.status ?? null, conclusion: workflowRun.conclusion ?? null },
    });
    steps.addStep(db, {
      runId,
      userId,
      seq: steps.nextSeq(db, runId),
      kind: 'tracking',
      title: 'The workflow run finished',
      detail: `${workflowRun.status ?? 'unknown'}${workflowRun.conclusion ? ` / ${workflowRun.conclusion}` : ''}`,
      status: 'ok',
    });

    const workflow = { workflowStatus: workflowRun.status, workflowConclusion: workflowRun.conclusion, commitSha: workflowRun.headSha };
    if (classification !== 'failed') {
      runs.updateRunState(db, userId, runId, 'COMPLETED', workflow);
      events.appendEvent(db, { runId, userId, type: 'run.completed', payload: { classification } });
      return { ok: true, outcome: 'finished' };
    }
    // Older tracking rows did not pin an attempt at selection. Pin the API
    // response here so the later import still uses the run and commit we saw.
    runs.setTracking(db, userId, runId, {
      ...tracking, runAttempt: workflowRun.runAttempt, headSha: workflowRun.headSha,
    });
    runs.updateRunState(db, userId, runId, 'QUEUED', workflow);
    jobs.enqueue(db, {
      runId,
      kind: 'investigate',
      payload: {
        owner: tracking.owner,
        repo: tracking.repo,
        workflowRunId: tracking.workflowRunId,
        instanceId: tracking.instanceId,
      },
      dedupeKey: `investigate:${runId}`,
    });

    return { ok: true, outcome: 'finished' };
  });
}

function transitionTo(db, { runId, userId, state, title, detail = null, errorCode }) {
  runs.updateRunState(db, userId, runId, state, { errorCode, errorMessage: errorCode ? detail : null });
  events.appendEvent(db, { runId, userId, type: 'tracking.updated', payload: { state } });
  steps.addStep(db, {
    runId,
    userId,
    seq: steps.nextSeq(db, runId),
    kind: 'tracking',
    title,
    detail,
    status: 'ok',
  });
  logger.info({ runId, state }, 'a tracked run left the tracking state');
}

export default trackWorkflowRun;
