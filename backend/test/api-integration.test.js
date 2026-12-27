// Offline HTTP API integration tests against a real spawned backend server,
// real SQLite database (with migrations), and real background worker.
//
// NOTE: These tests run completely offline (GITHUB_MODE=replay, LLM_MODE=replay)
// against local fixtures and are NOT counted as live GitHub API validation.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeFailure } from '../src/analysis/failure.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_DIR = path.resolve(__dirname, '..');
const ORIGIN = 'http://localhost:5173';

function extractCookie(res) {
  const setCookie = res.headers.getSetCookie?.() ?? [];
  const raw = setCookie[0] ?? res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] || '';
}

async function readSse(baseUrl, pathname, { cookie, lastEventId, timeoutMs = 30_000 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const headers = { Cookie: cookie, Accept: 'text/event-stream' };
  if (lastEventId !== undefined) headers['Last-Event-ID'] = String(lastEventId);
  const events = [];
  try {
    const res = await fetch(`${baseUrl}${pathname}`, { headers, signal: ac.signal });
    if (!res.ok) return { status: res.status, events };
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (!block.trim() || block.startsWith(':')) continue;
        const ev = { id: null, event: 'message', data: null };
        for (const line of block.split('\n')) {
          if (line.startsWith('id:')) ev.id = line.slice(3).trim();
          else if (line.startsWith('event:')) ev.event = line.slice(6).trim();
          else if (line.startsWith('data:')) {
            try {
              ev.data = JSON.parse(line.slice(5).trim());
            } catch {
              ev.data = line.slice(5).trim();
            }
          }
        }
        events.push(ev);
      }
    }
    return { status: res.status, events };
  } finally {
    clearTimeout(timer);
  }
}

