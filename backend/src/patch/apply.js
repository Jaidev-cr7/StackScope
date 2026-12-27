// Applying a proposed diff to a checkout.
//
// A diff that comes from a model is untrusted input, exactly like the code it
// touches. Three rules apply before a single byte is written:
//
//   1. Every path in the diff is resolved against the checkout root and
//      re-checked. A diff that touches `../../etc/passwd` is refused, not
//      sanitised.
//   2. The diff is applied to the file's *current* content and the result is
//      compared with what the diff expected. A patch that does not fit is
//      reported as such: it is never forced.
//   3. The application is all-or-nothing. If one file in the diff does not
//      apply, the files already written are restored, so the checkout is
//      never left in a half-patched state that a later baseline run would
//      measure.
//
// The module takes its file access as arguments, so the same code runs against
// a real filesystem and against a fake one in the tests.
import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { parsePatch, applyPatch } from 'diff';

import { PathViolationError, resolveInside } from '../security/paths.js';

/** Strip the `a/` and `b/` prefixes a unified diff uses. */
export function stripDiffPrefix(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (text === '/dev/null') return '/dev/null';
  return text.replace(/^[ab]\//, '');
}

export class PatchApplyError extends Error {
  constructor(message, code = 'PATCH_APPLY_FAILED') {
    super(message);
    this.name = 'PatchApplyError';
    this.code = code;
  }
}

/**
 * Rewrite hunk headers whose counts disagree with their body.
 *
 * A model frequently writes `@@ -2,3 +2,3 @@` over a body that contains four
 * lines. The header is advisory; the body is the truth. This recount happens
 * only as a repair after a normal parse has already failed, so a well-formed
 * diff is never touched.
 */
export function repairHunkHeaders(diffText) {
  const lines = String(diffText ?? '').split('\n');
  const out = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const header = /^@@+ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@+(.*)$/.exec(line);
    if (!header) {
      out.push(line);
      continue;
    }

    let oldCount = 0;
    let newCount = 0;
    for (let j = i + 1; j < lines.length; j += 1) {
      const body = lines[j];
      if (body.startsWith('@@') || body.startsWith('diff --git')) break;
      if (body.startsWith('--- ') && lines[j + 1]?.startsWith('+++ ')) break;
      if (body.startsWith('+++ ') && lines[j - 1]?.startsWith('--- ')) break;
      const marker = body[0];
      if (marker === '+') newCount += 1;
      else if (marker === '-') oldCount += 1;
      else if (marker === '\\') continue;
      else if (body === '' && j === lines.length - 1) {
        // The empty string produced by splitting text that ends in a newline
        // is the end of the diff, not a context line.
        break;
      } else if (marker === ' ' || body === '') {
        oldCount += 1;
        newCount += 1;
      } else break;
    }

    const oldGiven = header[2] === undefined ? 1 : Number(header[2]);
    const newGiven = header[4] === undefined ? 1 : Number(header[4]);
    if (oldGiven === oldCount && newGiven === newCount) {
      out.push(line);
      continue;
    }

    out.push(`@@ -${header[1]},${oldCount} +${header[3]},${newCount} @@${header[5] ?? ''}`);
  }

  return out.join('\n');
}

/**
 * Parse a diff, repairing the hunk headers if the first attempt fails.
 *
 * @returns {{patches: object[], repaired: boolean}}
 */
export function parseDiff(diffText) {
  try {
    return { patches: parsePatch(diffText), repaired: false };
  } catch (error) {
    try {
      const repaired = repairHunkHeaders(diffText);
      const patches = parsePatch(repaired);
      return { patches, repaired: true };
    } catch {
      throw error;
    }
  }
}

/**
 * Apply a unified diff.
 *
 * @param {string} diffText
 * @param {object} options
 * @param {string} options.checkoutRoot  absolute path of the checkout
 * @param {(absolutePath: string) => Promise<string|null>} options.readFile
 * @param {(absolutePath: string, contents: string) => Promise<void>} options.writeFile
 * @param {(absolutePath: string) => Promise<void>} [options.removeFile]
 * @returns {Promise<{applied: boolean, reason: string|null, files: string[], changed: string[]}>}
 */
