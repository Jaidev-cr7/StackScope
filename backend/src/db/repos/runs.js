// Runs.
//
// The single most important rule in this file: every read and write is scoped
// by `user_id` in the WHERE clause. The application never loads "all runs" and
// filters in JavaScript - doing so is how cross-tenant data leaks happen, and
// it does not scale past the demo dataset either.
import { config } from '../../config.js';
import { redactJson, redactSecrets } from '../../security/redact.js';
import { newId, nowIso, toJson, fromJson, boolToInt, intToBool, placeholders } from './helpers.js';
import { assertTransition } from '../../domain/runState.js';

const SORTABLE = new Set(['created_at', 'updated_at', 'state']);

const RUN_ACCESS = `(? OR NOT EXISTS (
  SELECT 1 FROM repository_imports AS i JOIN repositories AS r ON r.id = i.repository_id
  WHERE i.run_id = runs.id AND r.visibility IN ('private', 'internal')
))`;

export function canReadRun(db, userId, runId) {
  return Boolean(db.prepare(`SELECT 1 FROM runs WHERE id = ? AND user_id = ? AND ${RUN_ACCESS}`)
    .get(runId, userId, Number(config.github.privateUserIds.includes(userId))));
}

const LIST_COLUMNS = `
  id, user_id, source_type, source_ref, repository, commit_sha, workflow_run_id,
  workflow_name, workflow_status, workflow_conclusion, job_name, job_id,
  state, error_code, error_message, failure_signature, failure_category,
  verification_status, verification_reason, confidence, commit_url,
  allow_execution, tracking, validation, validation_reason, tests_modified_ack,
  github_repository_id, github_instance_id, source_context_json,
  created_at, updated_at, started_at, completed_at
`;

export function createRun(db, input) {
  const id = input.id ?? newId();
  const ts = nowIso();
  db.prepare(
    `INSERT INTO runs (
       id, user_id, source_type, source_ref, repository, commit_sha,
       workflow_run_id, workflow_name, workflow_status, workflow_conclusion,
       job_name, job_id, state, failure_signature, checkout_path,
       commit_url, allow_execution, tracking, validation, validation_reason,
       tests_modified_ack, github_repository_id, github_instance_id, source_context_json, created_at, updated_at
     ) VALUES (${Array(26).fill('?').join(',')})`,
  ).run(
    id,
    input.userId,
    input.sourceType,
    redactSecrets(input.sourceRef),
    input.repository == null ? null : redactSecrets(input.repository),
    input.commitSha ?? null,
    input.workflowRunId ?? null,
    input.workflowName == null ? null : redactSecrets(input.workflowName),
    input.workflowStatus ?? null,
    input.workflowConclusion ?? null,
    input.jobName == null ? null : redactSecrets(input.jobName),
    input.jobId ?? null,
    input.state ?? 'CREATED',
    input.failureSignature == null ? null : redactSecrets(input.failureSignature),
    input.checkoutPath ?? null,
    input.commitUrl == null ? null : redactSecrets(input.commitUrl),
    boolToInt(input.allowExecution),
    // The tracking record is JSON: it holds the coordinates of the workflow
    // run being watched, not a scalar.
    input.tracking === undefined || input.tracking === null ? null : toJson(input.tracking),
    input.validation ?? null,
    input.validationReason ?? null,
    boolToInt(input.testsModifiedAck),
    input.githubRepositoryId ?? null,
    input.githubInstanceId ?? null,
    toJson(redactJson(input.sourceContext)),
    ts,
    ts,
  );
  return getRun(db, input.userId, id);
}

/** Ownership-scoped fetch. Returns null when the run is not the user's. */
export function getRun(db, userId, runId) {
  // better-sqlite3 returns `undefined` for a miss; normalise so callers can
  // compare against null without every caller remembering to.
  return db.prepare(`SELECT * FROM runs WHERE id = ? AND user_id = ?`).get(runId, userId) ?? null;
}

export function getRunInternal(db, runId) {
  return db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) ?? null;
}

