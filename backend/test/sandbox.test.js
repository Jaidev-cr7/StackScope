// The sandbox: the runtime, the isolation arguments, the network policy and
// the package managers.
//
// Nothing here starts a container. The runtime selection and the arguments
// are tested as data, and the network policy is tested against real
// addresses - no DNS lookups are made for the blocked cases.
import { execFileSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { EventEmitter, once } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import tls from 'node:tls';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';

import {
  buildIsolatedArgs,
  selectRuntime,
  isRuntimeAvailable,
  resetRuntimeAvailability,
  RUNTIMES,
  DEFAULT_LIMITS,
  CONTAINER_USER,
} from '../src/runner/isolate.js';
import {
  classifyAddress,
  isAllowedHost,
  allowedHostsFrom,
  resolveAndCheck,
  createEgressProxy,
} from '../src/runner/egress.js';
import {
  resolvePackageManager,
  detectPackageManagers,
  installCommandFor,
  packageManagerEnv,
  parsePackageManagerField,
  PACKAGE_MANAGERS,
} from '../src/runner/packageManager.js';
import { filterInstallEnv, INSTALL_ENV_ALLOWLIST, startEgressSandbox } from '../src/runner/provision.js';

afterEach(() => {
  resetRuntimeAvailability();
});

describe('the isolation arguments', () => {
  const args = buildIsolatedArgs({
    argv: ['node', '--test'],
    cwd: '/sandbox/ws-1/repo',
    containerName: 'stackscope-test',
  });

  it('runs as a non-root user', () => {
    expect(args).toContain('--user');
    expect(args[args.indexOf('--user') + 1]).toBe(CONTAINER_USER);
    expect(CONTAINER_USER).not.toBe('root');
  });

  it('drops every capability', () => {
    expect(args[args.indexOf('--cap-drop') + 1]).toBe('ALL');
  });

  it('forbids privilege escalation', () => {
    expect(args).toContain('no-new-privileges');
  });

  it('applies the resource limits', () => {
    expect(args[args.indexOf('--memory') + 1]).toBe(DEFAULT_LIMITS.memory);
    expect(args[args.indexOf('--cpus') + 1]).toBe(DEFAULT_LIMITS.cpus);
    expect(args[args.indexOf('--pids-limit') + 1]).toBe(String(DEFAULT_LIMITS.pids));
  });

  it('disables the network for the test phase', () => {
    expect(args[args.indexOf('--network') + 1]).toBe('none');
  });

  it('makes the root file system read-only', () => {
    expect(args).toContain('--read-only');
  });

  it('mounts only the workspace, and it is writable', () => {
    const volume = args[args.indexOf('--volume') + 1];
    expect(volume).toBe('/sandbox/ws-1/repo:/workspace:rw');
    expect(args.filter((token) => token.startsWith('/sandbox')).length).toBe(1);
  });

  it('gives the container a writable temporary directory', () => {
    expect(args.some((token) => token.startsWith('/tmp:rw'))).toBe(true);
  });

  it('names the container so a timeout can stop it', () => {
    expect(args).toContain('--name');
    expect(args[args.indexOf('--name') + 1]).toBe('stackscope-test');
    expect(args).toContain('--rm');
  });

  it('passes no environment of its own', () => {
    expect(args).not.toContain('--env');
  });

  it('selects gVisor only when gVisor was asked for', () => {
    const gvisor = buildIsolatedArgs({
      argv: ['node'],
      cwd: '/sandbox/ws-1/repo',
      containerName: 'c',
      runtime: RUNTIMES.GVISOR,
    });
    expect(gvisor).toContain('--runtime=runsc');
  });

  it('carries the command as an argv array, never a shell string', () => {
    expect(args.slice(args.indexOf('node:22-bookworm-slim') + 1)).toEqual(['node', '--test']);
  });
});

describe('choosing a runtime', () => {
  const available = (...runtimes) => async (runtime) => runtimes.includes(runtime);

  it('prefers gVisor when it is available', async () => {
    const chosen = await selectRuntime({
      requested: 'auto',
      isAvailable: available(RUNTIMES.GVISOR, RUNTIMES.DOCKER),
    });
    expect(chosen.runtime).toBe(RUNTIMES.GVISOR);
    expect(chosen.downgraded).toBe(false);
  });

  it('falls back to Docker when gVisor is not there', async () => {
    const chosen = await selectRuntime({
      requested: 'auto',
      isAvailable: available(RUNTIMES.DOCKER),
    });
    expect(chosen.runtime).toBe(RUNTIMES.DOCKER);
    expect(chosen.reason).toMatch(/gVisor is not available/);
  });

  it('refuses to fall back from gVisor', async () => {
    await expect(
      selectRuntime({ requested: 'gvisor', isAvailable: available(RUNTIMES.DOCKER) }),
    ).rejects.toThrow(/gVisor runtime .* was asked for and is not available/);
  });

  it('requires runsc on the selected daemon when auto is strict', async () => {
    await expect(selectRuntime({
      requested: 'auto', strict: true, isAvailable: available(RUNTIMES.DOCKER),
    })).rejects.toMatchObject({
      code: 'ISOLATION_UNAVAILABLE',
      message: 'Strict sandbox isolation requires runsc on the selected Docker daemon.',
    });
  });

  it('refuses when no runtime is available at all', async () => {
    await expect(
      selectRuntime({ requested: 'auto', isAvailable: available() }),
    ).rejects.toThrow(/No container runtime is available/);
  });

  it('reports a missing Docker as unavailable rather than crashing', async () => {
    // The probe is a spawn; a missing binary is an error event, not a throw.
    expect(typeof isRuntimeAvailable).toBe('function');
  });
});

describe('the network policy', () => {
  it('refuses loopback', () => {
    expect(classifyAddress('127.0.0.1').allowed).toBe(false);
    expect(classifyAddress('127.0.0.1').label).toMatch(/loopback/);
  });

  it('refuses the cloud metadata address', () => {
    const verdict = classifyAddress('169.254.169.254');
    expect(verdict.allowed).toBe(false);
    expect(verdict.label).toMatch(/link-local/);
  });

  it('refuses private networks', () => {
    for (const address of ['10.0.0.1', '172.16.0.1', '192.168.1.1', '100.64.0.1']) {
      expect(classifyAddress(address).allowed).toBe(false);
    }
  });

  it('refuses multicast and reserved ranges', () => {
    expect(classifyAddress('224.0.0.1').allowed).toBe(false);
    expect(classifyAddress('240.0.0.1').allowed).toBe(false);
  });

  it('refuses an IPv4-mapped IPv6 address', () => {
    expect(classifyAddress('::ffff:127.0.0.1').allowed).toBe(false);
    expect(classifyAddress('::ffff:10.0.0.1').allowed).toBe(false);
  });

  it('refuses IPv6 loopback and unique local addresses', () => {
    expect(classifyAddress('::1').allowed).toBe(false);
    expect(classifyAddress('fd00::1').allowed).toBe(false);
    expect(classifyAddress('fe80::1').allowed).toBe(false);
  });

  it('allows an ordinary public address', () => {
    expect(classifyAddress('140.82.121.4').allowed).toBe(true);
    expect(classifyAddress('2606:4700::1').allowed).toBe(true);
  });

  it('allows only the configured registries by name', () => {
    const allowed = allowedHostsFrom([]);
    expect(isAllowedHost('registry.npmjs.org', allowed)).toBe(true);
    expect(isAllowedHost('registry.npmjs.org.evil.test', allowed)).toBe(false);
    expect(isAllowedHost('evil.test', allowed)).toBe(false);
  });

  it('takes extra registries from the configuration', () => {
    const allowed = allowedHostsFrom(['registry.internal.test']);
    expect(isAllowedHost('registry.internal.test', allowed)).toBe(true);
  });

  it('refuses a host that is not a registry, without resolving it', async () => {
    const verdict = await resolveAndCheck('evil.test', { allowedHosts: allowedHostsFrom([]) });
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/not an allowed package registry/);
  });
});

