// The run API.
//
// Four endpoints, and the rules that matter:
//
//   GET  /api/runs              the caller's runs, newest first
//   POST /api/runs              start an investigation of a fixture
//   GET  /api/runs/:runId       one run, with its timeline and its patch
//   GET  /api/runs/:runId/stream   the live event stream (SSE)
//
// Every read is scoped by `user_id` in the SQL. A run belonging to somebody
// else is a 404, not a 403: the difference in status code would let a caller
// probe for the existence of another user's run ids.
//
// The SSE endpoint is the reason the event table exists. A browser that drops
// its connection reconnects with `Last-Event-ID`, and the handler replays
// every event after that sequence number from the database. The stream is
// therefore resumable and, because the events are rows rather than in-memory
// messages, it survives a server restart.
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';

import { getDb } from '../db/index.js';
import { COOKIE_NAME, verifyToken } from '../auth/tokens.js';
import { requireAuth, loadOwnedRun } from '../auth/middleware.js';
import * as runs from '../db/repos/runs.js';
import * as repositories from '../db/repos/repositories.js';
import * as steps from '../db/repos/steps.js';
import * as patches from '../db/repos/patches.js';
import * as events from '../db/repos/events.js';
import * as jobs from '../db/repos/jobs.js';
import { fromJson } from '../db/repos/helpers.js';
import { logger } from '../logger.js';
import { listFixtures, findFixture } from '../fixtures/catalog.js';
import { removeWorkspace } from '../sandbox/workspace.js';
import path from 'node:path';
import { importWorkflowRun } from '../github/import.js';
import { createGitHubClient, GitHubError } from '../github/client.js';
import { resolveGitHubLink, summariseResolution, relevantCandidates } from '../github/resolve.js';
import { githubErrorStatus, requireRepositoryAccess } from './repositories.js';
import { config, githubRegistry } from '../config.js';
import { ApiError } from '../http/errors.js';
import { asyncHandler } from '../http/asyncHandler.js';
import { isTerminal } from '../domain/runState.js';
import { TRACK_MAX_ATTEMPTS } from '../tracking/workflow.js';
import { redactJson, redactSecrets } from '../security/redact.js';
import { capForStorage } from '../worker.js';

/**
 * Resolve a repository link and import the run the user picked.
 *
 * The resolution and the import are separate steps on purpose. The
 * resolution is read-only and is what the UI shows before anything is
 * downloaded; the import happens only once a run has been chosen.
 */
