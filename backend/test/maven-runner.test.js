// The Maven runner adapter, its verification semantics and the Gemini thinking
// configuration.
//
// Docker is never started here. Provisioning and execution are replaced by
// recorded results, so these tests pin the *decisions* (what command, what
// counts as VERIFIED) rather than the behaviour of a container. The real
// container run is covered by the live integration run, which is reported
// separately and is not counted here.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../src/runner/provision.js', async (importOriginal) => ({
  ...(await importOriginal()),
  provisionDependencies: vi.fn(async () => ({
    status: 'installed', reasonCode: null, message: null, packageManager: 'maven',
    runtime: 'docker', isolation: 'docker', exitCode: 0, durationMs: 1, output: '',
  })),
}));

import { thinkingConfigFor } from '../src/agent/provider.js';
import { adapter, MAVEN_ADAPTER_ID, MAVEN_CI_COMMAND, MAVEN_LOCAL_REPOSITORY } from '../src/runner/adapters/javaMaven.js';
import { resolvePlan } from '../src/runner/registry.js';
import { mavenProxySettings } from '../src/runner/provision.js';
import { verifyDiff } from '../src/patch/verify.js';
import { isSafeArgv } from '../src/runner/adapters/types.js';

const POM = '<project><modelVersion>4.0.0</modelVersion></project>';
const SOURCE = 'class Main {\n    static final int N = 1 + missing;\n}\n';
const FIX = '--- a/Main.java\n+++ b/Main.java\n@@ -1,3 +1,3 @@\n class Main {\n-    static final int N = 1 + missing;\n+    static final int N = 1;\n }\n';

const COMPILE_ERROR_LOG = [
  '[INFO] --- compiler:3.13.0:compile (default-compile) @ jash ---',
  '[ERROR] COMPILATION ERROR :',
  '[ERROR] /workspace/Main.java:[2,35] cannot find symbol',
  '  symbol:   variable missing',
  '  location: class Main',
  '[INFO] BUILD FAILURE',
].join('\n');

describe('the Maven adapter', () => {
  it('names the CI build as a fixed, shell-safe argv', async () => {
    const plan = await adapter.resolvePlan({ files: ['pom.xml', 'Main.java'], readFile: async () => POM });
    expect(plan.supported).toBe(true);
    expect(plan.adapterId).toBe(MAVEN_ADAPTER_ID);
    expect(plan.ecosystem).toBe('java');
    expect([...plan.command, ...plan.args]).toEqual([
      'mvn', '-B', '--no-transfer-progress', `-Dmaven.repo.local=${MAVEN_LOCAL_REPOSITORY}`, '-o', 'clean', 'compile',
    ]);
    expect(isSafeArgv([...plan.command, ...plan.args])).toBe(true);
    expect(isSafeArgv([...plan.install.command, ...plan.install.args])).toBe(true);
    expect(plan.install.args).toContain('dependency:go-offline');
    expect(MAVEN_CI_COMMAND).toBe('mvn -B --no-transfer-progress clean compile');
  });

  it('never executes the repository-controlled Maven wrapper', async () => {
    const plan = await adapter.resolvePlan({ files: ['pom.xml', 'mvnw', 'mvnw.cmd'], readFile: async () => POM });
    expect(plan.command).toEqual(['mvn']);
  });

  it('refuses a pom it cannot read instead of inventing a command', async () => {
    const plan = await adapter.resolvePlan({ files: ['pom.xml'], readFile: async () => null });
    expect(plan.supported).toBe(false);
    expect(plan.reason).toMatch(/pom\.xml could not be read/);
  });

  it('is chosen by the registry for a Maven project and ignored otherwise', async () => {
    const maven = await resolvePlan({ files: ['pom.xml'], readFile: async () => POM });
    expect(maven.adapterId).toBe(MAVEN_ADAPTER_ID);
    const none = await resolvePlan({ files: ['README.md'], readFile: async () => null });
    expect(none.supported).toBe(false);
  });

  it('routes the provisioning proxy through the egress proxy only', () => {
    const xml = mavenProxySettings('http://172.20.0.2:3128');
    expect(xml).toContain('<host>172.20.0.2</host>');
    expect(xml).toContain('<port>3128</port>');
    expect(xml).toContain('<protocol>https</protocol>');
  });
});

describe('Gemini thinking configuration', () => {
  it('uses thinkingLevel HIGH for Gemini 3 models', () => {
    expect(thinkingConfigFor('gemini-3.8-flash', 'high')).toEqual({ thinkingLevel: 'HIGH', includeThoughts: false });
  });
  it('uses the documented thinkingBudget for Gemini 2.5 and never sends thinkingLevel', () => {
    const config = thinkingConfigFor('gemini-2.5-flash', 'high');
    expect(config.thinkingBudget).toBeGreaterThan(8192);
    expect(config).not.toHaveProperty('thinkingLevel');
  });
  it('defaults to the lowest level only when nothing is configured', () => {
    expect(thinkingConfigFor('gemini-3.5-flash-lite', undefined).thinkingLevel).toBe('LOW');
  });
});

