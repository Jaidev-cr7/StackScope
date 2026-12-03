// Secret handling.
//
// The rules the whole application depends on:
//
//   - a credential never reaches a prompt, a workspace, a subprocess, the
//     database, an event, an API response or a log;
//   - a citation's excerpt is preserved verbatim, because an excerpt that no
//     longer matches the file it points at is not evidence;
//   - a pattern-based redactor cannot find every secret, and the codebase
//     does not pretend otherwise - the answer is to keep credentials out of
//     reach in the first place.
//
// A synthetic canary is used throughout: it is a plausible-looking value
// that no real credential uses.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import {
  redactSecrets,
  redactExcerpt,
  redactHighEntropy,
  containsSecret,
  registerSecret,
  registerRuntimeSecret,
  clearRegisteredSecrets,
  shannonEntropy,
  looksLikeHash,
  looksLikeSourceCode,
  CREDENTIAL_PATTERNS,
  AMBIGUOUS_PATTERNS,
} from '../src/security/redact.js';
import { createCheckoutReader } from '../src/sandbox/checkout.js';
import { appendEvent, listEvents, toPublicEvent } from '../src/db/repos/events.js';
import { openDatabase } from '../src/db/index.js';

/** A credential that looks like nothing in particular. */
const CANARY = 'k7Qm2xRvB8nL4pZaYdT9wE3sH6jF1uC0';

afterEach(() => {
  clearRegisteredSecrets();
});

