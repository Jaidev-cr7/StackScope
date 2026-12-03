// Isolated execution.
//
// Running a checkout means running somebody else's code. A scratch directory
// is not enough: the code can reach the network, read the rest of the disk,
// and fork until the machine dies. So the command runs inside a container
// with:
//
//   - no network (`--network none`) for the test phase
//   - a read-only root filesystem
//   - a memory and process limit
//   - only the checkout mounted, and only at /workspace
//   - a non-root container user with no added capabilities
//
// Two runtimes are supported:
//
//   docker   the ordinary Docker runtime
//   gvisor   `runsc`, a user-space kernel that intercepts every syscall.
//            It is a stronger boundary, and where it is available it is
//            preferred.
//
// The runtime is never silently downgraded. A strict installation that asks
// for gVisor and cannot get it refuses to run rather than quietly using the
// weaker runtime, because "we ran it in Docker" is not the same claim as
// "we ran it in gVisor" and the record has to say which one it was.
//
// Repository execution requires a container runtime in every environment.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { config } from '../config.js';
import { realpathSync } from 'node:fs';
import { ExecutionError, MAX_CAPTURED_BYTES } from './execute.js';

/** The image the runner uses when none is configured. */
export const DEFAULT_IMAGE = 'node:22-bookworm-slim';

/** The limits applied to the container. */
export const DEFAULT_LIMITS = Object.freeze({
  memory: '512m',
  cpus: '1',
  pids: 256,
});

/** The runtimes this module knows about. */
export const RUNTIMES = Object.freeze({
  DOCKER: 'docker',
  GVISOR: 'gvisor',
});

/** The user the container runs as. Never root. */
export const CONTAINER_USER = 'node';

const availability = new Map();

export function dockerClientEnv() {
  const keys = ['PATH', 'LANG', 'LC_ALL', 'DOCKER_HOST', 'DOCKER_CONTEXT',
    'DOCKER_CONFIG', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'XDG_RUNTIME_DIR'];
  return Object.fromEntries(keys
    .filter((key) => process.env[key] !== undefined)
    .map((key) => [key, process.env[key]]));
}

export async function isRuntimeAvailable(runtime, { runtimeBin = 'docker' } = {}) {
  const cacheKey = `${runtimeBin}:${runtime}`;
  const cached = availability.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.answer;
  const args = runtime === RUNTIMES.GVISOR
    ? ['info', '--format', '{{json .Runtimes}}']
    : ['version', '--format', '{{.Server.Version}}'];
  const answer = await new Promise((resolve) => {
    execFile(runtimeBin, args, {
      env: dockerClientEnv(), timeout: 5000, maxBuffer: 65536,
    }, (error, stdout) => {
      if (error) return resolve(false);
      if (runtime !== RUNTIMES.GVISOR) return resolve(Boolean(stdout.trim()));
      try {
        return resolve(Boolean(JSON.parse(stdout).runsc));
      } catch {
        return resolve(false);
      }
    });
  });
  availability.set(cacheKey, { answer, expires: Date.now() + 30_000 });
  return answer;
}

/** Forget the cached runtime answers. Used by the tests. */
export function resetRuntimeAvailability() {
  availability.clear();
}

/** The old name, kept so existing callers keep working. */
export const isDockerAvailable = (options = {}) => isRuntimeAvailable(RUNTIMES.DOCKER, options);

/** The old name, kept so existing callers keep working. */
export function resetDockerAvailability() {
  resetRuntimeAvailability();
}

/**
 * Choose the runtime.
 *
 * `auto` prefers gVisor and falls back to Docker. `gvisor` demands gVisor.
 * `docker` demands Docker. A strict installation never falls back from
 * gVisor to Docker.
 */
