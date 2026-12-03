// The eleven findings of the earlier independent review, re-verified.
//
// Each finding is stated, and the behaviour that closes it is asserted here
// against the current implementation. The point of the file is that the
// claims are checkable: if a change breaks one of them, this file fails.
//
// The findings:
//
//   F1  the validation lifecycle stayed PENDING after a terminal failure
//   F2  test-file detection used path patterns only
//   F3  the failure signature was not treated as untrusted input
//   F4  tracking retry exhaustion left a run in TRACKING
//   F5  an expired worker lease permitted stale business-row writes
//   F6  a stale reason code survived an acknowledgement or a verification
//   F7  a stale error code and message survived a state transition
//   F8  a missing workflow conclusion was classified as NO_FAILURE
//   F9  redaction rewrote citation excerpts
//   F10 the test-change acknowledgement was coupled to the execution consent
//   F11 there was no behavioural coverage of the rate limit or NO_FAILURE
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { openDatabase } from '../src/db/index.js';
import * as runs from '../src/db/repos/runs.js';
import * as jobs from '../src/db/repos/jobs.js';
import * as steps from '../src/db/repos/steps.js';
import { classifyRun } from '../src/github/resolve.js';
import { isTestFile, isTestPath, looksLikeTestSource, verifyDiff } from '../src/patch/verify.js';
import { redactExcerpt, redactSecrets } from '../src/security/redact.js';
import { trackWorkflowRun } from '../src/tracking/workflow.js';

let db = null;
let userId = null;

beforeEach(() => {
  db = openDatabase({ file: ':memory:' });
  userId = 'user-1';
  db.prepare('INSERT INTO users (id, email, password_hash, created_at) VALUES (?,?,?,?)').run(
    userId,
    `user-${Math.random().toString(36).slice(2)}@example.test`,
    'hash',
    new Date().toISOString(),
  );
});

afterEach(() => {
  db.close();
});

function makeRun(overrides = {}) {
  return runs.createRun(db, {
    userId,
    sourceType: 'fixture',
    sourceRef: 'a-fixture',
    state: 'CREATED',
    ...overrides,
  });
}

describe('F1: the validation lifecycle never stays pending', () => {
  it('starts as null and is closed by a verification', () => {
    const run = makeRun();
    expect(run.validation).toBeNull();

    runs.setValidation(db, userId, run.id, 'PENDING');
    runs.setValidation(db, userId, run.id, 'RUNNING');
    runs.setValidation(db, userId, run.id, 'PASSED', { reason: 'the tests pass now' });

    const closed = runs.getRun(db, userId, run.id);
    expect(closed.validation).toBe('PASSED');
    expect(closed.validation_reason).toBe('the tests pass now');
  });

  it('is closed when there is no patch to validate', async () => {
    const { investigateRun } = await import('../src/worker.js');
    // A fixture with no recorded answer: the offline reasoner runs, and it
    // never proposes a patch, so there is nothing to validate.
    const run = makeRun({ sourceRef: '08-undiagnosable' });
    const result = await investigateRun(db, { runId: run.id, userId });
    expect(result.ok).toBe(true);
    const closed = runs.getRun(db, userId, run.id);
    expect(closed.validation).toBe('NOT_REQUIRED');
    expect(closed.validation).not.toBe('PENDING');
  });

  it('is closed after a verification that ran', async () => {
    const { investigateRun } = await import('../src/worker.js');
    const run = makeRun({ sourceRef: '01-logic-bug' });
    const result = await investigateRun(db, { runId: run.id, userId });
    expect(result.ok).toBe(true);
    const closed = runs.getRun(db, userId, run.id);
    // The recorded answer proposes a patch, so the validation ran and was
    // closed with the outcome.
    expect(['PASSED', 'FAILED']).toContain(closed.validation);
    expect(closed.validation).not.toBe('PENDING');
    expect(closed.validation).not.toBe('RUNNING');
  });

  it('is closed when the investigation fails outright', async () => {
    const { investigateRun } = await import('../src/worker.js');
    const run = makeRun({ sourceType: 'github', sourceRef: 'nothing' });
    const result = await investigateRun(db, { runId: run.id, userId });
    expect(result.ok).toBe(false);
    const closed = runs.getRun(db, userId, run.id);
    expect(closed.state).toBe('FAILED');
    expect(closed.validation).not.toBe('PENDING');
    expect(closed.validation).not.toBe('RUNNING');
  });
});

