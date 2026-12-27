// Turning a link into something to investigate.
//
// The parser says *what* a link points at. This module says *what happened
// there*: it fetches the repository, its workflows and its recent runs, and
// classifies the runs so the user can pick one.
//
// The rules it holds to:
//
//   - A successful workflow is never a failure. A run with no conclusion is
//     never a failure either - it is unknown, or still running.
//   - When there is exactly one relevant candidate the answer says so, but
//     the caller still has to confirm it. Nothing is imported on the user's
//     behalf because it "looked like the obvious one".
//   - When a link is ambiguous the ambiguity is reported. A branch called
//     `feature/x` and a directory called `x` are not the same thing, and
//     guessing between them would investigate the wrong code.
import { URL_KINDS, parseGitHubUrl, GitHubUrlError } from './url.js';
import { GitHubError } from './client.js';
import { config } from '../config.js';

/**
 * The classifications a run can have.
 *
 * `unknown` is a real answer and not a failure: a completed run whose
 * conclusion GitHub did not report cannot be called a success, and it cannot
 * be called a failure either.
 */
export const RUN_CLASSIFICATIONS = Object.freeze([
  'failed',
  'in_progress',
  'successful',
  'cancelled',
  'skipped',
  'unknown',
]);

const IN_PROGRESS_STATUSES = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending', 'waiting_for_runner']);
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);
const SKIPPED_CONCLUSIONS = new Set(['skipped', 'neutral', 'stale', 'action_required']);

/**
 * Classify one workflow run.
 *
 * @param {object} run  a normalised run
 * @returns {{classification: string, relevant: boolean, reason: string}}
 */
export function classifyRun(run) {
  const status = String(run?.status ?? '').toLowerCase();
  const conclusion = run?.conclusion == null ? null : String(run.conclusion).toLowerCase();

  if (IN_PROGRESS_STATUSES.has(status)) {
    return { classification: 'in_progress', relevant: true, reason: 'the run has not finished yet' };
  }

  if (conclusion === null || conclusion === '') {
    // No conclusion. The run has finished (or GitHub did not say) and its
    // result is genuinely unknown. It is never reported as a failure.
    return {
      classification: 'unknown',
      relevant: false,
      reason: 'GitHub reported no conclusion for this run, so its result is unknown.',
    };
  }

  if (FAILED_CONCLUSIONS.has(conclusion)) {
    return { classification: 'failed', relevant: true, reason: `the run concluded "${conclusion}"` };
  }
  if (conclusion === 'success') {
    return { classification: 'successful', relevant: false, reason: 'the run succeeded' };
  }
  if (conclusion === 'cancelled') {
    return { classification: 'cancelled', relevant: false, reason: 'the run was cancelled' };
  }
  if (SKIPPED_CONCLUSIONS.has(conclusion)) {
    return { classification: 'skipped', relevant: false, reason: `the run was ${conclusion}` };
  }

  return {
    classification: 'unknown',
    relevant: false,
    reason: `GitHub reported the conclusion "${conclusion}", which this application does not recognise.`,
  };
}

/** The shape a candidate run is presented in. */
export function toCandidate(run, { workflowName = null } = {}) {
  const { classification, relevant, reason } = classifyRun(run);
  return {
    runId: run.id,
    runNumber: run.runNumber ?? null,
    runAttempt: run.runAttempt ?? null,
    workflowName: workflowName ?? run.name ?? null,
    workflowFile: run.workflowFile ?? null,
    status: run.status ?? null,
    conclusion: run.conclusion ?? null,
    classification,
    relevant,
    reason,
    branch: run.headBranch ?? null,
    headSha: run.headSha ?? null,
    event: run.event ?? null,
    createdAt: run.createdAt ?? null,
    updatedAt: run.updatedAt ?? null,
    htmlUrl: run.htmlUrl ?? null,
    pullRequestNumber: run.pullRequestNumber ?? null,
    instanceId: run.instanceId ?? null,
  };
}

/** The candidates that are worth investigating, worst first. */
export function relevantCandidates(candidates) {
  return candidates.filter((candidate) => candidate.relevant);
}

/**
 * Resolve the Git ref of a `tree`/`blob` link.
 *
 * The link `blob/feature/x/src/a.js` is ambiguous: the ref could be
 * `feature` with the path `x/src/a.js`, or the ref `feature/x` with the path
 * `src/a.js`. The candidates are tried longest-ref-first, and each is
 * checked against the API: the ref has to exist and the remaining path has
 * to exist inside it.
 *
 * @returns {Promise<{ref: string, path: string}|{ambiguous: true, candidates: object[]}|null>}
 */
