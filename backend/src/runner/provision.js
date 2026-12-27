// Dependency provisioning.
//
// Installing a project's dependencies means running that project's own
// build logic: an npm `postinstall`, a Gradle plugin, a Maven extension.
// That code is untrusted, and it runs before a single test has run.
//
// So the install is treated as untrusted execution, with these rules:
//
//   - It runs **inside the container**, never on the host. The host fallback
//     is not used for installs at all.
//   - It runs as a **non-root user**.
//   - It gets an **explicit environment allowlist**. This application's own
//     credentials - the GitHub token, the model API key, the session secret -
//     are not in it and cannot be in it.
//   - Its **network access is restricted** to the package registries, and the
//     restriction is *enforced*: the install container is attached to an
//     internal Docker network with no route to the internet, and the only
//     way out is a proxy that checks every destination it is asked to reach.
//   - Its **caches are per-run and ephemeral**, so nothing survives into the
//     next run and nothing leaks between repositories.
//   - It has **limits and a timeout**.
//   - **Lifecycle scripts never run.** The install commands themselves
//     disable them.
//
// When any of that cannot be arranged, the answer is
// `DEPENDENCY_SETUP_UNSAFE` and the install does not happen. There is no
// fallback to an unrestricted install: an install that cannot be contained
// is not performed at all.
//
// The test phase is separate and always runs with the network disabled.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { config } from '../config.js';
import { logger as appLogger } from '../logger.js';
import { ExecutionError, MAX_CAPTURED_BYTES } from './execute.js';
import { dockerClientEnv, isRuntimeAvailable, runIsolated, RUNTIMES } from './isolate.js';
import { allowedHostsFrom } from './egress.js';
import { redactSecrets } from '../security/redact.js';
import { packageManagerEnv } from './packageManager.js';
import { MAVEN_LOCAL_REPOSITORY, MAVEN_REGISTRY_HOSTS } from './adapters/javaMaven.js';

/** The reason code used when the install cannot be contained. */
export const DEPENDENCY_SETUP_UNSAFE = 'DEPENDENCY_SETUP_UNSAFE';

/** The environment variables the install may see. Nothing else. */
export const INSTALL_ENV_ALLOWLIST = Object.freeze([
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TZ',
  'CI',
  'TERM',
  'NODE_ENV',
  'NODE_EXTRA_CA_CERTS',
  'NODE_USE_ENV_PROXY',
  'COREPACK_NPM_REGISTRY',
  'COREPACK_HOME',
  'npm_config_cache',
  'npm_config_registry',
  'YARN_CACHE_FOLDER',
  'YARN_HTTPS_PROXY',
  'YARN_IGNORE_PATH',
  'npm_config_store_dir',
  'NO_PROXY',
  'YARN_ENABLE_GLOBAL_CACHE',
  'YARN_ENABLE_SCRIPTS',
  'PNPM_ENABLE_SCRIPTS',
  'PNPM_STORE_DIR',
  'PNPM_HOME',
  'XDG_CACHE_HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'http_proxy',
  'https_proxy',
  'npm_config_proxy',
  'npm_config_https_proxy',
  'no_proxy',
  'npm_config_audit',
  'npm_config_fund',
  'npm_config_update_notifier',
  'npm_config_ignore_scripts',
  'COREPACK_ENABLE_NETWORK',
  'COREPACK_ENABLE_DOWNLOAD_PROMPT',
  'MAVEN_OPTS',
  'MAVEN_ARGS',
]);

/**
 * Keep only the variables on the allowlist.
 *
 * The allowlist is the point: a variable that is not on it cannot reach the
 * child, whatever the child is.
 */
export function filterInstallEnv(env = {}) {
  const filtered = {};
  for (const key of INSTALL_ENV_ALLOWLIST) {
    if (Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined) {
      filtered[key] = env[key];
    }
  }
  return filtered;
}

