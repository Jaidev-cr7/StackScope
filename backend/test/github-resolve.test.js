// Resolving a link into something to investigate, and the client that
// fetches it.
//
// Every case uses a mocked transport. Nothing here makes a live GitHub call.
import { describe, it, expect, vi } from 'vitest';

import {
  resolveGitHubLink,
  summariseResolution,
  classifyRun,
  relevantCandidates,
  toCandidate,
} from '../src/github/resolve.js';
import { createGitHubClient, GitHubError } from '../src/github/client.js';
import { buildInstanceRegistry, parseEnterpriseInstances } from '../src/github/instances.js';

const registry = buildInstanceRegistry({
  webUrl: 'https://github.com',
  apiUrl: 'https://api.github.com',
});

/**
 * A GitHub client built from a table of answers.
 *
 * The key is a substring of the request path, so a test can say "the
 * repository is this" without spelling out the whole URL.
 */
function fakeClient(answers, { instanceId = 'github.com' } = {}) {
  const calls = [];
  const client = {
    calls,
    async getRepository({ owner, repo }) {
      calls.push(['getRepository', owner, repo]);
      const answer = answers.repository ?? {
        owner,
        name: repo,
        fullName: `${owner}/${repo}`,
        defaultBranch: 'main',
        private: false,
        visibility: 'public',
        instanceId,
      };
      if (answer instanceof Error) throw answer;
      return answer;
    },
    async listWorkflows() {
      calls.push(['listWorkflows']);
      if (answers.workflows instanceof Error) throw answers.workflows;
      return answers.workflows ?? [];
    },
    async listWorkflowRuns({ branch, workflow } = {}) {
      calls.push(['listWorkflowRuns', workflow ? { workflow } : branch ?? null]);
      if (answers.runs instanceof Error) throw answers.runs;
      let runs = answers.runs ?? [];
      if (branch) runs = runs.filter((run) => run.headBranch === branch);
      return runs;
    },
    async listPullRequestRuns({ prNumber }) {
      calls.push(['listPullRequestRuns', prNumber]);
      if (answers.pullRequestRuns instanceof Error) throw answers.pullRequestRuns;
      return answers.pullRequestRuns ?? [];
    },
    async listCommitRuns({ sha }) {
      calls.push(['listCommitRuns', sha]);
      if (answers.commitRuns instanceof Error) throw answers.commitRuns;
      return answers.commitRuns ?? [];
    },
    async getPullRequest({ prNumber }) {
      calls.push(['getPullRequest', prNumber]);
      if (answers.pullRequest instanceof Error) throw answers.pullRequest;
      return answers.pullRequest ?? { number: prNumber, headSha: 'abc', headRef: 'feature' };
    },
    async getCommit({ sha }) {
      calls.push(['getCommit', sha]);
      if (answers.commit instanceof Error) throw answers.commit;
      return answers.commit ?? { sha, message: 'a commit' };
    },
    async listBranches() {
      calls.push(['listBranches']);
      if (answers.branches instanceof Error) throw answers.branches;
      return answers.branches ?? [];
    },
    async getContents({ path, ref }) {
      calls.push(['getContents', path, ref]);
      if (answers.contents instanceof Error) throw answers.contents;
      const table = answers.contents ?? {};
      const key = `${ref}:${path}`;
      if (key in table) return table[key];
      throw new GitHubError('not found', { status: 404, code: 'not_found' });
    },
    async getWorkflowRun({ workflowRunId }) {
      calls.push(['getWorkflowRun', workflowRunId]);
      if (answers.run instanceof Error) throw answers.run;
      return answers.run ?? { id: workflowRunId, name: 'CI', status: 'completed', conclusion: 'failure' };
    },
    async listJobs({ workflowRunId }) {
      calls.push(['listJobs', workflowRunId]);
      if (answers.jobs instanceof Error) throw answers.jobs;
      return answers.jobs ?? [];
    },
  };
  return client;
}

