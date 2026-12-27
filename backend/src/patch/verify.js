// The verification engine.
//
// This is where "the patch fixes it" stops being a claim and becomes a fact.
// The contract, in full:
//
//   VERIFIED         the failing command was run on the unmodified checkout
//                    and failed, then the same command was run on the patched
//                    checkout and passed
//   APPLIES_CLEANLY  the diff applies to the checkout, but the contract above
//                    was not fulfilled - execution was unavailable, the
//                    baseline was already green, the patched run timed out
//   UNVERIFIED       the patch could not be applied safely, or there was
//                    nothing to verify against
//
// The engine never decides anything by reading the diff. It runs two
// processes and looks at two exit codes. A patch that is obviously correct
// still fails this if the tests do not pass; a patch that looks like nonsense
// passes if the tests do.
//
// Running repository code is opt-in twice: `ALLOW_REPO_EXECUTION` has to be
// on for the installation, and the run itself has to carry the user's
// consent. Without both, the engine stops at "applies cleanly" and says why.
import path from 'node:path';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';

import { config } from '../config.js';
import { fingerprintRepository } from '../agent/fingerprint.js';
import { analyzeFailure } from '../analysis/failure.js';
import { logger } from '../logger.js';
import { resolvePlan } from '../runner/registry.js';
import { MAVEN_ADAPTER_ID, MAVEN_CI_COMMAND } from '../runner/adapters/javaMaven.js';
import { runIsolated, selectRuntime } from '../runner/isolate.js';
import { provisionDependencies } from '../runner/provision.js';
import { packageManagerEnv, resolvePackageManager } from '../runner/packageManager.js';
import { applyUnifiedDiff, parseDiff, stripDiffPrefix } from './apply.js';
import { readTextFileInside } from '../security/paths.js';
import { reason as reasonFor } from '../domain/patchStatus.js';
import { redactSecrets } from '../security/redact.js';
import { createCheckoutReader } from '../sandbox/checkout.js';

/**
 * Decide whether a manifest needs an install step before its tests can run.
 *
 * A project with no dependencies at all does not need one, and running `npm
 * install` anyway would mean hitting the network for nothing.
 */
export async function needsInstall(checkoutRoot) {
  const manifest = await readManifest(checkoutRoot);
  return Boolean(manifest?.packageManager || manifest?.workspaces) ||
    ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
      .some((section) => Object.keys(manifest?.[section] ?? {}).length > 0);
}

/** The argv for a plan: the executable, its own flags, then the arguments. */
export function planArgv(plan) {
  return [...(plan.command ?? []), ...(plan.args ?? [])];
}

/**
 * Do two argv arrays ask for the same thing?
 *
 * Compared element by element rather than as a joined string, so that an
 * argument containing a space cannot be made to look like two arguments.
 */