describe('the redactor', () => {
  it('scrubs a registered value whatever its shape', () => {
    registerSecret(CANARY);
    expect(redactSecrets(`the value is ${CANARY} here`)).not.toContain(CANARY);
  });

  it('scrubs a runtime-registered value', () => {
    registerRuntimeSecret(CANARY, { ttlMs: 60_000 });
    expect(redactSecrets(`the value is ${CANARY} here`)).not.toContain(CANARY);
  });

  it('scrubs a GitHub token', () => {
    expect(redactSecrets('ghp_abcdefghijklmnopqrstuvwxyz012345')).not.toContain('ghp_abcdefghij');
  });

  it('scrubs a GitLab token', () => {
    expect(redactSecrets('glpat-abcdefghij1234567890')).not.toContain('glpat-');
  });

  it('scrubs an npm token', () => {
    const token = `npm_${'a'.repeat(36)}`;
    expect(redactSecrets(`npm ${token}`)).not.toContain(token);
  });

  it('scrubs a JWT', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijklmnop';
    expect(redactSecrets(`Authorization: Bearer ${jwt}`)).not.toContain(jwt);
  });

  it('scrubs URL credentials', () => {
    expect(redactSecrets('https://user:hunter2pass@registry.npmjs.org/x')).not.toContain(
      'hunter2pass',
    );
  });

  it('scrubs a private key block', () => {
    const key = '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----';
    expect(redactSecrets(`deploy ${key} done`)).not.toContain('MIIabc');
  });

  it('scrubs a Slack token', () => {
    expect(redactSecrets('xoxb-123456789012-abcdefghijkl')).not.toContain('xoxb-');
  });

  it('scrubs a Stripe key', () => {
    const key = ['sk', 'live', 'a'.repeat(24)].join('_');
    expect(redactSecrets(key)).not.toContain('sk_live_');
  });

  it('scrubs an AWS key id', () => {
    expect(redactSecrets('AKIAIOSFODNN7EXAMPLE')).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('scrubs an explicit password assignment', () => {
    expect(redactSecrets('password = "s3cretvalue"')).not.toContain('s3cretvalue');
  });

  it('leaves ordinary source code alone', () => {
    const code = 'const total = items.reduce((a, b) => a + b.price * b.quantity, 0);';
    expect(redactSecrets(code)).toBe(code);
  });

  it('flags whether text still contains a secret', () => {
    expect(containsSecret('ghp_abcdefghijklmnopqrstuvwxyz012345')).toBe(true);
    expect(containsSecret('const x = 1;')).toBe(false);
  });

  it('respects the length bound', () => {
    const out = redactSecrets('x'.repeat(100), { maxLength: 10 });
    expect(out.length).toBeLessThan(100);
    expect(out).toContain('[truncated');
  });
});

describe('the credential and the ambiguous patterns', () => {
  it('keeps the two families apart', () => {
    expect(CREDENTIAL_PATTERNS.length).toBeGreaterThan(5);
    expect(AMBIGUOUS_PATTERNS.length).toBeGreaterThan(0);
    // The ambiguous family is the assignment-shaped one.
    expect(AMBIGUOUS_PATTERNS.every((entry) => entry.name === 'credential-assignment')).toBe(true);
  });

  it('does not rewrite an assignment in a quoted excerpt', () => {
    const source = 'const password = validate(input);';
    // The ambiguous pattern would rewrite this in a log...
    expect(redactSecrets(source)).not.toBe(source);
    // ...but an excerpt of source code is left alone, because rewriting it
    // would break a citation that quotes it.
    expect(redactExcerpt(source)).toBe(source);
  });

  it('still removes a credential shape from an excerpt', () => {
    const source = 'const token = "ghp_abcdefghijklmnopqrstuvwxyz012345";';
    const excerpt = redactExcerpt(source);
    expect(excerpt).not.toContain('ghp_abcdefghij');
  });
});

describe('the optional entropy heuristic', () => {
  it('is off by default', () => {
    const token = 'Zm9vYmFyYmF6cXV1eGNvcmdlZ3JhdWx0Z2FybGV5';
    expect(redactSecrets(`value ${token}`)).toContain(token);
  });

  it('removes a high-entropy token when it is turned on', () => {
    const token = 'Zm9vYmFyYmF6cXV1eGNvcmdlZ3JhdWx0Z2FybGV5';
    expect(redactSecrets(`value ${token}`, { entropy: true })).not.toContain(token);
  });

  it('does not corrupt a hash', () => {
    const hash = 'a'.repeat(40);
    expect(looksLikeHash(hash)).toBe(true);
    expect(redactHighEntropy(hash)).toBe(hash);
  });

  it('does not corrupt source code', () => {
    expect(looksLikeSourceCode('someIdentifierName')).toBe(true);
    expect(redactHighEntropy('someIdentifierName')).toBe('someIdentifierName');
    expect(redactHighEntropy('src/lib/thing.js')).toBe('src/lib/thing.js');
    expect(redactHighEntropy('doSomething(withArgument)')).toBe('doSomething(withArgument)');
  });

  it('measures entropy', () => {
    expect(shannonEntropy('aaaaaaaa')).toBe(0);
    expect(shannonEntropy('abcdefgh')).toBeGreaterThan(2.5);
  });
});

describe('the boundaries a credential must not cross', () => {
  it('never reaches a stored event', () => {
    registerSecret(CANARY);
    const db = openDatabase({ file: ':memory:' });
    try {
      db.prepare('INSERT INTO users (id, email, password_hash, created_at) VALUES (?,?,?,?)').run(
        'user-1',
        'user@example.test',
        'hash',
        new Date().toISOString(),
      );
      db.prepare(
        `INSERT INTO runs (id, user_id, source_type, source_ref, state, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?)`,
      ).run('run-1', 'user-1', 'fixture', 'f', 'CREATED', new Date().toISOString(), new Date().toISOString());
      appendEvent(db, {
        runId: 'run-1',
        userId: 'user-1',
        type: 'step.discovered',
        payload: { title: `the secret is ${CANARY}` },
      });
      const stored = listEvents(db, 'run-1')[0];
      expect(JSON.stringify(stored)).not.toContain(CANARY);
      expect(JSON.stringify(stored)).toContain('[REDACTED');
    } finally {
      db.close();
    }
  });

  it('never reaches the model', async () => {
    registerSecret(CANARY);
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { createToolExecutor } = await import('../src/agent/provider.js');
    const root = await mkdtemp(path.join(tmpdir(), 'stackscope-secret-'));
    try {
      await writeFile(path.join(root, 'config.js'), `const key = "${CANARY}";\n`, 'utf8');
      const reader = createCheckoutReader(root);
      const executor = createToolExecutor({
        checkoutRoot: root,
        readFile: reader.readFile,
        listFiles: reader.listFiles,
        searchFiles: reader.searchFiles,
      });
      const output = await executor.execute('read_file', { path: 'config.js' });
      expect(JSON.stringify(output)).not.toContain(CANARY);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('never reaches the environment of a subprocess', async () => {
    const { filterInstallEnv } = await import('../src/runner/provision.js');
    registerSecret(CANARY);
    const filtered = filterInstallEnv({
      PATH: '/usr/bin',
      GITHUB_TOKEN: CANARY,
      GEMINI_API_KEY: CANARY,
      JWT_SECRET: CANARY,
    });
    expect(JSON.stringify(filtered)).not.toContain(CANARY);
  });
});

describe('what the redactor cannot do', () => {
  it('does not find a secret that looks like nothing', () => {
    // This is the honest limit of a pattern-based redactor: an arbitrary
    // value that no pattern matches is not found. The answer is to keep
    // credentials out of reach, which is what the rest of the codebase does
    // - not to rely on the patterns.
    expect(redactSecrets(`value: ${CANARY}`)).toContain(CANARY);
    expect(containsSecret(`value: ${CANARY}`)).toBe(false);
  });

  it('finds it once it is registered by value', () => {
    registerSecret(CANARY);
    expect(redactSecrets(`value: ${CANARY}`)).not.toContain(CANARY);
  });
});
