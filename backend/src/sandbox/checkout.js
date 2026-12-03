// Reading a checkout.
//
// One place that knows how to list, read and search the files of an extracted
// checkout. The provider's tool surface and the verification engine both go
// through here, so the containment rules are written once.
//
// Everything is repository-relative. An absolute path or a `..` segment never
// reaches the filesystem: the paths are resolved against the checkout root and
// re-checked, and a symlink is resolved before the read so a link inside the
// checkout cannot point out of it.
import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { EXCLUDED_DIRECTORIES, EXCLUDED_FILE_NAMES, EXCLUDED_FILE_SUFFIXES } from '../agent/fingerprint.js';

import { readTextFileInside, isExcludedPath, isSecretPath, isBinaryPath } from '../security/paths.js';

/** Directories that are never worth listing or reading. */
const SKIP_DIRECTORIES = new Set(EXCLUDED_DIRECTORIES);

function isToolPath(relative) {
  if (typeof relative !== 'string' || isSecretPath(relative) || isBinaryPath(relative) || isExcludedPath(relative)) return false;
  const parts = relative.replace(/\\/g, '/').split('/');
  const filename = parts.pop();
  return !parts.some((part) => SKIP_DIRECTORIES.has(part)) &&
    !EXCLUDED_FILE_NAMES.includes(filename) &&
    !EXCLUDED_FILE_SUFFIXES.some((suffix) => filename.endsWith(suffix));
}

/** How many files a listing will return at most. */
const MAX_FILES = 5_000;

/** The largest file the tool surface will read. */
const MAX_READ_BYTES = 200_000;

/** The longest search pattern the tool surface will compile. */
const MAX_PATTERN_LENGTH = 200;

/**
 * List the repository-relative paths of a checkout.
 *
 * Excluded directories, secret-looking files and binaries are left out: they
 * are either noise or things the model should not be shown.
 */
export async function listCheckoutFiles(root) {
  const results = [];

  async function walk(directory, prefix) {
    if (results.length >= MAX_FILES) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      if (results.length >= MAX_FILES) return;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue;
        if (isExcludedPath(relative)) continue;
        await walk(path.join(directory, entry.name), relative);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!isToolPath(relative)) continue;
      results.push(relative);
    }
  }

  await walk(root, '');
  return results.sort();
}

/**
 * A reader bound to one checkout.
 *
 * `readFile` takes a repository-relative path and returns null when the file
 * does not exist or cannot be read; it never throws for a missing file, so a
 * model that guesses a filename gets "no such file" rather than a crash.
 */
export function createCheckoutReader(root) {
  return {
    root,

    async readFile(relative) {
      // A secret-looking file is not readable, even by an explicit path. The
      // listing excludes them, but the listing is not the only way in:
      // without this check the model could simply ask for `.env` by name.
      if (!isToolPath(relative)) return null;

      try {
        // `readTextFileInside` resolves the path, follows symlinks and
        // re-checks containment before it opens anything.
        const result = await readTextFileInside(await realpath(root), relative, {
          maxBytes: MAX_READ_BYTES, allowPath: isToolPath,
        });
        return result.content;
      } catch {
        return null;
      }
    },

    async listFiles() {
      return listCheckoutFiles(root);
    },

    async searchFiles(pattern, limit = 20) {
      // The pattern comes from the model, so it is bounded: a pathological
      // regular expression is a denial of service against the worker.
      if (typeof pattern !== 'string' || pattern.length === 0) return { error: 'invalid pattern' };
      if (pattern.length > MAX_PATTERN_LENGTH) return { error: 'the pattern is too long' };

      const needle = pattern.toLowerCase();
      const files = await listCheckoutFiles(root);
      const matches = [];
      for (const file of files) {
        if (matches.length >= limit) break;
        // The search reads through the same contained reader as read_file, so
        // it inherits the size cap and the secret-file exclusion rather than
        // bypassing them.
        const text = await this.readFile(file);
        if (text === null) continue;
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length && matches.length < limit; i += 1) {
          if (lines[i].toLowerCase().includes(needle)) {
            matches.push({ file, line: i + 1, text: lines[i].trim().slice(0, 300) });
          }
        }
      }
      return { matches };
    },
  };
}

export default createCheckoutReader;
