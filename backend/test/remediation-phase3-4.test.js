import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import express from 'express';
import cookieParser from 'cookie-parser';

import { openDatabase } from '../src/db/index.js';
import * as users from '../src/db/repos/users.js';
import * as runs from '../src/db/repos/runs.js';
import * as events from '../src/db/repos/events.js';
import { signToken, COOKIE_NAME } from '../src/auth/tokens.js';
import { runRoutes } from '../src/routes/runs.js';
import { redactSecrets } from '../src/security/redact.js';
import { analyzeFailure } from '../src/analysis/failure.js';
import { segmentByStep, scoreLine } from '../src/analysis/logNormalize.js';

describe('Phase 3: SSE limits, replay, terminal close, and cleanup', () => {
  let db;
  let user;
  let cookie;
  let server;
  let port;

  beforeEach(async () => {
    db = openDatabase({ file: ':memory:' });
    user = users.createUser(db, { email: 'sse@example.com', passwordHash: 'hash' });
    cookie = `${COOKIE_NAME}=${signToken(user.id)}`;

    const app = express();
    app.use(cookieParser());
    app.use(express.json());
    app.use('/api/runs', runRoutes({ db, sseLimits: { perUser: 2, global: 4 } }));

    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    port = server.address().port;
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
    db.close();
  });

  it('replays events after Last-Event-ID and closes cleanly on terminal runs', async () => {
    const run = runs.createRun(db, {
      userId: user.id,
      sourceType: 'fixture',
      sourceRef: '01-logic-bug',
      state: 'COMPLETED',
    });
    events.appendEvent(db, { runId: run.id, userId: user.id, type: 'run.created', payload: { n: 1 } });
    events.appendEvent(db, { runId: run.id, userId: user.id, type: 'run.completed', payload: { n: 2 } });

    const body = await new Promise((resolve, reject) => {
      const req = http.get(
        {
          hostname: '127.0.0.1',
          port,
          path: `/api/runs/${run.id}/stream`,
          headers: { Cookie: cookie, 'Last-Event-ID': '1' },
        },
        (res) => {
          expect(res.statusCode).toBe(200);
          let out = '';
          res.on('data', (d) => { out += d.toString('utf8'); });
          res.on('end', () => resolve(out));
        },
      );
      req.on('error', reject);
    });

    expect(body).not.toContain('event: run.created');
    expect(body).toContain('id: 2');
    expect(body).toContain('event: run.completed');
  });

  it('enforces per-user SSE connection limits and releases slots on disconnect', async () => {
    const run = runs.createRun(db, {
      userId: user.id,
      sourceType: 'fixture',
      sourceRef: '01-logic-bug',
      state: 'INVESTIGATING',
    });

    const openStream = () =>
      new Promise((resolve, reject) => {
        const req = http.get(
          { hostname: '127.0.0.1', port, path: `/api/runs/${run.id}/stream`, headers: { Cookie: cookie } },
          (res) => resolve({ req, res }),
        );
        req.on('error', reject);
      });

    const s1 = await openStream();
    const s2 = await openStream();
    expect(s1.res.statusCode).toBe(200);
    expect(s2.res.statusCode).toBe(200);

    // 3rd concurrent stream exceeds perUser=2 -> 429
    const s3 = await openStream();
    expect(s3.res.statusCode).toBe(429);
    s3.req.destroy();

    // Closing s1 frees a slot
    s1.req.destroy();
    await new Promise((r) => setTimeout(r, 50));

    const s4 = await openStream();
    expect(s4.res.statusCode).toBe(200);

    s2.req.destroy();
    s4.req.destroy();
  });
});

describe('Phase 4: ReDoS hardening and failure analysis accuracy', () => {
  it('handles adversarial long strings in redactSecrets without quadratic slowdown', () => {
    const dotted = `${'a.b-c_d.'.repeat(10_000)} = notasecret`;
    const unclosedPem = '-----BEGIN RSA PRIVATE KEY-----\n'.repeat(2_000);

    const t0 = performance.now();
    redactSecrets(dotted);
    redactSecrets(unclosedPem);
    const elapsed = performance.now() - t0;

    expect(elapsed).toBeLessThan(250);
  });

  it('handles adversarial long lines in logNormalize and analyzeFailure quickly', () => {
    const longGroup = `::group ${' '.repeat(50_000)}x`;
    const longLint = `eslint ${'foo '.repeat(20_000)} warning`;
    const longJava = `Error: ${'a'.repeat(50_000)}.txt`;

    const t0 = performance.now();
    segmentByStep(longGroup);
    scoreLine(longJava);
    analyzeFailure(longLint);
    const elapsed = performance.now() - t0;

    expect(elapsed).toBeLessThan(250);
  });

  it('extracts integer line numbers in extractFailingTests', () => {
    const log = [
      'test at test/cart.test.js:14:3',
      '✖ computes total with quantity (2.1ms)',
      'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
      '350 !== 1200',
    ].join('\n');

    const analysis = analyzeFailure(log);
    expect(analysis.failingTests.length).toBe(1);
    expect(analysis.failingTests[0].file).toBe('test/cart.test.js');
    expect(analysis.failingTests[0].line).toBe(14);
  });
});
