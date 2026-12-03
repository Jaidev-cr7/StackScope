// A content-based fingerprint of a checkout, and the cache key built on it.
//
// The problem this fixes: the replay cache used to fingerprint a checkout by
// the *list* of its file names. Two checkouts with the same names and
// different contents therefore shared a cache entry, so a recording made
// against one version of a file could be replayed for another. The list is
// not the repository; the bytes are.
//
// The fingerprint is a SHA-256 over a canonical, sorted listing of every
// file's path, mode, size and content hash. It is:
//
//   - **Deterministic.** The same bytes in the same tree give the same
//     fingerprint on any machine, in any order of traversal.
//   - **Content-sensitive.** Renaming a file, editing it, adding one or
//     deleting one all change the fingerprint.
//   - **Bounded.** Symlinks that point outside the repository are not
//     followed, and the excluded paths are listed explicitly rather than
//     implied.
//   - **Honest.** If the tree changes *while* it is being hashed, the
//     fingerprint is reported as unstable and the caller is told not to
//     cache anything against it.
//
// The version below is part of the cache key. A change to the algorithm
// changes the version, and entries written by an older version are rejected
// rather than reused - they were computed over a different thing.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';

import { stripAnsi } from '../analysis/logNormalize.js';

/** The algorithm version. Part of every cache key. */
export const FINGERPRINT_ALGORITHM = 'sha256-tree-v3';

/** The cache namespace. Entries from an older namespace are rejected. */
export const CACHE_NAMESPACE = 'v3';

/** The separator between the parts of one fingerprint line. */
const SEP = String.fromCharCode(0);

/**
 * The paths that are not part of the repository's identity.
 *
 * They are excluded explicitly, not by a pattern that happens to catch them.
 * A build output directory is not source; a dependency tree is not source;
 * a version-control directory is not source. Excluding them keeps the
 * fingerprint stable across an install and cheap to compute.
 */
export const EXCLUDED_DIRECTORIES = Object.freeze([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.pnpm-store',
  '.cache',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'target',
  '.gradle',
  '.m2',
  '.idea',
  '.vscode',
  '.stackscope',
]);

/** Files that are never part of the identity, by name. */
export const EXCLUDED_FILE_NAMES = Object.freeze(['.DS_Store', 'Thumbs.db']);

/**
 * Files whose *contents* are not part of the identity.
 *
 * A log is derived output, not source: including it would make the
 * fingerprint change every time the project was run.
 */
export const EXCLUDED_FILE_SUFFIXES = Object.freeze(['.pyc', '.pyo', '.swp']);

/** The largest file that is hashed. Anything bigger makes the tree unstable. */
export const MAX_HASHED_FILE_BYTES = 64 * 1024 * 1024;

function isExcludedDirectory(name) {
  return EXCLUDED_DIRECTORIES.includes(name);
}

function isExcludedFile(relativePath) {
  const base = path.posix.basename(relativePath);
  if (EXCLUDED_FILE_NAMES.includes(base)) return true;
  return EXCLUDED_FILE_SUFFIXES.some((suffix) => base.endsWith(suffix));
}

/**
 * Hash one file's contents, streaming.
 *
 * The file is read rather than loaded, so a large file does not have to fit
 * in memory all at once.
 */
function sameIdentity(before, after) {
  return ['dev', 'ino', 'mode', 'size', 'mtimeNs', 'ctimeNs']
    .every((key) => before[key] === after[key]);
}

async function hashFile(root, absolute, before) {
  const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const openedPath = process.platform === 'linux' ? `/proc/self/fd/${file.fd}` : absolute;
    if (!isInside(root, await realpath(openedPath)) || !sameIdentity(before, await file.stat({ bigint: true }))) {
      throw new Error('file changed before it could be read');
    }
    const hash = createHash('sha256');
    const stream = file.createReadStream({ autoClose: false, end: Number(before.size) });
    for await (const chunk of stream) hash.update(chunk);
    if (!sameIdentity(before, await file.stat({ bigint: true }))) {
      throw new Error('file changed while it was read');
    }
    return hash.digest('hex');
  } finally {
    await file.close();
  }
}