export function sameCommand(a, b) {
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

function summarise(result, argv) {
  return {
    command: argv.join(' '),
    // Which runner produced this exit code: a container, or the local sandbox.
    isolation: result.isolation ?? 'local',
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    infrastructureError: result.infrastructureError ?? null,
    durationMs: result.durationMs,
    stdout: redactSecrets(result.stdout ?? '').slice(-8_000),
    stderr: redactSecrets(result.stderr ?? '').slice(-8_000),
  };
}

function testOutput(result) {
  return `${result.stdout ?? ''}\n${result.stderr ?? ''}`.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

function reportsTestResult(output, failed) {
  const patterns = failed
    ? [
        /^\s*(?:ℹ|#) fail [1-9]\d*\s*$/m,
        /^\s*Tests?\s*:?\s*(?:[^\r\n]*\b)?[1-9]\d* failed\b/m,
        /^\s*Test Files\s+(?:[^\r\n]*\b)?[1-9]\d* failed\b/m,
        /^\s*[1-9]\d* failing\b/m,
      ]
    : [
        /^\s*(?:ℹ|#) pass [1-9]\d*\s*$/m,
        /^\s*Tests?\s*:?\s*(?:[^\r\n]*\b)?[1-9]\d* passed\b/m,
        /^\s*Test Files\s+(?:[^\r\n]*\b)?[1-9]\d* passed\b/m,
        /^\s*[1-9]\d* passing\b/m,
      ];
  return patterns.some((pattern) => pattern.test(output));
}

function reportedCases(output) {
  const results = new Map();
  const suites = [];
  let ambiguous = false;
  const total = /^(?:ℹ|#) tests (\d+)\s*$/m.exec(output);
  const pass = /^(?:ℹ|#) pass (\d+)\s*$/m.exec(output);
  const fail = /^(?:ℹ|#) fail (\d+)\s*$/m.exec(output);

  if (total) {
    const spec = /^(\s*)([✖✕✗×✔✓√])\s+(.+?)\s+\([\d.]+\s*ms\)\s*$/;
    const tap = /^(\s*)(ok|not ok) \d+ - (.+)$/;

    for (const line of output.split(/\r?\n/)) {
      // The Node spec reporter prints failing cases again after its totals.
      if (/^(?:ℹ|#) tests \d+/.test(line)) break;
      const heading = /^(\s*)(?:[▶▸] |# Subtest: )(.+)$/.exec(line);
      if (heading) {
        const indentation = heading[1].length;
        while (suites.length && suites.at(-1).indentation >= indentation) suites.pop();
        if (suites.length) suites.at(-1).children = true;
        suites.push({ indentation, name: heading[2], children: false });
        continue;
      }
      const match = spec.exec(line) ?? tap.exec(line);
      if (!match) continue;
      const [, indent, marker, label] = match;
      while (suites.length && suites.at(-1).indentation > indent.length) suites.pop();
      const headingAtThisLevel = suites.at(-1)?.indentation === indent.length ? suites.pop() : null;
      if (headingAtThisLevel?.name === label && headingAtThisLevel.children) continue;
      if (/#\s*(?:skip|todo)\b/i.test(line)) continue;

      const name = [...suites.map((suite) => suite.name), label].join(' > ');
      if (results.has(name)) ambiguous = true;
      results.set(name, !/^(?:[✖✕✗×]|not ok)$/.test(marker));
    }

    const failing = [...results.values()].filter((passed) => !passed).length;
    const passing = results.size - failing;
    const complete = !ambiguous && Number(total[1]) >= results.size &&
      Number(pass?.[1] ?? 0) === passing && Number(fail?.[1] ?? 0) === failing;
    return { complete, total: Number(total[1]), passing, failing, results, summaryOnly: false };
  }

  // Vitest summary: e.g. `Tests  2 failed | 3 passed (5)` or `Tests  5 passed (5)`
  const vitestMatch = /^\s*Tests\s+([^\r\n]+?)\s*\((\d+)\)\s*$/m.exec(output);
  if (vitestMatch) {
    const summaryText = vitestMatch[1];
    const totalCount = Number(vitestMatch[2]);
    const failing = Number(/(\d+)\s+failed\b/i.exec(summaryText)?.[1] ?? 0);
    const passing = Number(/(\d+)\s+passed\b/i.exec(summaryText)?.[1] ?? 0);
    const skipped = Number(/(\d+)\s+(?:skipped|todo)\b/i.exec(summaryText)?.[1] ?? 0);
    const complete = totalCount > 0 && (failing + passing + skipped === totalCount) && (failing + passing > 0);
    return { complete, total: totalCount, passing, failing, results, summaryOnly: true };
  }

  // Jest summary: e.g. `Tests:       1 failed, 2 passed, 3 total`
  const jestMatch = /^\s*Tests:\s+([^\r\n]+?),\s*(\d+)\s+total\s*$/m.exec(output);
  if (jestMatch) {
    const summaryText = jestMatch[1];
    const totalCount = Number(jestMatch[2]);
    const failing = Number(/(\d+)\s+failed\b/i.exec(summaryText)?.[1] ?? 0);
    const passing = Number(/(\d+)\s+passed\b/i.exec(summaryText)?.[1] ?? 0);
    const skipped = Number(/(\d+)\s+(?:skipped|pending|todo)\b/i.exec(summaryText)?.[1] ?? 0);
    const complete = totalCount > 0 && (failing + passing + skipped === totalCount) && (failing + passing > 0);
    return { complete, total: totalCount, passing, failing, results, summaryOnly: true };
  }

  return { complete: false, total: null, passing: 0, failing: 0, results, summaryOnly: false };
}

function matchesCiCases(expected, observed) {
  const relativePath = (file) => file?.replace(/^\.\//, '');
  return (expected ?? []).filter((entry) => entry.name || (entry.file && !entry.external)).every((entry) => (
    observed.some((candidate) => (
      (!entry.name || (candidate.name === entry.name)) &&
      (!entry.file || entry.external ||
        (!candidate.external && relativePath(candidate.file) === relativePath(entry.file)))
    ))
  ));
}

/** What a verified patch says about itself. */
export const VERIFIED_REASON =
  'The failing command failed on the unmodified checkout and passed on the patched checkout.';

/** What a verified Maven build says about itself. */
export const VERIFIED_BUILD_REASON =
  'The Maven build failed on the unmodified checkout with the reported compiler error and succeeded on the patched checkout, in the same sandbox with the same command.';

/**
 * Files that hold tests.
 *
 * A patch that changes one of these proves nothing: the test is what the
 * result is measured against, so a patch that edits the test to make it pass
 * would turn "the fix works" into "the test was rewritten". The verification
 * refuses those patches rather than reporting a VERIFIED that means nothing.
 *
 * The list covers the conventions the runner adapters recognise - a `test/`,
 * `tests/`, `__tests__` or `spec` directory, or a file named `*.test.*` or
 * `*.spec.*`.
 */
const TEST_DIRECTORY_NAMES = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'e2e']);
const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/i;

/**
 * Does this source look like a test, whatever it is called?
 *
 * The path patterns are not enough on their own. A test file called
 * `check.js`, or a fixture-driven suite under `src/`, is a test file and
 * the path patterns do not know it. A patch that rewrites such a file
 * would slip past a path-only check, and "the failing test now passes"
 * would be a statement about the rewritten test rather than about the fix.
 *
 * So the content is looked at as well. The markers are the ones the
 * supported test frameworks use to declare a test.
 */
export function looksLikeTestSource(text) {
  if (typeof text !== 'string' || text.length === 0) return false;
  return [
    /\b(?:describe|context|suite)\s*\(/,
    /(?<![.\w$])(?:it|test|specify)\s*\(/,
    /\btest\s*[:=]\s*['"`]/,
    /\bfrom\s+['"](?:node:assert(?:\/strict)?|assert(?:\/strict)?|chai)['"]/,
    /\brequire\s*\(\s*['"](?:node:assert(?:\/strict)?|assert(?:\/strict)?|chai)['"]\s*\)/,
    /^\s*def\s+test_/m,
    /^\s*class\s+Test\w*/m,
    /@Test\b/,
    /@ParameterizedTest\b/,
    /\bfunc\s+Test\w*\s*\(/,
    /#\[test\]/,
    /\bfunction\s+test\w*\s*\(/,
  ].some((pattern) => pattern.test(text));
}

/**
 * Is this file a test?
 *
 * Both questions are asked: what it is called, and what it contains.
 */
export function isTestFile(relativePath, contents = null) {
  if (isTestPath(relativePath)) return true;
  // The JavaScript-style markers (`it(`, `test(`, `describe(`) are ordinary
  // identifiers in a JVM language - a shell implementation can have a `test`
  // builtin - so they say nothing about a .java file. JVM sources are tests
  // when they use a JVM test framework.
  if (/\.(?:java|kt|scala|groovy)$/i.test(String(relativePath ?? ''))) {
    return typeof contents === 'string' && [
      /@(?:Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate)\b/,
      /^\s*import\s+(?:static\s+)?(?:org\.junit|org\.testng|org\.assertj|org\.mockito)\b/m,
    ].some((pattern) => pattern.test(contents));
  }
  return looksLikeTestSource(contents);
}

export function isTestPath(relativePath) {
  const normalized = String(relativePath ?? '').replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return false;

  // A file inside a test directory is a test.
  if (segments.slice(0, -1).some((segment) => TEST_DIRECTORY_NAMES.has(segment))) return true;

  // A file named like a test is a test, wherever it lives.
  return TEST_FILE_RE.test(segments[segments.length - 1]);
}

/**
 * The repository-relative paths a diff touches.
 *
 * Read before the diff is applied, so the *original* contents of those
 * files can be examined.
 */
function readDiffTargets(diffText) {
  try {
    const { patches } = parseDiff(diffText);
    const targets = [];
    for (const patch of patches) {
      const newName = stripDiffPrefix(patch.newFileName);
      const oldName = stripDiffPrefix(patch.oldFileName);
      const relative = newName === '/dev/null' ? oldName : newName ?? oldName;
      if (relative && relative !== '/dev/null') targets.push(relative);
    }
    return [...new Set(targets)];
  } catch {
    return [];
  }
}

function isRunnerConfiguration(relative) {
  const name = path.posix.basename(relative);
  return relative.startsWith('.github/workflows/') ||
    /^(?:pom\.xml|mvnw(?:\.cmd)?|package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|\.yarnrc(?:\.yml)?|\.pnp\..+)$/i.test(name) ||
    /^(?:\.?(?:vitest|vite|jest|mocha|cypress|playwright|karma|ava|babel|swc|webpack|tsconfig))(?:[.-]|rc|$)/i.test(name);
}

/** Read the package manifest, or null when there is not a usable one. */
async function readManifest(checkoutRoot) {
  try {
    const raw = await createCheckoutReader(checkoutRoot).readFile('package.json');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Verify a proposed diff against a checkout.
 *
 * @param {object} options
 * @param {string} options.checkoutRoot   absolute path of the extracted checkout
 * @param {string} options.diffText        the proposed unified diff
 * @param {boolean} [options.executionAllowed]      the per-run consent flag
 * @param {boolean} [options.globalExecutionAllowed] the installation-wide flag
 * @param {number} [options.timeoutMs]
 * @param {string} [options.repositoryIdentity]  the repository the patch is for
 * @param {string} [options.commitSha]            the commit the checkout is at
 * @param {string} [options.patchIdentity]        a stable id of the proposed patch
 * @returns {Promise<object>} the verification record
 */
export async function verifyDiff({
  checkoutRoot,
  diffText,
  executionAllowed = false,
  globalExecutionAllowed = config.execution.allowed,
  timeoutMs = config.execution.timeoutMs,
  sandboxRoot = config.sandboxRoot,
  repositoryIdentity = null,
  commitSha = null,
  patchIdentity = null,
  testsModifiedAcknowledged = false,
  executeTests = runIsolated,
  chooseRuntime = selectRuntime,
  expectedFailure = null,
  signal,
}) {
  signal?.throwIfAborted();
  const reader = createCheckoutReader(checkoutRoot);
  const files = await reader.listFiles();

  const readFileFor = async (absolute) => {
    try {
      return await readFile(absolute, 'utf8');
    } catch {
      return null;
    }
  };
  const writeFileFor = async (absolute, contents) => {
    const { writeFile, mkdir, lstat, realpath } = await import('node:fs/promises');
    const realRoot = await realpath(checkoutRoot);
    const rootWithSep = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
    const resolvedTarget = path.resolve(absolute);
    if (!resolvedTarget.startsWith(rootWithSep)) {
      throw new Error(`Refusing to write outside checkout: ${absolute}`);
    }
    // Verify no existing ancestor directory between checkoutRoot and target is a symlink.
    const parentDir = path.dirname(resolvedTarget);
    const relSegments = path.relative(realRoot, parentDir).split(path.sep).filter(Boolean);
    let cursor = realRoot;
    for (const seg of relSegments) {
      cursor = path.join(cursor, seg);
      try {
        const info = await lstat(cursor);
        if (info.isSymbolicLink() || !info.isDirectory()) {
          throw new Error(`Refusing to write through non-directory or symlink: ${cursor}`);
        }
      } catch (err) {
        if (err.code === 'ENOENT') break;
        throw err;
      }
    }
    await mkdir(parentDir, { recursive: true });
    await writeFile(resolvedTarget, contents, 'utf8');
  };
  // A diff may delete a file. Deleting it is not the same as emptying it, so
  // the file system is asked to unlink it and the restore path puts it back.
  const removeFileFor = async (absolute) => {
    const { rm } = await import('node:fs/promises');
    await rm(absolute, { force: true });
  };

  // The files the plan resolution reads are the files that decide what the
  // command is: the manifest that names the test script, and whichever
  // runner configuration the adapter consulted. They are tracked here so that
  // the same question can be asked again after the patch has been applied.
  const commandInputs = new Map();
  const trackingRead = async (relative) => {
    const text = await reader.readFile(relative);
    commandInputs.set(relative, text);
    return text;
  };

  const plan = await resolvePlan({ files, readFile: trackingRead });
  // A Maven build is the command; there is no per-case test report to compare.
  const javaBuild = plan.adapterId === MAVEN_ADAPTER_ID;

  // The package manager is resolved from the same evidence as the plan, so
  // the install step and the test step cannot disagree about what the
  // project is.
  // Read `.yarnrc.yml` directly via `readTextFileInside` (dotfiles are omitted
  // from `reader.listFiles()`) so Yarn Berry `plugins:` directives are always
  // inspected before provisioning.
  const yarnrc = await readTextFileInside(checkoutRoot, '.yarnrc.yml')
    .then((result) => result.content)
    .catch(() => null);

  const packageManagerResolution = resolvePackageManager({
    files,
    manifest: await readManifest(checkoutRoot),
    yarnLock: files.includes('yarn.lock') ? await reader.readFile('yarn.lock') : null,
    yarnrc,
  });

  let provisioningEvidence = null;
  let runtime = null;

  const finish = (status, code, detail, extra = {}) => ({
    status,
    reasonCode: code,
    // A verified patch says what was observed; every other status carries the
    // reason it could not be verified.
    reason: redactSecrets(extra.reason ?? (code ? reasonFor(code, detail) : '')) || null,
    runner: plan?.displayCommand ?? null,
    baseline: extra.baseline ?? null,
    patched: extra.patched ?? null,
    files: extra.files ?? [],
    evidence: {
      adapterId: plan?.adapterId ?? null,
      runtime,
      isolationProfile: runtime ? 'container: network none, non-root, read-only root' : null,
      ecosystem: plan?.ecosystem ?? null,
      repositoryIdentity,
      commitSha,
      patchIdentity,
      packageManager: javaBuild ? 'maven' : packageManagerResolution.family,
      packageManagerVersion: javaBuild ? null : packageManagerResolution.version,
      lockfile: javaBuild ? null : packageManagerResolution.lockfile,
      ciCommand: javaBuild ? MAVEN_CI_COMMAND : null,
      mavenWrapper: javaBuild ? files.includes('mvnw') : null,
      provisioning: provisioningEvidence,
      failureSignature: redactSecrets(expectedFailure?.signature) || null,
      reasonCode: code,
      authorization: {
        globalExecutionAllowed,
        executionAllowed,
        // The acknowledgement of a test change is recorded separately from
        // the consent to execute.
        testsModifiedAcknowledged,
      },
      testsModified: extra.testsModified ?? null,
      touchedTests: extra.touchedTests ?? [],
    },
  });

  // The contents of the files the diff touches, read *before* it is
  // applied. They are what the test detection looks at: a file that is a
  // test because of what it contains has to be recognised before the patch
  // rewrites it.
  const diffTargets = readDiffTargets(diffText);
  const originalContents = new Map();
  for (const relative of diffTargets) {
    const text = await reader.readFile(relative);
    if (text !== null && text !== undefined) originalContents.set(relative, text);
  }

  // --- the diff has to apply at all ---------------------------------------
  const apply = async (dryRun = false) =>
    applyUnifiedDiff(diffText, {
      checkoutRoot,
      readFile: readFileFor,
      writeFile: writeFileFor,
      removeFile: removeFileFor,
      dryRun,
    });

  const preview = await apply(true);
  if (!preview.applied) return finish('UNVERIFIED', 'PATCH_DID_NOT_APPLY', preview.reason);

  if (!plan.supported) {
    const jvmProject = files.some((file) =>
      /^(pom\.xml|(?:mvnw|gradlew)(?:\.cmd|\.bat)?|(?:build|settings)\.gradle(?:\.kts)?)$/.test(file));
    return finish('APPLIES_CLEANLY', jvmProject ? 'DEPENDENCY_SETUP_UNSAFE' : 'UNSUPPORTED_ECOSYSTEM',
      jvmProject ? 'This installation has no supported Maven or Gradle provisioning adapter.' : plan.reason,
      { files: preview.changed });
  }

  if (!globalExecutionAllowed || !executionAllowed) {
    return finish(
      'APPLIES_CLEANLY',
      'EXECUTION_DISABLED',
      globalExecutionAllowed ? 'This run has not confirmed permission to execute repository code.' : null,
      { files: preview.changed },
    );
  }

  const requiresProvisioning = javaBuild
    ? true
    : packageManagerResolution.corepack ||
      (plan.requiresInstall && await needsInstall(checkoutRoot));
  if (requiresProvisioning && !javaBuild && !packageManagerResolution.ok) {
    const code = packageManagerResolution.code === 'CONFLICTING_LOCKFILES'
      ? 'CONFLICTING_LOCKFILES'
      : 'DEPENDENCY_SETUP_UNSAFE';
    return finish('APPLIES_CLEANLY', code, packageManagerResolution.message, { files: preview.changed });
  }

  try {
    ({ runtime } = await chooseRuntime());
  } catch (error) {
    const code = requiresProvisioning
      ? 'DEPENDENCY_SETUP_UNSAFE'
      : 'ISOLATION_UNAVAILABLE';
    return finish('APPLIES_CLEANLY', code, error.message, { files: preview.changed });
  }

  const baseArgv = planArgv(plan);
  const managerCommand = packageManagerResolution.install?.command;
  let argv = baseArgv;
  if (packageManagerResolution.corepack && ['node-npm-test', 'jest'].includes(plan.adapterId)) {
    argv = [...managerCommand, ...baseArgv.slice(1)];
  } else if (managerCommand && plan.adapterId === 'vitest') {
    const binaryArgs = baseArgv.slice(2);
    const family = packageManagerResolution.family;
    if (family === 'npm' && packageManagerResolution.corepack) {
      argv = [...managerCommand, 'exec', '--offline', '--no', '--', ...binaryArgs];
    } else if (family !== 'npm') {
      argv = [...managerCommand, ...(family === 'pnpm' ? ['exec'] : []), ...binaryArgs];
    }
  }
  const cacheDir = '/workspace/.stackscope-deps';
  const env = javaBuild
    // No proxy, no settings and no network: the build is offline against the
    // repository the provisioning step filled.
    ? { HOME: '/tmp', CI: '1', LANG: 'C.UTF-8', MAVEN_CONFIG: '/tmp/.m2', MAVEN_OPTS: '-Xmx384m' }
    : {
      ...packageManagerEnv(packageManagerResolution.family, { cacheDir }),
      HOME: '/tmp',
      CI: '1',
      COREPACK_HOME: `${cacheDir}/corepack`,
      COREPACK_ENABLE_NETWORK: '0',
    };

  // --- the baseline: the same command, before the patch --------------------
  if (requiresProvisioning) {
    // The install runs inside the container, with the network restricted to
    // the package registries and with the lifecycle scripts disabled.
    //
    // It used to run on the host. That was a mistake: an install runs the
    // repository's own build logic, and the host is not a boundary. Now an
    // install that cannot be contained is not performed at all, and the
    // reason is reported as DEPENDENCY_SETUP_UNSAFE.
    const before = await fingerprintRepository(checkoutRoot, { installation: true, preInstall: true });
    if (!before.stable) return finish('APPLIES_CLEANLY', 'DEPENDENCY_SETUP_UNSAFE',
      'The original files could not be fingerprinted before provisioning.', { files: preview.changed });
    const provisioning = await provisionDependencies({
      checkoutRoot,
      plan,
      resolution: javaBuild ? null : packageManagerResolution,
      sandboxRoot,
      runtime,
      signal,
    });
    signal?.throwIfAborted();

    provisioningEvidence = provisioning;
    if (provisioning.status === 'installed') {
      const after = await fingerprintRepository(checkoutRoot, {
        installation: true, preservedPaths: before.preservedPaths,
      });
      if (!after.stable || before.fingerprint !== after.fingerprint) {
        return finish('APPLIES_CLEANLY', 'DEPENDENCY_SETUP_UNSAFE',
          'Dependency setup changed repository files.', { files: preview.changed });
      }
    }

    if (provisioning.status === 'unsafe') {
      return finish('APPLIES_CLEANLY', 'DEPENDENCY_SETUP_UNSAFE', provisioning.message, {
        baseline: null,
        files: preview.changed,
      });
    }
    if (provisioning.status === 'failed') {
      return finish('APPLIES_CLEANLY', 'SETUP_FAILED', provisioning.message, {
        baseline: null,
        files: preview.changed,
      });
    }
  }

  const runTests = (cwd) => {
    signal?.throwIfAborted();
    return executeTests({
      argv, cwd, root: sandboxRoot, timeoutMs, runtime, env, signal,
      ...(javaBuild ? { image: config.execution.javaImage } : {}),
    });
  };
  const infrastructureError = (result) =>
    result.infrastructureError || result.signal || !Number.isInteger(result.exitCode);
  let baseline;
  const baselineRoot = await mkdtemp(path.join(sandboxRoot, 'baseline-'));
  try {
    const baselineCheckout = path.join(baselineRoot, 'repo');
    await cp(checkoutRoot, baselineCheckout, { recursive: true, verbatimSymlinks: true });
    baseline = await runTests(baselineCheckout);
  } catch (error) {
    return finish('APPLIES_CLEANLY', 'EXECUTION_INFRASTRUCTURE', error.message, { files: preview.changed });
  } finally {
    await rm(baselineRoot, { recursive: true, force: true });
  }

  if (baseline.timedOut || infrastructureError(baseline)) {
    return finish('APPLIES_CLEANLY', baseline.timedOut ? 'BASELINE_TIMEOUT' : 'EXECUTION_INFRASTRUCTURE',
      baseline.infrastructureError, { baseline: summarise(baseline, argv), files: preview.changed });
  }
  if (baseline.exitCode === 0) {
    return finish(
      'APPLIES_CLEANLY',
      'BASELINE_ALREADY_PASSING',
      null,
      { baseline: summarise(baseline, argv) },
    );
  }

  const baselineOutput = redactSecrets(testOutput(baseline));
  const baselineCases = reportedCases(baselineOutput);
  if (expectedFailure) {
    const observed = analyzeFailure(baselineOutput, {
      roots: ['/workspace'],
    });
    // A Maven build reports `BUILD FAILURE`, not a test summary; the compiler
    // diagnostic must still be the one CI reported.
    const reproduced = javaBuild
      ? /BUILD FAILURE/.test(baselineOutput)
      : reportsTestResult(baselineOutput, true) &&
        matchesCiCases(expectedFailure.failingTests, observed.failingTests);
    if (baseline.truncated || !expectedFailure.signature || !reproduced ||
        observed.category !== expectedFailure.category || observed.signature !== expectedFailure.signature) {
      return finish('APPLIES_CLEANLY', 'BASELINE_FAILURE_MISMATCH', null, {
        baseline: summarise(baseline, argv), files: preview.changed,
      });
    }
  }

  // --- apply the patch ------------------------------------------------------
  const applied = await apply();
  if (!applied.applied) {
    return finish('UNVERIFIED', 'PATCH_DID_NOT_APPLY', applied.reason, {
      baseline: summarise(baseline, argv),
    });
  }

  // A patch that changes a test proves nothing, so it is refused before the
  // patched run happens - unless the user has explicitly acknowledged that
  // the patch changes a test file.
  //
  // The acknowledgement is a *separate* decision from the consent to
  // execute repository code. They are different questions with different
  // answers, and one flag for both would mean a user who acknowledged a
  // test change had silently granted execution, or that a user who granted
  // execution had silently acknowledged a test change.
  const touchedTests = [];
  for (const file of applied.changed) {
    if (isTestFile(file, originalContents.get(file)) || isTestFile(file, await reader.readFile(file))) {
      touchedTests.push(file);
    }
  }
  if (touchedTests.length > 0 && !testsModifiedAcknowledged) {
    return finish('UNVERIFIED', 'PATCH_MODIFIES_TESTS', touchedTests.join(', '), {
      baseline: summarise(baseline, argv),
      files: applied.changed,
    });
  }
  const testsModified = touchedTests.length > 0;

  // A patch that changes what the run *is* proves nothing either.
  //
  // The plan was resolved from the unmodified checkout, so `argv` is already
  // fixed - but the command it names reads the checkout to decide what to do.
  // `npm test` runs whatever `scripts.test` says; `vitest` reads
  // vitest.config.js. A patch that rewrites one of those files can turn "the
  // failing test now passes" into "a different, easier test now passes", and
  // the exit codes would look identical.
  //
  // So the plan is resolved again from the patched tree, and the files that
  // decided the command are compared. The comparison is on the *content* of
  // those files, not on the resulting argv: `npm test` stays `npm test` when
  // the script it runs is rewritten, so comparing the argv alone would miss
  // exactly the case that matters.
  const patchedFiles = await reader.listFiles();
  const configurationChanges = applied.changed.filter(isRunnerConfiguration);
  if (configurationChanges.length > 0) {
    return finish('UNVERIFIED', 'PATCH_CHANGES_TEST_COMMAND', configurationChanges.join(', '), {
      baseline: summarise(baseline, argv), files: applied.changed,
    });
  }
  const patchedInputs = new Map();
  const patchedTrackingRead = async (relative) => {
    const text = await reader.readFile(relative);
    patchedInputs.set(relative, text);
    return text;
  };
  const patchedPlan = await resolvePlan({ files: patchedFiles, readFile: patchedTrackingRead });

  if (!patchedPlan.supported) {
    return finish(
      'UNVERIFIED',
      'PATCH_CHANGES_TEST_COMMAND',
      'the patched checkout no longer has a runnable test command',
      { baseline: summarise(baseline, argv), files: applied.changed },
    );
  }

  const changedInputs = [...new Set([...commandInputs.keys(), ...patchedInputs.keys()])].filter(
    (relative) => (commandInputs.get(relative) ?? null) !== (patchedInputs.get(relative) ?? null),
  );
  if (changedInputs.length > 0) {
    return finish(
      'UNVERIFIED',
      'PATCH_CHANGES_TEST_COMMAND',
      `the patched checkout would run a different command (${changedInputs.join(', ')} changed)`,
      { baseline: summarise(baseline, argv), files: applied.changed },
    );
  }

  const patchedArgv = planArgv(patchedPlan);
  if (!sameCommand(baseArgv, patchedArgv) || patchedPlan.displayCommand !== plan.displayCommand) {
    return finish(
      'UNVERIFIED',
      'PATCH_CHANGES_TEST_COMMAND',
      `the patched checkout would run "${patchedPlan.displayCommand}" instead of "${plan.displayCommand}"`,
      {
        baseline: summarise(baseline, argv),
        files: applied.changed,
      },
    );
  }

  // --- the same command, after the patch ------------------------------------
  let patched;
  try {
    patched = await runTests(checkoutRoot);
  } catch (error) {
    return finish('APPLIES_CLEANLY', 'EXECUTION_INFRASTRUCTURE', error.message, {
      baseline: summarise(baseline, argv), files: applied.changed,
    });
  }

  if (patched.timedOut) {
    return finish('APPLIES_CLEANLY', 'PATCHED_TIMEOUT', null, {
      baseline: summarise(baseline, argv),
      patched: summarise(patched, argv),
      files: applied.changed,
    });
  }
  if (infrastructureError(patched) || baseline.isolation !== patched.isolation ||
      ([baseline, patched].some((result) => result.isolation !== runtime))) {
    return finish('APPLIES_CLEANLY', 'EXECUTION_INFRASTRUCTURE', patched.infrastructureError, {
      baseline: summarise(baseline, argv), patched: summarise(patched, argv), files: applied.changed,
    });
  }
  if (patched.exitCode !== 0) {
    return finish('APPLIES_CLEANLY', 'PATCHED_FAILED', `exit code ${patched.exitCode}`, {
      baseline: summarise(baseline, argv),
      patched: summarise(patched, argv),
      files: applied.changed,
    });
  }

  const results = {
    baseline: summarise(baseline, argv),
    patched: summarise(patched, argv),
    files: applied.changed,
    testsModified,
    touchedTests,
  };
  if (testsModified) {
    return finish('APPLIES_CLEANLY', 'PATCH_MODIFIES_TESTS', touchedTests.join(', '), results);
  }
  const output = redactSecrets(testOutput(patched));
  if (javaBuild) {
    // The same build, offline, in the same sandbox, now exits zero and says so.
    if (patched.truncated || !/BUILD SUCCESS/.test(output)) {
      return finish('APPLIES_CLEANLY', 'PATCHED_TESTS_UNCONFIRMED', null, results);
    }
    logger.info({ files: applied.changed }, 'patch verified by two real Maven builds');
    return finish('VERIFIED', null, null, { ...results, reason: VERIFIED_BUILD_REASON });
  }
  const emptySuite = /^\s*(?:# tests 0\b|(?:Tests|Test Suites)\s*:?\s*0\b|no test files found|no tests found)/im;
  const patchedCases = reportedCases(output);
  const baselineFailingEntries = [...baselineCases.results.entries()].filter(([, passed]) => !passed);
  const baselineWasFileLoadCrash = !baselineCases.summaryOnly &&
    baselineFailingEntries.length > 0 &&
    baselineFailingEntries.every(([name]) => isTestPath(name));
  const sameCasesPassed = Boolean(
    baselineCases.complete && patchedCases.complete &&
    baselineCases.failing > 0 && patchedCases.failing === 0 &&
    patchedCases.passing >= baselineCases.passing + baselineCases.failing &&
    (baselineCases.summaryOnly || patchedCases.summaryOnly
      ? baselineCases.summaryOnly === patchedCases.summaryOnly && baselineCases.total === patchedCases.total
      : baselineWasFileLoadCrash
        ? patchedCases.total >= baselineCases.total
        : (
            baselineCases.total === patchedCases.total &&
            baselineCases.results.size === patchedCases.results.size &&
            [...baselineCases.results.keys()].every((name) => patchedCases.results.get(name) === true)
          ))
  );
  if (patched.truncated || !sameCasesPassed ||
      !reportsTestResult(output, false) || emptySuite.test(output)) {
    return finish('APPLIES_CLEANLY', 'PATCHED_TESTS_UNCONFIRMED', null, results);
  }

  logger.info({ files: applied.changed }, 'patch verified by two real test runs');
  return finish('VERIFIED', null, null, { ...results, reason: VERIFIED_REASON });
}

export default verifyDiff;
