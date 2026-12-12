import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import * as users from '../src/db/repos/users.js';
import * as runs from '../src/db/repos/runs.js';
import * as jobs from '../src/db/repos/jobs.js';
import * as steps from '../src/db/repos/steps.js';
import * as events from '../src/db/repos/events.js';
import * as repositories from '../src/db/repos/repositories.js';
import { investigateRun, capForStorage } from '../src/worker.js';
import { trackWorkflowRun } from '../src/tracking/workflow.js';

describe('Phase 2: worker lifecycle, DB transactions, log capping, and tracking index', () => {
  let db;
  let user;

  beforeEach(() => {
    db = openDatabase({ file: ':memory:' });
    user = users.createUser(db, { email: 'p2@example.com', passwordHash: 'hash' });
  });

  afterEach(() => {
    db.close();
  });

  it('uses idx_runs_tracking_lookup partial index for webhook tracking lookup', () => {
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT * FROM runs
         WHERE state = 'TRACKING' AND github_instance_id = ? AND github_repository_id = ? AND workflow_run_id = ?`,
      )
      .all('github.com', '12345', '999')
      .map((r) => r.detail)
      .join(' ');
    expect(plan).toContain('idx_runs_tracking_lookup');
  });

  it('does not mark run as FAILED when aborted during checkout/import', async () => {
    const run = runs.createRun(db, {
      userId: user.id,
      sourceType: 'fixture',
      sourceRef: '01-logic-bug',
      state: 'CREATED',
    });
    const ac = new AbortController();
    ac.abort(new Error('shutdown'));

    await expect(
      investigateRun(db, { runId: run.id, userId: user.id, signal: ac.signal }),
    ).rejects.toThrow();

    const after = runs.getRun(db, user.id, run.id);
    expect(after.state).toBe('CREATED');
  });

  it('propagates AbortSignal in trackWorkflowRun without swallowing cancellation', async () => {
    const run = runs.createRun(db, {
      userId: user.id,
      sourceType: 'github',
      sourceRef: 'acme/app#42',
      state: 'TRACKING',
      tracking: { owner: 'acme', repo: 'app', workflowRunId: '42', instanceId: 'github.com' },
    });
    const ac = new AbortController();
    const client = {
      async getRepository({ signal }) {
        ac.abort();
        signal?.throwIfAborted();
        return { id: '1' };
      },
      async getWorkflowRun() {
        return { id: '42', status: 'in_progress' };
      },
    };

    await expect(
      trackWorkflowRun(db, { runId: run.id, userId: user.id, client, signal: ac.signal }),
    ).rejects.toThrow();

    expect(runs.getRun(db, user.id, run.id).state).toBe('TRACKING');
  });

  it('does not count already-completed runs as failed during recoverStaleJobs', () => {
    const run = runs.createRun(db, {
      userId: user.id,
      sourceType: 'fixture',
      sourceRef: '01-logic-bug',
      state: 'COMPLETED',
    });
    const enqueued = jobs.enqueue(db, { runId: run.id, kind: 'investigate' });
    const jobId = enqueued.job?.id ?? enqueued.id;
    db.prepare(
      `UPDATE jobs SET state = 'RUNNING', lease_owner = 'dead', lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`,
    ).run(jobId);

    const summary = jobs.recoverStaleJobs(db);
    expect(summary.failed).toBe(0);
    expect(jobs.listJobsForRun(db, run.id)[0].state).toBe('SUCCEEDED');
  });

  it('caps oversized logs with an explicit truncation marker', () => {
    const huge = 'x'.repeat(400_000);
    const capped = capForStorage(huge);
    expect(capped.length).toBeLessThan(huge.length);
    expect(capped).toContain('characters omitted from the stored copy');
  });

  it('allocates sequential event seqs atomically under appendEvent immediate transaction', () => {
    const run = runs.createRun(db, {
      userId: user.id,
      sourceType: 'fixture',
      sourceRef: '01-logic-bug',
      state: 'CREATED',
    });
    const e1 = events.appendEvent(db, { runId: run.id, userId: user.id, type: 'run.created' });
    const e2 = events.appendEvent(db, { runId: run.id, userId: user.id, type: 'job.queued' });
    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(2);
  });

  it('rolls back upsertRepository archive rename if insert fails inside transaction', () => {
    const first = repositories.upsertRepository(db, user.id, {
      id: '100',
      instanceId: 'github.com',
      owner: 'acme',
      name: 'widget',
      fullName: 'acme/widget',
    });
    expect(first.created).toBe(true);

    // Force an invalid execution_policy or trigger constraint failure on insert via a temporary trigger
    db.exec(`
      CREATE TRIGGER fail_second_repo_insert BEFORE INSERT ON repositories
      BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;
    `);
    expect(() =>
      repositories.upsertRepository(db, user.id, {
        id: '200',
        instanceId: 'github.com',
        owner: 'acme',
        name: 'widget',
        fullName: 'acme/widget',
      }),
    ).toThrow(/simulated failure/);
    db.exec('DROP TRIGGER fail_second_repo_insert;');

    // Original repository must NOT have been left renamed to #archived-...
    const original = repositories.getRepository(db, user.id, first.repository.id);
    expect(original.name).toBe('widget');
  });
});
