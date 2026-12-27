// The background worker.
//
// The worker is a single-purpose job consumer: it claims one job at a time
// from the `jobs` table, does the work, and marks the job done. Everything it
// writes is also written as a run event, so the UI's live stream and the
// stored history are the same data.
//
// What a job actually does today:
//
//   1. Check out the source into a disposable sandbox workspace. For a fixture
//      run that is a copy of the fixture project; a GitHub run would download
//      an archive through the same path-containment code.
//   2. Load the CI log for the run - the captured log for a fixture, the
//      provider's log for a real run.
//   3. Analyse the log: find the error, categorise it, and pull out the stack
//      frames that point inside the repository.
//   4. Localise the fault with the offline reasoner and *validate every
//      citation against the checkout*, so a claim about the code is either
//      backed by the real file or not presented as evidence.
//
// It deliberately does NOT run the repository's code. Analysis works on the
// log the CI provider already produced. Executing the checkout is reserved for
// the verification step, where a baseline run and a patched run have to
// actually happen before anything is called VERIFIED - and that is gated on
// ALLOW_REPO_EXECUTION as well as the per-run consent flag.
import { cp, readFile, readdir, stat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

import { config } from './config.js';
import { logger } from './logger.js';
import * as runs from './db/repos/runs.js';
import * as events from './db/repos/events.js';
import * as steps from './db/repos/steps.js';
import * as patches from './db/repos/patches.js';
import * as jobsRepo from './db/repos/jobs.js';
import * as repositories from './db/repos/repositories.js';
import { createWorkspace, removeWorkspace, newWorkspaceLabel } from './sandbox/workspace.js';
import { analyzeFailure } from './analysis/failure.js';
import { importWorkflowRun } from './github/import.js';
import { createGitHubClient } from './github/client.js';
import { requireRepositoryAccess } from './routes/repositories.js';
import { fromJson } from './db/repos/helpers.js';
import { createProvider } from './agent/provider.js';
import { fingerprintRepository } from './agent/fingerprint.js';
import { validateCitations } from './agent/citations.js';
import { verifyDiff } from './patch/verify.js';
import { reason as reasonFor } from './domain/patchStatus.js';
import { isTerminal } from './domain/runState.js';
import { createCheckoutReader } from './sandbox/checkout.js';
import { containsSecret, redactSecrets } from './security/redact.js';
import { fixtureRepoPath, fixtureLogPath } from './fixtures/catalog.js';
import { trackWorkflowRun, TRACK_RETRY_DELAY_MS, TRACK_MAX_DELAY_MS } from './tracking/workflow.js';

/**
 * Is this worker still allowed to write to the run?
 *
 * The lease is the worker's right to write. If it has lapsed - because the
 * worker stalled long enough for another one to claim the job - a write from
 * this worker would be a write from a worker that no longer owns the work.
 * The check is done before every business-row write, not once at the start.
 */
function assertLeaseHeld(db, lease) {
  if (!lease) return;
  if (jobsRepo.holdsLease(db, lease.jobId, lease.leaseOwner)) return;
  const error = new Error('The lease for this job expired; the run was left to the worker that owns it.');
  error.code = 'LEASE_LOST';
  throw error;
}

function withLease(db, lease, write) {
  return db.transaction(() => {
    assertLeaseHeld(db, lease);
    return write();
  }).immediate();
}

/** Append a timeline entry and the matching event in one place. */
function record(db, { runId, userId, kind, title, detail = null, status = 'ok', eventType = null, payload = null, lease = null }) {
  return withLease(db, lease, () => {
    const step = steps.addStep(db, {
      runId,
      userId,
      seq: steps.nextSeq(db, runId),
      kind,
      title,
      detail,
      status,
    });
    events.appendEvent(db, { runId, userId, type: eventType ?? 'step.discovered', payload: payload ?? { kind, title, status } });
    return step;
  });
}

/** The largest chunk of a log that is kept in the run's history. */
const MAX_STORED_LOG_BYTES = 256 * 1024;

/**
 * Cap what is stored, keeping the head and the tail.
 *
 * The head has the failure's header and the tail has the summary; the middle
 * is the build output nobody reads.
 */
export function capForStorage(text) {
  const value = String(text ?? '');
  if (value.length <= MAX_STORED_LOG_BYTES) return value;

  const half = Math.floor(MAX_STORED_LOG_BYTES / 2);
  const removed = value.length - MAX_STORED_LOG_BYTES;
  return [
    value.slice(0, half),
    `\n[... ${removed} characters omitted from the stored copy; the analysis used the whole log ...]\n`,
    value.slice(value.length - half),
  ].join('');
}

/** The first step of a given kind, in order. */
function findStep(db, runId, kind) {
  return (
    db
      .prepare('SELECT * FROM steps WHERE run_id = ? AND kind = ? ORDER BY seq ASC LIMIT 1')
      .get(runId, kind) ?? null
  );
}

/** Move the run to a new state and tell every listener about it. */
function transition(db, { runId, userId, state, errorCode = null, errorMessage = null, failureSignature = null, lease = null }) {
  withLease(db, lease, () => {
    runs.updateRunState(db, userId, runId, state, { errorCode, errorMessage, failureSignature });
    events.appendEvent(db, { runId, userId, type: 'run.state', payload: { state } });
  });
}

/**
 * Run one investigation to completion.
 *
 * Exported separately from the polling loop so a test (or the API) can run a
 * single run deterministically, without a background timer.
 */
export async function investigateRun(db, { runId, userId, overrides = {}, lease = null, revalidation = false, signal }) {
  signal?.throwIfAborted();
  const run = runs.getRun(db, userId, runId);
  if (!run) {
    const error = new Error('Run not found');
    error.code = 'NOT_FOUND';
    throw error;
  }

  const sourceType = run.source_type;
  const sourceRef = run.source_ref;

  // A fixture's checkout and log are materialised on disk. A GitHub run's
  // were downloaded and stored with the run, so they are read back from the
  // run's own steps.
  const importedSource = sourceType === 'fixture' ? null : findStep(db, runId, 'imported_source');
  const importedLog = sourceType === 'fixture' ? null : findStep(db, runId, 'log');

  // `overrides` lets a test point the worker at its own checkout and log
  // instead of the fixture material, so the pipeline can be tested without
  // depending on generated artefacts.
  let sourceDir =
    overrides.sourceDir ??
    (sourceType === 'fixture' ? fixtureRepoPath(sourceRef) : importedSource?.detail);
  const logFile = overrides.logPath ?? (sourceType === 'fixture' ? fixtureLogPath(sourceRef) : null);

  transition(db, { runId, userId, state: 'QUEUED', lease });
  record(db, { runId, userId, kind: 'queue', title: 'Investigation queued', detail: sourceRef, lease });

  transition(db, { runId, userId, state: 'FETCHING_SOURCE', lease });

  // --- 1. check the source out -------------------------------------------------
  let workspace = null;
  let downloadedLog = null;
  let stagedArchive = null;
  const removeCheckout = (entry) => entry && removeWorkspace(config.sandboxRoot, entry.root, {
    expectedId: entry.id,
  }).catch((error) => logger.warn({ err: error, workspace: entry.id }, 'could not remove workspace'));
  const removeCheckouts = async () => {
    await removeCheckout(workspace);
    if (stagedArchive && (!lease || jobsRepo.holdsLease(db, lease.jobId, lease.leaseOwner))) {
      await removeCheckout(stagedArchive);
    }
  };
  try {
    if (sourceType === 'github') {
      const stored = repositories.repositoryForRun(db, userId, runId);
      if (stored) requireRepositoryAccess(userId, stored);
      if (sourceDir && !await stat(sourceDir).catch(() => null)) sourceDir = null;
    }
    const tracking = fromJson(run.tracking) ?? fromJson(run.source_context_json)?.workflow;
    if (!sourceDir && sourceType === 'github' && tracking) {
      const github = overrides.githubClient ?? createGitHubClient();
      if (!overrides.githubClient && config.github.mode !== 'live') {
        throw new Error('GitHub imports require live mode.');
      }
      const instance = github.instance(tracking.instanceId);
      const repository = await github.getRepository(tracking);
      requireRepositoryAccess(userId, repository);
      if (run.github_repository_id && String(repository.id) !== run.github_repository_id) {
        throw new Error('The original GitHub repository identity has changed.');
      }
      assertLeaseHeld(db, lease);
      const runUrl = `${instance.webUrl}/${tracking.owner}/${tracking.repo}/actions/runs/${tracking.workflowRunId}`;
      const imported = await importWorkflowRun({
        runUrl, jobId: tracking.jobId ?? run.job_id, client: github,
        expectedRepositoryId: run.github_repository_id,
        expectedHeadSha: run.commit_sha,
        expectedRunAttempt: tracking.runAttempt,
      });
      sourceDir = imported.checkoutPath;
      downloadedLog = imported.logText;
      workspace = { root: path.dirname(sourceDir), repo: sourceDir, id: imported.workspaceId };
      withLease(db, lease, () => {
        runs.updateRunState(db, userId, runId, 'FETCHING_SOURCE', {
          commitSha: imported.workflowRun.headSha,
          workflowStatus: imported.workflowRun.status,
          workflowConclusion: imported.workflowRun.conclusion,
          jobId: imported.job.id,
          jobName: imported.job.name,
        });
        const saved = repositories.repositoryForRun(db, userId, runId);
        if (saved) repositories.completeTrackedImport(db, userId, saved.id, runId, {
          jobId: imported.job.id, commitSha: imported.workflowRun.headSha,
        });
      });
    }
    if (!sourceDir) {
      throw new Error(`No source is available for this run (source type "${sourceType}").`);
    }

    if (!workspace) {
      // Use a separate checkout for every attempt. A retried job may still
      // have a previous worker running, so keep the staged import immutable.
      if (sourceType === 'github' && !overrides.sourceDir) {
        const root = path.dirname(path.resolve(sourceDir));
        stagedArchive = { root, id: path.basename(root) };
      }
      workspace = await createWorkspace({ root: config.sandboxRoot, label: newWorkspaceLabel(runId) });
      for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
        await cp(path.join(sourceDir, entry.name), path.join(workspace.repo, entry.name), {
          recursive: true, verbatimSymlinks: true,
        });
      }
    }
    withLease(db, lease, () => {
      runs.setCheckoutPath(db, userId, runId, workspace.repo);
      events.appendEvent(db, { runId, userId, type: 'source.ready', payload: { sourceType, sourceRef } });
      record(db, { runId, userId, kind: 'source', title: 'Source checked out', detail: sourceRef });
    });
  } catch (error) {
    await removeCheckouts();
    if (signal?.aborted) throw error;
    transition(db, { runId, userId, state: 'FAILED', errorCode: 'source_unavailable', errorMessage: error.message, lease });
    record(db, { runId, userId, kind: 'source', title: 'Source could not be checked out', detail: error.message, status: 'failed', lease });
    return { ok: false, error };
  }

  try {
    // --- 2. load the CI log ----------------------------------------------------
    transition(db, { runId, userId, state: 'INVESTIGATING', lease });
    withLease(db, lease, () => events.appendEvent(db, { runId, userId, type: 'agent.started', payload: { mode: config.llm.mode } }));

    let logText = downloadedLog;
    if (logFile) {
      try {
        logText = await readFile(logFile, 'utf8');
      } catch {
        throw new Error(
          `No captured log for "${sourceRef}". Run "npm run fixtures:capture" to generate it.`,
        );
      }
    } else if (!logText && importedLog?.detail) {
      logText = importedLog.detail;
    }
    if (!logText) {
      throw new Error(`No CI log is available for "${sourceRef}".`);
    }

    // The log is scrubbed once, here, and everything downstream uses the
    // scrubbed copy.
    //
    // A CI log is untrusted input from a third party's pipeline, and it very
    // often contains something that looks exactly like a credential: a
    // registry URL with a password in it, an `::set-output` line, a token
    // echoed by a failing step. The raw log would be stored in the run's
    // history, returned to the browser over the API, and sent to the model
    // provider - three places it should never reach.
    //
    // Redaction preserves the line count, so the line numbers the analysis
    // reports still point at the right lines of the original log.
    logText = redactSecrets(logText);

    if (importedLog?.detail) {
      // Import already stored a redacted, capped log step; emit the event
      // without duplicating the full log step in `steps`.
      withLease(db, lease, () => {
        events.appendEvent(db, {
          runId,
          userId,
          type: 'log.ready',
          payload: { bytes: logText.length },
        });
      });
    } else {
      record(db, {
        runId,
        userId,
        kind: 'log',
        title: 'CI log loaded',
        detail: capForStorage(logText),
        eventType: 'log.ready',
        payload: { bytes: logText.length },
        lease,
      });
    }

    // --- 3. analyse ------------------------------------------------------------
    // The log's paths point at the checkout the CI provider used. For a
    // fixture that is the materialised fixture directory; the sandbox copy
    // has the same layout, so both roots are offered and the frames come out
    // repository-relative.
    assertLeaseHeld(db, lease);
    const analysisRoots = [sourceDir, workspace.repo];
    if (run.source_type === 'github' && typeof run.repository === 'string') {
      const repoName = run.repository.split('/')[1];
      if (repoName) {
        analysisRoots.push(`/home/runner/work/${repoName}/${repoName}`);
      }
      analysisRoots.push('/github/workspace');
    }
    const analysis = analyzeFailure(logText, { roots: analysisRoots });
    record(db, {
      runId,
      userId,
      kind: 'analysis',
      title: `Failure classified as ${analysis.category}`,
      detail: redactSecrets(analysis.signature ?? '').slice(0, 512),
      lease,
    });

    // --- 4. diagnose, and check every claim ------------------------------------
    // The provider proposes; the citation validator decides whether the
    // proposal is backed by the code. A live model gets no special trust: its
    // citations go through exactly the same check.
    const reader = createCheckoutReader(workspace.repo);
    const files = await reader.listFiles();

    // The fingerprint of the checkout, by content.
    //
    // It is what the replay cache is keyed on, so it has to describe the
    // bytes rather than the file names: two checkouts with the same layout
    // and different contents are different repositories.
    //
    // When the tree changes while it is being hashed the fingerprint is not
    // stable, and nothing is cached against it. That is the safe answer -
    // a fingerprint that described a repository which does not exist would
    // poison the cache.
    const fingerprint = await fingerprintRepository(workspace.repo);
    const contentFingerprint = fingerprint.stable ? fingerprint.fingerprint : null;
    if (!fingerprint.stable) {
      logger.warn(
        { reason: fingerprint.reason, workspace: workspace.id },
        'the checkout changed while it was being fingerprinted; the replay cache is not used for this run',
      );
    }

    const repository = repositories.repositoryForRun(db, userId, runId);
    assertLeaseHeld(db, lease);
    const priorDiagnosis = revalidation ? fromJson(run.diagnosis_json, null) : null;
    if (revalidation && !priorDiagnosis?.patch) throw new Error('The original patch is unavailable.');
    const proposal = priorDiagnosis ?? await createProvider().diagnose({
      analysis,
      signal,
      checkoutRoot: workspace.repo,
      logText,
      files,
      sourceRef,
      repositoryIdentity: repository ? `${repository.instance_id}/${repository.github_repository_id ?? repository.full_name}` : run.repository ?? sourceRef,
      fixture: sourceType === 'fixture',
      model: config.llm.model,
      contentFingerprint,
      failureSignature: analysis.signature ?? null,
      logIdentity: createHash('sha256').update(logText).digest('hex'),
      readFile: reader.readFile,
      listFiles: reader.listFiles,
      searchFiles: reader.searchFiles,
    });

    // Omit secret-bearing excerpts entirely. Material retained as evidence
    // must still match the corresponding source line verbatim.
    const citations = (proposal.citations ?? []).filter((citation) =>
      !containsSecret(citation?.quote) && !containsSecret(citation?.file),
    ).map((citation) => ({ ...citation, note: redactSecrets(citation?.note ?? '') }));
    const patch = containsSecret(proposal.patch) ? null : proposal.patch;
    const diagnosis = {
      summary: redactSecrets(proposal.summary ?? ''),
      rootCause: redactSecrets(proposal.rootCause ?? ''),
      suggestedFix: redactSecrets(proposal.suggestedFix ?? ''),
      category: redactSecrets(proposal.category ?? ''),
      confidence: proposal.confidence,
      producedBy: redactSecrets(proposal.producedBy ?? ''),
      patch,
      citations,
    };
    const evidence = await validateCitations(citations, { checkoutRoot: workspace.repo });
    assertLeaseHeld(db, lease);

    const rawConfidence = Number.isFinite(Number(diagnosis.confidence)) ? Number(diagnosis.confidence) : 0;
    let calibratedConfidence = rawConfidence;
    if (!evidence.supported) {
      calibratedConfidence = Math.min(calibratedConfidence, 0.3);
    } else if (evidence.validCount < evidence.total) {
      calibratedConfidence = Math.min(calibratedConfidence, 0.6);
    }

    const verifiedCitations = evidence.results
      .filter((result) => result.status === 'SUPPORTED')
      .map((result) => result.citation);

    const stored = {
      ...diagnosis,
      confidence: calibratedConfidence,
      evidence: {
        supported: evidence.supported,
        allSupported: evidence.allSupported,
        validCount: evidence.validCount,
        total: evidence.total,
        results: evidence.results.map((result) => ({
          status: result.status,
          file: result.citation?.file ?? null,
          line: result.citation?.line ?? null,
          reason: result.reason,
        })),
      },
    };

    withLease(db, lease, () => {
      runs.saveDiagnosis(db, userId, runId, stored);
      events.appendEvent(db, {
        runId,
        userId,
        type: 'agent.diagnosis',
        payload: {
          summary: stored.summary,
          category: stored.category,
          confidence: stored.confidence,
          citations: stored.citations.length,
          evidenceSupported: stored.evidence.supported,
        },
      });
      record(db, {
        runId,
        userId,
        kind: 'diagnosis',
        title: 'Diagnosis produced',
        detail: stored.rootCause,
        payload: { category: stored.category, evidenceSupported: stored.evidence.supported },
      });
    });

    // --- 5. verify the proposed patch -------------------------------------------
    // If the provider proposed a diff, it is put to the only test that
    // matters: run the project's own command before the patch and after it.
    // If it did not, the record says so and the status is UNVERIFIED - the
    // honest answer when nothing was executed.
    let patchRecord;
    if (patch) {
      const patchIdentity = createHash('sha256').update(patch).digest('hex');
      const executionAllowed = withLease(db, lease, () => {
        events.appendEvent(db, { runId, userId, type: 'verification.started', payload: { hasPatch: true } });
        runs.setValidation(db, userId, runId, 'RUNNING');
        return executionAllowedFor(db, userId, runs.getRun(db, userId, runId));
      });

      const verification = await verifyDiff({
        checkoutRoot: workspace.repo,
        diffText: patch,
        // The consent to execute, and the acknowledgement that a patch
        // changes a test file, are two different decisions.
        executionAllowed,
        testsModifiedAcknowledged: Boolean(revalidation && run.tests_modified_ack),
        globalExecutionAllowed: overrides.globalExecutionAllowed ?? config.execution.allowed,
        repositoryIdentity: repository ? `${repository.instance_id}/${repository.github_repository_id ?? repository.full_name}` : run.repository ?? sourceRef,
        commitSha: runs.getRun(db, userId, runId)?.commit_sha ?? null,
        patchIdentity,
        expectedFailure: sourceType === 'github' ? analysis : null,
        executeTests: overrides.executeTests,
        chooseRuntime: overrides.chooseRuntime,
        signal,
      });

      signal?.throwIfAborted();
      withLease(db, lease, () => {
        // Dependency setup and the test runs are two different phases, and the
        // timeline says so. A failure in the first is not a failing test.
        const provisioning = verification.evidence?.provisioning ?? null;
        if (provisioning) {
          record(db, {
            runId,
            userId,
            kind: 'dependency_setup',
            title:
              provisioning.status === 'installed'
                ? 'Dependencies installed'
                : provisioning.status === 'skipped'
                  ? 'Dependency installation skipped'
                  : 'Dependency installation could not be contained',
            detail: provisioning.message ?? provisioning.command ?? null,
            status: provisioning.status === 'installed' ? 'ok' : 'failed',
            eventType: 'dependency.setup',
            payload: {
              status: provisioning.status,
              reasonCode: provisioning.reasonCode ?? null,
              packageManager: provisioning.packageManager,
              packageManagerVersion: provisioning.packageManagerVersion,
              exitCode: provisioning.exitCode,
              durationMs: provisioning.durationMs,
            },
          });
        }

        record(db, {
          runId,
          userId,
          kind: 'test_execution',
          title: 'Tests executed in the sandbox',
          detail: verification.reason,
          status: verification.status === 'VERIFIED' ? 'ok' : 'failed',
          payload: {
            status: verification.status,
            reasonCode: verification.reasonCode,
            isolation: verification.baseline?.isolation ?? verification.patched?.isolation ?? null,
          },
        });

        runs.setValidation(db, userId, runId, verification.status === 'VERIFIED' ? 'PASSED' : 'FAILED', {
          reason: verification.reason ?? verification.reasonCode ?? null,
        });

        patchRecord = patches.createPatch(db, {
          runId,
          diff: patch,
          files: verification.files ?? [],
          status: verification.status,
          reason: verification.reason,
          runner: verification.runner,
          citations: verifiedCitations,
        });
        patches.updatePatchVerification(db, patchRecord.id, {
          status: verification.status,
          reason: verification.reason,
          baseline: verification.baseline,
          patched: verification.patched,
          runner: verification.runner,
          evidence: verification.evidence ?? null,
        });

        runs.saveVerification(db, userId, runId, {
          status: verification.status,
          reason: verification.reason,
        });

        events.appendEvent(db, {
          runId,
          userId,
          type: 'verification.result',
          payload: { status: verification.status, reasonCode: verification.reasonCode },
        });
        record(db, {
          runId,
          userId,
          kind: 'verification',
          title: `Patch ${verification.status}`,
          detail: verification.reason,
          status: verification.status === 'VERIFIED' ? 'ok' : 'failed',
        });
      });
    } else {
      // No patch was proposed, so there is nothing to validate. The
      // lifecycle is closed explicitly rather than left pending.
      withLease(db, lease, () => {
        runs.setValidation(db, userId, runId, 'NOT_REQUIRED', { reason: reasonFor('NO_PATCH') });

        patchRecord = patches.createPatch(db, {
          runId,
          diff: null,
          files: [],
          status: 'UNVERIFIED',
          reason: reasonFor('NO_PATCH'),
          runner: 'none',
          citations: verifiedCitations,
        });
      });
    }

    withLease(db, lease, () => {
      events.appendEvent(db, {
        runId,
        userId,
        type: 'patch.ready',
        payload: { patchId: patchRecord.id, status: patchRecord.status },
      });

      transition(db, {
        runId,
        userId,
        state: 'COMPLETED',
        errorCode: analysis.errorName,
        errorMessage: analysis.message,
        // The failure signature comes from a log, which is untrusted input.
        // It is scrubbed and bounded before it is stored: it is data, not a
        // command, and it must not be able to carry a credential into the
        // database.
        failureSignature: redactSecrets(analysis.signature ?? '').slice(0, 512),
        lease,
      });
      events.appendEvent(db, { runId, userId, type: 'run.completed', payload: { state: 'COMPLETED' } });
    });

    return { ok: true, analysis, diagnosis: stored };
  } catch (error) {
    if (signal?.aborted) throw error;
    transition(db, { runId, userId, state: 'FAILED', errorCode: 'investigation_failed', errorMessage: error.message, lease });
    record(db, { runId, userId, kind: 'error', title: 'Investigation failed', detail: error.message, status: 'failed', lease });
    return { ok: false, error };
  } finally {
    await removeCheckouts();
  }
}