async function resolveRepositorySelection({ db, userId, repositoryUrl, runId, jobId, page, direct = false, client = null }) {
  // The mode is checked before anything is fetched. `replay` means "nothing
  // leaves this machine", so a repository link is refused with an
  // explanation rather than quietly reaching the API.
  //
  // The check is skipped when a client is injected, because that is a test
  // supplying its own transport.
  if (!client && config.github.mode !== 'live') {
    throw new ApiError(
      503,
      'github_mode_disabled',
      'Repository Mode is disabled. Set GITHUB_MODE=live to reach GitHub, and add GITHUB_TOKEN for private repositories.',
    );
  }

  const github = client ?? createGitHubClient();

  let context;
  try {
    context = await resolveGitHubLink({
      input: repositoryUrl,
      page,
      client: github,
      registry: githubRegistry,
      authorizeRepository: (repository) => requireRepositoryAccess(userId, repository),
    });
  } catch (error) {
    if (error instanceof GitHubError) {
      throw new ApiError(githubErrorStatus(error.code), error.code, error.message);
    }
    throw error;
  }

  if (direct && !['run', 'job'].includes(context.parsed.kind)) {
    throw ApiError.badRequest('invalid_run_url', 'Provide a workflow run or job URL.');
  }
  const sourceContext = { kind: context.parsed.kind, ref: context.ref, path: context.path };
  const summary = summariseResolution(context);

  if (summary.status === 'ambiguous') {
    throw new ApiError(409, 'ambiguous_link', summary.message, redactJson(context.ambiguity?.candidates ?? null));
  }

  // --- which run? ------------------------------------------------------------
  let selected = null;
  if (runId) {
    selected = context.candidates.find((candidate) => String(candidate.runId) === String(runId)) ?? null;
    if (!selected) {
      throw new ApiError(404, 'run_not_found', 'That run is not one of the runs of this repository.');
    }
    if (!selected.relevant) {
      throw new ApiError(
        409,
        'run_not_relevant',
        `That run is ${selected.classification}, so there is no failure to investigate.`,
      );
    }
  } else {
    const relevant = relevantCandidates(context.candidates);
    if (relevant.length === 0) {
      throw new ApiError(409, summary.status, summary.message);
    }
    if (!direct || relevant.length !== 1) {
      throw new ApiError(409, 'selection_required', summary.message, redactJson(relevant));
    }
    selected = relevant[0];
  }

  // The repository is remembered so the user does not have to paste the link
  // again.
  const { repository: stored } = repositories.upsertRepository(db, userId, {
    id: context.repository.id,
    instanceId: context.repository.instanceId,
    owner: context.repository.owner,
    name: context.repository.name,
    fullName: context.repository.fullName,
    defaultBranch: context.repository.defaultBranch,
    visibility: context.repository.visibility,
    htmlUrl: context.repository.htmlUrl,
    description: context.repository.description,
  });

  const instance = github.instance?.(context.parsed.instanceId) ??
    githubRegistry.instances.find((entry) => entry.id === context.parsed.instanceId);
  const selectedJobId = context.parsed.jobId ?? jobId;
  const duplicate = findExistingRunForImport(db, userId, {
    workflowRunId: selected.runId, instanceId: instance.id, jobId: selectedJobId,
  });
  if (duplicate) throw new ApiError(409, 'duplicate_import', 'That run has already been imported.');

  // A run that has not finished yet has no logs to investigate. It is
  // *tracked* instead: the run waits for it, and the worker picks it up
  // when it finishes.
  if (selected.classification === 'in_progress') {
    return {
      imported: null,
      tracking: {
        owner: context.parsed.owner,
        repo: context.parsed.repo,
        workflowRunId: selected.runId,
        instanceId: context.parsed.instanceId,
        jobId: selectedJobId ?? null,
        runAttempt: selected.runAttempt,
        headSha: selected.headSha,
      },
      repositoryId: stored.id,
      sourceContext,
      repository: stored,
    };
  }

  sourceContext.workflow = {
    owner: context.parsed.owner, repo: context.parsed.repo,
    instanceId: instance.id, workflowRunId: selected.runId, jobId: selectedJobId, runAttempt: selected.runAttempt,
  };
  const runUrl = `${instance.webUrl}/${context.parsed.owner}/${context.parsed.repo}/actions/runs/${selected.runId}`;

  const imported = await importWorkflowRun({
    runUrl, jobId: selectedJobId, client: github,
    expectedRepositoryId: stored.github_repository_id,
    expectedHeadSha: selected.headSha,
    expectedRunAttempt: selected.runAttempt,
  });
  return { imported, tracking: null, repositoryId: stored.id, sourceContext, repository: stored };
}

/**
 * Has this run already been imported by this user?
 *
 * The check is by workflow run id, scoped to the user. Two runs of the same
 * failure would download the same archive twice and produce two histories of
 * the same thing.
 */
function findExistingRunForImport(db, userId, imported) {
  if (!imported?.workflowRunId) return null;
  return (
    db
      .prepare(
        `SELECT runs.id FROM runs
         LEFT JOIN repository_imports i ON i.run_id = runs.id
         LEFT JOIN repositories r ON r.id = i.repository_id
         WHERE runs.user_id = ? AND runs.workflow_run_id = ? AND runs.source_type = 'github'
           AND COALESCE(runs.github_instance_id, r.instance_id, 'github.com') = ?
           AND (? IS NULL OR COALESCE(runs.job_id, json_extract(runs.tracking, '$.jobId'), '') = ?)
         ORDER BY runs.created_at DESC LIMIT 1`,
      )
      .get(userId, String(imported.workflowRunId), imported.instanceId ?? 'github.com', imported.jobId ?? null, imported.jobId ?? null) ?? null
  );
}

