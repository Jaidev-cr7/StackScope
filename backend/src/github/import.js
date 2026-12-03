// Importing a real GitHub Actions run.
//
// The import is deliberately narrow: it reads a workflow run, reads the log of
// the job that failed, and downloads the source archive for the commit the
// run was made from. Everything it downloads is treated as untrusted - the
// archive goes through the same two-pass validation as every other archive,
// and the log is scrubbed before it is stored.
//
// The extracted checkout is left in the sandbox root and handed to the worker
// by path, so the worker does not have to know where a checkout came from.
import path from 'node:path';

import { config, githubRegistry } from '../config.js';
import { logger } from '../logger.js';
import { extractStreamTo } from '../security/archive.js';
import { createGitHubClient, GitHubError } from './client.js';
import { parseGitHubUrl, URL_KINDS } from './url.js';
import { classifyRun } from './resolve.js';
import { createWorkspace, removeWorkspace } from '../sandbox/workspace.js';

/**
 * Import a workflow run.
 *
 * @param {object} options
 * @param {string} options.runUrl
 * @param {string} [options.jobId]     the job to import, when the link named one
 * @param {object} [options.client]   a GitHub client (injectable for tests)
 * @returns {Promise<{owner, repo, workflowRunId, run, job, logText, checkoutPath, workspaceId}>}
 */
export async function importWorkflowRun({
  runUrl, jobId, client, expectedRepositoryId, expectedHeadSha, expectedRunAttempt,
} = {}) {
  let parsed;
  try {
    parsed = parseGitHubUrl(runUrl, { registry: githubRegistry });
  } catch (error) {
    throw new GitHubError(error.message, { code: error.code ?? 'invalid_run_url' });
  }

  if (parsed.kind !== URL_KINDS.RUN && parsed.kind !== URL_KINDS.JOB) {
    throw new GitHubError(
      'That link does not point at a single workflow run. Open the run in GitHub and copy its address.',
      { code: 'invalid_run_url' },
    );
  }

  // The mode is checked before anything is fetched.
  //
  // `replay` is the default, and it means "nothing leaves this machine". An
  // import that quietly called the live API anyway would break that promise
  // without saying so, so it is refused with an explanation instead. The
  // check is skipped when a client is injected, because that is a test
  // supplying its own transport.
  if (!client && config.github.mode !== 'live') {
    throw new GitHubError(
      'GitHub imports are disabled. Set GITHUB_MODE=live to enable them, and add GITHUB_TOKEN if the repository is private.',
      { code: 'github_mode_disabled' },
    );
  }

  const github = client ?? createGitHubClient();
  const { owner, repo } = parsed;
  const workflowRunId = parsed.runId;
  const instanceId = parsed.instanceId;

  const workflowRun = await github.getWorkflowRun({ owner, repo, workflowRunId, instanceId });
  if (String(workflowRun.id) !== workflowRunId ||
      (expectedRepositoryId && workflowRun.repositoryId !== String(expectedRepositoryId)) ||
      (expectedHeadSha && workflowRun.headSha !== expectedHeadSha) ||
      (expectedRunAttempt && workflowRun.runAttempt !== expectedRunAttempt)) {
    throw new GitHubError('The selected workflow attempt changed. Resolve the link again to see the latest attempt.', {
      code: 'workflow_attempt_changed',
    });
  }
  if (classifyRun(workflowRun).classification !== 'failed') {
    throw new GitHubError('The workflow has no confirmed failure to investigate.', { code: 'run_not_failed' });
  }
  jobId ??= parsed.jobId;
  const jobs = await github.listJobs({ owner, repo, workflowRunId, runAttempt: workflowRun.runAttempt, instanceId });

  // The job to investigate.
  //
  // A link that names a job identifies it exactly. Otherwise the failing job
  // is the interesting one: the first job that failed, or - when nothing
  // failed but something did not succeed - the first job with a conclusion
  // that is not "success".
  let failedJob = null;
  if (jobId) {
    failedJob = jobs.find((job) => job.id === String(jobId)) ?? null;
    if (!failedJob) {
      throw new GitHubError(
        `Job ${jobId} does not belong to workflow run ${workflowRunId}.`,
        { code: 'job_run_mismatch' },
      );
    }
  } else {
    failedJob = jobs.find((job) => classifyRun(job).classification === 'failed') ?? null;
  }

  if (!failedJob) {
    throw new GitHubError('That workflow run has no jobs to investigate.', {
      code: 'no_jobs',
    });
  }
  if (classifyRun(failedJob).classification !== 'failed') {
    throw new GitHubError(
      `The job "${failedJob.name}" concluded with "${failedJob.conclusion}", so there is no failure to investigate.`,
      { code: 'run_not_failed' },
    );
  }

  const logText = await github.getJobLog({ owner, repo, jobId: failedJob.id, instanceId });

  // --- the source -------------------------------------------------------------
  const ref = workflowRun.headSha;
  if (!ref) {
    throw new GitHubError('That workflow run has no commit to fetch the source from.', {
      code: 'no_source_ref',
    });
  }

  const archive = await github.getSourceArchive({ owner, repo, ref, instanceId });

  const workspace = await createWorkspace({ root: config.sandboxRoot, label: 'import' });
  let checkoutPath;
  try {
    // The extraction lands in `<target>/repo`, so the target is the workspace
    // root and the result is the workspace's own `repo` directory. Passing
    // `workspace.repo` instead would put the project one level deeper than
    // the workspace believes it is.
    const extracted = await extractStreamTo(archive.streamFactory, workspace.root, {
      stripTopLevel: true,
    });
    checkoutPath = extracted.root;
  } catch (error) {
    await removeWorkspace(config.sandboxRoot, workspace.root, { expectedId: workspace.id }).catch(() => {});
    throw error;
  }

  logger.info(
    { owner, repo, workflowRunId, job: failedJob.id, workspace: workspace.id },
    'imported a workflow run',
  );

  return {
    owner,
    repo,
    workflowRunId,
    instanceId,
    workflowRun,
    job: failedJob,
    logText,
    checkoutPath,
    workspaceId: workspace.id,
  };
}

export default importWorkflowRun;