describe('Maven build verification', () => {
  let scratch;
  beforeAll(async () => { scratch = await mkdtemp(path.join(tmpdir(), 'maven-verify-')); });
  afterAll(async () => { await rm(scratch, { recursive: true, force: true }); });

  async function checkout(name) {
    const dir = path.join(scratch, name, 'repo');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'pom.xml'), POM);
    await writeFile(path.join(dir, 'Main.java'), SOURCE);
    return { root: path.join(scratch, name), dir };
  }

  const run = (root, dir, results, overrides = {}) => {
    const calls = [];
    const execution = {
      chooseRuntime: async () => ({ runtime: 'docker' }),
      executeTests: async (options) => {
        calls.push(options);
        const next = results.shift();
        return { signal: null, timedOut: false, truncated: false, infrastructureError: null, isolation: 'docker', durationMs: 5, stderr: '', ...next };
      },
    };
    return verifyDiff({
      checkoutRoot: dir, diffText: FIX, sandboxRoot: root,
      executionAllowed: true, globalExecutionAllowed: true, ...execution, ...overrides,
    }).then((result) => ({ result, calls }));
  };

  const failing = { exitCode: 1, stdout: COMPILE_ERROR_LOG };
  const passing = { exitCode: 0, stdout: '[INFO] BUILD SUCCESS' };

  it('is VERIFIED only after a real failing build and a real succeeding build', async () => {
    const { root, dir } = await checkout('ok');
    const { result, calls } = await run(root, dir, [failing, passing]);
    expect(result.status).toBe('VERIFIED');
    expect(result.baseline.exitCode).toBe(1);
    expect(result.patched.exitCode).toBe(0);
    expect(result.evidence.ecosystem).toBe('java');
    expect(result.evidence.packageManager).toBe('maven');
    expect(result.evidence.ciCommand).toBe(MAVEN_CI_COMMAND);
    // Both runs used the same command, image and environment.
    expect(calls).toHaveLength(2);
    expect(calls[0].argv).toEqual(calls[1].argv);
    expect(calls[0].env).toEqual(calls[1].env);
    expect(calls[0].image).toBe(calls[1].image);
    expect(calls[0].env).not.toHaveProperty('GITHUB_TOKEN');
  });

  it('is not VERIFIED when the patched build still fails', async () => {
    const { root, dir } = await checkout('still-failing');
    const { result } = await run(root, dir, [failing, failing]);
    expect(result.status).toBe('APPLIES_CLEANLY');
    expect(result.reasonCode).toBe('PATCHED_FAILED');
  });

  it('is not VERIFIED when exit code 0 comes without BUILD SUCCESS', async () => {
    const { root, dir } = await checkout('no-success-line');
    const { result } = await run(root, dir, [failing, { exitCode: 0, stdout: 'nothing happened' }]);
    expect(result.status).toBe('APPLIES_CLEANLY');
    expect(result.reasonCode).toBe('PATCHED_TESTS_UNCONFIRMED');
  });

  it('reports an already-passing baseline instead of verifying it', async () => {
    const { root, dir } = await checkout('baseline-passes');
    const { result } = await run(root, dir, [passing]);
    expect(result.reasonCode).toBe('BASELINE_ALREADY_PASSING');
  });

  it('treats a killed container as infrastructure, not as a compile failure', async () => {
    const { root, dir } = await checkout('infra');
    const { result } = await run(root, dir, [{ exitCode: 137, stdout: '', infrastructureError: 'Docker or its test process exited abnormally.' }]);
    expect(result.reasonCode).toBe('EXECUTION_INFRASTRUCTURE');
    expect(result.status).not.toBe('VERIFIED');
  });

  it('refuses a patch that rewrites pom.xml', async () => {
    const { root, dir } = await checkout('pom');
    const pomPatch = '--- a/pom.xml\n+++ b/pom.xml\n@@ -1 +1 @@\n-<project><modelVersion>4.0.0</modelVersion></project>\n+<project><modelVersion>4.0.0</modelVersion><!-- x --></project>\n';
    const { result } = await run(root, dir, [failing], { diffText: pomPatch });
    expect(result.status).toBe('UNVERIFIED');
    expect(result.reasonCode).toBe('PATCH_CHANGES_TEST_COMMAND');
  });

  it('rejects a baseline failure that is not the reported compiler error', async () => {
    const { root, dir } = await checkout('mismatch');
    const expectedFailure = { category: 'compile_error', signature: 'CompileError: something else entirely', failingTests: [] };
    const { result } = await run(root, dir, [failing], { expectedFailure });
    expect(result.reasonCode).toBe('BASELINE_FAILURE_MISMATCH');
  });

  it('ignores non-fatal Jansi noexec stderr warnings when matching the baseline compiler error', async () => {
    const { root, dir } = await checkout('jansi-stderr');
    const expectedFailure = {
      category: 'compile_error',
      signature: 'CompileError: cannot find symbol — symbol:   variable missing — location: class Main',
      failingTests: [],
    };
    const failingWithJansi = {
      exitCode: 1,
      stdout: COMPILE_ERROR_LOG,
      stderr: 'java.lang.UnsatisfiedLinkError: /tmp/jansi-2.4.3-libjansi.so: failed to map segment from shared object\n',
    };
    const { result } = await run(root, dir, [failingWithJansi, passing], { expectedFailure });
    expect(result.status).toBe('VERIFIED');
  });
});

describe('test-file detection for JVM sources', () => {
  it('does not mistake a shell `test(...)` call in Main.java for a test file', async () => {
    const { isTestFile } = await import('../src/patch/verify.js');
    expect(isTestFile('Main.java', 'static boolean test(String a) { return it(a); }')).toBe(false);
  });
  it('still recognises JUnit sources and test directories', async () => {
    const { isTestFile } = await import('../src/patch/verify.js');
    expect(isTestFile('src/main/java/A.java', 'import org.junit.jupiter.api.Test;\nclass A { @Test void t() {} }')).toBe(true);
    expect(isTestFile('src/test/java/ATest.java', 'class ATest {}')).toBe(true);
  });
});
