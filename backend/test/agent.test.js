// The model provider.
//
// Three things are protected here:
//
//   1. A provider never decides. It proposes; the citation validator decides.
//   2. The tool loop is bounded, and the tools cannot read outside the
//      checkout - a model that asks for `/etc/passwd` gets an error.
//   3. The replay provider is deterministic: the same input gives the same
//      answer, and an input with no recording falls back to the offline
//      reasoner instead of failing.
import { analyzeFailure } from '../src/analysis/failure.js';
import { redactSecrets } from '../src/security/redact.js';
import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  parseModelAnswer,
  createProvider,
  createReplayProvider,
  createLiveProvider,
  createOfflineProvider,
  createToolExecutor,
  requestKey,
  MAX_STEPS,
  MAX_TOOL_CALLS,
} from '../src/agent/provider.js';

let scratch;

async function makeCheckout() {
  if (!scratch) {
    scratch = path.join(os.tmpdir(), `ci-agent-test-${process.pid}-`);
    await mkdir(path.join(scratch, 'src'), { recursive: true });
    await writeFile(path.join(scratch, 'src', 'cart.js'), 'export const x = 1;\n', 'utf8');
    await writeFile(path.join(scratch, 'package.json'), '{"name":"x","type":"module"}\n', 'utf8');
  }
  return scratch;
}

describe('parseModelAnswer', () => {
  it('reads a JSON answer', () => {
    const answer = parseModelAnswer(
      JSON.stringify({
        summary: 'a summary',
        category: 'test_assertion',
        confidence: 0.7,
        citations: [{ file: 'src/cart.js', line: 3, quote: 'const x = 1;' }],
      }),
    );

    expect(answer.summary).toBe('a summary');
    expect(answer.confidence).toBe(0.7);
    expect(answer.citations).toHaveLength(1);
  });

  it('bounds the model\'s own text before it is stored', () => {
    // The answer comes from a program, so its length is not something to
    // trust: it ends up in the run's history and in the UI.
    const answer = parseModelAnswer(
      JSON.stringify({
        summary: 'x'.repeat(50_000),
        rootCause: 'y'.repeat(50_000),
        citations: Array.from({ length: 200 }, (_, index) => ({
          file: `src/file-${index}.js`,
          line: 1,
          quote: 'z'.repeat(10_000),
          note: 'w'.repeat(10_000),
        })),
      }),
    );

    expect(answer.summary.length).toBeLessThan(9_000);
    expect(answer.rootCause.length).toBeLessThan(9_000);
    expect(answer.citations.length).toBeLessThanOrEqual(50);
    expect(answer.citations[0].quote.length).toBeLessThan(3_000);
    expect(answer.citations[0].note.length).toBeLessThan(9_000);
  });

  it('keeps the confidence within its range', () => {
    expect(parseModelAnswer(JSON.stringify({ confidence: 5 })).confidence).toBe(1);
    expect(parseModelAnswer(JSON.stringify({ confidence: -2 })).confidence).toBe(0);
    expect(parseModelAnswer(JSON.stringify({ confidence: 'abc' })).confidence).toBe(0);
  });

  it('reads a JSON answer wrapped in a code fence', () => {
    const answer = parseModelAnswer('```json\n{"summary":"fenced"}\n```');
    expect(answer.summary).toBe('fenced');
  });

  it('reads a JSON answer wrapped in prose', () => {
    const answer = parseModelAnswer('Here is my analysis:\n{"summary":"prose"}\nHope that helps.');
    expect(answer.summary).toBe('prose');
  });

  it('returns nothing usable rather than throwing', () => {
    expect(parseModelAnswer('I am not JSON at all.').summary).toBeNull();
    expect(parseModelAnswer('').summary).toBeNull();
    expect(parseModelAnswer(null).summary).toBeNull();
  });

  it('keeps a patch when the model proposed one', () => {
    const answer = parseModelAnswer(JSON.stringify({ patch: '--- a/x\n+++ b/x\n' }));
    expect(answer.patch).toContain('+++ b/x');
  });
});

