// The hardening fixes.
//
// Each of these is a behaviour that was wrong before and is right now, and
// each of them is worth a test because the failure mode is invisible: a
// timing oracle does not fail, a fallback to unsandboxed execution does not
// fail, and a secret in a log does not fail either. They are only visible if
// something asserts them.
import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';

import { DUMMY_HASH, COST, SCRYPT_PARAMS, hashPassword, verifyPassword } from '../src/auth/passwords.js';
import { createUser } from '../src/db/repos/users.js';
import { testDb } from './setup.js';
import { redactSecrets, registerSecret, clearRegisteredSecrets } from '../src/security/redact.js';
import { runWithIsolationPolicy, resetDockerAvailability } from '../src/runner/isolate.js';
import { config } from '../src/config.js';

describe('the dummy password hash', () => {
  it('is a real scrypt hash at the active cost parameters', () => {
    // A malformed placeholder is rejected immediately, while a real comparison
    // takes the active cost factor's worth of work. The difference would be a
    // timing oracle for account enumeration.
    const parts = DUMMY_HASH.split('$');
    expect(parts[0]).toBe('scrypt');
    expect(Number(parts[1])).toBe(COST);
    expect(Number(parts[1])).toBe(SCRYPT_PARAMS.N);
    expect(Number(parts[2])).toBe(SCRYPT_PARAMS.r);
    expect(Number(parts[3])).toBe(SCRYPT_PARAMS.p);
    expect(parts[4]).toMatch(/^[0-9a-f]{32}$/);
    expect(parts[5]).toMatch(/^[0-9a-f]{128}$/);
  });

  it('runs scrypt verification at the same cost for unknown and known accounts', async () => {
    const { createApp } = await import('../src/app.js');
    const db = testDb();
    const app = createApp({ db });
    const existingEmail = 'existing@example.test';
    const unknownEmail = 'unknown@example.test';
    const realHash = await hashPassword('known test password');
    createUser(db, { email: existingEmail, passwordHash: realHash });

    const password = 'incorrect password';
    const results = await Promise.all([existingEmail, unknownEmail].map((email) =>
      request(app).post('/api/auth/login').send({ email, password })));
    expect(results.map((result) => result.status)).toEqual([401, 401]);
    expect(results[0].body).toEqual(results[1].body);
    expect(await verifyPassword(password, realHash)).toBe(false);
    expect(await verifyPassword(password, DUMMY_HASH)).toBe(false);
  });
});

describe('the application secrets', () => {
  it('are scrubbed from text by value', () => {
    clearRegisteredSecrets();
    try {
      registerSecret('super-secret-value-1234');
      expect(redactSecrets('the token is super-secret-value-1234 here')).not.toContain(
        'super-secret-value-1234',
      );
    } finally {
      clearRegisteredSecrets();
    }
  });

  it('are registered at load time', () => {
    // The configuration registers the live secrets with the redactor, so a
    // secret that does not look like any known shape is scrubbed too.
    expect(() => redactSecrets(`key=${config.github.token}`)).not.toThrow();
    if (config.github.token) {
      expect(redactSecrets(`key=${config.github.token}`)).not.toContain(config.github.token);
    }
  });
});

describe('the client address', () => {
  it('does not come from the forwarding header by default', async () => {
    const { createApp } = await import('../src/app.js');
    const app = createApp({ db: null });
    // With no proxy in front the header is ignored entirely, so a client
    // cannot pick the address the rate limits are keyed on.
    expect(app.get('trust proxy')).toBe(0);
    expect(config.trustProxy).toBe(0);
  });
});

describe('the local execution fallback', () => {
  it('is refused when the installation requires isolation', async () => {
    // In production the local sandbox contains the paths a checkout can reach
    // but not the process it can start, so it is not an acceptable way to run
    // untrusted code on that host.
    const { mkdtemp, rm } = await import('node:fs/promises');
    const path = await import('node:path');
    const os = await import('node:os');
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'hardening-'));
    try {
      await expect(
        runWithIsolationPolicy(
          {
            argv: ['node', '-e', 'process.exit(0)'],
            cwd: workspace,
            root: os.tmpdir(),
            timeoutMs: 5_000,
          },
          { requireIsolation: true, dockerAvailable: false },
        ),
      ).rejects.toThrow(/isolation/i);
    } finally {
      await rm(workspace, { recursive: true, force: true });
      resetDockerAvailability();
    }
  });
});
