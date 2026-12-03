// Repository Mode in the interface.
//
// The interface's job is to show what the backend found and to let the user
// choose. It never decides: a successful workflow is never presented as a
// failure, and the server's classification is the one that is displayed.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import RepositoryResolver from '../components/RepositoryResolver.jsx';
import RepositoryList from '../components/RepositoryList.jsx';
import { parseRepositoryUrl } from '../constants.js';

/** Render a component inside the query client the real app provides. */
function renderWithClient(element) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}

/** A fetch stub that answers the endpoints the components use. */
function stubFetch(routes) {
  const calls = [];
  const impl = vi.fn(async (url, init = {}) => {
    calls.push({ url: String(url), init });
    for (const [pattern, handler] of Object.entries(routes)) {
      if (String(url).includes(pattern)) {
        const body = typeof handler === 'function' ? await handler(init) : handler;
        return {
          ok: true,
          status: 200,
          json: async () => body,
          text: async () => JSON.stringify(body),
        };
      }
    }
    return {
      ok: false,
      status: 404,
      json: async () => ({ error: 'not_found' }),
      text: async () => JSON.stringify({ error: 'not_found' }),
    };
  });
  globalThis.fetch = impl;
  return { calls, impl };
}

const RESOLUTION = {
  repository: {
    id: 'repo-1',
    fullName: 'acme/widgets',
    owner: 'acme',
    name: 'widgets',
    defaultBranch: 'main',
    visibility: 'public',
    instanceId: 'github.com',
    trusted: false,
    executionPolicy: 'prompt',
    createdAt: '2026-01-01T00:00:00Z',
    lastAccessedAt: '2026-01-02T00:00:00Z',
  },
  resolved: { kind: 'repository', owner: 'acme', repo: 'widgets' },
  workflows: [],
  candidates: [
    {
      runId: '10',
      runNumber: 5,
      workflowName: 'CI',
      status: 'completed',
      conclusion: 'failure',
      classification: 'failed',
      relevant: true,
      reason: 'the run concluded "failure"',
      branch: 'main',
      headSha: 'aaaa1111',
      event: 'push',
      createdAt: '2026-01-02T00:00:00Z',
    },
    {
      runId: '11',
      runNumber: 4,
      workflowName: 'CI',
      status: 'completed',
      conclusion: 'success',
      classification: 'successful',
      relevant: false,
      reason: 'the run succeeded',
      branch: 'main',
      headSha: 'bbbb2222',
      event: 'push',
      createdAt: '2026-01-01T00:00:00Z',
    },
  ],
  status: 'single_candidate',
  message: 'One relevant run was found. Confirm it to start the investigation.',
  relevantCount: 1,
};

beforeEach(() => {
  globalThis.fetch = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({}),
    text: async () => '{}',
  }));
});

describe('the link the interface accepts', () => {
  it('recognises a repository link', () => {
    expect(parseRepositoryUrl('https://github.com/acme/widgets')).toMatchObject({
      kind: 'repository',
      owner: 'acme',
      repo: 'widgets',
    });
  });

  it('recognises the other link shapes', () => {
    expect(parseRepositoryUrl('https://github.com/acme/widgets/actions/runs/42').kind).toBe('run');
    expect(parseRepositoryUrl('https://github.com/acme/widgets/actions/runs/42/job/7').kind).toBe(
      'job',
    );
    expect(parseRepositoryUrl('https://github.com/acme/widgets/pull/17').kind).toBe(
      'pull_request',
    );
    expect(parseRepositoryUrl('https://github.com/acme/widgets/commit/abc1234').kind).toBe(
      'commit',
    );
    expect(parseRepositoryUrl('https://github.com/acme/widgets/tree/main').kind).toBe('branch');
    expect(parseRepositoryUrl('https://github.com/acme/widgets/blob/main/a.js').kind).toBe('file');
    expect(parseRepositoryUrl('https://github.com/acme/widgets/tree/main/src').kind).toBe(
      'directory',
    );
  });

  it('refuses a host it does not know', () => {
    expect(parseRepositoryUrl('https://gitlab.com/acme/widgets')).toBeNull();
    expect(parseRepositoryUrl('https://github.com.evil.test/acme/widgets')).toBeNull();
  });

  it('refuses a link with credentials in it', () => {
    expect(parseRepositoryUrl('https://user:pass@github.com/acme/widgets')).toBeNull();
  });

  it('accepts a link without a scheme', () => {
    expect(parseRepositoryUrl('github.com/acme/widgets')).toMatchObject({
      kind: 'repository',
    });
  });
});