const createRunSchema = z
  .object({
    // Exactly one source: a fixture to investigate, or a GitHub repository or
    // workflow run.
    fixtureId: z.string().trim().min(1).optional(),
    runUrl: z.string().trim().min(1).optional(),
    // Repository Mode: a repository link, plus the run the user picked.
    //
    // `repositoryUrl` may be any GitHub link - a repository root, a branch,
    // a pull request - and `runId` is the run the user chose from the
    // candidates that link resolved to.
    repositoryUrl: z.string().trim().min(1).optional(),
    runId: z.string().trim().min(1).optional(),
    jobId: z.string().trim().min(1).optional(),
    page: z.number().int().min(1).max(20).default(1),
    // Running the checkout's own code is a separate decision from starting an
    // investigation, and it is the user's to make. Without it a run can
    // analyse a failure but never verify a fix.
    allowExecution: z.boolean().default(false),
  })
  .refine(
    (value) =>
      [value.fixtureId, value.runUrl, value.repositoryUrl].filter((entry) => Boolean(entry)).length === 1,
    {
      message:
        'Pick a fixture to investigate, or give exactly one of a GitHub repository URL or a workflow run URL.',
      path: ['fixtureId'],
    },
  )
  .refine((value) => !value.runId || Boolean(value.repositoryUrl), {
    message: 'A run id can only be given together with a repository URL.',
    path: ['runId'],
  });

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  sort: z.enum(['created_at', 'updated_at', 'state']).default('created_at'),
});

/** How often the stream asks the database for new events as a fallback. */
const POLL_INTERVAL_MS = 700;
const HEARTBEAT_MS = 15_000;
const DEFAULT_MAX_SSE_PER_USER = 10;
const DEFAULT_MAX_SSE_GLOBAL = 200;
const MAX_IN_FLIGHT_IMPORTS_PER_USER = 2;

function countActiveRuns(db, userId) {
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS count FROM runs
         WHERE user_id = ? AND state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED', 'TRACKING_EXPIRED')`,
      )
      .get(userId)?.count ?? 0
  );
}

export function createRunLimiters({
  create = config.isTest ? 1000 : 30,
  revalidate = config.isTest ? 1000 : 20,
} = {}) {
  return {
    createRunLimiter: rateLimit({
      windowMs: 60 * 1000,
      limit: create,
      keyGenerator: (req) => req.userId ?? req.ip,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: 'too_many_requests', message: 'Too many runs created. Try again shortly.' },
    }),
    revalidateLimiter: rateLimit({
      windowMs: 60 * 1000,
      limit: revalidate,
      keyGenerator: (req) => req.userId ?? req.ip,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: 'too_many_requests', message: 'Too many revalidation requests. Try again shortly.' },
    }),
  };
}