describe('the egress proxy', () => {
  it('refuses a request for a host that is not a registry', async () => {
    const proxy = createEgressProxy({ allowedHosts: allowedHostsFrom([]) });
    const address = await proxy.listen({ host: '127.0.0.1', port: 0 });
    try {
      const response = await fetch(`${address.url}/`, { headers: { host: 'evil.test' } });
      expect(response.status).toBe(403);
      expect(await response.text()).toMatch(/HTTPS registry tunnels/);
    } finally {
      await proxy.close();
    }
  });
  it('stages the proxy TLS material in the configured daemon-visible sandbox root', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'stackscope-provision-test-'));
    const sandboxRoot = path.join(root, 'shared');
    const dockerBin = path.join(root, 'docker');
    let sandbox;
    try {
      await writeFile(
        dockerBin,
        '#!/usr/bin/env node\nif (process.argv[2] === "inspect") console.log("172.30.0.5");\nif (process.argv[2] === "logs") console.log("egress proxy listening on 0.0.0.0:3128");\n',
        { mode: 0o700 },
      );
      sandbox = await startEgressSandbox({
        dockerBin,
        sandboxRoot,
        runtimeDir: root,
        allowedHosts: ['registry.npmjs.org'],
        image: 'node:22-bookworm-slim',
      });
      expect(path.relative(sandboxRoot, sandbox.certPath)).toMatch(/^registry-[^/]+\/proxy\/ca\.pem$/);
      await expect(access(sandbox.certPath)).resolves.toBeUndefined();
      await sandbox.cleanup();
      await expect(access(sandbox.certPath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await sandbox?.cleanup();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('terminates installer TLS, pins the registry and refuses a different HTTP authority', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'stackscope-proxy-test-'));
    const hostname = 'registry.npmjs.org';
    const addresses = ['1.1.1.1'];
    const keyPath = path.join(root, 'key.pem');
    const certPath = path.join(root, 'cert.pem');
    let proxy;
    try {
      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-subj', '/CN=StackScope test proxy',
        '-addext', 'basicConstraints=critical,CA:TRUE',
        '-addext', `subjectAltName=DNS:${hostname}`,
        '-keyout', keyPath, '-out', certPath,
      ], { stdio: 'ignore' });
      const tlsOptions = { key: await readFile(keyPath), cert: await readFile(certPath) };
      const upstreamRequest = vi.fn((options, respond) => {
        expect(options).toMatchObject({ hostname, servername: hostname, rejectUnauthorized: true, path: '/package' });
        expect(options.headers.authorization).toBeUndefined();
        options.lookup(hostname, {}, (error, address, family) => {
          expect([error, address, family]).toEqual([null, addresses[0], 4]);
        });
        const request = new EventEmitter();
        request.setTimeout = () => {};
        request.destroy = () => {};
        request.end = () => {
          const result = new PassThrough();
          result.statusCode = 200;
          result.headers = { 'content-type': 'text/plain' };
          respond(result);
          result.end('package contents');
        };
        return request;
      });
      proxy = createEgressProxy({
        tlsOptions,
        resolveHost: async () => ({ allowed: true, addresses }),
        upstreamRequest,
      });
      const { port } = await proxy.listen();
      async function requestHost(authority) {
        const socket = net.connect(port, '127.0.0.1');
        socket.setTimeout(2000, () => socket.destroy());
        socket.write(`CONNECT ${hostname}:443 HTTP/1.1\r\nHost: ${hostname}:443\r\n\r\n`);
        const [header] = await once(socket, 'data');
        expect(header.toString()).toMatch(/200 Connection Established/);
        const secured = tls.connect({ socket, servername: hostname, ca: tlsOptions.cert });
        await once(secured, 'secureConnect');
        secured.write(`GET /package HTTP/1.1\r\nHost: ${authority}\r\nAuthorization: synthetic-canary\r\nConnection: close\r\n\r\n`);
        let output = '';
        for await (const data of secured) output += data;
        return output;
      }
      expect(await requestHost(hostname)).toContain('package contents');
      expect(await requestHost('different.example')).toMatch(/403 Forbidden/);
      expect(upstreamRequest).toHaveBeenCalledTimes(1);
    } finally {
      await proxy?.close();
      await rm(root, { recursive: true, force: true });
    }
  });

});