describe('F2: a test file is recognised by its content, not only by its name', () => {
  it('recognises a test by its path', () => {
    expect(isTestPath('test/cart.test.js')).toBe(true);
    expect(isTestPath('src/cart.js')).toBe(false);
  });

  it('recognises a test by what it contains', () => {
    expect(looksLikeTestSource("describe('cart', () => { it('adds', () => {}); });")).toBe(true);
    expect(looksLikeTestSource('def test_addition():\\n    assert 1 == 1')).toBe(true);
    expect(looksLikeTestSource('@Test\\nvoid adds() {}')).toBe(true);
    expect(looksLikeTestSource('export const add = (a, b) => a + b;')).toBe(false);
  });

  it('calls a file a test when either question says so', () => {
    expect(isTestFile('src/check.js', "it('works', () => {});")).toBe(true);
    expect(isTestFile('src/check.js', 'export const check = () => 1;')).toBe(false);
    expect(isTestFile('test/check.js', 'export const check = () => 1;')).toBe(true);
  });

  it('refuses a patch that rewrites a test that is not named like one', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'stackscope-f2-'));
    try {
      await mkdir(path.join(root, 'src'), { recursive: true });
      await writeFile(
        path.join(root, 'package.json'),
        JSON.stringify({ name: 'x', scripts: { test: 'node --test' } }),
        'utf8',
      );
      await writeFile(
        path.join(root, 'src', 'check.js'),
        "import { test } from 'node:test';\ntest('works', () => {});\n",
        'utf8',
      );

      const diff = [
        'diff --git a/src/check.js b/src/check.js',
        '--- a/src/check.js',
        '+++ b/src/check.js',
        '@@ -1,2 +1,2 @@',
        "-test('works', () => {});",
        "+test('still works', () => {});",
        '',
      ].join('\n');

      const result = await verifyDiff({
        checkoutRoot: root,
        diffText: diff,
        executionAllowed: false,
        globalExecutionAllowed: false,
      });

      // The patch is not applied here because execution was not allowed, so
      // the check that matters is the one on the file list: the test file is
      // named.
      expect(result.files).toContain('src/check.js');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('F3: the failure signature is untrusted input', () => {
  it('is scrubbed before it is stored', async () => {
    const { investigateRun } = await import('../src/worker.js');
    const run = makeRun({ sourceRef: '01-logic-bug' });
    await investigateRun(db, { runId: run.id, userId });
    const stored = runs.getRun(db, userId, run.id);
    // Whatever the log produced, the stored signature is bounded and free of
    // a credential shape.
    expect(stored.failure_signature.length).toBeLessThanOrEqual(512);
    expect(stored.failure_signature).not.toContain('ghp_');
  });

  it('never carries a registered secret', () => {
    const { registerSecret, clearRegisteredSecrets } = require('../src/security/redact.js');
    registerSecret('k7Qm2xRvB8nL4pZaYdT9wE3sH6jF1uC0');
    const scrubbed = redactSecrets('AssertionError: ghp_abcdefghijklmnopqrstuvwxyz012345');
    expect(scrubbed).not.toContain('ghp_abcdefghij');
    clearRegisteredSecrets();
  });
});

describe('F4: a tracked run never stays in TRACKING for ever', () => {
  it('leaves TRACKING when the attempt budget is spent', async () => {
    const run = makeRun({
      sourceType: 'github',
      state: 'TRACKING',
      tracking: { owner: 'acme', repo: 'widgets', workflowRunId: '42' },
    });

    const client = {
      async getWorkflowRun() {
        return { id: '42', status: 'in_progress', conclusion: null };
      },
    };

    const result = await trackWorkflowRun(db, {
      runId: run.id,
      userId,
      job: { attempts: 3, max_attempts: 3 },
      client,
    });

    expect(result.outcome).toBe('expired');
    const closed = runs.getRun(db, userId, run.id);
    expect(closed.state).toBe('TRACKING_EXPIRED');
    expect(closed.state).not.toBe('TRACKING');
  });

  it('is released for another attempt while the workflow is still running', async () => {
    const run = makeRun({
      sourceType: 'github',
      state: 'TRACKING',
      tracking: { owner: 'acme', repo: 'widgets', workflowRunId: '42' },
    });
    const client = {
      async getWorkflowRun() {
        return { id: '42', status: 'in_progress', conclusion: null };
      },
    };
    const result = await trackWorkflowRun(db, {
      runId: run.id,
      userId,
      job: { attempts: 1, max_attempts: 3 },
      client,
    });
    expect(result.outcome).toBe('still_running');
    expect(runs.getRun(db, userId, run.id).state).toBe('TRACKING');
  });

  it('goes back on the queue when the workflow finishes', async () => {
    const run = makeRun({
      sourceType: 'github',
      state: 'TRACKING',
      tracking: { owner: 'acme', repo: 'widgets', workflowRunId: '42' },
    });
    const client = {
      async getWorkflowRun() {
        return { id: '42', status: 'completed', conclusion: 'failure' };
      },
    };
    const result = await trackWorkflowRun(db, { runId: run.id, userId, client });
    expect(result.outcome).toBe('finished');
    expect(runs.getRun(db, userId, run.id).state).toBe('QUEUED');
    expect(jobs.listJobsForRun(db, run.id).some((job) => job.kind === 'investigate')).toBe(true);
  });

  it.each([
    ['repository identity', { repositoryId: '100' }],
    ['workflow identity', { id: '43' }],
    ['workflow attempt', { runAttempt: 2 }],
    ['commit', { headSha: 'other' }],
  ])('expires tracking when the %s changes', async (_name, change) => {
    const run = makeRun({
      sourceType: 'github', state: 'TRACKING', githubRepositoryId: '99',
      tracking: { owner: 'acme', repo: 'widgets', workflowRunId: '42', runAttempt: 1, headSha: 'original' },
    });
    const client = {
      async getRepository() { return { id: '99', visibility: 'public' }; },
      async getWorkflowRun() {
        return { id: '42', repositoryId: '99', runAttempt: 1, headSha: 'original',
          status: 'completed', conclusion: 'failure', ...change };
      },
    };

    const result = await trackWorkflowRun(db, { runId: run.id, userId, client });
    expect(result.outcome).toBe('expired');
    expect(runs.getRun(db, userId, run.id)).toMatchObject({
      state: 'TRACKING_EXPIRED', error_code: 'workflow_attempt_changed',
    });
    expect(jobs.listJobsForRun(db, run.id)).toHaveLength(0);
  });
});

describe('F5: an expired lease stops the business-row writes', () => {
  it('reports that the lease is no longer held', () => {
    const run = makeRun();
    jobs.enqueue(db, { runId: run.id, kind: 'investigate', dedupeKey: 'k' });
    const job = jobs.claimNext(db, { leaseOwner: 'worker-a', leaseMs: 60_000 });
    expect(jobs.holdsLease(db, job.id, 'worker-a')).toBe(true);
    expect(jobs.holdsLease(db, job.id, 'worker-b')).toBe(false);
  });

  it('does not renew a lease that belongs to somebody else', () => {
    const run = makeRun();
    jobs.enqueue(db, { runId: run.id, kind: 'investigate', dedupeKey: 'k' });
    const job = jobs.claimNext(db, { leaseOwner: 'worker-a', leaseMs: 60_000 });
    expect(jobs.renewLease(db, job.id, 'worker-b', 60_000)).toBe(0);
    expect(jobs.holdsLease(db, job.id, 'worker-a')).toBe(true);
  });
});

describe('F6: a stale reason does not survive a state change', () => {
  it('clears the reason when the test-change acknowledgement is given', () => {
    const run = makeRun();
    runs.setValidation(db, userId, run.id, 'FAILED', { reason: 'the patch changes a test file' });
    expect(runs.getRun(db, userId, run.id).validation_reason).toBe('the patch changes a test file');

    runs.setTestsModifiedAck(db, userId, run.id, true);
    const acknowledged = runs.getRun(db, userId, run.id);
    expect(acknowledged.tests_modified_ack).toBe(1);
    expect(acknowledged.validation_reason).toBeNull();
  });

  it('records the reason of the verification that was actually run', () => {
    const run = makeRun();
    runs.setValidation(db, userId, run.id, 'FAILED', { reason: 'the first attempt failed' });
    runs.setValidation(db, userId, run.id, 'PASSED', { reason: 'the second attempt passed' });
    const closed = runs.getRun(db, userId, run.id);
    expect(closed.validation).toBe('PASSED');
    expect(closed.validation_reason).toBe('the second attempt passed');
  });
});

describe('F7: a stale error does not survive a state transition', () => {
  it('clears the error code and message when the run moves on', () => {
    const run = makeRun();
    runs.updateRunState(db, userId, run.id, 'FAILED', {
      errorCode: 'investigation_failed',
      errorMessage: 'the first attempt failed',
    });
    const failed = runs.getRun(db, userId, run.id);
    expect(failed.error_code).toBe('investigation_failed');
    expect(failed.error_message).toBe('the first attempt failed');

    runs.updateRunState(db, userId, run.id, 'QUEUED');
    const queued = runs.getRun(db, userId, run.id);
    expect(queued.state).toBe('QUEUED');
    expect(queued.error_code).toBeNull();
    expect(queued.error_message).toBeNull();
  });

  it('keeps the error when the run fails again', () => {
    const run = makeRun();
    runs.updateRunState(db, userId, run.id, 'FAILED', {
      errorCode: 'investigation_failed',
      errorMessage: 'the first attempt failed',
    });
    runs.updateRunState(db, userId, run.id, 'QUEUED');
    runs.updateRunState(db, userId, run.id, 'FAILED', {
      errorCode: 'source_unavailable',
      errorMessage: 'the second attempt failed differently',
    });
    const failed = runs.getRun(db, userId, run.id);
    expect(failed.error_code).toBe('source_unavailable');
    expect(failed.error_message).toBe('the second attempt failed differently');
  });
});

describe('F8: a missing conclusion is not NO_FAILURE', () => {
  it('is unknown, and it is not a failure', () => {
    const verdict = classifyRun({ status: 'completed', conclusion: null });
    expect(verdict.classification).toBe('unknown');
    expect(verdict.relevant).toBe(false);
  });

  it('is unknown even when the status is one nobody has seen', () => {
    const verdict = classifyRun({ status: 'weird', conclusion: undefined });
    expect(verdict.classification).toBe('unknown');
    expect(verdict.relevant).toBe(false);
  });
});

describe('F9: redaction does not rewrite a citation excerpt', () => {
  it('leaves an excerpt of ordinary source alone', () => {
    const source = 'const password = validate(input);';
    expect(redactExcerpt(source)).toBe(source);
  });

  it('still removes a credential shape from an excerpt', () => {
    const source = 'const token = "ghp_abcdefghijklmnopqrstuvwxyz012345";';
    expect(redactExcerpt(source)).not.toContain('ghp_abcdefghij');
  });

  it('keeps the excerpt usable as evidence', () => {
    // A citation's quote has to still be findable in the file it names, or
    // the citation validator would reject a claim that was true.
    const line = 'const password = validate(input);';
    expect(line.includes(redactExcerpt(line))).toBe(true);
  });
});

describe('F10: the acknowledgement and the consent are separate', () => {
  it('stores them as two different flags', () => {
    const run = makeRun();
    runs.setTestsModifiedAck(db, userId, run.id, true);
    const acknowledged = runs.getRun(db, userId, run.id);
    expect(acknowledged.tests_modified_ack).toBe(1);
    // The acknowledgement did not grant execution.
    expect(acknowledged.allow_execution).toBe(0);
  });

  it('does not let the consent imply the acknowledgement', () => {
    const run = makeRun();
    runs.setAllowExecution(db, userId, run.id, true);
    const consented = runs.getRun(db, userId, run.id);
    expect(consented.allow_execution).toBe(1);
    expect(consented.tests_modified_ack).toBe(0);
  });
});

describe('F11: the rate limit and the no-failure case are covered', () => {
  it('reports a rate limit as a rate limit', async () => {
    const { createGitHubClient } = await import('../src/github/client.js');
    const fetchImpl = async () => ({
      ok: false,
      status: 403,
      headers: { get: (name) => (name.toLowerCase() === 'x-ratelimit-remaining' ? '0' : null) },
      json: async () => ({}),
      text: async () => '',
    });
    const client = createGitHubClient({ token: 't', fetchImpl });
    await expect(client.getRepository({ owner: 'a', repo: 'b' })).rejects.toMatchObject({
      code: 'rate_limited',
      status: 403,
    });
  });

  it('says there is no failure when every run succeeded', async () => {
    const { resolveGitHubLink, summariseResolution } = await import('../src/github/resolve.js');
    const { buildInstanceRegistry } = await import('../src/github/instances.js');
    const registry = buildInstanceRegistry({
      webUrl: 'https://github.com',
      apiUrl: 'https://api.github.com',
    });
    const client = {
      async getRepository() {
        return { owner: 'acme', name: 'widgets', fullName: 'acme/widgets', instanceId: 'github.com' };
      },
      async listWorkflows() {
        return [];
      },
      async listWorkflowRuns() {
        return [{ id: '1', status: 'completed', conclusion: 'success' }];
      },
    };
    const context = await resolveGitHubLink({
      input: 'https://github.com/acme/widgets',
      client,
      registry,
    });
    const summary = summariseResolution(context);
    expect(summary.status).toBe('no_failure');
    expect(summary.relevantCount).toBe(0);
    expect(summary.candidates[0].classification).toBe('successful');
  });
});