export function runRoutes({ db = getDb(), client = null, sseLimits = {}, limiters } = {}) {
  const router = Router();
  const maxPerUser = sseLimits.perUser ?? DEFAULT_MAX_SSE_PER_USER;
  const maxGlobal = sseLimits.global ?? DEFAULT_MAX_SSE_GLOBAL;
  const activeStreamsByUser = new Map();
  const inFlightImportsByUser = new Map();
  let activeStreamsTotal = 0;

  const defaultLimiters = createRunLimiters();
  const createRunLimiter = limiters?.createRunLimiter ?? defaultLimiters.createRunLimiter;
  const revalidateLimiter = limiters?.revalidateLimiter ?? defaultLimiters.revalidateLimiter;

  router.use(requireAuth(db));

  /** The fixtures available to investigate. Public shape only. */
  router.get('/fixtures', asyncHandler(async (_req, res, next) => {
    try {
      res.json({ fixtures: await listFixtures() });
    } catch (error) {
      next(error);
    }
  }));

  router.get('/', (req, res) => {
    const query = listQuerySchema.safeParse(req.query);
    if (!query.success) {
      throw ApiError.badRequest('invalid_query', 'The list query was not valid.', query.error.issues);
    }
    const { limit, offset, sort } = query.data;
    const { rows, total } = runs.listRuns(db, req.userId, { limit, offset, sort });
    res.json({ runs: rows.map(runs.toPublicRun), total, limit, offset });
  });

  router.post('/', createRunLimiter, asyncHandler(async (req, res, next) => {
    try {
      const parsed = createRunSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw ApiError.badRequest('invalid_input', parsed.error.issues[0]?.message ?? 'Invalid input.', parsed.error.issues);
      }

      // --- the source ------------------------------------------------------------
      const activeCount = countActiveRuns(db, req.userId);
      if (activeCount >= config.quotas.maxActiveRunsPerUser) {
        return res.status(429).json({
          error: 'quota_exceeded',
          message: `You already have ${activeCount} active investigations. Wait for one to finish before starting another.`,
        });
      }

      // A fixture is local; a GitHub run has to be fetched. The fetch happens
      // here rather than in the worker so that a failure to import is
      // reported to the person who asked for it, instead of a run that fails
      // silently in the background.
      let run;
      let fixture = null;
      let jobPayload = {};
      let imported;
      let repositoryId = null;
      let trackedRun = null;
      let repositoryContext = {};

      if (parsed.data.repositoryUrl || parsed.data.runUrl) {
        const currentImports = inFlightImportsByUser.get(req.userId) ?? 0;
        if (currentImports >= MAX_IN_FLIGHT_IMPORTS_PER_USER) {
          return res.status(429).json({
            error: 'too_many_imports',
            message: 'Too many concurrent GitHub imports in progress. Wait for one to finish before starting another.',
          });
        }
        inFlightImportsByUser.set(req.userId, currentImports + 1);
        try {
          // --- Repository Mode --------------------------------------------------
          // The link is resolved first, so the user can be told what is there
          // before anything is downloaded. The candidate the user picked is
          // the one that is imported - never one the server picked for them.
          const resolution = await resolveRepositorySelection({
            db,
            userId: req.userId,
            repositoryUrl: parsed.data.repositoryUrl ?? parsed.data.runUrl,
            direct: Boolean(parsed.data.runUrl),
            jobId: parsed.data.jobId,
            page: parsed.data.page,
            runId: parsed.data.runId ?? null,
            client,
          });
          imported = resolution.imported;
          repositoryId = resolution.repositoryId;
          trackedRun = resolution.tracking;
          repositoryContext = {
            githubRepositoryId: resolution.repository.github_repository_id,
            githubInstanceId: resolution.repository.instance_id,
            sourceContext: resolution.sourceContext,
          };
          jobPayload = imported
            ? {
                owner: imported.owner,
                repo: imported.repo,
                workflowRunId: imported.workflowRunId,
              }
            : {
                owner: trackedRun.owner,
                repo: trackedRun.repo,
                workflowRunId: trackedRun.workflowRunId,
                instanceId: trackedRun.instanceId,
              };
        } finally {
          const remaining = (inFlightImportsByUser.get(req.userId) ?? 1) - 1;
          if (remaining <= 0) inFlightImportsByUser.delete(req.userId);
          else inFlightImportsByUser.set(req.userId, remaining);
        }
      } else {
        fixture = await findFixture(parsed.data.fixtureId);
        if (!fixture) {
          throw ApiError.badRequest('unknown_fixture', 'That fixture does not exist.');
        }
        jobPayload = { fixtureId: fixture.id };
      }

      try {
      run = db.transaction(() => {
            // Re-check quota inside the immediate write transaction so
            // concurrent requests cannot race past maxActiveRunsPerUser.
            const currentActive = countActiveRuns(db, req.userId);
            if (currentActive >= config.quotas.maxActiveRunsPerUser) {
              throw new ApiError(
                429,
                'quota_exceeded',
                `You already have ${currentActive} active investigations. Wait for one to finish before starting another.`,
              );
            }

            if (!run && fixture) {
              run = runs.createRun(db, {
                userId: req.userId,
                sourceType: 'fixture',
                sourceRef: fixture.id,
                repository: `fixtures/${fixture.id}`,
                workflowName: 'fixture tests',
                state: 'CREATED',
                allowExecution: parsed.data.allowExecution,
              });
            }
            if (!run && trackedRun) {
              if (findExistingRunForImport(db, req.userId, {
                ...trackedRun, jobId: trackedRun.jobId,
              })) throw new ApiError(409, 'duplicate_import', 'That run has already been imported.');
              // A tracked run: no logs yet, so nothing is downloaded. The run
              // waits for the workflow to finish.
              run = runs.createRun(db, {
                userId: req.userId,
                ...repositoryContext,
                sourceType: 'github',
                sourceRef: `${trackedRun.owner}/${trackedRun.repo}#${trackedRun.workflowRunId}`,
                repository: `${trackedRun.owner}/${trackedRun.repo}`,
                workflowRunId: trackedRun.workflowRunId,
                jobId: trackedRun.jobId,
                state: 'TRACKING',
                tracking: trackedRun,
                allowExecution: parsed.data.allowExecution,
              });
            }

            if (!run) {
              // A duplicate import is refused rather than performed: two runs of
              // the same failure would download the same archive twice and
              // produce two histories of the same thing.
              const duplicate = findExistingRunForImport(db, req.userId, {
                ...imported, jobId: imported.job?.id,
              });
              if (duplicate) {
                throw new ApiError(
                  409,
                  'duplicate_import',
                  'That run has already been imported.',
                );
              }

              run = runs.createRun(db, {
                userId: req.userId,
                ...repositoryContext,
                sourceType: 'github',
                sourceRef: imported.workflowRun.htmlUrl ?? parsed.data.runUrl ?? parsed.data.repositoryUrl,
                repository: `${imported.owner}/${imported.repo}`,
                commitSha: imported.workflowRun.headSha ?? null,
                workflowRunId: imported.workflowRunId,
                workflowName: imported.workflowRun.name ?? null,
                workflowStatus: imported.workflowRun.status ?? null,
                workflowConclusion: imported.workflowRun.conclusion ?? null,
                jobName: imported.job.name ?? null,
                jobId: imported.job.id ?? null,
                state: 'CREATED',
                allowExecution: parsed.data.allowExecution,
              });

              // The downloaded checkout and the log are stored with the run, so the
              // worker does not have to know where they came from.
              steps.addStep(db, {
                runId: run.id,
                userId: req.userId,
                seq: steps.nextSeq(db, run.id),
                kind: 'imported_source',
                title: 'Source downloaded',
                detail: imported.checkoutPath,
              });
              steps.addStep(db, {
                runId: run.id,
                userId: req.userId,
                seq: steps.nextSeq(db, run.id),
                kind: 'log',
                title: 'CI log downloaded',
                // The log is scrubbed before it is stored. It comes from a third
                // party's pipeline and routinely contains something that looks like
                // a credential, and this copy is read back by the API and sent to
                // the model provider.
                detail: capForStorage(redactSecrets(imported.logText)),
              });

            }

            if (repositoryId) {
              repositories.recordImport(db, req.userId, {
                repositoryId,
                runId: run.id,
                workflowRunId: run.workflow_run_id,
                jobId: run.job_id,
                commitSha: run.commit_sha,
              });
            }

            events.appendEvent(db, {
              runId: run.id,
              userId: req.userId,
              type: 'run.created',
              payload: { state: run.state, sourceType: run.source_type, sourceRef: run.source_ref },
            });

            // The worker picks this up. The dedupe key makes a double submit a
            // no-op rather than a second investigation of the same run.
            jobs.enqueue(db, {
              runId: run.id,
              kind: trackedRun ? 'track_workflow' : 'investigate',
              maxAttempts: trackedRun ? TRACK_MAX_ATTEMPTS : undefined,
              payload: jobPayload,
              dedupeKey: `${trackedRun ? 'track_workflow' : 'investigate'}:${run.id}`,
            });

            return run;
      }).immediate();
      } catch (error) {
        if (imported?.workspaceId) {
          await removeWorkspace(config.sandboxRoot, path.dirname(imported.checkoutPath), {
            expectedId: imported.workspaceId,
          }).catch(() => {});
        }
        throw error;
      }
      res.status(201).json({ run: runs.toPublicRun(run) });
    } catch (error) {
      // An import failure is the caller's problem to see, not a server error.
      if (error instanceof GitHubError) {
        next(new ApiError(githubErrorStatus(error.code), error.code, error.message));
        return;
      }
      next(error);
    }
  }));

  /**
   * The consent to execute repository code.
   *
   * This is one decision, and it is separate from every other decision a
   * user makes about a run.
   */
  router.post('/:runId/execution-consent', loadOwnedRun(db), (req, res) => {
    const parsed = z.object({ allow: z.boolean() }).safeParse(req.body ?? {});
    if (!parsed.success) {
      throw ApiError.badRequest('invalid_input', 'The consent body was not valid.', parsed.error.issues);
    }
    runs.setAllowExecution(db, req.userId, req.run.id, parsed.data.allow);
    events.appendEvent(db, {
      runId: req.run.id,
      userId: req.userId,
      type: 'step.discovered',
      payload: { kind: 'consent', title: 'Execution consent', status: parsed.data.allow ? 'ok' : 'skipped' },
    });
    res.json({ run: runs.toPublicRun(runs.getRun(db, req.userId, req.run.id)) });
  });

  /**
   * The acknowledgement that a patch changes a test file.
   *
   * It is not the consent to execute. Acknowledging that a test changed
   * says "I know what that means"; it does not say "run the code", and it
   * does not grant anything.
   */
  router.post('/:runId/acknowledgements', loadOwnedRun(db), (req, res) => {
    const parsed = z.object({ testsModified: z.boolean() }).safeParse(req.body ?? {});
    if (!parsed.success) {
      throw ApiError.badRequest('invalid_input', 'The acknowledgement body was not valid.', parsed.error.issues);
    }
    db.transaction(() => {
      const latest = patches.getLatestPatch(db, req.run.id);
      const previous = fromJson(latest?.evidence_json);
      runs.setTestsModifiedAck(db, req.userId, req.run.id, parsed.data.testsModified);
      if (parsed.data.testsModified && previous?.reasonCode === 'PATCH_MODIFIES_TESTS') {
        runs.saveVerification(db, req.userId, req.run.id, { status: null, reason: null });
      }
    }).immediate();
    events.appendEvent(db, {
      runId: req.run.id,
      userId: req.userId,
      type: 'step.discovered',
      payload: {
        kind: 'acknowledgement',
        title: 'Test-change acknowledgement',
        status: parsed.data.testsModified ? 'ok' : 'skipped',
      },
    });
    res.json({ run: runs.toPublicRun(runs.getRun(db, req.userId, req.run.id)) });
  });

  router.post('/:runId/revalidate', revalidateLimiter, loadOwnedRun(db), (req, res) => {
    const runId = req.run.id;
    const run = db.transaction(() => {
      const current = runs.getRun(db, req.userId, runId);
      if (!['COMPLETED', 'FAILED'].includes(current.state)) {
        throw new ApiError(409, 'run_active', 'Wait for the current investigation to finish.');
      }
      if (!patches.getLatestPatch(db, runId)?.diff) {
        throw new ApiError(409, 'patch_unavailable', 'There is no patch to verify.');
      }
      if (current.source_type === 'github' && !current.tracking &&
          !fromJson(current.source_context_json)?.workflow) {
        throw new ApiError(409, 'source_unavailable', 'This older investigation could not recover its original source.');
      }
      const activeCount = countActiveRuns(db, req.userId);
      if (activeCount >= config.quotas.maxActiveRunsPerUser) {
        throw new ApiError(
          429,
          'quota_exceeded',
          `You already have ${activeCount} active investigations. Wait for one to finish before starting another.`,
        );
      }
      runs.updateRunState(db, req.userId, runId, 'QUEUED', { revalidation: true });
      runs.setValidation(db, req.userId, runId, 'PENDING');
      runs.saveVerification(db, req.userId, runId, { status: null, reason: null });
      jobs.enqueue(db, { runId, kind: 'investigate', payload: { revalidation: true } });
      events.appendEvent(db, { runId, userId: req.userId, type: 'run.state', payload: { state: 'QUEUED' } });
      return runs.getRun(db, req.userId, runId);
    }).immediate();
    res.status(202).json({ run: runs.toPublicRun(run) });
  });

  router.get('/:runId', loadOwnedRun(db), (req, res) => {
    const run = req.run;
    const detailed = runs.toDetailedRun(run, {
      diagnosis: fromJson(run.diagnosis_json, null),
      steps: steps.listSteps(db, run.id).map(steps.toPublicStep),
      patches: patches.listPatches(db, run.id).map(patches.toPublicPatch),
    });
    res.json({ run: detailed });
  });

  /**
   * The live event stream.
   *
   * Reconnection is the design centre: `Last-Event-ID` says where the client
   * left off, and every event after that sequence number is replayed from the
   * database before the live tail continues.
   */
  router.get('/:runId/stream', loadOwnedRun(db), (req, res) => {
    const runId = req.run.id;
    const userId = req.userId;

    const currentUserStreams = activeStreamsByUser.get(userId) ?? 0;
    if (currentUserStreams >= maxPerUser || activeStreamsTotal >= maxGlobal) {
      return res.status(429).json({
        error: 'too_many_streams',
        message: 'Too many active event streams. Close an existing tab or wait for a run to finish.',
      });
    }

    activeStreamsTotal += 1;
    activeStreamsByUser.set(userId, currentUserStreams + 1);

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    // Nginx buffers proxied responses by default, which breaks streaming.
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const requestedId = Number.parseInt(
      String(req.get('Last-Event-ID') ?? req.query.lastEventId ?? '0'),
      10,
    );
    let lastSeq = Number.isFinite(requestedId) && requestedId > 0 ? requestedId : 0;
    let closed = false;
    let poll = null;
    let heartbeat = null;
    let unsubscribe = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (poll) clearInterval(poll);
      if (heartbeat) clearInterval(heartbeat);
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      activeStreamsTotal = Math.max(0, activeStreamsTotal - 1);
      const nextCount = (activeStreamsByUser.get(userId) ?? 1) - 1;
      if (nextCount <= 0) activeStreamsByUser.delete(userId);
      else activeStreamsByUser.set(userId, nextCount);
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    };

    const pollStream = () => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      if (verifyToken(req.cookies?.[COOKIE_NAME], db) !== userId || !runs.canReadRun(db, userId, runId)) {
        cleanup();
        return;
      }
      if (res.writableNeedDrain) return;

      let wroteAll = true;
      while (true) {
        const batch = events.listEvents(db, runId, { afterSeq: lastSeq, limit: 100 });
        if (batch.length === 0) break;
        for (const row of batch) {
          lastSeq = row.seq;
          if (!res.write(events.toSseFrame(row))) {
            wroteAll = false;
            break;
          }
        }
        if (!wroteAll || batch.length < 100) break;
      }

      if (wroteAll) {
        const current = runs.getRun(db, userId, runId);
        const validationActive = current && ['PENDING', 'RUNNING'].includes(current.validation);
        if (!current || (isTerminal(current.state) && !validationActive)) {
          cleanup();
        }
      }
    };

    const safePoll = () => {
      try {
        pollStream();
      } catch (error) {
        logger.warn({ err: error, runId }, 'sse poll failed');
        cleanup();
      }
    };

    req.once('close', cleanup);
    res.once('close', cleanup);
    res.once('error', cleanup);

    unsubscribe = events.subscribeRunEvents(runId, safePoll);

    poll = setInterval(safePoll, POLL_INTERVAL_MS);
    poll.unref?.();

    heartbeat = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      if (!res.writableNeedDrain) res.write(': keep-alive\n\n');
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    safePoll();
  });

  return router;
}

export default runRoutes;