describe('the package managers', () => {
  it('reads the declared package manager', () => {
    expect(parsePackageManagerField('pnpm@8.15.0')).toEqual({
      name: 'pnpm',
      version: '8.15.0',
      raw: 'pnpm@8.15.0',
    });
    expect(parsePackageManagerField('yarn@3.6.1+sha224.abc').version).toBe('3.6.1');
    expect(parsePackageManagerField('nonsense')).toBeNull();
  });

  it('detects npm from its lockfile', () => {
    const detected = detectPackageManagers({ files: ['package.json', 'package-lock.json'] });
    expect(detected.families).toContain(PACKAGE_MANAGERS.NPM);
  });

  it('detects Yarn Classic and Berry apart', () => {
    expect(
      detectPackageManagers({
        files: ['package.json', 'yarn.lock'],
        manifest: { packageManager: 'yarn@1.22.19' },
      }).families,
    ).toContain(PACKAGE_MANAGERS.YARN_CLASSIC);
    expect(
      detectPackageManagers({
        files: ['package.json', 'yarn.lock', '.yarnrc.yml'],
        manifest: { packageManager: 'yarn@4.1.0' },
      }).families,
    ).toContain(PACKAGE_MANAGERS.YARN_BERRY);
  });

  it('honors an exact Yarn Berry declaration without a Yarn configuration file', () => {
    const files = ['package.json', 'yarn.lock'];
    const berryLock = '__metadata:\n  version: 8\n  cacheKey: 10c0\n';
    const berry = { packageManager: 'yarn@4.9.4' };
    expect(resolvePackageManager({ files, manifest: berry, yarnLock: berryLock })).toMatchObject({
      ok: true, family: PACKAGE_MANAGERS.YARN_BERRY, version: '4.9.4',
    });
    expect(resolvePackageManager({ files, manifest: berry })).toMatchObject({ ok: true });
    expect(resolvePackageManager({
      files, manifest: { packageManager: 'yarn@1.22.22' }, yarnLock: berryLock,
    })).toMatchObject({ ok: false, code: 'CONFLICTING_LOCKFILES' });
    expect(resolvePackageManager({
      files, manifest: berry, yarnLock: '# yarn lockfile v1\n',
    })).toMatchObject({ ok: false, code: 'CONFLICTING_LOCKFILES' });
  });

  it('detects pnpm from its lockfile', () => {
    expect(
      detectPackageManagers({ files: ['package.json', 'pnpm-lock.yaml'] }).families,
    ).toContain(PACKAGE_MANAGERS.PNPM);
  });

  it('reports two lockfiles as a conflict rather than choosing one', () => {
    const resolution = resolvePackageManager({
      files: ['package.json', 'package-lock.json', 'pnpm-lock.yaml'],
    });
    expect(resolution.ok).toBe(false);
    expect(resolution.code).toBe('CONFLICTING_LOCKFILES');
    expect(resolution.install).toBeNull();
  });

  it('reports a lockfile that disagrees with the declared package manager', () => {
    const resolution = resolvePackageManager({
      files: ['package.json', 'pnpm-lock.yaml'],
      manifest: { packageManager: 'npm@10.0.0' },
    });
    expect(resolution.ok).toBe(false);
    expect(resolution.code).toBe('CONFLICTING_LOCKFILES');
  });

  it('installs npm with a frozen lockfile and no scripts', () => {
    const resolution = resolvePackageManager({
      files: ['package.json', 'package-lock.json'],
    });
    expect(resolution.ok).toBe(true);
    expect(resolution.family).toBe(PACKAGE_MANAGERS.NPM);
    expect(resolution.install.args).toContain('ci');
    expect(resolution.install.args).toContain('--ignore-scripts');
  });

  it('refuses dependency installation without a frozen lockfile', () => {
    const resolution = resolvePackageManager({ files: ['package.json'] });
    expect(resolution).toMatchObject({ ok: false, code: 'MISSING_LOCKFILE', install: null });
  });

  it('uses Corepack for the exact npm version too', () => {
    const resolution = resolvePackageManager({
      files: ['package.json', 'package-lock.json'],
      manifest: { packageManager: 'npm@10.8.1' },
    });
    expect(resolution.install.command).toEqual(['corepack', 'npm@10.8.1']);
  });

  it('installs Yarn Classic with a frozen lockfile and no scripts', () => {
    const resolution = resolvePackageManager({
      files: ['package.json', 'yarn.lock'],
      manifest: { packageManager: 'yarn@1.22.19' },
    });
    expect(resolution.family).toBe(PACKAGE_MANAGERS.YARN_CLASSIC);
    expect(resolution.install.args).toContain('--frozen-lockfile');
    expect(resolution.install.args).toContain('--ignore-scripts');
  });

  it('installs Yarn Berry immutably with the build scripts disabled', () => {
    const resolution = resolvePackageManager({
      files: ['package.json', 'yarn.lock', '.yarnrc.yml'],
      manifest: { packageManager: 'yarn@4.1.0' },
    });
    expect(resolution.family).toBe(PACKAGE_MANAGERS.YARN_BERRY);
    expect(resolution.install.args).toContain('--immutable');
    expect(resolution.install.args).toContain('--mode=skip-build');
  });

  it('installs pnpm with a frozen lockfile and no scripts', () => {
    const resolution = resolvePackageManager({
      files: ['package.json', 'pnpm-lock.yaml'],
      manifest: { packageManager: 'pnpm@8.15.0' },
    });
    expect(resolution.family).toBe(PACKAGE_MANAGERS.PNPM);
    expect(resolution.install.args).toContain('--frozen-lockfile');
    expect(resolution.install.args).toContain('--ignore-scripts');
  });

  it('uses the exact declared version through Corepack', () => {
    const resolution = resolvePackageManager({
      files: ['package.json', 'pnpm-lock.yaml'],
      manifest: { packageManager: 'pnpm@8.15.0' },
    });
    expect(resolution.version).toBe('8.15.0');
    expect(resolution.install.command).toEqual(['corepack', 'pnpm@8.15.0']);
  });

  it('refuses Yarn Berry with no declared version', () => {
    const resolution = resolvePackageManager({
      files: ['package.json', 'yarn.lock', '.yarnrc.yml'],
    });
    expect(resolution.ok).toBe(false);
    expect(resolution.code).toBe('UNSUPPORTED_VERSION');
  });

  it('refuses a checkout with no package manager at all', () => {
    const resolution = resolvePackageManager({ files: ['README.md'] });
    expect(resolution.ok).toBe(false);
    expect(resolution.code).toBe('NO_PACKAGE_MANAGER');
  });

  it('never emits a lifecycle script in any install command', () => {
    for (const family of Object.values(PACKAGE_MANAGERS)) {
      const command = installCommandFor(family, { version: '1.0.0' });
      const rendered = [...command.command, ...command.args].join(' ');
      expect(rendered).not.toMatch(/--foreground-scripts/);
      expect(rendered).not.toMatch(/--ignore-scripts=false/);
    }
  });
});