export function listRuns(db, userId, { limit = 50, offset = 0, sort = 'created_at' } = {}) {
  const column = SORTABLE.has(sort) ? sort : 'created_at';
  const direction = column === 'created_at' ? 'DESC' : 'ASC';
  const rows = db
    .prepare(
      `SELECT ${LIST_COLUMNS} FROM runs
       WHERE user_id = ? AND ${RUN_ACCESS}
       ORDER BY ${column} ${direction}
       LIMIT ? OFFSET ?`,
    )
    .all(userId, Number(config.github.privateUserIds.includes(userId)), limit, offset);
  const total = db.prepare(`SELECT COUNT(*) AS count FROM runs WHERE user_id = ? AND ${RUN_ACCESS}`)
    .get(userId, Number(config.github.privateUserIds.includes(userId))).count;
  return { rows, total };
}

export function updateRunState(db, userId, runId, nextState, patch = {}) {
  const existing = getRun(db, userId, runId);
  if (!existing) {
    const error = new Error('Run not found');
    error.code = 'NOT_FOUND';
    throw error;
  }
  // Revalidation is the explicit action that can reopen a completed run.
  if (!(patch.revalidation && existing.state === 'COMPLETED' && nextState === 'QUEUED')) {
    assertTransition(existing.state, nextState);
  }

  const terminal = ['COMPLETED', 'FAILED', 'CANCELLED', 'TRACKING_EXPIRED'].includes(nextState);

  // The error fields belong to the *state*. A run that failed and was then
  // retried still carried the first failure's code and message, so the UI
  // showed a stale error next to a fresh investigation. They are cleared on
  // every transition that is not a failure, and set on the ones that are.
  const isFailure = ['FAILED', 'TRACKING_EXPIRED'].includes(nextState);
  const errorCode = isFailure ? (patch.errorCode ?? existing.error_code) : null;
  const errorMessage = isFailure ? (patch.errorMessage ?? existing.error_message) : null;

  db.prepare(
    `UPDATE runs SET
       state = ?,
       error_code = ?,
       error_message = ?,
       failure_signature = COALESCE(?, failure_signature),
       commit_sha = COALESCE(?, commit_sha),
       workflow_status = COALESCE(?, workflow_status),
       workflow_conclusion = COALESCE(?, workflow_conclusion),
       job_name = COALESCE(?, job_name),
       job_id = COALESCE(?, job_id),
       updated_at = ?,
       started_at = CASE WHEN ? IS NOT NULL AND started_at IS NULL THEN ? ELSE started_at END,
       validation = CASE WHEN ? = 1 AND validation IN ('PENDING', 'RUNNING') THEN 'FAILED' ELSE validation END,
       validation_reason = CASE WHEN ? = 1 AND validation IN ('PENDING', 'RUNNING') THEN ? ELSE validation_reason END,
       completed_at = CASE WHEN ? = 1 THEN ? WHEN ? = 'QUEUED' THEN NULL ELSE completed_at END
     WHERE id = ? AND user_id = ?`,
  ).run(
    nextState,
    errorCode,
    errorMessage == null ? null : redactSecrets(errorMessage),
    patch.failureSignature == null ? null : redactSecrets(patch.failureSignature).slice(0, 512),
    patch.commitSha ?? null,
    patch.workflowStatus ?? null,
    patch.workflowConclusion ?? null,
    patch.jobName == null ? null : redactSecrets(patch.jobName),
    patch.jobId ?? null,
    nowIso(),
    patch.startedAt ?? null,
    patch.startedAt ?? null,
    terminal ? 1 : 0,
    terminal ? 1 : 0,
    errorMessage == null ? null : redactSecrets(errorMessage),
    terminal ? 1 : 0,
    nowIso(),
    nextState,
    runId,
    userId,
  );
  return getRun(db, userId, runId);
}

export function saveDiagnosis(db, userId, runId, diagnosis) {
  db.prepare(
    `UPDATE runs SET
       diagnosis_json = ?, failure_category = ?, confidence = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
  ).run(toJson(diagnosis), diagnosis.category ?? null, diagnosis.confidence ?? null, nowIso(), runId, userId);
}

export function saveVerification(db, userId, runId, { status, reason }) {
  db.prepare(
    `UPDATE runs SET verification_status = ?, verification_reason = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
  ).run(status, reason == null ? null : redactSecrets(reason), nowIso(), runId, userId);
}