/**
 * Is this run allowed to execute repository code?
 *
 * The per-run consent is the usual answer. A repository the user has
 * explicitly trusted, with the `allow` policy saved against it, is the
 * other one - and it is a decision the user made deliberately, not something
 * inferred from having imported the repository before. History is not trust.
 */
function executionAllowedFor(db, userId, run) {
  if (run.allow_execution) return true;
  const repository = repositories.repositoryForRun(db, userId, run.id);
  if (!repository) return false;
  if (!repository.trusted || !repositories.hasRepositoryOwnerGrant(userId, repository) ||
      repository.github_repository_id !== run.github_repository_id) return false;
  return repository.execution_policy === 'allow';
}

/**
 * Run one tracking job.
 *
 * A tracked run is waiting for a workflow to finish. The job checks, and:
 *
 *   - the workflow is still running: the job is released for another
 *     attempt;
 *   - the workflow has finished: the run goes back on the queue as an
 *     ordinary investigation;
 *   - the attempt budget is spent, or the run is no longer available: the
 *     run leaves the TRACKING state for TRACKING_EXPIRED. It never stays in
 *     TRACKING for ever.
 */
async function runTrackingJob(db, { job, run, leaseOwner, signal }) {
  signal?.throwIfAborted();
  const lease = { jobId: job.id, leaseOwner };
  const result = await trackWorkflowRun(db, {
    runId: job.run_id, userId: run.user_id, job, signal,
    write: (callback) => withLease(db, lease, callback),
  });
  signal?.throwIfAborted();
  assertLeaseHeld(db, { jobId: job.id, leaseOwner });

  if (result.outcome === 'still_running') {
    // Released, not failed: the job is picked up again after a delay, and
    // the attempt counter is what eventually ends the wait.
    jobsRepo.failJob(db, job.id, new Error('the workflow run has not finished yet'), {
      retryable: true,
      delayMs: TRACK_RETRY_DELAY_MS, maxDelayMs: TRACK_MAX_DELAY_MS,
      leaseOwner,
    });
    return;
  }

  if (result.outcome === 'finished') {
    jobsRepo.completeJob(db, job.id, { leaseOwner });
    return;
  }

  if (result.outcome === 'expired') {
    jobsRepo.completeJob(db, job.id, { error: new Error('the tracked run expired'), leaseOwner });
    return;
  }

  withLease(db, { jobId: job.id, leaseOwner }, () => {
    const failure = jobsRepo.failJob(db, job.id, result.error, { retryable: true, delayMs: TRACK_RETRY_DELAY_MS, maxDelayMs: TRACK_MAX_DELAY_MS, leaseOwner });
    if (failure && !failure.retried) {
      transition(db, {
        runId: job.run_id, userId: run.user_id, state: 'TRACKING_EXPIRED',
        errorCode: 'tracking_attempts_exhausted', errorMessage: result.error?.message,
      });
    }
  });
}