export async function resolveRef({ client, parsed, owner, repo, instanceId }) {
  const candidates = parsed.refCandidates ?? [];
  if (candidates.length === 0) return null;

  const branches = parsed.kind === URL_KINDS.RAW ? [] : await client.listBranches({ owner, repo, instanceId });
  const branchNames = new Set(branches.map((branch) => branch.name).filter(Boolean));

  const matches = [];
  for (const candidate of candidates) {
    const isBranch = branchNames.has(candidate.ref);
    const refKnown = isBranch || /^[0-9a-f]{7,40}$/i.test(candidate.ref);
    if (!refKnown) continue;

    // The whole tail being the ref is settled by the branch existing: there
    // is no path to check.
    if (candidate.path === '') {
      matches.push({ ...candidate, isBranch });
      continue;
    }

    let pathExists = false;
    try {
      const contents = await client.getContents({
        owner,
        repo,
        path: candidate.path,
        ref: candidate.ref,
        instanceId,
      });
      pathExists = contents != null &&
        (parsed.kind === URL_KINDS.DIRECTORY
          ? contents.type === 'dir' || Array.isArray(contents)
          : contents.type === 'file' || contents.type === 'symlink');
    } catch (error) {
      if (error.code !== 'not_found') throw error;
    }
    if (pathExists) matches.push({ ...candidate, isBranch });
  }

  if (matches.length === 0) {
    // Nothing matched. Report the candidates so the caller can say which
    // refs were considered rather than claiming the file does not exist.
    return { ambiguous: true, candidates };
  }
  if (matches.length === 1) {
    return matches[0];
  }
  return { ambiguous: true, candidates: matches };
}

/**
 * Resolve a link into an investigation context.
 *
 * @param {object} options
 * @param {string} options.input        the pasted link
 * @param {object} [options.client]     an injectable GitHub client
 * @param {object} [options.registry]   the trusted-instance registry
 * @returns {Promise<object>} the resolution
 */
export async function resolveGitHubLink({ input, client, registry, authorizeRepository, page }) {
  let parsed;
  try {
    parsed = parseGitHubUrl(input, { registry });
  } catch (error) {
    if (error instanceof GitHubUrlError) {
      throw new GitHubError(error.message, { code: error.code });
    }
    throw error;
  }

  const { owner, repo, instanceId } = parsed;

  const repository = await client.getRepository({ owner, repo, instanceId });
  authorizeRepository?.(repository);
  const workflows = await client.listWorkflows({ owner, repo, instanceId });

  const context = {
    parsed,
    repository,
    workflows,
    candidates: [],
    pagination: page ? { page, nextPage: null } : undefined,
    runs: [],
    pullRequest: null,
    commit: null,
    ref: parsed.ref ?? null,
    path: parsed.path ?? null,
    ambiguity: null,
    notes: [],
  };

  switch (parsed.kind) {
    case URL_KINDS.RUN:
    case URL_KINDS.JOB:
      await resolveRunLink(context, { client, parsed, owner, repo, instanceId });
      break;

    case URL_KINDS.WORKFLOW:
      await resolveWorkflowLink(context, { client, parsed, owner, repo, instanceId, workflows });
      break;

    case URL_KINDS.PULL_REQUEST:
      await resolvePullRequestLink(context, { client, parsed, owner, repo, instanceId });
      break;

    case URL_KINDS.COMMIT:
      await resolveCommitLink(context, { client, parsed, owner, repo, instanceId });
      break;

    case URL_KINDS.BRANCH:
      context.ref = parsed.ref;
      context.runs = await client.listWorkflowRuns({ owner, repo, instanceId, branch: parsed.ref, pagination: context.pagination });
      context.candidates = context.runs.map((run) => toCandidate(run));
      break;

    case URL_KINDS.FILE:
    case URL_KINDS.DIRECTORY:
    case URL_KINDS.RAW:
      await resolveSourceLink(context, { client, parsed, owner, repo, instanceId });
      break;

    case URL_KINDS.REPOSITORY:
    case URL_KINDS.ACTIONS:
    default:
      context.runs = await client.listWorkflowRuns({ owner, repo, instanceId, pagination: context.pagination });
      context.candidates = context.runs.map((run) => toCandidate(run));
      break;
  }

  return context;
}

/** A direct run link: the run itself, and the job it points at. */
async function resolveRunLink(context, { client, parsed, owner, repo, instanceId }) {
  const run = await client.getWorkflowRun({
    owner,
    repo,
    workflowRunId: parsed.runId,
    instanceId,
  });
  context.runs = [run];
  const candidate = toCandidate(run);
  context.candidates = [candidate];

  if (parsed.kind === URL_KINDS.JOB) {
    const jobs = await client.listJobs({
      owner, repo, workflowRunId: parsed.runId, runAttempt: run.runAttempt, instanceId,
    });
    const match = jobs.find((job) => job.id === parsed.jobId);
    if (!match) {
      throw new GitHubError(
        `Job ${parsed.jobId} does not belong to workflow run ${parsed.runId}.`,
        { code: 'job_run_mismatch' },
      );
    }
    context.job = match;
    Object.assign(candidate, {
      jobId: String(match.id),
      jobName: match.name ?? null,
      jobStatus: match.status ?? null,
      jobConclusion: match.conclusion ?? null,
    });
    context.notes.push(`Job "${match.name ?? match.id}" belongs to run ${parsed.runId}.`);
    // Always classify the resolved job itself so a completed/successful job
    // inside an in-progress run is not treated as in-progress, and a failed job
    // inside a cancelled run is not hidden.
    Object.assign(candidate, classifyRun(match));
  }
}