describe('the tool executor', () => {
  it('reads a file inside the checkout', async () => {
    const root = await makeCheckout();
    // The reader's contract is a repository-relative path: it resolves the
    // path itself, follows symlinks and re-checks containment. The executor
    // passes the relative path through, so the fake does what the real
    // reader does with it.
    const seen = [];
    const executor = createToolExecutor({
      checkoutRoot: root,
      readFile: async (relative) => {
        seen.push(relative);
        const { readFile } = await import('node:fs/promises');
        try {
          return await readFile(path.join(root, relative), 'utf8');
        } catch {
          return null;
        }
      },
      listFiles: async () => ['src/cart.js'],
      searchFiles: async () => ({ matches: [] }),
    });

    const result = await executor.execute('read_file', { path: 'src/cart.js' });
    expect(result.text).toContain('export const x = 1;');
    // The path handed to the reader is relative, not absolute: an absolute
    // path is exactly what the reader refuses to resolve, so passing one
    // would make every read fail.
    expect(seen).toEqual(['src/cart.js']);
  });

  it('refuses to read outside the checkout', async () => {
    const root = await makeCheckout();
    const executor = createToolExecutor({
      checkoutRoot: root,
      readFile: async () => 'should never be returned',
      listFiles: async () => [],
      searchFiles: async () => ({ matches: [] }),
    });

    const result = await executor.execute('read_file', { path: '../../../../etc/passwd' });
    expect(result.error).toBeTruthy();
    expect(result.text).toBeUndefined();
  });

  it('reports an unknown tool instead of guessing', async () => {
    const root = await makeCheckout();
    const executor = createToolExecutor({
      checkoutRoot: root,
      readFile: async () => null,
      listFiles: async () => [],
      searchFiles: async () => ({ matches: [] }),
    });

    const result = await executor.execute('rm_rf', { path: '/' });
    expect(result.error).toMatch(/unknown tool/);
  });
});

async function fixtureReplayRequest() {
  const record = JSON.parse(await readFile(new URL('../../fixtures/recordings/01-logic-bug.json', import.meta.url)));
  const logText = redactSecrets(await readFile(new URL('../../fixtures/logs/01-logic-bug.log', import.meta.url), 'utf8'));
  return {
    sourceRef: record.sourceRef,
    fixture: true,
    contentFingerprint: record.contentFingerprint,
    logText,
    analysis: analyzeFailure(logText),
    checkoutRoot: await makeCheckout(),
  };
}

describe('the replay provider', () => {
  it('serves the recorded response for a fixture', async () => {
    const provider = createReplayProvider();
    const answer = await provider.diagnose(await fixtureReplayRequest());

    expect(answer.producedBy).toMatch(/replayed/);
    expect(answer.patch).toBeTruthy();
    expect(answer.citations[0].file).toBe('src/cart.js');
  });

  it('does not replay a curated answer for a changed log, model or investigation options', async () => {
    const request = await fixtureReplayRequest();
    const provider = createReplayProvider();
    for (const change of [
      { logText: `${request.logText}\nExtra output about a different failure` },
      { model: 'another-model' },
      { investigationConfig: { target: 'changed' } },
    ]) {
      expect((await provider.diagnose({ ...request, ...change })).producedBy).toBe('offline-reasoner');
    }
  });

  it('falls back to the offline reasoner when nothing is recorded', async () => {
    const provider = createReplayProvider();
    const answer = await provider.diagnose({
      sourceRef: 'not-a-fixture',
      logText: 'some log',
      analysis: { category: 'test_assertion', signature: 'x', repoFrames: [] },
      checkoutRoot: await makeCheckout(),
    });

    expect(answer.producedBy).toBe('offline-reasoner');
    // The offline reasoner never invents a fix.
    expect(answer.patch).toBeNull();
  });

  it('gives the same answer for the same request', async () => {
    const provider = createReplayProvider();
    const request = await fixtureReplayRequest();
    const first = await provider.diagnose(request);
    const second = await provider.diagnose(request);
    expect(first.patch).toBe(second.patch);
  });
});