function run(overrides = {}) {
  return {
    id: '1',
    name: 'CI',
    status: 'completed',
    conclusion: 'failure',
    headBranch: 'main',
    headSha: 'abc1234',
    event: 'push',
    createdAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('classifying a run', () => {
  it('calls a failed run a failure', () => {
    expect(classifyRun(run({ conclusion: 'failure' })).classification).toBe('failed');
  });

  it('calls a timed-out run a failure', () => {
    expect(classifyRun(run({ conclusion: 'timed_out' })).classification).toBe('failed');
  });

  it('calls a run that is still going in progress', () => {
    expect(classifyRun(run({ status: 'in_progress', conclusion: null })).classification).toBe(
      'in_progress',
    );
    expect(classifyRun(run({ status: 'queued', conclusion: null })).classification).toBe(
      'in_progress',
    );
  });

  it('calls a successful run successful, never a failure', () => {
    const verdict = classifyRun(run({ conclusion: 'success' }));
    expect(verdict.classification).toBe('successful');
    expect(verdict.relevant).toBe(false);
  });

  it('calls a cancelled run cancelled', () => {
    expect(classifyRun(run({ conclusion: 'cancelled' })).classification).toBe('cancelled');
  });

  it('calls a skipped run skipped', () => {
    expect(classifyRun(run({ conclusion: 'skipped' })).classification).toBe('skipped');
  });

  it('calls a run with no conclusion unknown, never a failure', () => {
    const verdict = classifyRun(run({ status: 'completed', conclusion: null }));
    expect(verdict.classification).toBe('unknown');
    expect(verdict.relevant).toBe(false);
  });

  it('calls an unrecognised conclusion unknown', () => {
    const verdict = classifyRun(run({ conclusion: 'something-new' }));
    expect(verdict.classification).toBe('unknown');
    expect(verdict.relevant).toBe(false);
  });
});

describe('resolving a repository link', () => {
  it('finds the repository, its workflows and its recent runs', async () => {
    const client = fakeClient({
      workflows: [{ id: '1', name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }],
      runs: [run({ id: '10' }), run({ id: '11', conclusion: 'success' })],
    });

    const context = await resolveGitHubLink({
      input: 'https://github.com/acme/widgets',
      client,
      registry,
    });

    expect(context.repository.fullName).toBe('acme/widgets');
    expect(context.workflows).toHaveLength(1);
    expect(context.candidates).toHaveLength(2);
    expect(context.candidates[0].runId).toBe('10');
    expect(context.candidates[0].classification).toBe('failed');
  });

  it('reports a single candidate without choosing it', async () => {
    const client = fakeClient({ runs: [run({ id: '10' })] });
    const context = await resolveGitHubLink({
      input: 'https://github.com/acme/widgets',
      client,
      registry,
    });
    const summary = summariseResolution(context);
    expect(summary.status).toBe('single_candidate');
    expect(summary.relevantCount).toBe(1);
    // The candidate is offered, not chosen: the user still confirms it.
    expect(summary.candidates).toHaveLength(1);
  });

  it('asks the user to choose between several failures', async () => {
    const client = fakeClient({ runs: [run({ id: '10' }), run({ id: '11' })] });
    const context = await resolveGitHubLink({
      input: 'https://github.com/acme/widgets',
      client,
      registry,
    });
    const summary = summariseResolution(context);
    expect(summary.status).toBe('multiple_candidates');
    expect(summary.relevantCount).toBe(2);
  });

  it('explains that there is no failure when every run succeeded', async () => {
    const client = fakeClient({ runs: [run({ id: '10', conclusion: 'success' })] });
    const context = await resolveGitHubLink({
      input: 'https://github.com/acme/widgets',
      client,
      registry,
    });
    const summary = summariseResolution(context);
    expect(summary.status).toBe('no_failure');
    expect(summary.message).toMatch(/No failures were found/);
    // The successful run is still shown, and it is shown as successful.
    expect(summary.candidates[0].classification).toBe('successful');
  });

  it('explains that a repository with no workflows has nothing to investigate', async () => {
    const client = fakeClient({ workflows: [], runs: [] });
    const context = await resolveGitHubLink({
      input: 'https://github.com/acme/widgets',
      client,
      registry,
    });
    const summary = summariseResolution(context);
    expect(summary.status).toBe('no_workflows');
    expect(summary.message).toMatch(/no GitHub Actions workflows/);
  });

  it('explains that there are no runs yet', async () => {
    const client = fakeClient({ workflows: [{ id: '1', name: 'CI' }], runs: [] });
    const context = await resolveGitHubLink({
      input: 'https://github.com/acme/widgets',
      client,
      registry,
    });
    expect(summariseResolution(context).status).toBe('no_runs');
  });

  it('reports a private repository as private', async () => {
    const client = fakeClient({
      repository: {
        owner: 'acme',
        name: 'widgets',
        fullName: 'acme/widgets',
        private: true,
        visibility: 'private',
        defaultBranch: 'main',
        instanceId: 'github.com',
      },
      runs: [],
    });
    const context = await resolveGitHubLink({
      input: 'https://github.com/acme/widgets',
      client,
      registry,
    });
    expect(context.repository.private).toBe(true);
    expect(context.repository.visibility).toBe('private');
  });
});

describe('resolving the other kinds of link', () => {
  it('opens a workflow run directly', async () => {
    const client = fakeClient({
      run: run({ id: '42' }),
      jobs: [{ id: '7', name: 'test', conclusion: 'failure', steps: [] }],
    });
    const context = await resolveGitHubLink({
      input: 'https://github.com/acme/widgets/actions/runs/42',
      client,
      registry,
    });
    expect(context.candidates).toHaveLength(1);
    expect(context.candidates[0].runId).toBe('42');
  });

  it('verifies that a job belongs to the run the link names', async () => {
    const client = fakeClient({
      run: run({ id: '42' }),
      jobs: [{ id: '7', name: 'test', conclusion: 'failure', steps: [] }],
    });
    const context = await resolveGitHubLink({
      input: 'https://github.com/acme/widgets/actions/runs/42/job/7',
      client,
      registry,
    });
    expect(context.notes.join(' ')).toMatch(/belongs to run 42/);
  });

  it('refuses a job that belongs to a different run', async () => {
    const client = fakeClient({
      run: run({ id: '42' }),
      jobs: [{ id: '9', name: 'other', conclusion: 'failure', steps: [] }],
    });
    await expect(
      resolveGitHubLink({
        input: 'https://github.com/acme/widgets/actions/runs/42/job/7',
        client,
        registry,
      }),
    ).rejects.toThrow(/does not belong to workflow run 42/);
  });

  it('resolves a pull request to the runs it made', async () => {
    const client = fakeClient({
      pullRequest: { number: 17, headSha: 'abc1234', headRef: 'feature' },
      pullRequestRuns: [run({ id: '30' })],
    });
    const context = await resolveGitHubLink({
      input: 'https://github.com/acme/widgets/pull/17',
      client,
      registry,
    });
    expect(context.pullRequest.number).toBe(17);
    expect(context.candidates[0].runId).toBe('30');
    expect(client.calls).toContainEqual(['listPullRequestRuns', 17]);
  });

  it('resolves a commit to the runs made from it', async () => {
    const client = fakeClient({
      commit: { sha: 'abc1234', message: 'a commit' },
      commitRuns: [run({ id: '40' })],
    });
    const context = await resolveGitHubLink({
      input: 'https://github.com/acme/widgets/commit/abc1234',
      client,
      registry,
    });
    expect(context.commit.sha).toBe('abc1234');
    expect(context.candidates[0].runId).toBe('40');
    expect(client.calls).toContainEqual(['listCommitRuns', 'abc1234']);
  });

  it('resolves a branch to the runs of that branch', async () => {
    const client = fakeClient({ runs: [run({ id: '50', headBranch: 'main' })] });
    const context = await resolveGitHubLink({
      input: 'https://github.com/acme/widgets/tree/main',
      client,
      registry,
    });
    expect(client.calls).toContainEqual(['listWorkflowRuns', 'main']);
    expect(context.candidates[0].runId).toBe('50');
  });

  it('resolves a branch whose name contains a slash', async () => {
    const client = fakeClient({
      branches: [{ name: 'feature/x', sha: 'aaa' }],
      runs: [run({ id: '51', headBranch: 'feature/x' })],
    });
    const context = await resolveGitHubLink({
      input: 'https://github.com/acme/widgets/tree/feature/x',
      client,
      registry,
    });
    expect(context.ambiguity).toBeNull();
    expect(context.ref).toBe('feature/x');
    expect(client.calls).toContainEqual(['listWorkflowRuns', 'feature/x']);
  });

  it('resolves a source file to its ref and path', async () => {
    const client = fakeClient({
      branches: [{ name: 'main', sha: 'aaa' }],
      contents: { 'main:src/a.js': { type: 'file', name: 'a.js', path: 'src/a.js' } },
      runs: [],
    });
    const context = await resolveGitHubLink({
      input: 'https://github.com/acme/widgets/blob/main/src/a.js',
      client,
      registry,
    });
    expect(context.ambiguity).toBeNull();
    expect(context.ref).toBe('main');
    expect(context.path).toBe('src/a.js');
  });

  it('reports an ambiguous source link rather than guessing', async () => {
    const client = fakeClient({
      branches: [{ name: 'feature', sha: 'aaa' }],
      contents: {},
      runs: [],
    });
    const context = await resolveGitHubLink({
      input: 'https://github.com/acme/widgets/blob/feature/x/src/a.js',
      client,
      registry,
    });
    expect(context.ambiguity).not.toBeNull();
    expect(summariseResolution(context).status).toBe('ambiguous');
  });

  it('resolves a specific workflow to its runs', async () => {
    const client = fakeClient({
      workflows: [{ id: '1', name: 'CI', path: '.github/workflows/ci.yml' }],
      runs: [run({ id: '60', name: 'CI' })],
    });
    const context = await resolveGitHubLink({
      input: 'https://github.com/acme/widgets/actions/workflows/ci.yml',
      client,
      registry,
    });
    expect(context.candidates).toHaveLength(1);
    expect(context.candidates[0].runId).toBe('60');
    expect(client.calls).toContainEqual(['listWorkflowRuns', { workflow: '1' }]);
  });
});

describe('the candidate shape', () => {
  it('carries everything the interface needs', () => {
    const candidate = toCandidate(
      {
        ...run({ id: '77' }),
        runNumber: 12,
        pull_requests: [{ number: 9 }],
      },
      { workflowName: 'CI' },
    );
    expect(candidate).toMatchObject({
      runId: '77',
      runNumber: 12,
      workflowName: 'CI',
      branch: 'main',
      headSha: 'abc1234',
      status: 'completed',
      conclusion: 'failure',
      event: 'push',
      createdAt: '2026-01-01T00:00:00Z',
      classification: 'failed',
      relevant: true,
    });
  });

  it('finds the relevant candidates', () => {
    const candidates = [
      toCandidate(run({ id: '1', conclusion: 'failure' })),
      toCandidate(run({ id: '2', conclusion: 'success' })),
      toCandidate(run({ id: '3', status: 'in_progress', conclusion: null })),
    ];
    expect(relevantCandidates(candidates).map((c) => c.runId)).toEqual(['1', '3']);
  });
});

describe('the GitHub client', () => {
  function response(body, { status = 200, headers = {} } = {}) {
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name) => headers[name.toLowerCase()] ?? null },
      json: async () => body,
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  }

  it('sends the token only to the API origin', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, auth: init.headers.Authorization });
      return response({ id: 1 });
    };
    const client = createGitHubClient({ token: 'the-token', fetchImpl, registry });
    await client.getRepository({ owner: 'acme', repo: 'widgets' });
    expect(seen[0].url.startsWith('https://api.github.com/repos/')).toBe(true);
    expect(seen[0].auth).toBe('Bearer the-token');
  });

  it('does not send the token to a redirect target on another host', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, auth: init.headers.Authorization });
      if (seen.length === 1) {
        return response('', {
          status: 302,
          headers: { location: 'https://codeload.github.com/acme/widgets/tar.gz' },
        });
      }
      return response('the log');
    };
    const client = createGitHubClient({ token: 'the-token', fetchImpl, registry });
    const log = await client.getJobLog({ owner: 'acme', repo: 'widgets', jobId: '7' });

    expect(log).toBe('the log');
    expect(seen).toHaveLength(2);
    // The first request carries the token; the redirected one does not.
    expect(seen[0].auth).toBe('Bearer the-token');
    expect(seen[1].url).toBe('https://codeload.github.com/acme/widgets/tar.gz');
    expect(seen[1].auth).toBeUndefined();
  });

  it('omits credentials on redirects within the same API origin', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, auth: init.headers.Authorization });
      if (seen.length === 1) {
        return response('', {
          status: 302,
          headers: { location: 'https://api.github.com/repos/acme/widgets/actions/jobs/7/logs' },
        });
      }
      return response('the log');
    };
    const client = createGitHubClient({ token: 'the-token', fetchImpl, registry });
    await client.getJobLog({ owner: 'acme', repo: 'widgets', jobId: '7' });
    expect(seen[1].auth).toBeUndefined();
  });

  it('refuses to follow too many redirects', async () => {
    const fetchImpl = async () =>
      response('', { status: 302, headers: { location: 'https://api.github.com/next' } });
    const client = createGitHubClient({ token: 't', fetchImpl, registry });
    await expect(
      client.getJobLog({ owner: 'acme', repo: 'widgets', jobId: '7' }),
    ).rejects.toThrow(/redirected too many times/);
  });

  it('reports a rate limit as a rate limit', async () => {
    const fetchImpl = async () =>
      response('', { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
    const client = createGitHubClient({ token: 't', fetchImpl, registry });
    await expect(client.getRepository({ owner: 'a', repo: 'b' })).rejects.toMatchObject({
      code: 'rate_limited',
    });
  });

  it('reports a rejected token', async () => {
    const fetchImpl = async () => response('', { status: 401 });
    const client = createGitHubClient({ token: 't', fetchImpl, registry });
    await expect(client.getRepository({ owner: 'a', repo: 'b' })).rejects.toMatchObject({
      code: 'unauthorized',
    });
  });

  it('reports a repository that cannot be seen', async () => {
    const fetchImpl = async () => response('', { status: 404 });
    const client = createGitHubClient({ token: 't', fetchImpl, registry });
    await expect(client.getRepository({ owner: 'a', repo: 'b' })).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('explains required SSO without returning the upstream authorization link', async () => {
    const fetchImpl = async () => response('', {
      status: 403,
      headers: { 'x-github-sso': 'required; url=https://github.com/sso/canary' },
    });
    const client = createGitHubClient({ token: 't', fetchImpl, registry });
    await expect(client.getRepository({ owner: 'a', repo: 'b' })).rejects.toMatchObject({
      code: 'forbidden',
      message: 'The organization requires SSO authorization for this GitHub credential.',
    });
  });

  it.each([
    [{ private: false }, 'public'],
    [{ private: true, visibility: 'public' }, 'private'],
    [{ private: false, visibility: 'internal' }, 'internal'],
    [{}, 'private'],
  ])('normalizes repository visibility %j to %s', async (metadata, visibility) => {
    const client = createGitHubClient({ fetchImpl: async () => response({ id: 1, ...metadata }), registry });
    await expect(client.getRepository({ owner: 'a', repo: 'b' })).resolves.toMatchObject({
      visibility, private: visibility !== 'public',
    });
  });

  it('reports a forbidden job log with the reason', async () => {
    const fetchImpl = async () => response('', { status: 403 });
    const client = createGitHubClient({ token: 't', fetchImpl, registry });
    await expect(
      client.getJobLog({ owner: 'a', repo: 'b', jobId: '7' }),
    ).rejects.toThrow(/needs a token/);
  });

  it('follows pagination', async () => {
    const pages = [
      { body: { workflow_runs: [{ id: '1' }] }, link: '<https://api.github.com/repos/a/b/actions/runs?page=2>; rel="next"' },
      { body: { workflow_runs: [{ id: '2' }] }, link: null },
    ];
    let index = 0;
    const fetchImpl = async () => {
      const page = pages[index++];
      return response(page.body, { headers: page.link ? { link: page.link } : {} });
    };
    const client = createGitHubClient({ token: 't', fetchImpl, registry });
    const runs = await client.listWorkflowRuns({ owner: 'a', repo: 'b' });
    expect(runs.map((run) => run.id)).toEqual(['1', '2']);
  });

  it('returns one page and a bounded continuation for the candidate picker', async () => {
    const requested = [];
    const fetchImpl = async (url) => {
      const parsed = new URL(url);
      const page = parsed.searchParams.get('page') ?? '1';
      requested.push(page);
      return response({ workflow_runs: [{ id: page }] }, {
        headers: page === '1'
          ? { link: '<https://api.github.com/repos/a/b/actions/runs?page=2>; rel="next"' }
          : {},
      });
    };
    const client = createGitHubClient({ token: 't', fetchImpl, registry });
    const first = { page: 1, nextPage: null };
    expect((await client.listWorkflowRuns({ owner: 'a', repo: 'b', pagination: first })).map(({ id }) => id)).toEqual(['1']);
    expect(first.nextPage).toBe(2);
    const second = { page: 2, nextPage: null };
    expect((await client.listWorkflowRuns({ owner: 'a', repo: 'b', pagination: second })).map(({ id }) => id)).toEqual(['2']);
    expect(second.nextPage).toBeNull();
    expect(requested).toEqual(['1', '2']);
  });

  it('does not follow a pagination link to another host', async () => {
    const seen = [];
    const fetchImpl = async (url) => {
      seen.push(url);
      return response(
        { workflow_runs: [{ id: '1' }] },
        { headers: { link: '<https://evil.test/x?page=2>; rel="next"' } },
      );
    };
    const client = createGitHubClient({ token: 't', fetchImpl, registry });
    const runs = await client.listWorkflowRuns({ owner: 'a', repo: 'b' });
    expect(runs).toHaveLength(1);
    expect(seen.some((url) => url.includes('evil.test'))).toBe(false);
  });

  it('uses the Enterprise API path prefix', async () => {
    const seen = [];
    const enterprise = buildInstanceRegistry({
      webUrl: 'https://github.com',
      apiUrl: 'https://api.github.com',
      enterpriseInstances: parseEnterpriseInstances(
        JSON.stringify([
          { name: 'acme', webUrl: 'https://git.acme.test', apiUrl: 'https://git.acme.test/api/v3' },
        ]),
      ),
    });
    const fetchImpl = async (url, init) => {
      seen.push({ url, auth: init.headers.Authorization, apiVersion: init.headers['X-GitHub-Api-Version'] });
      return response({ id: 1, name: 'widgets', owner: { login: 'acme' } });
    };
    const client = createGitHubClient({ token: 'public-token', instanceTokens: { acme: 'enterprise-token' }, fetchImpl, registry: enterprise });
    await client.getRepository({ owner: 'acme', repo: 'widgets', instanceId: 'acme' });
    expect(seen[0].url).toBe('https://git.acme.test/api/v3/repos/acme/widgets');
    expect(seen[0].auth).toBe('Bearer enterprise-token');
    expect(seen[0].apiVersion).toBeUndefined();
  });

  it('uses the instance API version and follows only exact configured storage origins without credentials', async () => {
    const enterprise = buildInstanceRegistry({
      webUrl: 'https://git.acme.test', apiUrl: 'https://api.acme.test/api/v3',
      apiVersion: '2026-03-10', downloadOrigins: ['https://storage.acme.test:8443'],
    });
    const seen = [];
    let downloadUrl = 'https://storage.acme.test:8443/signed-log?signature=synthetic';
    const client = createGitHubClient({
      token: 'enterprise-token', registry: enterprise,
      fetchImpl: async (url, { headers }) => {
        seen.push({ url, headers });
        return seen.length % 2 === 1
          ? new Response(null, { status: 302, headers: { location: downloadUrl } })
          : new Response('job log');
      },
    });
    await expect(client.getJobLog({ owner: 'a', repo: 'b', jobId: '7' })).resolves.toBe('job log');
    expect(seen[0]).toMatchObject({
      url: 'https://api.acme.test/api/v3/repos/a/b/actions/jobs/7/logs',
      headers: { Authorization: 'Bearer enterprise-token', 'X-GitHub-Api-Version': '2026-03-10' },
    });
    expect(seen[1].headers.Authorization).toBeUndefined();
    expect(seen[1].headers['X-GitHub-Api-Version']).toBeUndefined();

    downloadUrl = 'https://storage.acme.test/signed-log';
    await expect(client.getJobLog({ owner: 'a', repo: 'b', jobId: '7' })).rejects.toMatchObject({ code: 'invalid_redirect' });
    seen.pop();
    downloadUrl = 'https://storage.acme.test:8443/repository';
    await expect(client.getRepository({ owner: 'a', repo: 'b' })).rejects.toMatchObject({ code: 'invalid_redirect' });
    expect(seen).toHaveLength(3);
  });

  it('lists jobs from the requested workflow attempt', async () => {
    const pathnames = [];
    const client = createGitHubClient({
      registry,
      fetchImpl: async (url) => {
        pathnames.push(new URL(url).pathname);
        return response({ jobs: [{ id: 7 }] });
      },
    });
    await expect(client.listJobs({ owner: 'a', repo: 'b', workflowRunId: '8', runAttempt: 2 }))
      .resolves.toMatchObject([{ id: '7' }]);
    expect(pathnames).toEqual(['/repos/a/b/actions/runs/8/attempts/2/jobs']);
  });

  it('does not send the Enterprise token to the public API', async () => {
    const seen = [];
    const enterprise = buildInstanceRegistry({
      webUrl: 'https://github.com',
      apiUrl: 'https://api.github.com',
      enterpriseInstances: parseEnterpriseInstances(
        JSON.stringify([
          { name: 'acme', webUrl: 'https://git.acme.test', apiUrl: 'https://git.acme.test/api/v3' },
        ]),
      ),
    });
    const fetchImpl = async (url, init) => {
      seen.push({ url, auth: init.headers.Authorization });
      return response({ id: 1, name: 'widgets', owner: { login: 'acme' } });
    };
    const client = createGitHubClient({ token: 'public-token', instanceTokens: { acme: 'enterprise-token' }, fetchImpl, registry: enterprise });
    await client.getRepository({ owner: 'acme', repo: 'widgets', instanceId: 'github.com' });
    expect(seen[0].url.startsWith('https://api.github.com/')).toBe(true);
    expect(seen[0].auth).toBe('Bearer public-token');
  });

  it('reports a network failure as a network failure', async () => {
    const fetchImpl = async () => {
      throw new Error('connection refused');
    };
    const client = createGitHubClient({ token: 't', fetchImpl, registry });
    await expect(client.getRepository({ owner: 'a', repo: 'b' })).rejects.toMatchObject({
      code: 'network_error',
    });
  });
});
