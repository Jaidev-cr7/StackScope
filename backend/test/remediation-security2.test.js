import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';

import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { collectLiveWorkspaceIds } from '../src/server.js';
import { createWorkspace, reclaimOrphanWorkspaces, workspaceExists } from '../src/sandbox/workspace.js';
import { createGitHubClient, GitHubError } from '../src/github/client.js';
import { requireRepositoryAccess, REPOSITORY_NOT_FOUND_MESSAGE } from '../src/routes/repositories.js';
import { detectPackageManagers, resolvePackageManager } from '../src/runner/packageManager.js';
import * as runs from '../src/db/repos/runs.js';
import * as steps from '../src/db/repos/steps.js';
import * as patches from '../src/db/repos/patches.js';
import * as users from '../src/db/repos/users.js';
import { config } from '../src/config.js';

describe('Security & reliability remediation round 2', () => {
  let db;
  let app;

  beforeEach(() => {
    db = openDatabase({ file: ':memory:' });
    const noop = (_req, _res, next) => next();
    app = createApp({
      db,
      limiters: {
        authLimiter: noop,
        registerLimiter: noop,
        createRunLimiter: noop,
        revalidateLimiter: noop,
        resolveLimiter: noop,
        repositoryRunsLimiter: noop,
      },
    });
  });

  afterEach(() => {
    db.close();
  });

  it('collectLiveWorkspaceIds + reclaimOrphanWorkspaces preserves active workspaces and removes orphans', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'stackscope-orphan-test-'));
    try {
      const user = users.createUser(db, { email: 'ws@example.com', passwordHash: 'hash' });

      const activeCheckoutWs = await createWorkspace({ root: tmpRoot, label: 'active-checkout' });
      const activeStepWs = await createWorkspace({ root: tmpRoot, label: 'active-step' });
      const completedWs = await createWorkspace({ root: tmpRoot, label: 'completed' });
      const orphanWs = await createWorkspace({ root: tmpRoot, label: 'orphan' });

      runs.createRun(db, {
        userId: user.id,
        sourceType: 'fixture',
        sourceRef: '01-logic-bug',
        state: 'RUNNING',
        checkoutPath: activeCheckoutWs.repo,
      });

      const queuedRun = runs.createRun(db, {
        userId: user.id,
        sourceType: 'github',
        sourceRef: 'acme/widgets#1',
        state: 'QUEUED',
      });
      steps.addStep(db, {
        runId: queuedRun.id,
        userId: user.id,
        seq: 0,
        kind: 'imported_source',
        title: 'Source downloaded',
        detail: activeStepWs.repo,
      });

      runs.createRun(db, {
        userId: user.id,
        sourceType: 'fixture',
        sourceRef: '01-logic-bug',
        state: 'COMPLETED',
        checkoutPath: completedWs.repo,
      });

      const liveIds = collectLiveWorkspaceIds(db, tmpRoot);
      expect(liveIds.has(activeCheckoutWs.id)).toBe(true);
      expect(liveIds.has(activeStepWs.id)).toBe(true);
      expect(liveIds.has(completedWs.id)).toBe(false);
      expect(liveIds.has(orphanWs.id)).toBe(false);

      const reclaimed = await reclaimOrphanWorkspaces(liveIds, tmpRoot);
      expect(reclaimed).toBe(2);
      expect(await workspaceExists(tmpRoot, activeCheckoutWs.id)).toBe(true);
      expect(await workspaceExists(tmpRoot, activeStepWs.id)).toBe(true);
      expect(await workspaceExists(tmpRoot, completedWs.id)).toBe(false);
      expect(await workspaceExists(tmpRoot, orphanWs.id)).toBe(false);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('POST /api/runs/:runId/revalidate enforces maxActiveRunsPerUser quota', async () => {
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email: 'reval-quota@example.com', password: 'Password123!' });
    const cookie = reg.headers['set-cookie'][0].split(';')[0];
    const userId = reg.body.user.id;

    const targetRun = runs.createRun(db, {
      userId,
      sourceType: 'fixture',
      sourceRef: '01-logic-bug',
      state: 'COMPLETED',
    });
    patches.createPatch(db, {
      runId: targetRun.id,
      diff: '--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-old\n+new\n',
      status: 'APPLIES_CLEANLY',
      reason: 'awaiting execution consent',
      files: ['index.js'],
    });

    for (let i = 0; i < config.quotas.maxActiveRunsPerUser; i += 1) {
      runs.createRun(db, {
        userId,
        sourceType: 'fixture',
        sourceRef: '01-logic-bug',
        state: 'QUEUED',
      });
    }

    const res = await request(app)
      .post(`/api/runs/${targetRun.id}/revalidate`)
      .set('Cookie', cookie);

    expect(res.status).toBe(429);
    expect(res.body.error).toBe('quota_exceeded');
    expect(runs.getRun(db, userId, targetRun.id).state).toBe('COMPLETED');
  });

  it('CSRF middleware rejects Sec-Fetch-Site: same-site without Origin but allows same-origin and none', async () => {
    const sameSiteNoOrigin = await request(app)
      .post('/api/auth/logout')
      .set('Sec-Fetch-Site', 'same-site');
    expect(sameSiteNoOrigin.status).toBe(403);
    expect(sameSiteNoOrigin.body.error).toBe('csrf_origin_denied');

    const sameOriginNoOrigin = await request(app)
      .post('/api/auth/logout')
      .set('Sec-Fetch-Site', 'same-origin');
    expect(sameOriginNoOrigin.status).toBe(200);

    const noneNoOrigin = await request(app)
      .post('/api/auth/logout')
      .set('Sec-Fetch-Site', 'none');
    expect(noneNoOrigin.status).toBe(200);

    const sameSiteWithAllowedOrigin = await request(app)
      .post('/api/auth/logout')
      .set('Sec-Fetch-Site', 'same-site')
      .set('Origin', config.frontendOrigins[0]);
    expect(sameSiteWithAllowedOrigin.status).toBe(200);
  });

  it('unifies private repo access denial 404 message with GitHub repo 404 message', async () => {
    let privateError = null;
    try {
      requireRepositoryAccess('unprivileged-user', { private: true, visibility: 'private' });
    } catch (error) {
      privateError = error;
    }

    const client = createGitHubClient({
      fetchImpl: async () => new Response('', { status: 404 }),
    });
    let githubError = null;
    try {
      await client.getRepository({ owner: 'acme', repo: 'does-not-exist' });
    } catch (error) {
      githubError = error;
    }

    expect(privateError).toBeInstanceOf(GitHubError);
    expect(githubError).toBeInstanceOf(GitHubError);
    expect(privateError.code).toBe('not_found');
    expect(githubError.code).toBe('not_found');
    expect(privateError.message).toBe(REPOSITORY_NOT_FOUND_MESSAGE);
    expect(githubError.message).toBe(REPOSITORY_NOT_FOUND_MESSAGE);
  });

  it('github/client.js aborts promptly on caller AbortSignal without wrapping as network_error', async () => {
    const controller = new AbortController();
    const client = createGitHubClient({
      fetchImpl: (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    });

    const promise = client.getRepository({
      owner: 'acme',
      repo: 'widgets',
      signal: controller.signal,
    });

    setTimeout(() => controller.abort(new DOMException('caller cancelled', 'AbortError')), 15);

    const err = await promise.catch((e) => e);
    expect(err).not.toBeInstanceOf(GitHubError);
    expect(err.name).toBe('AbortError');

    // Pre-aborted signal also rejects cleanly without network_error
    const preAborted = new AbortController();
    preAborted.abort();
    const err2 = await client
      .getWorkflowRun({ owner: 'acme', repo: 'widgets', workflowRunId: '123', signal: preAborted.signal })
      .catch((e) => e);
    expect(err2).not.toBeInstanceOf(GitHubError);
    expect(err2.name).toBe('AbortError');
  });

  it('rejects Yarn Berry projects that configure .yarn/plugins/ or .yarnrc.yml plugins', () => {
    const berryLock = '__metadata:\n  version: 6\n';
    const manifest = { packageManager: 'yarn@3.6.1' };

    const fromDir = detectPackageManagers({
      files: ['package.json', 'yarn.lock', '.yarnrc.yml', '.yarn/plugins/@yarnpkg/plugin-evil.cjs'],
      manifest,
      yarnLock: berryLock,
    });
    expect(fromDir.hasUnsafeYarnPlugins).toBe(true);
    expect(fromDir.conflicts.length).toBeGreaterThan(0);

    const resolvedDir = resolvePackageManager({
      files: ['package.json', 'yarn.lock', '.yarnrc.yml', '.yarn/plugins/@yarnpkg/plugin-evil.cjs'],
      manifest,
      yarnLock: berryLock,
    });
    expect(resolvedDir.ok).toBe(false);
    expect(resolvedDir.install).toBeNull();
    expect(resolvedDir.code).toBe('UNSAFE_YARN_PLUGINS');

    const resolvedYarnrc = resolvePackageManager({
      files: ['package.json', 'yarn.lock', '.yarnrc.yml'],
      manifest,
      yarnLock: berryLock,
      yarnrc: 'nodeLinker: node-modules\nplugins:\n  - path: .yarn/plugins/custom.cjs\n',
    });
    expect(resolvedYarnrc.ok).toBe(false);
    expect(resolvedYarnrc.install).toBeNull();
    expect(resolvedYarnrc.code).toBe('UNSAFE_YARN_PLUGINS');
  });
});
