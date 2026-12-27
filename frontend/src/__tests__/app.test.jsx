// The application, end to end through the router.
//
// These tests mount the real `App` with a stubbed backend. They cover the
// two behaviours the whole session design rests on:
//
//   - a protected route is not rendered for an anonymous visitor, and
//   - a signed-in visitor sees their own runs.
//
// The backend is stubbed at the `fetch` boundary, so the real API client, the
// real auth context and the real router are all exercised.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../App.jsx';

function jsonResponse(body, { status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: 'Test',
    text: async () => JSON.stringify(body),
  };
}

/** A backend that answers the handful of endpoints the app uses. */
function stubBackend(handlers) {
  const calls = [];
  const fetchMock = vi.fn(async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const path = String(url).split('?')[0];
    const handler = handlers[path];
    if (!handler) {
      return jsonResponse({ error: 'not_found', message: `no handler for ${path}` }, { status: 404 });
    }
    const result = handler(init, calls);
    if (result instanceof Promise) return result;
    // A handler may return a plain body or a whole response (to send a
    // non-2xx status). Both are supported.
    if (result && typeof result === 'object' && 'ok' in result && 'status' in result) return result;
    return jsonResponse(result);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, calls };
}

function renderApp({ route = '/' } = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[route]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.stubGlobal('EventSource', class {
    constructor() {
      this.listeners = new Map();
    }
    addEventListener(type, handler) {
      this.listeners.set(type, handler);
    }
    removeEventListener(type) {
      this.listeners.delete(type);
    }
    close() {}
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the login screen', () => {
  it('is what an anonymous visitor gets on a protected route', async () => {
    stubBackend({ '/api/auth/session': () => jsonResponse({ error: 'authentication_required' }, { status: 401 }) });

    renderApp({ route: '/' });

    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    // The dashboard must not be rendered behind the login form.
    expect(screen.queryByRole('heading', { name: 'Investigations' })).not.toBeInTheDocument();
  });

  it('shows the backend\'s message when the password is wrong', async () => {
    stubBackend({
      '/api/auth/session': () => jsonResponse({ error: 'authentication_required' }, { status: 401 }),
      '/api/auth/login': () =>
        jsonResponse({ error: 'invalid_credentials', message: 'Email or password is incorrect.' }, { status: 401 }),
    });

    renderApp({ route: '/login' });

    await screen.findByRole('heading', { name: 'Sign in' });
    await userEvent.type(screen.getByLabelText('Email'), 'alice@example.com');
    await userEvent.type(screen.getByLabelText('Password'), 'wrong-password');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Email or password is incorrect.');
  });
});

describe('the dashboard', () => {
  const signedIn = {
    '/api/auth/session': () => ({ user: { id: 'u1', email: 'alice@example.com' } }),
    '/api/runs/fixtures': () => ({
      fixtures: [{ id: '01-logic-bug', title: 'Cart total ignores item quantity', kind: 'logic_bug' }],
    }),
    '/api/runs': () => ({
      total: 1,
      runs: [
        {
          id: 'run-1',
          state: 'COMPLETED',
          sourceType: 'fixture',
          sourceRef: '01-logic-bug',
          failureSignature: 'AssertionError: 350 !== 1200',
          failureCategory: 'test_assertion',
          createdAt: '2026-02-03T10:00:00.000Z',
          updatedAt: '2026-02-03T10:00:05.000Z',
        },
      ],
    }),
  };

  it('lists the runs for a signed-in user', async () => {
    stubBackend(signedIn);

    renderApp({ route: '/' });

    expect(await screen.findByRole('heading', { name: 'Investigations' })).toBeInTheDocument();
    expect(await screen.findByText('01-logic-bug')).toBeInTheDocument();
    expect(screen.getByText('AssertionError: 350 !== 1200')).toBeInTheDocument();
  });

  it('shows an empty state when there are no runs', async () => {
    stubBackend({ ...signedIn, '/api/runs': () => ({ total: 0, runs: [] }) });

    renderApp({ route: '/' });

    expect(await screen.findByTestId('empty-state')).toHaveTextContent('No investigations yet');
  });

  it('starts a new investigation when a fixture is chosen', async () => {
    const { calls } = stubBackend({
      ...signedIn,
      '/api/runs': (init, all) => {
        // The POST that creates a run has to be answered with a run.
        if (init?.method === 'POST') {
          return { run: { id: 'run-2', state: 'CREATED', sourceRef: '01-logic-bug' } };
        }
        return signedIn['/api/runs']();
      },
    });

    renderApp({ route: '/' });

    await screen.findByRole('heading', { name: 'Investigations' });
    // Repository Mode is the default tab; the fixtures are one tab along.
    await userEvent.click(screen.getByRole('tab', { name: 'A fixture' }));
    await userEvent.selectOptions(
      await screen.findByLabelText('Fixture to investigate'),
      '01-logic-bug',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Start investigation' }));

    await waitFor(() => {
      const post = calls.find((call) => call.init?.method === 'POST');
      expect(post).toBeDefined();
      expect(post.url).toBe('/api/runs');
      // The execution consent is part of the request: without it the run can
      // analyse the failure but never verify a fix.
      expect(JSON.parse(post.init.body)).toEqual({
        fixtureId: '01-logic-bug',
        allowExecution: false,
      });
    });
  });

  it('sends the execution consent when it is given', async () => {
    const { calls } = stubBackend({
      ...signedIn,
      '/api/runs': (init) => {
        if (init?.method === 'POST') {
          return { run: { id: 'run-3', state: 'CREATED', sourceRef: '01-logic-bug' } };
        }
        return signedIn['/api/runs']();
      },
    });

    renderApp({ route: '/' });

    await screen.findByRole('heading', { name: 'Investigations' });
    // Repository Mode is the default tab; the fixtures are one tab along.
    await userEvent.click(screen.getByRole('tab', { name: 'A fixture' }));
    await userEvent.selectOptions(
      await screen.findByLabelText('Fixture to investigate'),
      '01-logic-bug',
    );
    await userEvent.click(screen.getByLabelText(/Run this project/));
    await userEvent.click(screen.getByRole('button', { name: 'Start investigation' }));

    await waitFor(() => {
      const post = calls.find((call) => call.init?.method === 'POST');
      expect(post).toBeDefined();
      expect(JSON.parse(post.init.body).allowExecution).toBe(true);
    });
  });

  it('accepts a GitHub Actions run URL as a source', async () => {
    const { calls } = stubBackend({
      ...signedIn,
      '/api/runs': (init) => {
        if (init?.method === 'POST') {
          return { run: { id: 'run-4', state: 'CREATED', sourceRef: 'a run' } };
        }
        return signedIn['/api/runs']();
      },
    });

    renderApp({ route: '/' });

    await screen.findByRole('heading', { name: 'Investigations' });
    // The form appears once the fixtures have loaded.
    await userEvent.click(screen.getByRole('tab', { name: 'A workflow run URL' }));

    const input = await screen.findByLabelText('GitHub Actions run URL');
    await userEvent.type(input, 'https://github.com/acme/widgets/actions/runs/42');
    await userEvent.click(screen.getByRole('button', { name: 'Start investigation' }));

    await waitFor(() => {
      const post = calls.find((call) => call.init?.method === 'POST');
      expect(post).toBeDefined();
      expect(JSON.parse(post.init.body).runUrl).toBe(
        'https://github.com/acme/widgets/actions/runs/42',
      );
    });
  });

  it('refuses a URL that is not a workflow run', async () => {
    stubBackend(signedIn);

    renderApp({ route: '/' });

    await screen.findByRole('heading', { name: 'Investigations' });
    await userEvent.click(screen.getByRole('tab', { name: 'A workflow run URL' }));

    await userEvent.type(
      await screen.findByLabelText('GitHub Actions run URL'),
      'https://github.com/acme/widgets',
    );

    expect(
      await screen.findByText('That is not a GitHub Actions run URL.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start investigation' })).toBeDisabled();
  });

  it('signs the user out', async () => {
    const { calls } = stubBackend({
      ...signedIn,
      '/api/auth/logout': () => ({ ok: true }),
    });

    renderApp({ route: '/' });

    await screen.findByRole('heading', { name: 'Investigations' });
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    await waitFor(() => {
      expect(calls.some((call) => call.url === '/api/auth/logout')).toBe(true);
    });
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
  });
});

describe('run verification controls', () => {
  it('acknowledges a test change separately from execution consent and revalidation', async () => {
    const run = {
      id: 'run-test-changed',
      sourceType: 'github',
      sourceRef: 'acme/widgets',
      state: 'COMPLETED',
      patches: [{ diff: 'sample patch', status: 'UNVERIFIED', evidence: { reasonCode: 'PATCH_MODIFIES_TESTS' } }],
    };
    const base = '/api/runs/run-test-changed';
    const { calls } = stubBackend({
      '/api/auth/session': () => ({ user: { id: 'u1', email: 'alice@example.com' } }),
      [base]: () => ({ run }),
      [`${base}/acknowledgements`]: () => {
        run.testsModifiedAcknowledged = true;
        return { run };
      },
      [`${base}/execution-consent`]: () => {
        run.executionConsent = true;
        return { run };
      },
      [`${base}/revalidate`]: () => {
        run.state = 'QUEUED';
        run.validation = 'PENDING';
        return { run };
      },
    });

    renderApp({ route: '/runs/run-test-changed' });

    const acknowledge = await screen.findByRole('checkbox', { name: /Acknowledge that this patch changes tests/ });
    const consent = screen.getByRole('checkbox', { name: /Allow this run/ });
    await userEvent.click(acknowledge);
    await waitFor(() => expect(acknowledge).toBeChecked());
    expect(consent).not.toBeChecked();
    await userEvent.click(consent);
    await waitFor(() => expect(consent).toBeChecked());
    await userEvent.click(screen.getByRole('button', { name: 'Verify patch again' }));

    expect(await screen.findByText('Verification is queued.')).toBeInTheDocument();
    expect(calls.filter(({ init }) => init.method === 'POST').map(({ url, init }) => ({
      url, body: init.body && JSON.parse(init.body),
    }))).toEqual([
      { url: `${base}/acknowledgements`, body: { testsModified: true } },
      { url: `${base}/execution-consent`, body: { allow: true } },
      { url: `${base}/revalidate`, body: undefined },
    ]);
  });

  it('shows a back link and live indicator for active runs', async () => {
    stubBackend({
      '/api/auth/session': () => ({ user: { id: 'u1', email: 'alice@example.com' } }),
      '/api/runs/run-active': () => ({
        run: {
          id: 'run-active',
          sourceType: 'fixture',
          sourceRef: '01-logic-bug',
          state: 'INVESTIGATING',
          createdAt: '2026-02-03T10:00:00.000Z',
        },
      }),
    });

    renderApp({ route: '/runs/run-active' });

    expect(await screen.findByRole('link', { name: /Back to investigations/ })).toBeInTheDocument();
    expect(screen.getByText('Live')).toBeInTheDocument();
  });
});

describe('registration and accessibility', () => {
  it('forwards optional invite code on registration', async () => {
    const { calls } = stubBackend({
      '/api/auth/session': () => jsonResponse({ error: 'authentication_required' }, { status: 401 }),
      '/api/auth/register': () => ({ user: { id: 'u2', email: 'bob@example.com' } }),
      '/api/runs': () => ({ total: 0, runs: [] }),
      '/api/runs/fixtures': () => ({ fixtures: [] }),
      '/api/repositories': () => ({ total: 0, repositories: [] }),
    });

    renderApp({ route: '/register' });

    await screen.findByRole('heading', { name: 'Create an account' });
    await userEvent.type(screen.getByLabelText('Email'), 'bob@example.com');
    await userEvent.type(screen.getByLabelText('Password'), 'super-secret-pass');
    await userEvent.type(screen.getByLabelText('Invite code'), 'INVITE-2026');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));

    await waitFor(() => {
      const post = calls.find((call) => call.url === '/api/auth/register' && call.init?.method === 'POST');
      expect(post).toBeDefined();
      expect(JSON.parse(post.init.body)).toEqual({
        email: 'bob@example.com',
        password: 'super-secret-pass',
        inviteCode: 'INVITE-2026',
      });
    });
  });

  it('supports keyboard navigation across source tabs and dismisses the started banner', async () => {
    stubBackend({
      '/api/auth/session': () => ({ user: { id: 'u1', email: 'alice@example.com' } }),
      '/api/runs/fixtures': () => ({
        fixtures: [{ id: '01-logic-bug', title: 'Cart total ignores item quantity', kind: 'logic_bug' }],
      }),
      '/api/repositories': () => ({ total: 0, repositories: [] }),
      '/api/runs': (init) => {
        if (init?.method === 'POST') {
          return { run: { id: 'run-99', state: 'CREATED', sourceRef: '01-logic-bug' } };
        }
        return { total: 0, runs: [] };
      },
    });

    renderApp({ route: '/' });

    await screen.findByRole('heading', { name: 'Investigations' });
    expect(screen.getByRole('link', { name: 'Skip to main content' })).toBeInTheDocument();

    const repoTab = screen.getByRole('tab', { name: 'A GitHub repository' });
    repoTab.focus();
    await userEvent.keyboard('{End}');
    expect(screen.getByRole('tab', { name: 'A fixture' })).toHaveAttribute('aria-selected', 'true');

    await userEvent.selectOptions(await screen.findByLabelText('Fixture to investigate'), '01-logic-bug');
    await userEvent.click(screen.getByRole('button', { name: 'Start investigation' }));

    expect(await screen.findByRole('link', { name: /View investigation/ })).toHaveAttribute('href', '/runs/run-99');
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }));
    expect(screen.queryByRole('link', { name: /View investigation/ })).not.toBeInTheDocument();
  });

  it('toggles password visibility on the registration and login forms without breaking labels', async () => {
    stubBackend({
      '/api/auth/session': () => jsonResponse({ error: 'authentication_required' }, { status: 401 }),
    });

    const { unmount } = renderApp({ route: '/register' });
    await screen.findByRole('heading', { name: 'Create an account' });

    const regPassword = screen.getByLabelText('Password');
    expect(regPassword).toHaveAttribute('type', 'password');
    const showBtn = screen.getByRole('button', { name: 'Show password' });
    expect(showBtn).toHaveAttribute('aria-pressed', 'false');

    await userEvent.click(showBtn);
    expect(regPassword).toHaveAttribute('type', 'text');
    const hideBtn = screen.getByRole('button', { name: 'Hide password' });
    expect(hideBtn).toHaveAttribute('aria-pressed', 'true');

    expect(screen.getByLabelText('Invite code')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create account' })).toBeInTheDocument();
    unmount();

    renderApp({ route: '/login' });
    await screen.findByRole('heading', { name: 'Sign in' });
    const loginPassword = screen.getByLabelText('Password');
    expect(loginPassword).toHaveAttribute('type', 'password');
    await userEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(loginPassword).toHaveAttribute('type', 'text');
  });
});