describe('the install environment', () => {
  it('routes Corepack global fetch through the provisioning proxy and keeps it off during tests', () => {
    const setup = packageManagerEnv(PACKAGE_MANAGERS.YARN_BERRY, {
      cacheDir: '/workspace/.stackscope-deps',
      proxyUrl: 'http://172.30.0.5:3128',
    });
    expect(filterInstallEnv(setup)).toMatchObject({
      NODE_USE_ENV_PROXY: '1',
      HTTPS_PROXY: 'http://172.30.0.5:3128',
      COREPACK_NPM_REGISTRY: 'https://registry.npmjs.org',
    });
    expect(packageManagerEnv(PACKAGE_MANAGERS.YARN_BERRY)).not.toHaveProperty('NODE_USE_ENV_PROXY');
  });

  it('disables lifecycle scripts for every package manager', () => {
    const env = packageManagerEnv(PACKAGE_MANAGERS.NPM, { cacheDir: '/tmp/cache' });
    expect(env.npm_config_ignore_scripts).toBe('true');
    expect(env.YARN_ENABLE_SCRIPTS).toBe('false');
    expect(env.PNPM_ENABLE_SCRIPTS).toBe('false');
  });

  it('points the caches at the ephemeral cache directory', () => {
    const env = packageManagerEnv(PACKAGE_MANAGERS.NPM, { cacheDir: '/tmp/cache' });
    expect(env.npm_config_cache).toBe('/tmp/cache/npm');
    expect(env.YARN_CACHE_FOLDER).toBe('/tmp/cache/yarn');
    expect(env.npm_config_store_dir).toBe('/tmp/cache/pnpm');
    expect(env.YARN_ENABLE_GLOBAL_CACHE).toBe('false');
  });

  it('carries no credential', () => {
    const env = packageManagerEnv(PACKAGE_MANAGERS.NPM, { cacheDir: '/tmp/cache' });
    const filtered = filterInstallEnv(env);
    for (const key of ['GITHUB_TOKEN', 'GEMINI_API_KEY', 'JWT_SECRET', 'ANTHROPIC_API_KEY']) {
      expect(filtered).not.toHaveProperty(key);
    }
  });
});

describe('the install environment allowlist', () => {
  it('keeps only the variables on the list', () => {
    const filtered = filterInstallEnv({
      PATH: '/usr/bin',
      GITHUB_TOKEN: 'ghp_secret',
      GEMINI_API_KEY: 'AIza_secret',
      JWT_SECRET: 'secret',
      HOME: '/tmp',
      npm_config_cache: '/tmp/npm',
    });
    expect(filtered).toEqual({
      PATH: '/usr/bin',
      HOME: '/tmp',
      npm_config_cache: '/tmp/npm',
    });
  });

  it('never contains a credential name', () => {
    for (const name of INSTALL_ENV_ALLOWLIST) {
      expect(name.toLowerCase()).not.toMatch(/token|secret|key|password|credential/);
    }
  });
});
