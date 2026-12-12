import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';

import { AuthProvider, useAuth } from '../auth/AuthContext.jsx';
import { api } from '../api/client.js';

function TestHarness() {
  const { user, login, logout } = useAuth();
  const navigate = useNavigate();
  const repos = useQuery({
    queryKey: ['repositories'],
    queryFn: () => api.get('/repositories'),
    enabled: Boolean(user),
    staleTime: 60_000,
  });

  return (
    <div>
      <div data-testid="user">{user?.email ?? 'anon'}</div>
      <div data-testid="repos">{repos.data ? repos.data.repositories.map((r) => r.fullName).join(',') : 'none'}</div>
      <button onClick={async () => { await login({ email: 'a@example.com', password: 'Password123!' }); navigate('/'); }}>Login A</button>
      <button onClick={async () => { await login({ email: 'b@example.com', password: 'Password123!' }); navigate('/'); }}>Login B</button>
      <button onClick={() => logout()}>Logout</button>
      <button onClick={() => api.get('/trigger-401').catch(() => {})}>Expire</button>
    </div>
  );
}

describe('Phase 1D: React Query cross-account cache isolation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('clears repositories and other cached queries on logout, account switch, and 401 expiry', async () => {
    let activeUser = null;

    globalThis.fetch = vi.fn(async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith('/api/auth/session')) {
        return new Response(JSON.stringify({ user: activeUser }), {
          status: activeUser ? 200 : 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.endsWith('/api/auth/login')) {
        const body = JSON.parse(init.body);
        activeUser = { id: body.email === 'a@example.com' ? 'u-a' : 'u-b', email: body.email };
        return new Response(JSON.stringify({ user: activeUser }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.endsWith('/api/auth/logout')) {
        activeUser = null;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.endsWith('/api/repositories')) {
        const repos = activeUser?.id === 'u-a'
          ? [{ id: '1', fullName: 'alice/private-repo' }]
          : [{ id: '2', fullName: 'bob/other-repo' }];
        return new Response(JSON.stringify({ repositories: repos }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.endsWith('/api/trigger-401')) {
        activeUser = null;
        return new Response(JSON.stringify({ error: 'unauthenticated', message: 'Expired' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = userEvent.setup();

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/']}>
          <AuthProvider>
            <Routes>
              <Route path="/" element={<TestHarness />} />
              <Route path="/login" element={<TestHarness />} />
              <Route path="/session-expired" element={<div data-testid="expired">Session Expired</div>} />
            </Routes>
          </AuthProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // 1. User A logs in and loads repositories
    await user.click(screen.getByText('Login A'));
    await waitFor(() => expect(screen.getByTestId('repos')).toHaveTextContent('alice/private-repo'));

    // 2. User A logs out -> cache is cleared
    await user.click(screen.getByText('Logout'));
    await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('anon'));
    expect(queryClient.getQueryData(['repositories'])).toBeUndefined();

    // 3. User B logs in -> never sees User A's cached repositories
    await user.click(screen.getByText('Login B'));
    await waitFor(() => expect(screen.getByTestId('repos')).toHaveTextContent('bob/other-repo'));
    expect(screen.getByTestId('repos')).not.toHaveTextContent('alice/private-repo');

    // 4. Session expires via 401 -> cache is cleared immediately
    await user.click(screen.getByText('Expire'));
    await waitFor(() => expect(screen.getByTestId('expired')).toBeInTheDocument());
    expect(queryClient.getQueryData(['repositories'])).toBeUndefined();
  });
});