describe('the offline provider', () => {
  it('localises a fault without proposing a fix', async () => {
    const root = await makeCheckout();
    const provider = createOfflineProvider();
    const answer = await provider.diagnose({
      analysis: {
        category: 'test_assertion',
        signature: 'AssertionError: x',
        repoFrames: [{ file: 'src/cart.js', line: 1, external: false, internal: false }],
      },
      checkoutRoot: root,
    });

    expect(answer.citations[0].file).toBe('src/cart.js');
    expect(answer.patch).toBeNull();
  });
});

describe('the live provider', () => {
  it('replays a recorded live answer only for matching checkout, log and model inputs', async () => {
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'stackscope-cache-test-'));
    try {
      const client = { models: { generateContent: async () => ({
        text: JSON.stringify({ summary: 'recorded model answer', category: 'runtime_error' }),
        functionCalls: [],
      }) } };
      const request = {
        sourceRef: 'octo/example',
        repositoryIdentity: 'github.com/101',
        contentFingerprint: 'a'.repeat(64),
        failureSignature: 'Error: failed',
        logText: 'Error: failed',
        analysis: { category: 'runtime_error', signature: 'Error: failed' },
        checkoutRoot: await makeCheckout(),
        model: 'test-model',
        files: [],
      };
      await createLiveProvider({ model: request.model, client, cacheDir }).diagnose(request);
      expect(await readdir(cacheDir)).toHaveLength(1);
      const replay = createReplayProvider({ cacheDir });
      expect((await replay.diagnose(request)).summary).toBe('recorded model answer');
      for (const change of [
        { logText: 'Error: failed on another input' },
        { contentFingerprint: 'b'.repeat(64) },
        { model: 'another-model' },
        { repositoryIdentity: 'github.com/102' },
        { investigationConfig: { target: 'changed' } },
        { contentFingerprint: null },
      ]) {
        expect((await replay.diagnose({ ...request, ...change })).producedBy).toBe('offline-reasoner');
      }
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('keeps a registered canary containing JSON escape characters out of a tool exchange', async () => {
    const canary = 'one"off-secret-canary';
    let calls = 0;
    const provider = createLiveProvider({
      apiKey: canary,
      client: { models: { generateContent: async () => {
        calls += 1;
        return { functionCalls: [{ name: 'search', args: { pattern: 'needle' } }] };
      } } },
    });
    const answer = await provider.diagnose({
      checkoutRoot: await makeCheckout(),
      logText: `CI output ${canary}`,
      files: [],
      searchFiles: async () => ({ matches: [{ text: canary }] }),
    });
    expect(calls).toBe(1);
    expect(answer.summary).toMatch(/sensitive data/);
  });

  it('keeps using the configured fallback after a transport failure and caches it under its own model', async () => {
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'stackscope-fallback-test-'));
    try {
      const primary = 'primary-model';
      const fallback = 'fallback-model';
      const models = [];
      const client = { models: { generateContent: async ({ model }) => {
        models.push(model);
        if (model === primary) {
          throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
        }
        if (models.length === 2) {
          return { functionCalls: [{ name: 'read_file', args: { path: 'src/cart.js' } }] };
        }
        return { text: JSON.stringify({ summary: 'fallback answer' }) };
      } } };
      const request = {
        model: primary, sourceRef: 'fallback-test', contentFingerprint: 'c'.repeat(64),
        checkoutRoot: await makeCheckout(), logText: 'Error: cart failed', files: ['src/cart.js'],
        analysis: { category: 'runtime_error', signature: 'Error: cart failed' },
        readFile: async () => 'export const total = 1;',
      };
      const provider = createLiveProvider({ model: primary, fallbackModel: fallback, cacheDir, client });
      expect((await provider.diagnose(request)).summary).toBe('fallback answer');
      expect(models).toEqual([primary, fallback, fallback]);
      const [entry] = await readdir(cacheDir);
      expect(JSON.parse(await readFile(path.join(cacheDir, entry), 'utf8')).model).toBe(fallback);
      const replay = createReplayProvider({ cacheDir, fallbackModel: fallback });
      expect((await replay.diagnose(request)).producedBy).toBe('offline-reasoner');
      expect((await replay.diagnose({ ...request, model: fallback })).producedBy).toBe('model (replayed)');
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('bounds Gemini HTTP requests and propagates cancellation to the transport', async () => {
    const controller = new AbortController();
    const client = { models: { generateContent: async ({ config }) => {
      expect(config.httpOptions).toEqual({ timeout: 45_000, retryOptions: { attempts: 1 } });
      controller.abort(new Error('investigation cancelled'));
      config.abortSignal.throwIfAborted();
    } } };
    const provider = createLiveProvider({ model: 'test-model', client });
    await expect(provider.diagnose({
      checkoutRoot: await makeCheckout(),
      logText: 'synthetic fixture log',
      files: [],
      signal: controller.signal,
    })).rejects.toThrow('investigation cancelled');
  });

  it('stops at the step budget when the model keeps asking for tools', async () => {
    let calls = 0;
    const client = {
      models: {
        generateContent: async () => {
          calls += 1;
          return { functionCalls: [{ name: 'read_file', args: { path: 'src/cart.js' } }], text: null };
        },
      },
    };

    const { createLiveProvider } = await import('../src/agent/provider.js');
    const provider = createLiveProvider({ apiKey: 'test', model: 'test-model', client });

    const answer = await provider.diagnose({
      sourceRef: 'x',
      logText: 'log',
      analysis: { category: 'unknown', signature: 'x' },
      checkoutRoot: await makeCheckout(),
      files: ['src/cart.js'],
      readFile: async () => 'text',
      listFiles: async () => ['src/cart.js'],
      searchFiles: async () => ({ matches: [] }),
    });

    expect(calls).toBe(MAX_STEPS);
    expect(answer.summary).toMatch(/budget/i);
  });

  it('reads the answer the model finally gives', async () => {
    const client = {
      models: {
        generateContent: async () => ({
          functionCalls: [],
          text: JSON.stringify({ summary: 'the answer', category: 'runtime_error' }),
        }),
      },
    };

    const { createLiveProvider } = await import('../src/agent/provider.js');
    const provider = createLiveProvider({ apiKey: 'test', model: 'test-model', client });

    const answer = await provider.diagnose({
      sourceRef: 'x',
      logText: 'log',
      analysis: { category: 'unknown', signature: 'x' },
      checkoutRoot: await makeCheckout(),
      files: [],
      readFile: async () => null,
      listFiles: async () => [],
      searchFiles: async () => ({ matches: [] }),
    });

    expect(answer.summary).toBe('the answer');
    expect(answer.producedBy).toBe('model');
  });
});

describe('createProvider', () => {
  it('never goes live without a key', async () => {
    const provider = createProvider({ mode: 'live', apiKey: '' });
    expect(provider.live).toBe(false);
  });

  it('uses the replay provider by default', () => {
    const provider = createProvider({ mode: 'replay' });
    expect(provider.id).toBe('replay');
    expect(provider.live).toBe(false);
  });
});

describe('requestKey', () => {
  it('is stable for the same request and different for another', () => {
    const a = requestKey({ model: 'm', sourceRef: 's', logText: 'l', contentFingerprint: 'test-content', files: ['a', 'b'] });
    const b = requestKey({ model: 'm', sourceRef: 's', logText: 'l', contentFingerprint: 'test-content', files: ['b', 'a'] });
    const c = requestKey({ model: 'm', sourceRef: 'other', logText: 'l', contentFingerprint: 'test-content', files: ['a', 'b'] });

    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe('the tool budget', () => {
  it('is a small, fixed number', () => {
    expect(MAX_TOOL_CALLS).toBeLessThanOrEqual(20);
    expect(MAX_STEPS).toBeLessThanOrEqual(10);
  });
});