describe('Offline spawned HTTP API + worker integration', () => {
  let tmpDir;
  let child;
  let baseUrl;
  let port;

  async function api(pathname, { method = 'GET', cookie = '', origin = ORIGIN, body } = {}) {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (origin && method !== 'GET' && method !== 'HEAD') headers.Origin = origin;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json, cookie: extractCookie(res) };
  }

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stackscope-api-int-'));
    const dbPath = path.join(tmpDir, 'integration.db');
    const sandboxRoot = path.join(tmpDir, 'sandboxes');
    await fs.mkdir(sandboxRoot, { recursive: true });
    port = 4400 + Math.floor(Math.random() * 400);
    baseUrl = `http://127.0.0.1:${port}`;

    child = spawn(process.execPath, [path.join(BACKEND_DIR, 'src/server.js')], {
      cwd: BACKEND_DIR,
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        DATABASE_PATH: dbPath,
        SANDBOX_ROOT: sandboxRoot,
        FRONTEND_ORIGIN: ORIGIN,
        ALLOW_REGISTRATION: 'true',
        GITHUB_MODE: 'replay',
        LLM_MODE: 'replay',
        ALLOW_REPO_EXECUTION: 'false',
        JWT_SECRET: 'integration-test-secret-key-at-least-32-characters-long',
        NODE_ENV: 'development',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${baseUrl}/api/health`);
        if (res.ok) return;
      } catch {
        // booting
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error('Spawned backend did not become healthy in time');
  }, 20_000);

  afterAll(async () => {
    if (child) {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('exercises auth, CSRF, fixture investigation, SSE delivery/replay, cross-user isolation, and logout', async () => {
    // 1. Health & system
    const health = await api('/api/health');
    expect(health.status).toBe(200);
    expect(health.json.ok).toBe(true);

    // 2. Weak password rejected
    const weak = await api('/api/auth/register', {
      method: 'POST',
      body: { email: 'weak@example.com', password: 'short' },
    });
    expect(weak.status).toBe(400);

    // 3. Register + duplicate rejection + login
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: { email: 'int-user1@example.com', password: 'IntegrationPassword123!' },
    });
    expect(reg.status).toBe(201);
    expect(reg.cookie).toContain('ci_session=');

    const dup = await api('/api/auth/register', {
      method: 'POST',
      body: { email: 'int-user1@example.com', password: 'IntegrationPassword123!' },
    });
    expect([400, 409]).toContain(dup.status);

    const login = await api('/api/auth/login', {
      method: 'POST',
      body: { email: 'int-user1@example.com', password: 'IntegrationPassword123!' },
    });
    expect(login.status).toBe(200);
    const cookie1 = login.cookie;

    // 4. CSRF enforcement
    const badCsrf = await api('/api/runs', {
      method: 'POST',
      cookie: cookie1,
      origin: 'https://attacker.example',
      body: { fixtureId: '01-logic-bug' },
    });
    expect(badCsrf.status).toBe(403);

    // 5. GitHub resolve refused cleanly in replay mode (503)
    const replayResolve = await api('/api/repositories/resolve', {
      method: 'POST',
      cookie: cookie1,
      body: { url: 'https://github.com/Jaidev-cr7/Jash' },
    });
    expect(replayResolve.status).toBe(503);

    // 6. Start a fixture run & stream SSE to terminal completion
    const created = await api('/api/runs', {
      method: 'POST',
      cookie: cookie1,
      body: { fixtureId: '01-logic-bug', allowExecution: false },
    });
    expect(created.status).toBe(201);
    const runId = created.json.run.id;

    const sse = await readSse(baseUrl, `/api/runs/${encodeURIComponent(runId)}/stream`, { cookie: cookie1 });
    expect(sse.status).toBe(200);
    const names = sse.events.map((e) => e.event);
    expect(names[0]).toBe('run.created');
    expect(names.filter((n) => n === 'run.completed')).toHaveLength(1);
    expect(names[names.length - 1]).toBe('run.completed');

    // 7. Replay with Last-Event-ID
    const replay = await readSse(baseUrl, `/api/runs/${encodeURIComponent(runId)}/stream`, {
      cookie: cookie1,
      lastEventId: sse.events[0].id,
    });
    expect(replay.status).toBe(200);
    expect(replay.events.length).toBe(sse.events.length - 1);

    // 8. Fetch completed run and check persisted diagnosis + citations
    const detail = await api(`/api/runs/${encodeURIComponent(runId)}`, { cookie: cookie1 });
    expect(detail.status).toBe(200);
    expect(detail.json.run.state).toBe('COMPLETED');
    expect(detail.json.run.diagnosis?.evidence?.supported).toBe(true);

    // 9. Cross-user isolation
    const reg2 = await api('/api/auth/register', {
      method: 'POST',
      body: { email: 'int-user2@example.com', password: 'IntegrationPassword456!' },
    });
    expect(reg2.status).toBe(201);
    const crossRun = await api(`/api/runs/${encodeURIComponent(runId)}`, { cookie: reg2.cookie });
    expect(crossRun.status).toBe(404);
    const crossSse = await readSse(baseUrl, `/api/runs/${encodeURIComponent(runId)}/stream`, { cookie: reg2.cookie });
    expect(crossSse.status).toBe(404);

    // 10. Logout & revoked cookie check
    const logout = await api('/api/auth/logout', { method: 'POST', cookie: cookie1 });
    expect([200, 204]).toContain(logout.status);
    const afterLogout = await api('/api/auth/session', { cookie: cookie1 });
    expect(afterLogout.status).toBe(401);
  }, 30_000);
});

describe('Maven / javac compiler error localization', () => {
  it('extracts CompileError header and relativizes GitHub Actions runner paths', () => {
    const mavenLog = [
      '[INFO] Compiling 1 source file with javac [debug release 21] to target/classes',
      '[INFO] -------------------------------------------------------------',
      '[ERROR] COMPILATION ERROR :',
      '[INFO] -------------------------------------------------------------',
      '[ERROR] /home/runner/work/Jash/Jash/Main.java:[40,71] cannot find symbol',
      '  symbol:   variable undeclaredBuiltinOffset',
      '  location: class Main',
      '[INFO] 1 error',
    ].join('\n');

    const result = analyzeFailure(mavenLog, { roots: ['/home/runner/work/Jash/Jash'] });
    expect(result.category).toBe('compile_error');
    expect(result.errorName).toBe('CompileError');
    expect(result.signature).toContain('cannot find symbol');
    expect(result.signature).toContain('undeclaredBuiltinOffset');
    expect(result.frames[0]).toMatchObject({
      file: 'Main.java',
      line: 40,
      column: 71,
      external: false,
    });
  });
});