export async function selectRuntime({
  requested = config.execution.runtime,
  strict = config.execution.strictIsolation,
  runtimeBin = 'docker',
  isAvailable = isRuntimeAvailable,
} = {}) {
  if (requested === RUNTIMES.GVISOR) {
    if (await isAvailable(RUNTIMES.GVISOR, { runtimeBin })) {
      return { runtime: RUNTIMES.GVISOR, downgraded: false, reason: null };
    }
    throw new ExecutionError(
      'The gVisor runtime (runsc) was asked for and is not available. Nothing was run.',
      'ISOLATION_UNAVAILABLE',
    );
  }

  if (requested === RUNTIMES.DOCKER) {
    if (await isAvailable(RUNTIMES.DOCKER, { runtimeBin })) {
      return { runtime: RUNTIMES.DOCKER, downgraded: false, reason: null };
    }
    throw new ExecutionError(
      'The Docker runtime was asked for and is not available. Nothing was run.',
      'ISOLATION_UNAVAILABLE',
    );
  }

  // `auto`: gVisor if it is there, Docker otherwise.
  if (await isAvailable(RUNTIMES.GVISOR, { runtimeBin })) {
    return { runtime: RUNTIMES.GVISOR, downgraded: false, reason: null };
  }
  if (!strict && await isAvailable(RUNTIMES.DOCKER, { runtimeBin })) {
    return {
      runtime: RUNTIMES.DOCKER,
      downgraded: true,
      reason: 'gVisor is not available, so the ordinary Docker runtime was used.',
    };
  }

  throw new ExecutionError(
    strict ? 'Strict sandbox isolation requires runsc on the selected Docker daemon.' : 'No container runtime is available.',
    'ISOLATION_UNAVAILABLE',
  );
}

/**
 * The docker arguments for one execution.
 *
 * Exposed so the tests can assert on the *arguments* rather than on the
 * behaviour of a container that may not be installed.
 */
export function buildIsolatedArgs({
  argv,
  cwd,
  image = DEFAULT_IMAGE,
  memory = DEFAULT_LIMITS.memory,
  cpus = DEFAULT_LIMITS.cpus,
  pids = DEFAULT_LIMITS.pids,
  runtime = RUNTIMES.DOCKER,
  containerName,
  mountPath = '/workspace',
  user = CONTAINER_USER,
  network = 'none',
  env = {},
  extraArgs = [],
}) {
  const args = [
    'run',
    '--rm',
    '--name',
    containerName,
    '--user',
    user,
    '--pull=never',
  ];

  args.push(runtime === RUNTIMES.GVISOR ? '--runtime=runsc' : '--runtime=runc');

  args.push(
    '--network',
    network,
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--memory',
    memory,
    '--cpus',
    cpus,
    '--pids-limit',
    String(pids),
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=64m',
    // The workspace is mounted read-write, and deliberately so.
    //
    // The install step writes node_modules into this same directory, so the
    // directory is already host-writable before the container starts.
    // Mounting it read-only would break any test command that writes into
    // the tree (a cache directory, a coverage report): it would fail with
    // EROFS and be reported as PATCHED_FAILED, which blames the patch for
    // something the patch did not do.
    //
    // What that costs is bounded: the checkout is a disposable per-run copy
    // that the worker throws away afterwards, and the container still has no
    // capabilities and a process limit. The container can scribble over the
    // copy it was given and nothing else.
    '--volume',
    `${cwd}:${mountPath}:rw`,
    '--workdir',
    mountPath,
  );

  for (const [key, value] of Object.entries(env ?? {})) {
    args.push('--env', `${key}=${value}`);
  }

  args.push(...extraArgs);
  args.push(image);
  args.push(...argv);
  return args;
}

/**
 * Run a command inside a container.
 *
 * @param {object} options
 * @param {string[]} options.argv       the command, as an argv array
 * @param {string} options.cwd           the checkout, on the host
 * @param {string} options.root          the sandbox root the cwd must sit under
 * @param {string} [options.image]
 * @param {number} [options.timeoutMs]
 * @param {string} [options.runtime]     'docker' or 'gvisor'
 * @param {'none'|'bridge'} [options.network]
 * @returns {Promise<object>} the same shape `runCommand` returns
 */