export function setTracking(db, userId, runId, tracking) {
  db.prepare('UPDATE runs SET tracking = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(
    toJson(tracking),
    nowIso(),
    runId,
    userId,
  );
}

/**
 * Move the validation lifecycle of a run.
 *
 * The lifecycle is PENDING -> RUNNING -> PASSED | FAILED. It exists so that
 * a run cannot be left saying "validation pending" after it has finished:
 * every path that ends the investigation closes it.
 */
export function setValidation(db, userId, runId, validation, { reason = null } = {}) {
  db.prepare(
    `UPDATE runs SET validation = ?, validation_reason = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
  ).run(validation, reason == null ? null : redactSecrets(reason), nowIso(), runId, userId);
  return getRun(db, userId, runId);
}

/**
 * Acknowledge that a patch changes a test file.
 *
 * This is a *separate* decision from the consent to execute repository code.
 * Acknowledging that a test changed says "I know what that means"; it does
 * not say "run the code". Conflating the two means a user who acknowledges a
 * test change is silently granting execution, or that a user who grants
 * execution is silently acknowledging a test change. Neither is true.
 */
export function setTestsModifiedAck(db, userId, runId, acknowledged) {
  // The stale reason is cleared with it. The reason code said "the patch
  // changes a test file"; once the user has acknowledged that, leaving the
  // reason in place would show a reason for a state the run is no longer in.
  db.prepare(
    `UPDATE runs SET
       tests_modified_ack = ?,
       validation_reason = CASE WHEN ? = 1 THEN NULL ELSE validation_reason END,
       updated_at = ?
     WHERE id = ? AND user_id = ?`,
  ).run(boolToInt(acknowledged), boolToInt(acknowledged), nowIso(), runId, userId);
  return getRun(db, userId, runId);
}

export function setAllowExecution(db, userId, runId, allowed) {
  db.prepare(
    'UPDATE runs SET allow_execution = ?, updated_at = ? WHERE id = ? AND user_id = ?',
  ).run(boolToInt(allowed), nowIso(), runId, userId);
}

export function setCheckoutPath(db, userId, runId, checkoutPath) {
  db.prepare('UPDATE runs SET checkout_path = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(
    checkoutPath,
    nowIso(),
    runId,
    userId,
  );
}

/** Runs left mid-flight by a crash, found at boot so the worker can resume them. */
export function findInterruptedRuns(db) {
  return db
    .prepare(
      `SELECT * FROM runs
       WHERE state NOT IN ('COMPLETED','FAILED','CANCELLED')
         AND updated_at < ?`,
    )
    .all(new Date(Date.now() - 0).toISOString());
}

export function toPublicRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    sourceType: row.source_type,
    sourceRef: row.source_ref,
    repository: row.repository,
    commitSha: row.commit_sha,
    workflowRunId: row.workflow_run_id,
    workflowName: row.workflow_name,
    workflowStatus: row.workflow_status,
    workflowConclusion: row.workflow_conclusion,
    jobName: row.job_name,
    jobId: row.job_id,
    state: row.state,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    failureSignature: row.failure_signature,
    failureCategory: row.failure_category,
    verificationStatus: row.verification_status,
    verificationReason: row.verification_reason,
    confidence: row.confidence,
    commitUrl: row.commit_url,
    executionConsent: intToBool(row.allow_execution),
    testsModifiedAcknowledged: intToBool(row.tests_modified_ack),
    validation: row.validation ?? null,
    validationReason: row.validation_reason ?? null,
    tracking: fromJson(row.tracking, null),
    sourceContext: fromJson(row.source_context_json, null),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

/**
 * Full run detail for the run-detail view. `checkout_path` and `diagnosis_json`
 * are deliberately absent: the first is a server filesystem path the UI has no
 * business knowing, the second goes through its own sanitiser.
 */
export function toDetailedRun(row, { diagnosis, steps, patches }) {
  return {
    ...toPublicRun(row),
    diagnosis: diagnosis ?? null,
    steps: steps ?? [],
    patches: patches ?? [],
  };
}

export { placeholders };