/**
 * How long a claimed job stays claimed, and how often the claim is renewed.
 *
 * A verification job can run for a long time: the install step, then the
 * baseline test run, then the patched test run, each with its own timeout.
 * A lease that expired in the middle of that would let a second worker - or
 * the recovery pass at boot - pick the job up and run it again while the
 * first attempt was still going.
 *
 * So the lease is generous and it is renewed while the job runs. A worker that
 * dies stops renewing, its lease lapses, and the job is recovered; a worker
 * that is alive keeps the lease ahead of it.
 */
const LEASE_MS = 15 * 60_000;
const LEASE_RENEW_INTERVAL_MS = 60_000;

/**
 * The polling loop.
 *
 * One job at a time, claimed with a database lease, so two workers (or a
 * worker and a restarted process) never process the same job twice.
 */
export function startWorker({ db, pollIntervalMs = 500, leaseOwner: workerLabel = `worker-${process.pid}` } = {}) {
  let running = false;
  let wake = null;
  let loop = null;
  let active = null;

  // An interruptible sleep, so `stop()` does not have to wait out a whole
  // poll interval before the loop notices that it should end.
  const sleep = (ms) =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  async function tick() {
    if (!running) return;
    try {
      const leaseOwner = `${workerLabel}:${randomUUID()}`;
      const job = jobsRepo.claimNext(db, {
        leaseOwner,
        leaseMs: LEASE_MS,
        kinds: ['investigate', 'track_workflow'],
      });
      if (!job) return;

      // The job row does not carry the owner; the run it belongs to does.
      const run = runs.getRunInternal(db, job.run_id);
      if (!run) {
        jobsRepo.completeJob(db, job.id, { error: 'the run for this job no longer exists' });
        return;
      }

      logger.info({ jobId: job.id, runId: job.run_id }, 'job claimed');

      // Keep the lease fresh for as long as the work lasts.
      const renew = setInterval(() => {
        try {
          jobsRepo.renewLease(db, job.id, leaseOwner, LEASE_MS);
        } catch (error) {
          logger.warn({ err: error, jobId: job.id }, 'could not renew the job lease');
        }
      }, LEASE_RENEW_INTERVAL_MS);
      renew.unref?.();

      active = new AbortController();
      try {
        if (job.kind === 'track_workflow') {
          await runTrackingJob(db, { job, run, leaseOwner, signal: active.signal });
        } else {
          const result = await investigateRun(db, {
            runId: job.run_id,
            userId: run.user_id,
            lease: { jobId: job.id, leaseOwner },
            revalidation: Boolean(fromJson(job.payload_json)?.revalidation),
            signal: active.signal,
          });

          assertLeaseHeld(db, { jobId: job.id, leaseOwner });
          if (result.ok) jobsRepo.completeJob(db, job.id, { leaseOwner });
          else jobsRepo.completeJob(db, job.id, { error: result.error, leaseOwner });
        }
      } catch (error) {
        if (active.signal.aborted) {
          const interrupted = runs.getRunInternal(db, job.run_id);
          if (interrupted && !isTerminal(interrupted.state)) jobsRepo.releaseLease(db, job.id, leaseOwner);
          else jobsRepo.completeJob(db, job.id, { leaseOwner, error: interrupted?.state === 'COMPLETED' ? null : error });
        } else if (error?.code === 'LEASE_LOST') {
          // Another worker owns the lease; do not touch the job row.
          logger.warn({ jobId: job.id, runId: job.run_id }, 'worker lost job lease');
        } else {
          // Unexpected error: fail or requeue the job immediately instead of
          // leaving it stranded in RUNNING until LEASE_MS expires.
          const failure = jobsRepo.failJob(db, job.id, error, { leaseOwner });
          if (failure && !failure.retried) {
            const current = runs.getRunInternal(db, job.run_id);
            if (current && !isTerminal(current.state)) {
              const targetState = current.state === 'TRACKING' ? 'TRACKING_EXPIRED' : 'FAILED';
              transition(db, {
                runId: current.id,
                userId: current.user_id,
                state: targetState,
                errorCode: 'worker_error',
                errorMessage: error?.message ?? String(error),
              });
            }
          }
          throw error;
        }
      } finally {
        active = null;
        clearInterval(renew);
      }
    } catch (error) {
      logger.error({ err: error }, 'worker tick failed');
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      loop = (async () => {
        while (running) {
          await tick();
          if (!running) break;
          await sleep(pollIntervalMs);
        }
      })();
      logger.info({ workerLabel }, 'worker started');
    },
    async stop() {
      running = false;
      wake?.();
      wake = null;
      active?.abort(new Error('The worker is shutting down.'));
      await loop;
    },
  };
}

export default investigateRun;