export function runIsolated({
  argv,
  cwd,
  root,
  image = config.execution.image || DEFAULT_IMAGE,
  timeoutMs = 300_000,
  memory = DEFAULT_LIMITS.memory,
  cpus = DEFAULT_LIMITS.cpus,
  pids = DEFAULT_LIMITS.pids,
  dockerBin = 'docker',
  runtime = RUNTIMES.DOCKER,
  network = 'none',
  env = {},
  extraArgs = [],
  signal: abortSignal,
}) {
  abortSignal?.throwIfAborted();
  const resolvedCwd = realpathSync(cwd);
  const resolvedRoot = realpathSync(root);
  const withSep = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  if (!resolvedCwd.startsWith(withSep)) {
    throw new ExecutionError(
      `Refusing to run a command outside the sandbox root: ${resolvedCwd}`,
      'OUTSIDE_SANDBOX',
    );
  }

  // The container gets a name of its own so that a timeout can stop *it*.
  // Killing the `docker run` client would only close the pipe; the container
  // would keep running - with the checkout mounted and the pids-limit still
  // in force - until it finished on its own.
  const containerName = `stackscope-${randomUUID().slice(0, 12)}`;

  const dockerArgv = buildIsolatedArgs({
    argv,
    cwd: resolvedCwd,
    image,
    memory,
    cpus,
    pids,
    runtime,
    containerName,
    network,
    env,
    extraArgs,
    user: process.getuid?.() ? `${process.getuid()}:${process.getgid()}` : CONTAINER_USER,
  });

  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let child;
    try {
      child = spawn(dockerBin, dockerArgv, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: dockerClientEnv() });
    } catch (error) {
      reject(new ExecutionError(`Could not start ${dockerBin}: ${error.message}`, 'SPAWN_FAILED'));
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    let truncated = false;
    function capture(previous, chunk) {
      const output = previous + chunk.toString('utf8');
      if (output.length > MAX_CAPTURED_BYTES) truncated = true;
      return output.slice(-MAX_CAPTURED_BYTES);
    }
    child.stdout.on('data', (chunk) => { stdout = capture(stdout, chunk); });
    child.stderr.on('data', (chunk) => { stderr = capture(stderr, chunk); });

    let cleanup;
    function removeContainer() {
      return new Promise((done) => {
        execFile(dockerBin, ['rm', '-f', containerName], {
          timeout: 5000, env: dockerClientEnv(),
        }, (error) => done(error && !/No such container/i.test(error.message)
          ? 'Docker could not confirm container cleanup.' : null));
      });
    }
    function terminate() {
      cleanup ??= removeContainer();
      child.kill('SIGKILL');
    }
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    abortSignal?.addEventListener('abort', terminate, { once: true });
    if (abortSignal?.aborted) terminate();

    function stopListening() {
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', terminate);
    }

    child.on('error', (error) => {
      stopListening();
      reject(new ExecutionError(`Could not run ${dockerBin}: ${error.message}`, 'SPAWN_FAILED'));
    });

    child.on('close', async (exitCode, signal) => {
      stopListening();
      let cleanupError = await cleanup;
      if (cleanup) cleanupError = await removeContainer() ?? cleanupError;
      resolve({
        exitCode,
        signal: signal ?? null,
        timedOut,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        truncated,
        infrastructureError: cleanupError ?? (abortSignal?.aborted ? 'Execution was interrupted.' : null) ??
          ([125, 126, 127, 137].includes(exitCode) || signal ? 'Docker or its test process exited abnormally.' : null),
        isolation: runtime,
        image,
      });
    });
  });
}

/**
 * The same thing, with the isolation policy stated rather than read from the
 * configuration.
 *
 * The policy is a parameter so that the decision - container or nothing - can
 * be tested directly, without a production environment and a container
 * runtime having to be arranged to exercise it.
 */
export async function runWithIsolationPolicy(
  options,
  { dockerAvailable = null, runtime = null } = {},
) {
  if (runtime) return runIsolated({ ...options, runtime });
  if (dockerAvailable === false) {
    throw new ExecutionError('Repository execution requires container isolation.', 'ISOLATION_REQUIRED');
  }
  const selected = dockerAvailable ? RUNTIMES.DOCKER : (await selectRuntime()).runtime;
  return runIsolated({ ...options, runtime: selected });
}

export default runIsolated;
