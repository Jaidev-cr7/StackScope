// Repository Mode over HTTP.
//
// The behaviour under test is the part a user touches: paste a link, see
// what failed, pick the failure, import it. Everything is mocked - the
// GitHub transport is a fake client, and no network call is made.
//
// The properties worth protecting:
//
//   - a repository link is never silently turned into a run;
//   - a user cannot see or import another user's repository;
//   - an invalid link creates nothing at all.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';

import { createApp } from '../src/app.js';
import { useTestDatabase } from '../src/db/index.js';
import { hashPassword } from '../src/auth/passwords.js';
import { createAuthLimiters } from '../src/auth/routes.js';
import * as users from '../src/db/repos/users.js';
import * as repositories from '../src/db/repos/repositories.js';
import * as runs from '../src/db/repos/runs.js';
import * as jobs from '../src/db/repos/jobs.js';
import { config } from '../src/config.js';
import { registerRuntimeSecret } from '../src/security/redact.js';
import { GitHubError } from '../src/github/client.js';

const PASSWORD = 'correct-horse-battery-staple';

let db;
let app;

/** The runs the fake GitHub knows about. */
const RUNS = [
  {
    id: '10',
    name: 'CI',
    status: 'completed',
    conclusion: 'failure',
    headBranch: 'main',
    headSha: 'aaaa1111',
    event: 'push',
    createdAt: '2026-01-02T00:00:00Z',
    runNumber: 5,
  },
  {
    id: '11',
    name: 'CI',
    status: 'completed',
    conclusion: 'failure',
    headBranch: 'main',
    headSha: 'bbbb2222',
    event: 'pull_request',
    createdAt: '2026-01-01T00:00:00Z',
    runNumber: 4,
  },
  {
    id: '12',
    name: 'CI',
    status: 'completed',
    conclusion: 'success',
    headBranch: 'main',
    headSha: 'cccc3333',
    event: 'push',
    createdAt: '2025-12-31T00:00:00Z',
    runNumber: 3,
  },
  {
    id: '13',
    name: 'CI',
    status: 'in_progress',
    conclusion: null,
    headBranch: 'feature',
    headSha: 'dddd4444',
    event: 'push',
    createdAt: '2026-01-03T00:00:00Z',
    runNumber: 6,
  },
];

let repositoryState = null;
let lastResolve = null;

/** The fake GitHub client the routes are given. */
function fakeClient() {
  return {
    async getRepository({ owner, repo }) {
      if (repositoryState.notFound) {
        throw new GitHubError('GitHub answered 404 for /repos/acme/missing.', {
          status: 404,
          code: 'not_found',
        });
      }
      return {
        owner,
        name: repo,
        fullName: `${owner}/${repo}`,
        defaultBranch: 'main',
        private: Boolean(repositoryState.private),
        visibility: repositoryState.private ? 'private' : 'public',
        htmlUrl: `https://github.com/${owner}/${repo}`,
        instanceId: 'github.com',
        description: repositoryState.description ?? null,
      };
    },
    async listWorkflows() {
      return [{ id: '1', name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }];
    },
    async listWorkflowRuns() {
      return repositoryState.runs;
    },
    async listPullRequestRuns() {
      return repositoryState.runs;
    },
    async listCommitRuns() {
      return repositoryState.runs;
    },
    async getPullRequest({ prNumber }) {
      return { number: prNumber, headSha: 'aaaa1111', headRef: 'main' };
    },
    async getCommit({ sha }) {
      return { sha, message: 'a commit' };
    },
    async listBranches() {
      return [{ name: 'main', sha: 'aaaa1111' }, { name: 'feature', sha: 'dddd4444' }];
    },
    async getContents() {
      return { type: 'file', name: 'a.js', path: 'a.js' };
    },
    async getWorkflowRun({ workflowRunId }) {
      const found = repositoryState.runs.find((run) => run.id === workflowRunId);
      if (!found) {
        throw new GitHubError('GitHub answered 404 for the run.', { status: 404, code: 'not_found' });
      }
      return found;
    },
    async listJobs() {
      return [{ id: '7', name: 'test', status: 'completed', conclusion: 'failure', steps: [] }];
    },
  };
}

beforeAll(async () => {
  db = useTestDatabase();
  // The app is built with the fake GitHub client, so no request in this file
  // reaches the network.
  app = createApp({
    db,
    limiters: createAuthLimiters({ login: 1000, register: 1000 }),
    githubClient: fakeClient(),
  });
});