export async function applyUnifiedDiff(diffText, { checkoutRoot, readFile, writeFile, removeFile, dryRun = false }) {
  if (typeof diffText !== 'string' || diffText.trim() === '') {
    return { applied: false, reason: 'invalid_diff', files: [], changed: [] };
  }

  let patches;
  try {
    ({ patches } = parseDiff(diffText));
  } catch (error) {
    return { applied: false, reason: `invalid_diff: ${error.message}`, files: [], changed: [] };
  }
  if (!Array.isArray(patches) || patches.length === 0) {
    return { applied: false, reason: 'invalid_diff', files: [], changed: [] };
  }

  // Plan first: resolve every path before touching anything.
  const targets = [];
  const seen = new Set();
  for (const patch of patches) {
    // A deletion names the file in the `---` line and writes `/dev/null` in
    // the `+++` line; a creation is the other way round. The path is
    // whichever of the two is a real path, and the other one says what kind
    // of change this is.
    const newName = stripDiffPrefix(patch.newFileName);
    const oldName = stripDiffPrefix(patch.oldFileName);
    const isDeletion = newName === '/dev/null';
    const isCreation = oldName === '/dev/null';

    if (!isDeletion && !isCreation && oldName !== newName) {
      return { applied: false, reason: 'unsupported_rename', files: [], changed: [] };
    }
    const relative = isDeletion ? oldName : newName ?? oldName;
    if (!relative || relative === '/dev/null' || relative.split('/').includes('.stackscope-deps')) {
      return { applied: false, reason: 'invalid_diff', files: [], changed: [] };
    }
    let absolute;
    try {
      absolute = resolveInside(checkoutRoot, relative);
      if (seen.has(absolute)) throw new PathViolationError('A patch target is repeated.');
      seen.add(absolute);

      const parts = path.relative(checkoutRoot, absolute).split(path.sep);
      let current = checkoutRoot;
      for (const [index, part] of parts.entries()) {
        current = path.join(current, part);
        let info;
        try {
          info = await lstat(current);
        } catch (error) {
          if (error.code === 'ENOENT') break;
          throw error;
        }
        if (!(index === parts.length - 1 ? info.isFile() && info.nlink === 1 : info.isDirectory())) {
          throw new PathViolationError('Patch targets must be regular files under real directories.');
        }
      }
    } catch (error) {
      if (error instanceof PathViolationError) {
        return { applied: false, reason: `unsafe_path: ${error.message}`, files: [], changed: [] };
      }
      throw error;
    }
    targets.push({ patch, relative, absolute, isDeletion, isCreation });
  }

  const originals = new Map();
  const changes = [];
  const changed = [];

  {
    for (const target of targets) {
      const existing = await readFile(target.absolute);
      if (target.isCreation !== (existing === null)) {
        return { applied: false, reason: `patch_target_mismatch: ${target.relative}`, files: [], changed: [] };
      }
      const source = existing ?? '';
      // `null` in the restore map means "this file did not exist", which is a
      // different thing from "this file was empty". A creation restores by
      // removing the file again; an empty file restores by being written
      // back empty.
      originals.set(target.absolute, existing);

      const result = applyPatch(source, target.patch);
      if (result === false) {
        // Not applied: restore what was written so far and report the refusal.
        return {
          applied: false,
          reason: `patch_did_not_apply: ${target.relative}`,
          files: targets.map((t) => t.relative),
          changed: [],
        };
      }

      changes.push({ target, result });
    }
    if (!dryRun) {
      const rollback = new Map();
      try {
        for (const { target, result } of changes) {
          rollback.set(target.absolute, originals.get(target.absolute));
          if (target.isDeletion) await remove(target.absolute, removeFile);
          else await writeFile(target.absolute, result);
        }
      } catch (error) {
        await restore(rollback, writeFile, removeFile);
        throw error;
      }
    }
    changed.push(...changes.map(({ target }) => target.relative));
  }

  return {
    applied: true,
    reason: null,
    files: targets.map((t) => t.relative),
    changed,
  };
}

/**
 * Delete a file.
 *
 * `removeFile` is optional so the module can still be driven by a fake in the
 * tests; without it the file is emptied, which is the closest thing to
 * deleting it that a write-only interface can do.
 */
async function remove(absolute, removeFile) {
  if (typeof removeFile === 'function') {
    await removeFile(absolute);
    return;
  }
  const { writeFile } = await import('node:fs/promises');
  await writeFile(absolute, '', 'utf8');
}

/** Put the files back the way they were. Used when a later file fails. */
async function restore(originals, writeFile, removeFile) {
  for (const [absolute, contents] of originals) {
    try {
      if (contents === null) {
        // The file did not exist before the patch, so it must not exist now.
        if (typeof removeFile === 'function') await removeFile(absolute);
        else await writeFile(absolute, '');
      } else {
        await writeFile(absolute, contents);
      }
    } catch {
      // Best effort: the caller is already reporting a failure.
    }
  }
}

export default applyUnifiedDiff;
