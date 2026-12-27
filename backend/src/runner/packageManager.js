// Package managers.
//
// A JavaScript project declares its package manager in one of three ways,
// and this module reads all three:
//
//   - the `packageManager` field in package.json
//     (`"packageManager": "pnpm@8.15.0"`), which is what Corepack reads;
//   - a lockfile: `package-lock.json` (npm), `yarn.lock` (yarn),
//     `pnpm-lock.yaml` (pnpm);
//   - a Corepack configuration file.
//
// The rules:
//
//   1. **The version is exact.** When the project declares one, that version
//      is used. Nothing ever resolves to "the latest version": an install
//      that silently uses a different package manager than the project
//      expects produces a different tree and a different test result.
//   2. **The lockfile decides the family.** A project with a `pnpm-lock.yaml`
//      is a pnpm project even if the `packageManager` field says otherwise;
//      a conflict is reported rather than resolved by guessing.
//   3. **Lifecycle scripts never run.** Every install command disables them.
//      An install that runs `postinstall` runs arbitrary repository code
//      before a single test has run.
//
// The install command is an argv array, like every other command this
// application runs.
import path from 'node:path';

/** The package managers this module knows about. */
export const PACKAGE_MANAGERS = Object.freeze({
  NPM: 'npm',
  YARN_CLASSIC: 'yarn-classic',
  YARN_BERRY: 'yarn-berry',
  PNPM: 'pnpm',
});

/** The lockfile each family uses. */
export const LOCKFILES = Object.freeze({
  npm: 'package-lock.json',
  'yarn-classic': 'yarn.lock',
  'yarn-berry': 'yarn.lock',
  pnpm: 'pnpm-lock.yaml',
});

/** The binaries each family uses. */
export const BINARIES = Object.freeze({
  npm: 'npm',
  'yarn-classic': 'yarn',
  'yarn-berry': 'yarn',
  pnpm: 'pnpm',
});

/**
 * Parse the `packageManager` field.
 *
 * The format is `<name>@<version>`, optionally with a hash:
 * `"packageManager": "yarn@3.6.1+sha224.abc"`.
 */
export function parsePackageManagerField(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  // The version stops at the `+` that begins the integrity hash:
  // `yarn@3.6.1+sha224.abc` declares the version `3.6.1`.
  const match = /^(npm|yarn|pnpm)@(\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?)(?:\+sha(?:224|256|384|512)\.[a-f0-9]+)?$/i.exec(trimmed);
  if (!match) return null;
  return { name: match[1], version: match[2], raw: trimmed };
}

/** The yarn major version decides between Classic and Berry. */
function yarnFamily(version) {
  if (!version) return null;
  const major = Number.parseInt(String(version).split('.')[0], 10);
  if (!Number.isFinite(major)) return null;
  return major >= 2 ? PACKAGE_MANAGERS.YARN_BERRY : PACKAGE_MANAGERS.YARN_CLASSIC;
}

/**
 * Which package managers does this checkout look like?
 *
 * @param {object} ctx
 * @param {string[]} ctx.files        repository-relative paths
 * @param {object} [ctx.manifest]     the parsed package.json
 * @returns {{families: string[], lockfiles: string[], conflicts: string[]}}
 */
