import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';

import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { hashPassword, verifyPassword, needsRehash, isLegacyBcryptHash } from '../src/auth/passwords.js';
import * as users from '../src/db/repos/users.js';
import * as runs from '../src/db/repos/runs.js';
import { config } from '../src/config.js';

describe('Phase 5: scrypt password migration, CSRF, JWT, quotas, and /api/system', () => {
  let db;
  let app;

  beforeEach(() => {
    db = openDatabase({ file: ':memory:' });
    const noop = (_req, _res, next) => next();
    app = createApp({ db, limiters: { authLimiter: noop, registerLimiter: noop } });
  });

  afterEach(() => {
    db.close();
  });

  it('hashes and verifies passwords with async scrypt and rejects malformed hashes', async () => {
    const hash = await hashPassword('CorrectHorseBatteryStaple!');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(needsRehash(hash)).toBe(false);
    expect(await verifyPassword('CorrectHorseBatteryStaple!', hash)).toBe(true);
    expect(await verifyPassword('wrong-password', hash)).toBe(false);
    expect(await verifyPassword('anything', 'scrypt$bad$format')).toBe(false);
    expect(await verifyPassword('anything', '')).toBe(false);
    expect(await verifyPassword('anything', 'not-a-hash')).toBe(false);
  });

  it('verifies legacy bcrypt hashes and transparently upgrades them to scrypt on login', async () => {
    const legacyHash = await bcrypt.hash('LegacyPassword123!', 4);
    expect(isLegacyBcryptHash(legacyHash)).toBe(true);
    expect(needsRehash(legacyHash)).toBe(true);

    const user = users.createUser(db, { email: 'legacy@example.com', passwordHash: legacyHash });
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: 'legacy@example.com', password: 'LegacyPassword123!' });

    expect(res.status).toBe(200);
    const updated = users.findUserByEmail(db, user.email);
    expect(updated.password_hash.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('LegacyPassword123!', updated.password_hash)).toBe(true);
  });

  it('blocks cross-origin and cross-site state-changing requests with 403', async () => {
    const badOrigin = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'https://evil.attacker.example')
      .send({ email: 'a@example.com', password: 'Password123!' });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.body.error).toBe('csrf_origin_denied');

    const badFetchSite = await request(app)
      .post('/api/auth/logout')
      .set('Sec-Fetch-Site', 'cross-site');
    expect(badFetchSite.status).toBe(403);
    expect(badFetchSite.body.error).toBe('csrf_origin_denied');

    // Allowed origin passes CSRF check
    const allowedOrigin = await request(app)
      .post('/api/auth/logout')
      .set('Origin', config.frontendOrigins[0]);
    expect(allowedOrigin.status).toBe(200);
  });

  it('minimizes unauthenticated /api/system output and exposes full info when authenticated', async () => {
    const anon = await request(app).get('/api/system');
    expect(anon.status).toBe(200);
    expect(anon.body.github.webUrls).toBeUndefined();
    expect(anon.body.llm.model).toBeUndefined();
    expect(anon.body.execution).toBeUndefined();

    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email: 'sys@example.com', password: 'Password123!' });
    const cookie = reg.headers['set-cookie'][0].split(';')[0];

    const authed = await request(app).get('/api/system').set('Cookie', cookie);
    expect(authed.status).toBe(200);
    expect(Array.isArray(authed.body.github.webUrls)).toBe(true);
    expect(authed.body.execution).toBeDefined();
  });

  it('enforces per-user active run quota on POST /api/runs', async () => {
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ email: 'quota@example.com', password: 'Password123!' });
    const cookie = reg.headers['set-cookie'][0].split(';')[0];
    const userId = reg.body.user.id;

    for (let i = 0; i < config.quotas.maxActiveRunsPerUser; i += 1) {
      runs.createRun(db, {
        userId,
        sourceType: 'fixture',
        sourceRef: '01-logic-bug',
        state: 'QUEUED',
      });
    }

    const res = await request(app)
      .post('/api/runs')
      .set('Cookie', cookie)
      .send({ fixtureId: '01-logic-bug' });
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('quota_exceeded');
  });

  it('prevents email enumeration on duplicate /api/auth/register attempts', async () => {
    const first = await request(app)
      .post('/api/auth/register')
      .send({ email: 'enum@example.com', password: 'Password123!' });
    expect(first.status).toBe(201);

    const dup = await request(app)
      .post('/api/auth/register')
      .send({ email: 'enum@example.com', password: 'DifferentPassword123!' });
    expect(dup.status).toBe(400);
    expect(dup.body.error).toBe('registration_failed');
    expect(dup.body.message).not.toMatch(/already exists|taken/i);
    expect(dup.headers['set-cookie']).toBeUndefined();
  });
});
