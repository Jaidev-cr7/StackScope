// Starting an investigation from a repository link.
//
// The flow a user follows: paste a repository link, pick a failure, start
// the investigation. The import is mocked - it downloads an archive, and
// this test is about what the API does with the choice.
//
// The properties worth protecting:
//
//   - several failures means the user has to choose; the server never picks
//     one on their behalf;
//   - a successful run is never imported as a failure;
//   - the same run is not imported twice;
//   - an invalid link creates neither a run nor a job.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import request from 'supertest';

const imported = {
  owner: 'acme',
  repo: 'widgets',
  workflowRunId: '10',
  instanceId: 'github.com',
  workflowRun: {
    id: '10',
    name: 'CI',
    headSha: 'aaaa1111',
    htmlUrl: 'https://github.com/acme/widgets/actions/runs/10',
    status: 'completed',
    conclusion: 'failure',
  },
  job: { id: '7', name: 'test', conclusion: 'failure' },
  logText: '##[error]Process completed with exit code 1.',
  checkoutPath: '/tmp/sandbox/ws-1/repo',
  workspaceId: 'ws-1',
};

const importCalls = [];
const { grantedUserId } = vi.hoisted(() => ({ grantedUserId: '1f2e3d4c-5b6a-4789-8abc-010203040506' }));

vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, config: { ...actual.config, github: { ...actual.config.github, privateUserIds: [grantedUserId] } } };
});

// The import is mocked: it downloads an archive, and this test is about
// what the API does with the run the user chose.
vi.mock('../src/github/import.js', () => ({
  importWorkflowRun: async ({ runUrl }) => {
    importCalls.push(runUrl);
    return { ...imported, workflowRunId: /runs\/(\d+)/.exec(runUrl)?.[1] ?? imported.workflowRunId };
  },
  default: async () => ({ ...imported }),
}));

const { createApp } = await import('../src/app.js');
const { useTestDatabase } = await import('../src/db/index.js');
const { hashPassword } = await import('../src/auth/passwords.js');
const { createAuthLimiters } = await import('../src/auth/routes.js');
const { COOKIE_NAME, signToken } = await import('../src/auth/tokens.js');
const users = await import('../src/db/repos/users.js');
const runs = await import('../src/db/repos/runs.js');
const jobs = await import('../src/db/repos/jobs.js');
const { config } = await import('../src/config.js');

const PASSWORD = 'correct-horse-battery-staple';

const RUNS = [
  { id: '10', name: 'CI', status: 'completed', conclusion: 'failure', headBranch: 'main', headSha: 'aaaa1111', event: 'push', createdAt: '2026-01-02T00:00:00Z', runNumber: 5 },
  { id: '11', name: 'CI', status: 'completed', conclusion: 'failure', headBranch: 'main', headSha: 'bbbb2222', event: 'pull_request', createdAt: '2026-01-01T00:00:00Z', runNumber: 4 },
  { id: '12', name: 'CI', status: 'completed', conclusion: 'success', headBranch: 'main', headSha: 'cccc3333', event: 'push', createdAt: '2025-12-31T00:00:00Z', runNumber: 3 },
];

let db;
let app;

function fakeClient() {
  return {
    async getRepository({ owner, repo }) {
      const privateRepository = repo === 'private-widgets';
      return {
        owner,
        name: repo,
        fullName: `${owner}/${repo}`,
        defaultBranch: 'main',
        private: privateRepository,
        visibility: privateRepository ? 'private' : 'public',
        instanceId: 'github.com',
      };
    },
    async listWorkflows() {
      return [{ id: '1', name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }];
    },
    async listWorkflowRuns() {
      return RUNS;
    },
    async listPullRequestRuns() {
      return RUNS;
    },
    async listCommitRuns() {
      return RUNS;
    },
    async getPullRequest({ prNumber }) {
      return { number: prNumber, headSha: 'aaaa1111', headRef: 'main' };
    },
    async getCommit({ sha }) {
      return { sha, message: 'a commit' };
    },
    async listBranches() {
      return [{ name: 'main', sha: 'aaaa1111' }];
    },
    async getContents() {
      return { type: 'file', name: 'a.js', path: 'a.js' };
    },
  };
}

beforeAll(async () => {
  db = useTestDatabase();
  app = createApp({
    db,
    limiters: createAuthLimiters({ login: 1000, register: 1000 }),
    githubClient: fakeClient(),
  });
});

beforeEach(() => {
  importCalls.length = 0;
});

async function signedInAgent(email) {
  const agent = request.agent(app);
  const response = await agent.post('/api/auth/register').send({ email, password: PASSWORD });
  expect(response.status).toBe(201);
  return agent;
}