export function detectPackageManagers({ files = [], manifest = null, yarnLock = null, yarnrc = null } = {}) {
  const set = new Set(files.map((entry) => String(entry).replace(/\\/g, '/')));

  // The lockfiles that are present, by the manager that owns them.
  const lockfiles = [];
  if (set.has('package-lock.json') || set.has('npm-shrinkwrap.json')) lockfiles.push('npm');
  if (set.has('yarn.lock')) lockfiles.push('yarn');
  if (set.has('pnpm-lock.yaml')) lockfiles.push('pnpm');

  const hasBerryConfig = set.has('.yarnrc.yml');
  const hasYarnPluginsDir =
    set.has('.yarn/plugins') ||
    [...set].some(
      (entry) =>
        entry.startsWith('.yarn/plugins/') ||
        entry.endsWith('/.yarn/plugins') ||
        entry.includes('/.yarn/plugins/'),
    );
  const hasYarnrcPlugins = /^\s*plugins\s*:/m.test(String(yarnrc ?? ''));
  const hasUnsafeYarnPlugins = hasYarnPluginsDir || hasYarnrcPlugins;

  const lockText = String(yarnLock ?? '');
  let yarnLockFamily = null;
  if (/^__metadata:\s*$/m.test(lockText)) yarnLockFamily = PACKAGE_MANAGERS.YARN_BERRY;
  else if (/^# yarn lockfile v1\s*$/m.test(lockText)) yarnLockFamily = PACKAGE_MANAGERS.YARN_CLASSIC;

  const declared = parsePackageManagerField(manifest?.packageManager ?? null);

  // More than one lockfile is a genuine conflict: the tree that results
  // depends on which one the developer happened to run last, and the two
  // installations are not interchangeable.
  const conflicts = [];
  if (lockfiles.length > 1) {
    const labelFor = (name) => LOCKFILES[name] ?? (name === 'yarn' ? 'yarn.lock' : name);
    conflicts.push(
      `the checkout has more than one lockfile (${lockfiles.map(labelFor).join(', ')}), ` +
        'so the package manager it uses cannot be determined',
    );
  }
  if (hasUnsafeYarnPlugins) {
    conflicts.push(
      'the checkout configures Yarn Berry plugins (.yarn/plugins or .yarnrc.yml plugins), ' +
        'which cannot be executed safely during dependency provisioning',
    );
  }

  // The family the declaration names, when it names one.
  const declaredFamily = declared
    ? declared.name === 'yarn'
      ? (yarnFamily(declared.version) ?? PACKAGE_MANAGERS.YARN_CLASSIC)
      : declared.name === 'npm'
        ? PACKAGE_MANAGERS.NPM
        : declared.name === 'pnpm'
          ? PACKAGE_MANAGERS.PNPM
          : null
    : null;

  // The family the lockfile implies.
  const lockfileFamily =
    lockfiles.length === 1
      ? lockfiles[0] === 'yarn'
        ? yarnLockFamily ?? (hasBerryConfig
          ? PACKAGE_MANAGERS.YARN_BERRY
          : declared?.name === 'yarn' ? declaredFamily : PACKAGE_MANAGERS.YARN_CLASSIC)
        : lockfiles[0] === 'npm'
          ? PACKAGE_MANAGERS.NPM
          : PACKAGE_MANAGERS.PNPM
      : null;

  return {
    lockfiles,
    conflicts,
    declared,
    declaredFamily,
    lockfileFamily,
    hasBerryConfig,
    hasUnsafeYarnPlugins,
    // A manifest with no lockfile at all is an npm project: `npm install`
    // works without a lockfile, and nothing else does.
    families: lockfileFamily
      ? [lockfileFamily]
      : declaredFamily
        ? [declaredFamily]
        : set.has('package.json')
          ? [PACKAGE_MANAGERS.NPM]
          : [],
  };
}

/**
 * The install command for a package manager.
 *
 * Every one of them disables lifecycle scripts. The arguments differ only in
 * how each tool is told to do that.
 */
export function installCommandFor(family, { version = null, useCorepack = false } = {}) {
  switch (family) {
    case PACKAGE_MANAGERS.NPM:
      return {
        command: useCorepack && version ? ['corepack', `npm@${version}`] : ['npm'],
        args: ['ci', '--ignore-scripts', '--no-audit', '--no-fund'],
        displayCommand: 'npm ci --ignore-scripts',
        frozen: true,
      };

    case PACKAGE_MANAGERS.YARN_CLASSIC:
      return {
        command: useCorepack && version ? ['corepack', `yarn@${version}`] : ['yarn'],
        args: ['install', '--frozen-lockfile', '--ignore-scripts', '--non-interactive'],
        displayCommand: 'yarn install --frozen-lockfile --ignore-scripts',
        frozen: true,
      };

    case PACKAGE_MANAGERS.YARN_BERRY:
      return {
        // `--mode=skip-build` is Berry's own way of not running the build
        // scripts of the dependencies; `YARN_ENABLE_SCRIPTS=false` covers the
        // versions that predate it.
        command: useCorepack && version ? ['corepack', `yarn@${version}`] : ['yarn'],
        args: ['install', '--immutable', '--mode=skip-build'],
        displayCommand: 'yarn install --immutable --mode=skip-build',
        frozen: true,
      };

    case PACKAGE_MANAGERS.PNPM:
      return {
        command: useCorepack && version ? ['corepack', `pnpm@${version}`] : ['pnpm'],
        args: ['install', '--frozen-lockfile', '--ignore-scripts'],
        displayCommand: 'pnpm install --frozen-lockfile --ignore-scripts',
        frozen: true,
      };

    default:
      return null;
  }
}

/**
 * The npm install command, which differs when there is no lockfile.
 *
 * `npm ci` requires a lockfile and refuses to work without one, so a project
 * without one gets `npm install` - still with the scripts disabled.
 */
export function npmInstallCommand({ hasLockfile }) {
  if (hasLockfile) {
    return {
      command: ['npm'],
      args: ['ci', '--ignore-scripts', '--no-audit', '--no-fund'],
      displayCommand: 'npm ci --ignore-scripts',
      frozen: true,
    };
  }
  return {
    command: ['npm'],
    args: ['install', '--ignore-scripts', '--no-audit', '--no-fund'],
    displayCommand: 'npm install --ignore-scripts',
    frozen: false,
  };
}

/**
 * Work out which package manager a checkout uses, and what its install
 * command is.
 *
 * @param {object} ctx
 * @param {string[]} ctx.files
 * @param {object} [ctx.manifest]
 * @returns {object} the resolution
 */
export function resolvePackageManager({ files = [], manifest = null, yarnLock = null, yarnrc = null } = {}) {
  const detected = detectPackageManagers({ files, manifest, yarnLock, yarnrc });

  if (detected.conflicts.length > 0) {
    return {
      ok: false,
      code: detected.lockfiles.length > 1 ? 'CONFLICTING_LOCKFILES' : 'UNSAFE_YARN_PLUGINS',
      message: detected.conflicts[0],
      family: null,
      version: null,
      install: null,
      lockfile: null,
      detected,
    };
  }

  let family = detected.families[0] ?? null;
  let version = detected.declared?.version ?? null;
  let useCorepack = false;
  const declaredVersion = detected.declared?.raw.split('@').at(-1);

  if (detected.declared) {
    const declaredFamily = detected.declaredFamily;

    if (declaredFamily && family && declaredFamily !== family) {
      // The declaration and the lockfile disagree. That is a reportable
      // conflict, not something to resolve by preferring one of them.
      return {
        ok: false,
        code: 'CONFLICTING_LOCKFILES',
        message:
          `package.json declares "${detected.declared.name}" but the checkout has a ` +
          `${LOCKFILES[family]} lockfile, so the package manager cannot be determined.`,
        family: null,
        version: null,
        install: null,
        lockfile: null,
        detected,
      };
    }
    family = family ?? declaredFamily;
    // A declared version is used exactly. Corepack is what fetches it.
    useCorepack = true;
  }

  if (!family) {
    return {
      ok: false,
      code: 'NO_PACKAGE_MANAGER',
      message:
        'The checkout has no package-lock.json, yarn.lock or pnpm-lock.yaml, so there is no ' +
        'package manager to install with.',
      family: null,
      version: null,
      install: null,
      lockfile: null,
      detected,
    };
  }

  if (family === PACKAGE_MANAGERS.YARN_BERRY && !version) {
    // Berry without a declared version: Corepack cannot fetch "the latest
    // Berry", and picking one would change the tree.
    return {
      ok: false,
      code: 'UNSUPPORTED_VERSION',
      message:
        'The checkout uses Yarn Berry but does not declare a version in the "packageManager" ' +
        'field of package.json, so an exact Yarn version cannot be selected.',
      family,
      version: null,
      install: null,
      lockfile: LOCKFILES[family],
      detected,
    };
  }

  const lockfile = family === PACKAGE_MANAGERS.NPM && files.includes('npm-shrinkwrap.json')
    ? 'npm-shrinkwrap.json'
    : LOCKFILES[family];
  if ((manifest?.packageManager && !detected.declared) ||
      (family === PACKAGE_MANAGERS.PNPM && !version)) {
    return {
      ok: false, code: 'UNSUPPORTED_VERSION',
      message: 'Declare a supported package manager and its exact version in package.json.',
      family, version, install: null, lockfile, detected,
    };
  }
  if (!detected.lockfiles.length) {
    return {
      ok: false, code: 'MISSING_LOCKFILE',
      message: `Dependency installation requires a checked-in ${lockfile}.`,
      family, version, install: null, lockfile, detected,
    };
  }
  const install = installCommandFor(family, { version: declaredVersion, useCorepack });

  return {
    ok: true,
    code: null,
    message: null,
    family,
    version,
    install,
    lockfile,
    corepack: useCorepack,
    detected,
  };
}

/**
 * The environment a package manager needs to install without running any
 * lifecycle script, and without any of this application's credentials.
 */
export function packageManagerEnv(family, { cacheDir, proxyUrl = null } = {}) {
  const env = {
    CI: '1',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    // Belt and braces: npm honours this too, so an `npm ci` cannot be
    // tricked into running a script by a different flag.
    npm_config_ignore_scripts: 'true',
    YARN_ENABLE_SCRIPTS: 'false',
    PNPM_ENABLE_SCRIPTS: 'false',
  };

  if (cacheDir) {
    // The cache is per-run and ephemeral: a shared cache is a channel
    // between two different repositories, and a poisoned cache entry would
    // affect every later run.
    env.npm_config_cache = path.join(cacheDir, 'npm');
    env.YARN_IGNORE_PATH = '1';
    env.YARN_CACHE_FOLDER = path.join(cacheDir, 'yarn');
    env.YARN_ENABLE_GLOBAL_CACHE = 'false';
    env.npm_config_store_dir = path.join(cacheDir, 'pnpm');
    env.XDG_CACHE_HOME = cacheDir;
  }

  if (proxyUrl) {
    // Corepack uses the Node global fetch. It needs explicit opt-in to the
    // runtime proxy, unlike npm's package downloader.
    env.NODE_USE_ENV_PROXY = '1';
    env.COREPACK_NPM_REGISTRY = 'https://registry.npmjs.org';
    env.HTTP_PROXY = proxyUrl;
    env.HTTPS_PROXY = proxyUrl;
    env.http_proxy = proxyUrl;
    env.https_proxy = proxyUrl;
    env.npm_config_proxy = proxyUrl;
    env.npm_config_https_proxy = proxyUrl;
    env.YARN_HTTPS_PROXY = proxyUrl;
    env.no_proxy = 'localhost,127.0.0.1';
  }

  return env;
}

export default resolvePackageManager;