/** Stream a snapshot of repository files and re-check every visited entry. */
export async function fingerprintRepository(root, {
  installation = false,
  preInstall = false,
  preservedPaths = [],
} = {}) {
  const entries = [];
  const inspected = new Map();
  const preserved = new Set(preservedPaths);
  let bytes = 0;

  async function walk(realRoot, directory, prefix) {
    if (await realpath(directory) !== directory) throw new Error('directory identity changed');
    inspected.set(directory, await lstat(directory, { bigint: true }));
    const listing = await readdir(directory);

    for (const name of listing.sort()) {
      const relative = prefix ? `${prefix}/${name}` : name;
      const absolute = path.join(directory, name);
      const info = await lstat(absolute, { bigint: true });
      const generated = ['node_modules', '.stackscope-deps'].includes(name) ||
        ['.yarn/install-state.gz', '.pnp.cjs', '.pnp.loader.mjs'].includes(relative);
      if (installation && generated) {
        if (preInstall) preserved.add(relative);
        else if (!preserved.has(relative)) continue;
      }
      if (!installation && (info.isDirectory() ? isExcludedDirectory(name) : isExcludedFile(relative))) continue;

      inspected.set(absolute, info);
      if (info.isSymbolicLink()) {
        entries.push(JSON.stringify(['link', relative, await readlink(absolute)]));
      } else if (info.isDirectory()) {
        await walk(realRoot, absolute, relative);
      } else if (info.isFile() && info.nlink === 1n) {
        if (info.size > MAX_HASHED_FILE_BYTES) throw new Error('file too large to fingerprint');
        const content = await hashFile(realRoot, absolute, info);
        entries.push(JSON.stringify(['file', relative, Number(info.mode & 0o777n), String(info.size), content]));
        bytes += Number(info.size);
      } else {
        throw new Error('unsupported checkout entry');
      }
    }
  }

  try {
    const realRoot = await realpath(root);
    await walk(realRoot, realRoot, '');
    for (const [absolute, before] of inspected) {
      if (!sameIdentity(before, await lstat(absolute, { bigint: true }))) {
        throw new Error('checkout changed while it was being fingerprinted');
      }
    }

    const hash = createHash('sha256').update(FINGERPRINT_ALGORITHM).update('\n');
    for (const entry of entries.sort()) hash.update(entry).update('\n');
    return { fingerprint: hash.digest('hex'), files: entries.length, bytes, stable: true, reason: null, preservedPaths: [...preserved] };
  } catch (error) {
    return {
      fingerprint: null,
      files: entries.length,
      bytes,
      stable: false,
      reason: error.code === 'ENOENT' ? 'the checkout or one of its entries is not readable' : error.message,
    };
  }
}

/** Is `target` inside `root`? */
function isInside(root, target) {
  const withSep = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target === root || target.startsWith(withSep);
}

/**
 * A machine-independent identity for a CI log.
 *
 * The raw log cannot be used: it contains absolute paths, timings and
 * timestamps, so the same failure produces a different hash on every
 * machine. What identifies the *failure* is the error and where it came
 * from, and that part is stable.
 *
 * The volatile parts are removed before hashing:
 *
 *   - ANSI escape sequences
 *   - absolute paths (both `file://` and plain), which become `<path>`
 *   - timings such as `(0.824337ms)`
 *   - ISO timestamps and clock times
 */
export function stableLogIdentity(logText) {
  let text = String(logText ?? '');

  text = stripAnsi(text);
  // `file://` URLs and plain absolute paths.
  text = text.replace(/file:\/\/\/[^\s)'"]+/g, '<path>');
  text = text.replace(/(?<![\w<])\/(?:[\w.@+-]+\/)+[\w.@+-]*/g, '<path>');
  // Durations and clock times.
  text = text.replace(/\(\d+(?:\.\d+)?\s?ms\)/g, '(Xms)');
  text = text.replace(/\b\d+(?:\.\d+)?\s?(?:ms|s)\b/g, 'Xs');
  text = text.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<timestamp>');
  text = text.replace(/\b\d{2}:\d{2}:\d{2}\b/g, '<time>');

  return createHash('sha256').update(text).digest('hex');
}

/**
 * The complete cache key.
 *
 * Every input that can change the answer is in it. A recording made with a
 * different model, a different prompt, a different repository content or a
 * different failure is a different answer, and must not be served for this
 * one.
 *
 * @param {object} parts
 * @returns {string} a hex digest
 */
export function buildCacheKey({
  repositoryIdentity = null,
  contentFingerprint = null,
  failureSignature = null,
  logIdentity = null,
  provider = null,
  model = null,
  promptVersion = null,
  toolSchemaVersion = null,
  investigationConfig = null,
} = {}) {
  const canonical = JSON.stringify({
    namespace: CACHE_NAMESPACE,
    algorithm: FINGERPRINT_ALGORITHM,
    repositoryIdentity: repositoryIdentity ?? null,
    contentFingerprint: contentFingerprint ?? null,
    failureSignature: failureSignature ?? null,
    logIdentity: logIdentity ?? null,
    provider: provider ?? null,
    model: model ?? null,
    promptVersion: promptVersion ?? null,
    toolSchemaVersion: toolSchemaVersion ?? null,
    investigationConfig: investigationConfig ?? null,
  }, (_key, value) => {
    if (!value || Array.isArray(value) || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Is a stored cache entry usable?
 *
 * An entry written by an older algorithm describes a different thing, so it
 * is rejected rather than reinterpreted.
 */
export function isUsableCacheEntry(record, { cacheKey = null, contentFingerprint = null } = {}) {
  if (!record || typeof record !== 'object') return false;
  if (record.algorithmVersion !== FINGERPRINT_ALGORITHM) return false;
  if (record.namespace !== undefined && record.namespace !== CACHE_NAMESPACE) return false;
  if (contentFingerprint && record.contentFingerprint !== contentFingerprint) return false;
  if (cacheKey && record.cacheKey !== cacheKey) return false;
  return true;
}

export default fingerprintRepository;