/** Run a command and collect its output. Never throws for a non-zero exit. */
function runCommandRaw(argv, { cwd, env, timeoutMs, signal }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        signal,
      });
    } catch (error) {
      resolve({ exitCode: null, stdout: '', stderr: error.message, timedOut: false });
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (chunk) => (stdout = (stdout + chunk).slice(-MAX_CAPTURED_BYTES)));
    child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-MAX_CAPTURED_BYTES)));
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ exitCode: null, stdout, stderr: error.message, timedOut: false });
    });
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr, timedOut });
    });
  });
}

/**
 * A short, unique name for the ephemeral network and the proxy container.
 */
function sandboxName(prefix) {
  return `${prefix}-${randomUUID().slice(0, 12)}`;
}

/**
 * Put the installer and the proxy on an internal network.
 *
 * The network is created with `--internal`, which means it has no route to
 * the internet at all. The proxy is attached to that network *and* to the
 * default bridge; the installer is attached only to the internal network.
 * The installer therefore cannot reach anything except the proxy - not the
 * internet, not the host's services, not the metadata endpoint.
 *
 * @returns {Promise<{proxyUrl: string, cleanup: () => Promise<void>}>}
 */
export async function startEgressSandbox({
  dockerBin = 'docker',
  image,
  proxyImage = image,
  allowedHosts,
  runtimeDir,
  sandboxRoot = config.sandboxRoot,
  timeoutMs = 60_000,
  logger = appLogger,
  signal,
} = {}) {
  signal?.throwIfAborted();
  const network = sandboxName('stackscope-egress');
  const proxyContainer = sandboxName('stackscope-proxy');
  const upstreamNetwork = sandboxName('stackscope-proxy-net');
  // The sandbox root is on the backend's daemon-visible filesystem. Keep
  // the proxy key in a separate, private directory outside the checkout.
  await mkdir(sandboxRoot, { recursive: true, mode: 0o700 });
  const tlsRoot = await mkdtemp(path.join(sandboxRoot, 'registry-'));
  const proxyTls = path.join(tlsRoot, 'proxy');
  const keyPath = path.join(proxyTls, 'key.pem');
  const certPath = path.join(proxyTls, 'ca.pem');
  const cleanup = async () => {
    await runCommandRaw([dockerBin, 'rm', '-f', proxyContainer], { cwd: process.cwd(), env: dockerClientEnv(), timeoutMs: 5000 });
    await runCommandRaw([dockerBin, 'network', 'rm', network, upstreamNetwork], { cwd: process.cwd(), env: dockerClientEnv(), timeoutMs: 5000 });
    await rm(tlsRoot, { recursive: true, force: true });
  };

  try {
    await mkdir(proxyTls, { mode: 0o755 });
    const certificate = await runCommandRaw([
      'openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=StackScope dependency proxy',
      '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', `subjectAltName=${allowedHosts.map((host) => `DNS:${host}`).join(',')}`,
      '-keyout', keyPath, '-out', certPath,
    ], { cwd: tlsRoot, env: { PATH: process.env.PATH }, timeoutMs: 10_000, signal });
    if (certificate.exitCode !== 0) throw new Error('Could not create the dependency proxy certificate.');
    await Promise.all([chmod(keyPath, 0o444), chmod(certPath, 0o444)]);
  } catch {
    await rm(tlsRoot, { recursive: true, force: true });
    throw new ExecutionError('A registry TLS boundary could not be prepared.', DEPENDENCY_SETUP_UNSAFE);
  }

  const created = await runCommandRaw([dockerBin, 'network', 'create', '--internal', '--driver', 'bridge',
    '--opt', 'com.docker.network.bridge.gateway_mode_ipv4=isolated',
    '--opt', 'com.docker.network.bridge.gateway_mode_ipv6=isolated', network], {
    cwd: process.cwd(),
    env: dockerClientEnv(),
    timeoutMs,
    signal,
  });
  if (created.exitCode !== 0) {
    await cleanup();
    throw new ExecutionError(
      `An internal network for the dependency install could not be created: ${created.stderr.trim() || 'unknown error'}`,
      DEPENDENCY_SETUP_UNSAFE,
    );
  }

  const external = await runCommandRaw([dockerBin, 'network', 'create', '--driver', 'bridge', upstreamNetwork], {
    cwd: process.cwd(), env: dockerClientEnv(), timeoutMs, signal,
  });
  if (external.exitCode !== 0) {
    await cleanup();
    throw new ExecutionError('The dependency proxy network could not be created.', DEPENDENCY_SETUP_UNSAFE);
  }

  // The proxy container: our own code, mounted read-only, running as a
  // non-root user.
  const started = await runCommandRaw(
    [
      dockerBin,
      'run',
      '-d',
      '--pull=never',
      '--name',
      proxyContainer,
      '--user',
      'node',
      '--network',
      upstreamNetwork,
      '--network',
      network,
      '--read-only',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--memory',
      '256m',
      '--pids-limit',
      '64',
      '--cpus',
      '0.5',
      '--volume',
      `${runtimeDir}:/stackscope-runner:ro`,
      '--volume',
      `${proxyTls}:/stackscope-registry:ro`,
      '--env',
      `STACKSCOPE_ALLOWED_HOSTS=${allowedHosts.join(',')}`,
      proxyImage,
      'node',
      '--experimental-default-type=module',
      '/stackscope-runner/egress-proxy.js',
    ],
    { cwd: process.cwd(), env: dockerClientEnv(), timeoutMs, signal },
  );
  if (started.exitCode !== 0) {
    await cleanup();
    throw new ExecutionError(
      `The egress proxy could not be started: ${started.stderr.trim() || 'unknown error'}`,
      DEPENDENCY_SETUP_UNSAFE,
    );
  }

  const inspected = await runCommandRaw(
    [dockerBin, 'inspect', '--format', `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, proxyContainer],
    { cwd: process.cwd(), env: dockerClientEnv(), timeoutMs, signal },
  );
  const proxyIp = inspected.stdout.trim();
  if (inspected.exitCode !== 0 || !proxyIp) {
    await cleanup();
    throw new ExecutionError(
      'The egress proxy could not be reached. The install was not attempted.',
      DEPENDENCY_SETUP_UNSAFE,
    );
  }

  // Wait until egress-proxy.js has actually bound port 3128 so the installer
  // container does not hit ECONNREFUSED on its first registry request.
  const readyDeadline = Date.now() + Math.min(timeoutMs, 10_000);
  let proxyReady = false;
  while (Date.now() < readyDeadline) {
    signal?.throwIfAborted();
    const logs = await runCommandRaw(
      [dockerBin, 'logs', proxyContainer],
      { cwd: process.cwd(), env: dockerClientEnv(), timeoutMs: 2_000, signal },
    );
    if (`${logs.stdout}\n${logs.stderr}`.includes('egress proxy listening')) {
      proxyReady = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!proxyReady) {
    await cleanup();
    throw new ExecutionError(
      'The egress proxy did not become ready in time. The install was not attempted.',
      DEPENDENCY_SETUP_UNSAFE,
    );
  }

  logger.info({ network, proxyContainer }, 'the dependency egress sandbox is up');
  return {
    network,
    proxyContainer,
    proxyUrl: `http://${proxyIp}:3128`,
    certPath,
    cleanup,
  };
}

/**
 * Provision a checkout's dependencies.
 *
 * @param {object} options
 * @param {string} options.checkoutRoot  the checkout to install into
 * @param {object} options.plan          the resolved plan, with its install step
 * @param {object} [options.resolution]  the package-manager resolution
 * @returns {Promise<object>} the provisioning evidence
 */
export async function provisionDependencies({
  checkoutRoot,
  plan = null,
  resolution = null,
  sandboxRoot = config.sandboxRoot,
  timeoutMs = config.execution.setupTimeoutMs,
  runtime = RUNTIMES.DOCKER,
  image = config.execution.image,
  dockerBin = 'docker',
  logger = appLogger,
  allow = true,
  signal,
} = {}) {
  signal?.throwIfAborted();
  const startedAt = Date.now();
  const base = {
    packageManager: resolution?.family ?? null,
    packageManagerVersion: resolution?.version ?? null,
    lockfile: resolution?.lockfile ?? null,
    command: resolution?.install?.displayCommand ?? null,
    runtime: null,
    isolation: null,
    exitCode: null,
    durationMs: 0,
    output: '',
  };

  if (!allow) {
    return {
      ...base,
      status: 'skipped',
      reasonCode: 'DEPENDENCY_SETUP_DISABLED',
      message: 'Dependency installation was not attempted.',
      durationMs: Date.now() - startedAt,
    };
  }

  if (plan?.ecosystem === 'java') {
    return provisionMaven({
      checkoutRoot, plan, sandboxRoot, timeoutMs, runtime, dockerBin, logger, signal,
      image: image === config.execution.image ? config.execution.javaImage : image,
      proxyImage: config.execution.proxyImage,
      startedAt,
    });
  }

  if (!resolution?.ok || !resolution.install) {
    return {
      ...base,
      status: 'unsafe',
      reasonCode: resolution?.code ?? DEPENDENCY_SETUP_UNSAFE,
      message:
        resolution?.message ??
        'The package manager could not be determined, so the dependencies were not installed.',
      durationMs: Date.now() - startedAt,
    };
  }

  // A container runtime is not optional for an install. The host fallback is
  // never used here.
  if (!(await isRuntimeAvailable(runtime, { runtimeBin: dockerBin }))) {
    return {
      ...base,
      status: 'unsafe',
      reasonCode: DEPENDENCY_SETUP_UNSAFE,
      message:
        'No container runtime is available, so the dependencies cannot be installed in isolation. ' +
        'They were not installed.',
      durationMs: Date.now() - startedAt,
    };
  }

  let sandbox = null;
  try {
    const cacheDir = '/workspace/.stackscope-deps';
    const cacheEntry = await lstat(path.join(checkoutRoot, '.stackscope-deps')).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (cacheEntry) throw new ExecutionError('The repository contains a reserved dependency cache path.', DEPENDENCY_SETUP_UNSAFE);

    const allowedHosts = allowedHostsFrom(config.execution.allowedRegistries);

    sandbox = await startEgressSandbox({
      dockerBin,
      image,
      allowedHosts,
      runtimeDir: path.dirname(fileURLToPath(import.meta.url)),
      sandboxRoot,
      logger,
      signal,
    });

    const installEnv = filterInstallEnv(
      {
        ...packageManagerEnv(resolution.family, { cacheDir, proxyUrl: sandbox.proxyUrl }),
        HOME: '/tmp',
        COREPACK_HOME: `${cacheDir}/corepack`,
        COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
        NODE_EXTRA_CA_CERTS: '/stackscope-registry-ca.pem',
        NO_PROXY: '',
        no_proxy: '',
      },
    );

    const argv = [...resolution.install.command, ...resolution.install.args];
    const result = await runIsolated({
      argv, cwd: checkoutRoot, root: sandboxRoot, image, runtime, dockerBin,
      network: sandbox.network, env: installEnv, timeoutMs, signal,
      extraArgs: ['--dns=127.0.0.1', '--volume', `${sandbox.certPath}:/stackscope-registry-ca.pem:ro`],
    });

    const output = redactSecrets(`${result.stdout}\n${result.stderr}`).trim().slice(-8_000);

    if (result.timedOut) {
      return {
        ...base,
        status: 'failed',
        reasonCode: 'SETUP_TIMEOUT',
        message: `The dependency install exceeded the time limit of ${timeoutMs} ms.`,
        runtime,
        isolation: runtime,
        exitCode: result.exitCode,
        durationMs: Date.now() - startedAt,
        output,
      };
    }

    if (result.infrastructureError) throw new ExecutionError(
      'Docker could not run isolated dependency provisioning.', DEPENDENCY_SETUP_UNSAFE,
    );

    if (result.exitCode !== 0) {
      return {
        ...base,
        status: 'failed',
        reasonCode: 'SETUP_FAILED',
        message: `The dependency install failed with exit code ${result.exitCode}.`,
        runtime,
        isolation: runtime,
        exitCode: result.exitCode,
        durationMs: Date.now() - startedAt,
        output,
      };
    }

    return {
      ...base,
      status: 'installed',
      reasonCode: null,
      message: null,
      runtime,
      isolation: runtime,
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      output,
    };
  } catch (error) {
    return {
      ...base,
      status: 'unsafe',
      reasonCode: error?.code === DEPENDENCY_SETUP_UNSAFE ? DEPENDENCY_SETUP_UNSAFE : 'SETUP_FAILED',
      message:
        error?.code === DEPENDENCY_SETUP_UNSAFE
          ? error.message
          : `The dependency install could not be contained: ${error.message}`,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    if (sandbox) await sandbox.cleanup().catch(() => {});
  }
}

/** The Maven settings that route every request through the egress proxy. */
export function mavenProxySettings(proxyUrl) {
  const { hostname, port } = new URL(proxyUrl);
  return `<?xml version="1.0" encoding="UTF-8"?>
<settings xmlns="http://maven.apache.org/SETTINGS/1.2.0">
  <proxies>
    <proxy>
      <id>stackscope-egress</id>
      <active>true</active>
      <protocol>https</protocol>
      <host>${hostname}</host>
      <port>${port}</port>
    </proxy>
  </proxies>
</settings>
`;
}

/**
 * Provision a Maven project's plugins and dependencies.
 *
 * The same containment as the Node install: an internal network whose only
 * exit is the registry-checking proxy, a non-root container with no
 * capabilities and no application secrets, and a per-run cache inside the
 * workspace. Maven (a Java program) has its own trust store, so the proxy's
 * one-day CA is imported into a throwaway truststore that replaces the JVM
 * default for this one process - the installer therefore trusts nothing but
 * the proxy, which only forwards to the allowed registries.
 */
async function provisionMaven({
  checkoutRoot, plan, sandboxRoot, timeoutMs, runtime, image, proxyImage, dockerBin, logger, signal, startedAt,
}) {
  const base = {
    packageManager: 'maven',
    packageManagerVersion: null,
    lockfile: null,
    command: plan.install?.displayCommand ?? null,
    runtime: null,
    isolation: null,
    exitCode: null,
    durationMs: 0,
    output: '',
  };
  const unsafe = (message) => ({
    ...base, status: 'unsafe', reasonCode: DEPENDENCY_SETUP_UNSAFE, message,
    durationMs: Date.now() - startedAt,
  });

  if (!plan.install) return unsafe('The Maven plan has no provisioning step, so nothing was installed.');
  if (!(await isRuntimeAvailable(runtime, { runtimeBin: dockerBin }))) {
    return unsafe('No container runtime is available, so the Maven dependencies cannot be provisioned in isolation.');
  }

  let sandbox = null;
  let trustDir = null;
  try {
    for (const reserved of ['.stackscope-deps', '.mvn/extensions.xml']) {
      const entry = await lstat(path.join(checkoutRoot, reserved)).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (entry) {
        throw new ExecutionError(
          reserved === '.mvn/extensions.xml'
            ? '.mvn/extensions.xml loads third-party code into Maven; it cannot be contained, so nothing was provisioned.'
            : 'The repository contains a reserved dependency cache path.',
          DEPENDENCY_SETUP_UNSAFE,
        );
      }
    }

    const allowedHosts = allowedHostsFrom([...config.execution.allowedRegistries, ...MAVEN_REGISTRY_HOSTS]);
    sandbox = await startEgressSandbox({
      dockerBin, image, proxyImage, allowedHosts, runtimeDir: path.dirname(fileURLToPath(import.meta.url)),
      sandboxRoot, logger, signal,
    });

    // A private directory holding the truststore and the proxy settings.
    trustDir = await mkdtemp(path.join(sandboxRoot, 'mvn-trust-'));
    await chmod(trustDir, 0o755);
    await copyFile(sandbox.certPath, path.join(trustDir, 'ca.pem'));
    const trust = await runIsolated({
      argv: ['keytool', '-importcert', '-noprompt', '-alias', 'stackscope-proxy', '-file', '/workspace/ca.pem',
        '-keystore', '/workspace/truststore.p12', '-storetype', 'PKCS12', '-storepass', 'changeit'],
      cwd: trustDir, root: sandboxRoot, image, runtime, dockerBin, network: 'none',
      env: { HOME: '/tmp' }, timeoutMs: 60_000, signal,
      extraArgs: ['--entrypoint', ''],
    });
    if (trust.exitCode !== 0 || trust.infrastructureError) {
      throw new ExecutionError('The proxy truststore could not be created.', DEPENDENCY_SETUP_UNSAFE);
    }
    await writeFile(path.join(trustDir, 'settings.xml'), mavenProxySettings(sandbox.proxyUrl), { mode: 0o644 });

    const argv = [...plan.install.command, ...plan.install.args];
    const result = await runIsolated({
      argv, cwd: checkoutRoot, root: sandboxRoot, image, runtime, dockerBin,
      network: sandbox.network, timeoutMs, signal,
      env: filterInstallEnv({
        HOME: '/tmp',
        CI: '1',
        LANG: 'C.UTF-8',
        MAVEN_CONFIG: '/tmp/.m2',
        MAVEN_OPTS: '-Xmx384m -Djavax.net.ssl.trustStore=/stackscope-truststore.p12 -Djavax.net.ssl.trustStorePassword=changeit',
        MAVEN_ARGS: '-s /stackscope-settings.xml',
      }),
      extraArgs: [
        '--dns=127.0.0.1',
        '--volume', `${path.join(trustDir, 'truststore.p12')}:/stackscope-truststore.p12:ro`,
        '--volume', `${path.join(trustDir, 'settings.xml')}:/stackscope-settings.xml:ro`,
      ],
    });
    const output = redactSecrets(`${result.stdout}\n${result.stderr}`).trim().slice(-8_000);
    const evidence = {
      ...base, runtime, isolation: runtime, exitCode: result.exitCode,
      durationMs: Date.now() - startedAt, output, cache: MAVEN_LOCAL_REPOSITORY,
    };
    if (result.timedOut) {
      return { ...evidence, status: 'failed', reasonCode: 'SETUP_TIMEOUT',
        message: `The Maven dependency provisioning exceeded the time limit of ${timeoutMs} ms.` };
    }
    if (result.infrastructureError) {
      throw new ExecutionError('Docker could not run isolated Maven provisioning.', DEPENDENCY_SETUP_UNSAFE);
    }
    if (result.exitCode !== 0) {
      return { ...evidence, status: 'failed', reasonCode: 'SETUP_FAILED',
        message: `Maven dependency provisioning failed with exit code ${result.exitCode}.` };
    }
    return { ...evidence, status: 'installed', reasonCode: null, message: null };
  } catch (error) {
    return {
      ...base,
      status: 'unsafe',
      reasonCode: error?.code === DEPENDENCY_SETUP_UNSAFE ? DEPENDENCY_SETUP_UNSAFE : 'SETUP_FAILED',
      message: error?.code === DEPENDENCY_SETUP_UNSAFE
        ? error.message
        : `The Maven provisioning could not be contained: ${error.message}`,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    if (sandbox) await sandbox.cleanup().catch(() => {});
    if (trustDir) await rm(trustDir, { recursive: true, force: true }).catch(() => {});
  }
}

export default provisionDependencies;