/** A workflow link: the runs of that workflow. */
async function resolveWorkflowLink(context, { client, parsed, owner, repo, instanceId, workflows }) {
  const workflow = workflows.find(
    (entry) => String(entry.id) === parsed.workflow || entry.path?.split('/').at(-1) === parsed.workflow,
  );
  context.workflow = workflow ?? null;

  const runs = await client.listWorkflowRuns({
    owner, repo, instanceId, workflow: workflow?.id ?? parsed.workflow, pagination: context.pagination,
  });
  context.runs = runs;
  context.candidates = runs.map((run) => toCandidate(run, { workflowName: workflow?.name ?? null }));
}

/** A pull request link: the runs the pull request made. */
async function resolvePullRequestLink(context, { client, parsed, owner, repo, instanceId }) {
  const pullRequest = await client.getPullRequest({
    owner,
    repo,
    prNumber: parsed.prNumber,
    instanceId,
  });
  context.pullRequest = pullRequest;

  const runs = await client.listPullRequestRuns({
    pagination: context.pagination,
    owner,
    repo,
    prNumber: parsed.prNumber,
    instanceId,
  });
  context.runs = runs;
  context.candidates = runs.map((run) => toCandidate(run));
}

/** A commit link: the runs made from that commit. */
async function resolveCommitLink(context, { client, parsed, owner, repo, instanceId }) {
  const commit = await client.getCommit({ owner, repo, sha: parsed.sha, instanceId });
  context.commit = commit;

  const runs = await client.listCommitRuns({ owner, repo, sha: commit.sha, instanceId, pagination: context.pagination });
  context.runs = runs;
  context.candidates = runs.map((run) => toCandidate(run));
}

/**
 * A source link: the ref is settled, then the runs of that ref are found.
 *
 * A source link is not a CI context by itself; it is a pointer at the code
 * the failure is in. The runs of the branch are offered so the user can pick
 * the failure that concerns this file.
 */
async function resolveSourceLink(context, { client, parsed, owner, repo, instanceId }) {
  const resolved = await resolveRef({ client, parsed, owner, repo, instanceId });
  if (!resolved) {
    context.ambiguity = { reason: 'Use a raw source URL with a full commit SHA to identify the file.' };
  } else if (resolved.ambiguous) {
    context.ambiguity = {
      reason:
        'The link does not say whether the part after the repository name is part of the branch ' +
        'name or the path of the file. Several readings are possible.',
      candidates: resolved.candidates,
    };
  } else {
    context.ref = resolved.ref;
    context.path = resolved.path;
  }

  if (context.ref) {
    const runs = !resolved.isBranch
      ? await client.listCommitRuns({
        owner, repo, instanceId, pagination: context.pagination,
        sha: (await client.getCommit({ owner, repo, instanceId, sha: context.ref })).sha,
      })
      : await client.listWorkflowRuns({ owner, repo, instanceId, branch: context.ref, pagination: context.pagination });
    context.runs = runs;
    context.candidates = runs.map((run) => toCandidate(run));
  }
}

/**
 * A summary of a resolution, for the API and the UI.
 *
 * It says what was found *and* what was not: no runs at all, no relevant
 * failure, several candidates, an ambiguous link - each needs a different
 * sentence, and inventing a failure is never the answer.
 */
export function summariseResolution(context) {
  const relevant = relevantCandidates(context.candidates);
  const hasWorkflows = (context.workflows ?? []).length > 0;

  if (context.ambiguity) {
    return {
      status: 'ambiguous',
      message: context.ambiguity.reason,
      candidates: context.candidates,
      relevantCount: relevant.length,
    };
  }

  if (context.candidates.length === 0) {
    return {
      status: hasWorkflows ? 'no_runs' : 'no_workflows',
      message: hasWorkflows
        ? 'No workflow runs were found for this link.'
        : 'This repository has no GitHub Actions workflows. A CI failure investigation needs ' +
          'failure logs or another reproducible failure context.',
      candidates: [],
      relevantCount: 0,
    };
  }

  if (relevant.length === 0) {
    if (context.candidates.some((candidate) => candidate.classification === 'unknown')) {
      return {
        status: 'unknown',
        message: 'GitHub returned no confirmed failures. At least one run has an unknown result.',
        candidates: context.candidates,
        relevantCount: 0,
      };
    }
    return {
      status: 'no_failure',
      message:
        'No failures were found among the recent runs.',
      candidates: context.candidates,
      relevantCount: 0,
    };
  }

  if (relevant.length === 1) {
    return {
      status: 'single_candidate',
      message: 'One relevant run was found. Confirm it to start the investigation.',
      candidates: context.candidates,
      relevantCount: 1,
    };
  }

  return {
    status: 'multiple_candidates',
    message: `${relevant.length} relevant runs were found. Pick the one to investigate.`,
    candidates: context.candidates,
    relevantCount: relevant.length,
  };
}

export default resolveGitHubLink;