afterAll(async () => {
  const { rm } = await import('node:fs/promises');
  await rm(config.sandboxRoot, { recursive: true, force: true });
});

beforeEach(() => {
  repositoryState = { runs: RUNS, private: false, notFound: false };
  lastResolve = null;
});

async function signedInAgent(email) {
  const agent = request.agent(app);
  const response = await agent.post('/api/auth/register').send({ email, password: PASSWORD });
  expect(response.status).toBe(201);
  return agent;
}

describe('the repository repository layer', () => {
  let alice;
  let bob;

  beforeAll(async () => {
    const aliceHash = await hashPassword(PASSWORD);
    alice = users.createUser(db, { email: 'repo-alice@example.com', passwordHash: aliceHash });
    const bobHash = await hashPassword(PASSWORD);
    bob = users.createUser(db, { email: 'repo-bob@example.com', passwordHash: bobHash });
  });

  it('remembers a repository for the user who imported it', () => {
    const { repository, created } = repositories.upsertRepository(db, alice.id, {
      instanceId: 'github.com',
      owner: 'acme',
      name: 'widgets',
      fullName: 'acme/widgets',
      defaultBranch: 'main',
      visibility: 'public',
    });
    expect(created).toBe(true);
    expect(repository.id).toBeTruthy();
    expect(repository.user_id).toBe(alice.id);
  });

  it('does not hand one user another user\'s repository', () => {
    const { repository } = repositories.upsertRepository(db, alice.id, {
      instanceId: 'github.com',
      owner: 'acme',
      name: 'secret',
      fullName: 'acme/secret',
      visibility: 'private',
    });
    expect(repositories.getRepository(db, alice.id, repository.id)).not.toBeNull();
    // Bob cannot see it at all: not a different answer, but no answer.
    expect(repositories.getRepository(db, bob.id, repository.id)).toBeNull();
    expect(repositories.listRepositories(db, bob.id).rows).toHaveLength(0);
  });

  it('does not let one user find a repository by its identity', () => {
    repositories.upsertRepository(db, alice.id, {
      instanceId: 'github.com',
      owner: 'acme',
      name: 'widgets',
      fullName: 'acme/widgets',
    });
    expect(
      repositories.findRepository(db, bob.id, {
        instanceId: 'github.com',
        owner: 'acme',
        name: 'widgets',
      }),
    ).toBeNull();
  });

  it('never stores a credential in a repository record', () => {
    const { repository } = repositories.upsertRepository(db, alice.id, {
      instanceId: 'github.com',
      owner: 'acme',
      name: 'widgets',
      fullName: 'acme/widgets',
    });
    const stored = JSON.stringify(repository);
    expect(stored).not.toContain('ghp_');
    if (config.github.token) expect(stored).not.toContain(config.github.token);
    expect(stored.toLowerCase()).not.toMatch(/"token"|"secret"|"password"/);
  });

  it('does not treat history as trust', () => {
    const { repository } = repositories.upsertRepository(db, alice.id, {
      instanceId: 'github.com',
      owner: 'acme',
      name: 'trusted-check',
      fullName: 'acme/trusted-check',
    });
    // Importing it once, twice, three times: still not trusted.
    for (let index = 0; index < 3; index += 1) {
      repositories.recordImport(db, alice.id, { repositoryId: repository.id });
    }
    const current = repositories.getRepository(db, alice.id, repository.id);
    expect(current.trusted).toBe(0);
    expect(repositories.executionPolicyFor(db, alice.id, repository.id)).toBe('prompt');
  });

  it('asks again unless the repository is trusted with the allow policy', () => {
    const { repository } = repositories.upsertRepository(db, alice.id, {
      instanceId: 'github.com',
      owner: 'acme',
      name: 'policy-check',
      fullName: 'acme/policy-check',
    });
    expect(repositories.executionPolicyFor(db, alice.id, repository.id)).toBe('prompt');

    repositories.setRepositoryTrust(db, alice.id, repository.id, {
      trusted: true,
      executionPolicy: 'allow',
    });
    expect(repositories.executionPolicyFor(db, alice.id, repository.id)).toBe('allow');

    // Another user's trust decision does not carry over.
    expect(repositories.executionPolicyFor(db, bob.id, repository.id)).toBe('prompt');
  });

  it('records the import history of a repository', () => {
    const { repository } = repositories.upsertRepository(db, alice.id, {
      instanceId: 'github.com',
      owner: 'acme',
      name: 'history-check',
      fullName: 'acme/history-check',
    });
    const run = runs.createRun(db, {
      userId: alice.id,
      sourceType: 'github',
      sourceRef: 'acme/history-check',
      state: 'CREATED',
    });
    repositories.recordImport(db, alice.id, {
      repositoryId: repository.id,
      runId: run.id,
      workflowRunId: '10',
      jobId: '7',
    });
    const imports = repositories.listImports(db, alice.id, repository.id);
    expect(imports).toHaveLength(1);
    expect(imports[0].run_id).toBe(run.id);
    // Another user sees no history.
    expect(repositories.listImports(db, bob.id, repository.id)).toHaveLength(0);
  });

  it('records the discovered job and commit after a tracked import finishes', () => {
    const { repository } = repositories.upsertRepository(db, alice.id, {
      instanceId: 'github.com', owner: 'acme', name: 'tracked-history', fullName: 'acme/tracked-history',
    });
    const run = runs.createRun(db, {
      userId: alice.id, sourceType: 'github', sourceRef: 'acme/tracked-history', state: 'TRACKING',
    });
    repositories.recordImport(db, alice.id, { repositoryId: repository.id, runId: run.id, workflowRunId: '10' });
    const evidence = { jobId: '7', commitSha: 'abc123' };

    repositories.completeTrackedImport(db, bob.id, repository.id, run.id, evidence);
    expect(repositories.listImports(db, alice.id, repository.id)[0].job_id).toBeNull();
    expect(repositories.getRepository(db, alice.id, repository.id).last_commit_sha).toBeNull();

    repositories.completeTrackedImport(db, alice.id, repository.id, run.id, evidence);
    expect(repositories.listImports(db, alice.id, repository.id)[0].job_id).toBe('7');
    expect(repositories.getRepository(db, alice.id, repository.id).last_commit_sha).toBe('abc123');
  });

  it('refuses a trust decision for a repository that is not the user\'s', () => {
    const { repository } = repositories.upsertRepository(db, alice.id, {
      instanceId: 'github.com',
      owner: 'acme',
      name: 'not-bobs',
      fullName: 'acme/not-bobs',
    });
    expect(
      repositories.setRepositoryTrust(db, bob.id, repository.id, { trusted: true }),
    ).toBeNull();
    expect(repositories.getRepository(db, alice.id, repository.id).trusted).toBe(0);
  });
});