describe('starting an investigation from a repository link', () => {
  let agent;

  beforeEach(async () => {
    agent = await signedInAgent(`run-${Math.random().toString(36).slice(2)}@example.com`);
  });

  it('imports the run the user chose', async () => {
    const response = await agent
      .post('/api/runs')
      .send({ repositoryUrl: 'https://github.com/acme/widgets', runId: '11' });

    expect(response.status).toBe(201);
    expect(response.body.run.workflowRunId).toBe('11');
    expect(response.body.run.repository).toBe('acme/widgets');
    expect(response.body.run.sourceType).toBe('github');
    // The import was of the run that was chosen.
    expect(importCalls).toHaveLength(1);
    expect(importCalls[0]).toContain('/actions/runs/11');
  });

  it('asks the user to choose when there is more than one failure', async () => {
    const response = await agent
      .post('/api/runs')
      .send({ repositoryUrl: 'https://github.com/acme/widgets' });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('selection_required');
    // Nothing was imported: the server did not pick one.
    expect(importCalls).toHaveLength(0);
  });

  it('refuses to import a successful run as a failure', async () => {
    const response = await agent
      .post('/api/runs')
      .send({ repositoryUrl: 'https://github.com/acme/widgets', runId: '12' });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('run_not_relevant');
    expect(importCalls).toHaveLength(0);
  });

  it('refuses a run that is not one of the repository\'s runs', async () => {
    const response = await agent
      .post('/api/runs')
      .send({ repositoryUrl: 'https://github.com/acme/widgets', runId: '999' });

    expect(response.status).toBe(404);
    expect(importCalls).toHaveLength(0);
  });

  it('refuses an invalid link and creates neither a run nor a job', async () => {
    const before = db.prepare('SELECT COUNT(*) AS count FROM runs').get().count;
    const beforeJobs = db.prepare('SELECT COUNT(*) AS count FROM jobs').get().count;

    const response = await agent
      .post('/api/runs')
      .send({ repositoryUrl: 'https://github.com.evil.test/acme/widgets', runId: '10' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('untrusted_host');
    expect(db.prepare('SELECT COUNT(*) AS count FROM runs').get().count).toBe(before);
    expect(db.prepare('SELECT COUNT(*) AS count FROM jobs').get().count).toBe(beforeJobs);
    expect(importCalls).toHaveLength(0);
  });

  it('refuses a duplicate import of the same run', async () => {
    const first = await agent
      .post('/api/runs')
      .send({ repositoryUrl: 'https://github.com/acme/widgets', runId: '10' });
    expect(first.status).toBe(201);

    const second = await agent
      .post('/api/runs')
      .send({ repositoryUrl: 'https://github.com/acme/widgets', runId: '10' });
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('duplicate_import');
  });

  it('queues the investigation exactly once', async () => {
    const response = await agent
      .post('/api/runs')
      .send({ repositoryUrl: 'https://github.com/acme/widgets', runId: '10' });

    const queued = jobs.listJobsForRun(db, response.body.run.id);
    expect(queued).toHaveLength(1);
    expect(queued[0].kind).toBe('investigate');
  });

  it('records the run against the repository, for the history', async () => {
    const response = await agent
      .post('/api/runs')
      .send({ repositoryUrl: 'https://github.com/acme/widgets', runId: '10' });

    const repositories = await import('../src/db/repos/repositories.js');
    const sessionUser = users.findUserByEmail(
      db,
      db.prepare('SELECT email FROM users WHERE id = (SELECT user_id FROM runs WHERE id = ?)').get(response.body.run.id).email,
    );
    const repository = repositories.repositoryForRun(db, sessionUser.id, response.body.run.id);
    expect(repository).not.toBeNull();
    expect(repository.full_name).toBe('acme/widgets');
  });

  it('does not import before the user has chosen', async () => {
    // A run id without a repository link is not a request to import.
    const response = await agent.post('/api/runs').send({ runId: '10' });
    expect(response.status).toBe(400);
    expect(importCalls).toHaveLength(0);
  });

  it('requires a local grant to import a private repository visible to the server credential', async () => {
    const repositoryUrl = 'https://github.com/acme/private-widgets';
    const selection = { repositoryUrl, runId: '10' };
    const denied = await agent.post('/api/runs').send(selection);
    expect(denied.status).toBe(404);
    expect(importCalls).toHaveLength(0);

    const granted = users.createUser(db, { email: 'private-grant@example.com', passwordHash: await hashPassword(PASSWORD) });
    db.prepare('UPDATE users SET id = ? WHERE id = ?').run(grantedUserId, granted.id);
    const cookie = `${COOKIE_NAME}=${signToken(grantedUserId)}`;
    const resolve = await request(app).post('/api/repositories/resolve').set('Cookie', cookie).send({ url: repositoryUrl });
    expect(resolve.status).toBe(200);
    expect(resolve.body.repository.visibility).toBe('private');
    const imported = await request(app).post('/api/runs').set('Cookie', cookie).send(selection);
    expect(imported.status).toBe(201);
    expect(importCalls).toEqual([`${repositoryUrl}/actions/runs/10`]);

    const historyUrl = `/api/repositories/${resolve.body.repository.id}`;
    const allowedHistory = await request(app).get(historyUrl).set('Cookie', cookie);
    expect(allowedHistory.body.repository.imports).toEqual([expect.objectContaining({
      runId: imported.body.run.id, workflowRunId: '10', jobId: '7',
    })]);
    expect((await agent.get(historyUrl)).status).toBe(404);
    expect((await agent.get(`/api/runs/${imported.body.run.id}`)).status).toBe(404);
  });
});