describe('the repository resolver', () => {
  it('shows what the backend found', async () => {
    stubFetch({ '/api/repositories/resolve': RESOLUTION });
    renderWithClient(<RepositoryResolver />);

    await userEvent.type(
      screen.getByLabelText('GitHub repository link'),
      'https://github.com/acme/widgets',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Find failures' }));

    await screen.findByText('acme/widgets');
    expect(screen.getByText(RESOLUTION.message)).toBeInTheDocument();
  });

  it('labels a successful run as successful, never as a failure', async () => {
    stubFetch({ '/api/repositories/resolve': RESOLUTION });
    renderWithClient(<RepositoryResolver />);

    await userEvent.type(
      screen.getByLabelText('GitHub repository link'),
      'https://github.com/acme/widgets',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Find failures' }));

    await screen.findByText('acme/widgets');
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.getByText('Successful')).toBeInTheDocument();
  });

  it('offers the investigation only for a relevant run', async () => {
    stubFetch({ '/api/repositories/resolve': RESOLUTION });
    renderWithClient(<RepositoryResolver />);

    await userEvent.type(
      screen.getByLabelText('GitHub repository link'),
      'https://github.com/acme/widgets',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Find failures' }));

    const buttons = await screen.findAllByRole('button', { name: 'Investigate' });
    expect(buttons).toHaveLength(1);
  });

  it('starts the investigation of the run the user picked', async () => {
    const { calls } = stubFetch({
      '/api/repositories/resolve': RESOLUTION,
      '/api/runs': (init) => {
        if (init?.method === 'POST') return { run: { id: 'run-1', state: 'CREATED' } };
        return { runs: [] };
      },
    });
    const onCreated = vi.fn();
    renderWithClient(<RepositoryResolver onCreated={onCreated} />);

    await userEvent.type(
      screen.getByLabelText('GitHub repository link'),
      'https://github.com/acme/widgets',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Find failures' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Investigate' }));

    await waitFor(() => {
      const post = calls.find((call) => call.url.includes('/api/runs') && call.init?.method === 'POST');
      expect(post).toBeDefined();
      expect(JSON.parse(post.init.body)).toMatchObject({
        repositoryUrl: 'https://github.com/acme/widgets',
        runId: '10',
      });
    });
    expect(onCreated).toHaveBeenCalled();
  });

  it('clears old candidates and consent when the repository URL changes', async () => {
    stubFetch({ '/api/repositories/resolve': RESOLUTION });
    renderWithClient(<RepositoryResolver />);

    const link = screen.getByLabelText('GitHub repository link');
    await userEvent.type(link, 'https://github.com/acme/widgets');
    await userEvent.click(screen.getByRole('button', { name: 'Find failures' }));
    await userEvent.click(await screen.findByRole('checkbox', { name: /Allow sandboxed tests/ }));
    await userEvent.type(link, '2');

    expect(screen.queryByRole('button', { name: 'Investigate' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Find failures' }));
    expect(await screen.findByRole('checkbox', { name: /Allow sandboxed tests/ })).not.toBeChecked();
  });

  it('requires the user to pick a run on a later page and submits that page', async () => {
    const { calls } = stubFetch({
      '/api/repositories/resolve': ({ body }) => JSON.parse(body).page === 2
        ? { ...RESOLUTION, candidates: [{ ...RESOLUTION.candidates[0], runId: '20' }] }
        : { ...RESOLUTION, nextPage: 2 },
      '/api/runs': { run: { id: 'run-20', state: 'QUEUED' } },
    });
    renderWithClient(<RepositoryResolver />);

    await userEvent.type(screen.getByLabelText('GitHub repository link'), 'https://github.com/acme/widgets');
    await userEvent.click(screen.getByRole('button', { name: 'Find failures' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Older runs' }));
    expect(await screen.findByText(/Run 20/)).toBeInTheDocument();
    expect(calls.filter(({ url }) => url === '/api/runs')).toHaveLength(0);

    await userEvent.click(screen.getByRole('button', { name: 'Investigate' }));
    await waitFor(() => {
      const post = calls.find(({ url }) => url === '/api/runs');
      expect(JSON.parse(post.init.body)).toMatchObject({ runId: '20', page: 2 });
    });
  });

  it('says a link is not a GitHub link before sending it', async () => {
    const { calls } = stubFetch({});
    renderWithClient(<RepositoryResolver />);

    await userEvent.type(screen.getByLabelText('GitHub repository link'), 'https://gitlab.com/a/b');

    expect(
      await screen.findByText(/does not look like a GitHub repository/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Find failures' })).toBeDisabled();
    expect(calls.filter((call) => call.url.includes('/resolve'))).toHaveLength(0);
  });

  it('shows the explanation the backend gives when there is no failure', async () => {
    stubFetch({
      '/api/repositories/resolve': {
        ...RESOLUTION,
        candidates: [],
        status: 'no_failure',
        message: 'None of the recent runs failed.',
        relevantCount: 0,
      },
    });
    renderWithClient(<RepositoryResolver />);

    await userEvent.type(
      screen.getByLabelText('GitHub repository link'),
      'https://github.com/acme/widgets',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Find failures' }));

    expect(await screen.findByText('None of the recent runs failed.')).toBeInTheDocument();
  });
});

describe('the repository list', () => {
  it('lists the repositories the user has imported', async () => {
    stubFetch({
      '/api/repositories': {
        repositories: [
          {
            id: 'repo-1',
            fullName: 'acme/widgets',
            owner: 'acme',
            name: 'widgets',
            defaultBranch: 'main',
            visibility: 'public',
            instanceId: 'github.com',
            trusted: false,
            executionPolicy: 'prompt',
            createdAt: '2026-01-01T00:00:00Z',
            lastAccessedAt: '2026-01-02T00:00:00Z',
          },
        ],
        total: 1,
      },
    });
    renderWithClient(<RepositoryList />);

    expect(await screen.findByText('acme/widgets')).toBeInTheDocument();
    expect(screen.getByText('not trusted')).toBeInTheDocument();
  });

  it('says when there are none', async () => {
    stubFetch({ '/api/repositories': { repositories: [], total: 0 } });
    renderWithClient(<RepositoryList />);

    expect(await screen.findByText('No repositories yet')).toBeInTheDocument();
  });
});