describe('resolving a repository over HTTP', () => {
  let agent;

  beforeEach(async () => {
    agent = await signedInAgent(`resolve-${Math.random().toString(36).slice(2)}@example.com`);
  });

  it('finds the repository and the failures in it', async () => {
    const response = await agent
      .post('/api/repositories/resolve')
      .send({ url: 'https://github.com/acme/widgets' });

    expect(response.status).toBe(200);
    expect(response.body.repository.fullName).toBe('acme/widgets');
    expect(response.body.status).toBe('multiple_candidates');
    // The two failures and the one success, with the success marked as such.
    const byId = Object.fromEntries(response.body.candidates.map((c) => [c.runId, c]));
    expect(byId['10'].classification).toBe('failed');
    expect(byId['11'].classification).toBe('failed');
    expect(byId['12'].classification).toBe('successful');
    expect(byId['13'].classification).toBe('in_progress');
  });

  it('redacts a registered canary in GitHub metadata before persistence and response', async () => {
    const canary = 'metadata-canary-for-stackscope';
    registerRuntimeSecret(canary);
    repositoryState.description = `Project description with ${canary}`;
    const response = await agent.post('/api/repositories/resolve').send({ url: 'https://github.com/acme/widgets' });

    expect(response.status).toBe(200);
    expect(response.text).not.toContain(canary);
    expect(response.body.repository.description).toContain('[REDACTED]');
    expect(db.prepare('SELECT description FROM repositories WHERE id = ?')
      .get(response.body.repository.id).description).not.toContain(canary);
  });

  it('shows the metadata a user needs to pick a run', async () => {
    const response = await agent
      .post('/api/repositories/resolve')
      .send({ url: 'https://github.com/acme/widgets' });

    const candidate = response.body.candidates.find((c) => c.runId === '10');
    expect(candidate).toMatchObject({
      workflowName: 'CI',
      branch: 'main',
      headSha: 'aaaa1111',
      status: 'completed',
      conclusion: 'failure',
      event: 'push',
      runNumber: 5,
    });
    expect(candidate.createdAt).toBeTruthy();
  });

  it('remembers the repository so it does not have to be pasted again', async () => {
    await agent.post('/api/repositories/resolve').send({ url: 'https://github.com/acme/widgets' });
    const list = await agent.get('/api/repositories');
    expect(list.status).toBe(200);
    expect(list.body.repositories.map((r) => r.fullName)).toContain('acme/widgets');
  });

  it('refuses an invalid link and creates nothing', async () => {
    const response = await agent
      .post('/api/repositories/resolve')
      .send({ url: 'https://gitlab.com/acme/widgets' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('untrusted_host');

    const list = await agent.get('/api/repositories');
    expect(list.body.repositories).toHaveLength(0);
  });

  it('refuses a link with credentials in it, and creates nothing', async () => {
    const response = await agent
      .post('/api/repositories/resolve')
      .send({ url: 'https://user:pass@github.com/acme/widgets' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('credentials_in_url');
    const list = await agent.get('/api/repositories');
    expect(list.body.repositories).toHaveLength(0);
  });

  it('reports a repository that cannot be seen', async () => {
    repositoryState.notFound = true;
    const response = await agent
      .post('/api/repositories/resolve')
      .send({ url: 'https://github.com/acme/missing' });

    expect(response.status).toBe(404);
    expect(response.body.error).toBe('not_found');
  });

  it('needs a session', async () => {
    const response = await request(app)
      .post('/api/repositories/resolve')
      .send({ url: 'https://github.com/acme/widgets' });
    expect(response.status).toBe(401);
  });
});

describe('the repository list over HTTP', () => {
  let alice;
  let bob;

  beforeAll(async () => {
    const aliceHash = await hashPassword(PASSWORD);
    alice = users.createUser(db, { email: 'list-alice@example.com', passwordHash: aliceHash });
    const bobHash = await hashPassword(PASSWORD);
    bob = users.createUser(db, { email: 'list-bob@example.com', passwordHash: bobHash });
  });

  it('does not show one user another user\'s repository', async () => {
    const { repository } = repositories.upsertRepository(db, alice.id, {
      instanceId: 'github.com',
      owner: 'acme',
      name: 'private-thing',
      fullName: 'acme/private-thing',
      visibility: 'private',
    });
    expect(repository.id).toBeTruthy();

    const bobAgent = await signedInAgent('list-bob-session@example.com');
    const list = await bobAgent.get('/api/repositories');
    expect(list.status).toBe(200);
    expect(list.body.repositories).toHaveLength(0);

    // And the repository itself is a 404, not a 403: the difference would
    // let a caller probe for the existence of another user's records.
    const one = await bobAgent.get(`/api/repositories/${repository.id}`);
    expect(one.status).toBe(404);
  });

  it('requires a repository owner grant for a trust decision', async () => {
    const aliceAgent = await signedInAgent('list-alice-session@example.com');
    // The repository belongs to the account this session is signed in as.
    const sessionUser = users.findUserByEmail(db, 'list-alice-session@example.com');
    const { repository } = repositories.upsertRepository(db, sessionUser.id, {
      instanceId: 'github.com',
      owner: 'acme',
      name: 'trust-me',
      fullName: 'acme/trust-me',
    });
    const response = await aliceAgent
      .post(`/api/repositories/${repository.id}/trust`)
      .send({ trusted: true, executionPolicy: 'allow' });

    expect(response.status).toBe(403);
    expect(response.body.error).toBe('repository_owner_required');
    expect(repositories.getRepository(db, sessionUser.id, repository.id).trusted).toBe(0);
  });

  it('refuses a trust decision for a repository that is not the caller\'s', async () => {
    const { repository } = repositories.upsertRepository(db, alice.id, {
      instanceId: 'github.com',
      owner: 'acme',
      name: 'not-yours',
      fullName: 'acme/not-yours',
    });
    const bobAgent = await signedInAgent('trust-bob-session@example.com');
    const response = await bobAgent
      .post(`/api/repositories/${repository.id}/trust`)
      .send({ trusted: true });

    expect(response.status).toBe(404);
  });
});
