// Safe extraction of a GitHub source archive.
//
// A repository archive is untrusted input. It arrives from the network, its
// contents were authored by whoever can push to that repository, and it is
// unpacked onto the machine running this server. Treating it as "just a
// tarball" is how path traversal, symlink escapes and disk exhaustion get in.
//
// The guarantees this module provides, in order of how they are enforced:
//
//   1. No writes outside the target directory. Every entry path is resolved
//      and re-checked to be inside `targetDir` after normalisation, so
//      `../../etc/passwd`, `/etc/passwd` and `a/../../../etc/passwd` are all
//      rejected on the *resolved* path, not on the literal string.
//   2. Contained links only. Symbolic links and hard links are validated
//      against their proper base directories during inspection, and every
//      extracted symlink is re-verified against the final post-strip checkout
//      root so neither top-level stripping nor symlink chains can escape.
//   3. Bounded cost. Entry count, per-file size, total expanded size and total
//      depth are capped, and the caps are checked *during* decompression - a
//      zip bomb is stopped while it is being read, not after it has been
//      written.
//   4. Only expected shapes. Devices, FIFOs and sockets are refused.
//
// Extraction is two-pass on purpose: pass one reads the whole archive and
// validates every entry without writing anything; pass two extracts; pass
// three verifies the final directory tree after optional top-level stripping.
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { mkdir, rm, stat, lstat, readdir, readlink, realpath, rename, cp } from 'node:fs/promises';
// `tar` v8 exposes named ESM exports only.
import { Parser, extract } from 'tar';
import { createGunzip } from 'node:zlib';

export const EXTRACTION_LIMITS = Object.freeze({
  MAX_ENTRIES: 20_000,
  MAX_TOTAL_BYTES: 512 * 1024 * 1024, // 512 MiB expanded
  MAX_FILE_BYTES: 64 * 1024 * 1024, // 64 MiB per file
  MAX_PATH_LENGTH: 1024,
  MAX_DEPTH: 64,
});

const REGULAR_FILE_TYPES = new Set(['File', 'OldFile', 'ContiguousFile']);
const ALLOWED_NON_LINK_TYPES = new Set(['File', 'Directory', 'OldFile', 'ContiguousFile']);

export class ArchiveError extends Error {
  constructor(message, { code = 'ARCHIVE_REJECTED', entry = null } = {}) {
    super(message);
    this.name = 'ArchiveError';
    this.code = code;
    this.entry = entry;
  }
}

function isInsideRoot(candidate, root) {
  const rootWithSep = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return candidate === root || candidate.startsWith(rootWithSep);
}

/**
 * Decide whether one archive entry is acceptable, and return the path it may be
 * written to.
 *
 * `targetDir` must already exist and be resolved.
 */
export function validateEntry(entry, targetDir, limits = EXTRACTION_LIMITS) {
  const rawPath = entry.path ?? '';

  if (!rawPath) throw new ArchiveError('Archive entry with an empty path', { entry: rawPath });
  if (rawPath.includes('\0')) {
    throw new ArchiveError(`Archive entry path contains a null byte: ${rawPath}`, {
      code: 'INVALID_PATH',
      entry: rawPath,
    });
  }
  if (rawPath.length > limits.MAX_PATH_LENGTH) {
    throw new ArchiveError(`Archive entry path is too long (${rawPath.length} chars)`, {
      code: 'PATH_TOO_LONG',
      entry: rawPath,
    });
  }
  // Normalise Windows separators too: an archive produced on Windows can carry
  // backslashes, and `..\..\x` must not slip past a `/`-only check.
  const unified = rawPath.replace(/\\/g, '/');

  if (path.posix.isAbsolute(unified) || /^[A-Za-z]:\//.test(unified)) {
    throw new ArchiveError(`Archive entry has an absolute path: ${rawPath}`, {
      code: 'ABSOLUTE_PATH',
      entry: rawPath,
    });
  }
  if (unified.split('/').some((segment) => segment === '..')) {
    throw new ArchiveError(`Archive entry attempts path traversal: ${rawPath}`, {
      code: 'PATH_TRAVERSAL',
      entry: rawPath,
    });
  }

  // The decisive check: resolve the entry against the target and confirm the
  // result is still inside. This catches anything the string checks missed.
  const resolved = path.resolve(targetDir, unified);
  if (!isInsideRoot(resolved, targetDir)) {
    throw new ArchiveError(`Archive entry resolves outside the checkout: ${rawPath}`, {
      code: 'PATH_ESCAPE',
      entry: rawPath,
    });
  }

  const depth = unified.split('/').filter(Boolean).length;
  if (depth > limits.MAX_DEPTH) {
    throw new ArchiveError(`Archive entry is nested too deeply (${depth})`, { code: 'TOO_DEEP', entry: rawPath });
  }

  if (entry.type === 'SymbolicLink' || entry.type === 'Link') {
    assertLinkStaysInside(entry, unified, resolved, targetDir);
  } else if (!ALLOWED_NON_LINK_TYPES.has(entry.type)) {
    throw new ArchiveError(`Archive entry has an unsupported type (${entry.type}): ${rawPath}`, {
      code: 'UNSUPPORTED_ENTRY_TYPE',
      entry: rawPath,
    });
  }

  if (REGULAR_FILE_TYPES.has(entry.type) && (entry.size ?? 0) > limits.MAX_FILE_BYTES) {
    throw new ArchiveError(
      `Archive entry is larger than the per-file limit (${entry.size} bytes): ${rawPath}`,
      { code: 'FILE_TOO_LARGE', entry: rawPath },
    );
  }

  return { resolved, relative: unified };
}

/**
 * A link is allowed only when its target stays inside the checkout.
 *
 * - SymbolicLink targets are resolved relative to the directory holding the link.
 * - Hard Link (`Link`) targets in tar archives are relative to the archive root
 *   (`targetDir`), and must not contain `..` traversal or escape `targetDir`.
 */
function assertLinkStaysInside(entry, unified, resolved, targetDir) {
  const rawTarget = entry.linkpath ?? entry.linkname ?? '';
  if (!rawTarget) {
    throw new ArchiveError(`Archive contains a link with no target: ${unified}`, {
      code: 'LINK_ENTRY',
      entry: unified,
    });
  }
  if (rawTarget.includes('\0')) {
    throw new ArchiveError(`Archive contains a link with a null byte: ${unified}`, {
      code: 'LINK_ESCAPE',
      entry: unified,
    });
  }

  const unifiedTarget = rawTarget.replace(/\\/g, '/');
  if (path.isAbsolute(rawTarget) || path.posix.isAbsolute(unifiedTarget) || /^[A-Za-z]:\//.test(unifiedTarget)) {
    throw new ArchiveError(
      `Archive contains a link to an absolute path, which is not allowed: ${unified} -> ${rawTarget}`,
      { code: 'LINK_ESCAPE', entry: unified },
    );
  }

  if (entry.type === 'Link') {
    if (unifiedTarget.split('/').some((segment) => segment === '..')) {
      throw new ArchiveError(
        `Archive contains a hard link that attempts path traversal: ${unified} -> ${rawTarget}`,
        { code: 'LINK_ESCAPE', entry: unified },
      );
    }
    const target = path.resolve(targetDir, unifiedTarget);
    if (!isInsideRoot(target, targetDir)) {
      throw new ArchiveError(
        `Archive contains a link that points outside the checkout: ${unified} -> ${rawTarget}`,
        { code: 'LINK_ESCAPE', entry: unified },
      );
    }
    return;
  }

  // SymbolicLink: resolved relative to the directory holding the link.
  const linkDirectory = path.dirname(resolved);
  const target = path.resolve(linkDirectory, unifiedTarget);
  if (!isInsideRoot(target, targetDir)) {
    throw new ArchiveError(
      `Archive contains a link that points outside the checkout: ${unified} -> ${rawTarget}`,
      { code: 'LINK_ESCAPE', entry: unified },
    );
  }
}

/**
 * Read and validate a tar.gz byte stream without writing anything.
 *
 * Uses `tar` v8's pull-based `Parser` so every event (including trailing
 * headers and truncation errors on `parser.end()`) is processed synchronously
 * before the promise resolves.
 *
 * Throws ArchiveError on the first violation. Returns the accumulated stats
 * and validated entry allowlist.
 */
export async function inspectArchive(stream, targetDir, limits = EXTRACTION_LIMITS) {
  const stats = { entries: 0, files: 0, directories: 0, totalBytes: 0, maxDepth: 0, largestFile: 0 };
  const allowed = new Set();

  const maxExpandedBytes = limits.MAX_TOTAL_BYTES;
  let expandedBytes = 0;

  const gunzip = createGunzip();
  const parser = new Parser({ strict: true });

  const handleEntry = (entry) => {
    stats.entries += 1;
    if (stats.entries > limits.MAX_ENTRIES) {
      throw new ArchiveError(`Archive has more than ${limits.MAX_ENTRIES} entries`, {
        code: 'TOO_MANY_ENTRIES',
      });
    }

    const { relative } = validateEntry(entry, targetDir, limits);
    allowed.add(relative);

    if (entry.type === 'Directory') {
      stats.directories += 1;
    } else {
      stats.files += 1;
      stats.totalBytes += entry.size ?? 0;
      stats.largestFile = Math.max(stats.largestFile, entry.size ?? 0);
      stats.maxDepth = Math.max(stats.maxDepth, relative.split('/').length);
      if (stats.totalBytes > maxExpandedBytes) {
        throw new ArchiveError(`Archive expands to more than ${maxExpandedBytes} bytes`, {
          code: 'ARCHIVE_TOO_LARGE',
        });
      }
    }
  };

  const drainParser = () => {
    while (true) {
      const event = parser.next();
      if (!event) break;
      if (event.type === 'entry') {
        handleEntry(event.entry);
      } else if (event.type === 'end') {
        return true;
      }
    }
    return false;
  };

  // Forward source stream errors into gunzip so `for await` rejects cleanly.
  const onStreamError = (err) => gunzip.destroy(err);
  stream.on?.('error', onStreamError);
  stream.pipe(gunzip);

  try {
    let sawEnd = false;
    for await (const chunk of gunzip) {
      expandedBytes += chunk.length;
      if (expandedBytes > maxExpandedBytes) {
        throw new ArchiveError(`Archive expands to more than ${maxExpandedBytes} bytes`, {
          code: 'ARCHIVE_TOO_LARGE',
        });
      }
      parser.push(chunk);
      if (drainParser()) {
        sawEnd = true;
      }
    }

    // Signal EOF to the tar parser and drain all remaining events/errors
    // before resolving.
    parser.end();
    if (drainParser()) {
      sawEnd = true;
    }

    if (!sawEnd && stats.entries === 0) {
      throw new ArchiveError('Could not read the repository archive: archive ended unexpectedly', {
        code: 'ARCHIVE_UNREADABLE',
      });
    }
  } catch (error) {
    stream.destroy?.();
    gunzip.destroy();
    throw wrapStreamError(error);
  } finally {
    stream.off?.('error', onStreamError);
  }

  return { stats, allowed };
}

function wrapStreamError(error) {
  if (error instanceof ArchiveError) return error;
  return new ArchiveError(`Could not read the repository archive: ${error?.message ?? String(error)}`, {
    code: 'ARCHIVE_UNREADABLE',
  });
}

/**
 * Recursively verify that every entry in the final extracted directory tree
 * is safe and that no symbolic link (direct or chained) resolves outside
 * `finalRoot`.
 *
 * This closes the gap where a symlink inside a single top-level directory
 * (`owner-repo-sha/escape -> ..`) was valid against `staging`, then escaped
 * `finalRoot` after top-level directory stripping.
 */
async function verifyExtractedTree(finalRoot) {
  const realRoot = await realpath(finalRoot);
  const rootWithSep = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;

  const checkDir = async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const dirent of entries) {
      const fullPath = path.join(dir, dirent.name);
      const info = await lstat(fullPath);

      if (info.isSymbolicLink()) {
        const rawTarget = await readlink(fullPath);
        const unifiedTarget = rawTarget.replace(/\\/g, '/');
        if (
          rawTarget.includes('\0') ||
          path.isAbsolute(rawTarget) ||
          path.posix.isAbsolute(unifiedTarget) ||
          /^[A-Za-z]:\//.test(unifiedTarget)
        ) {
          throw new ArchiveError(
            `Extracted archive contains a symlink to an absolute path: ${path.relative(realRoot, fullPath)} -> ${rawTarget}`,
            { code: 'LINK_ESCAPE', entry: path.relative(realRoot, fullPath) },
          );
        }

        // 1. Lexical containment against the final root.
        const lexicalTarget = path.resolve(path.dirname(fullPath), unifiedTarget);
        if (lexicalTarget !== realRoot && !lexicalTarget.startsWith(rootWithSep)) {
          throw new ArchiveError(
            `Extracted archive contains a symlink escaping the checkout: ${path.relative(realRoot, fullPath)} -> ${rawTarget}`,
            { code: 'LINK_ESCAPE', entry: path.relative(realRoot, fullPath) },
          );
        }

        // 2. Real filesystem resolution (catches chained symlinks and symlink loops).
        try {
          const resolvedTarget = await realpath(fullPath);
          if (resolvedTarget !== realRoot && !resolvedTarget.startsWith(rootWithSep)) {
            throw new ArchiveError(
              `Extracted archive contains a symlink chain escaping the checkout: ${path.relative(realRoot, fullPath)} -> ${rawTarget}`,
              { code: 'LINK_ESCAPE', entry: path.relative(realRoot, fullPath) },
            );
          }
        } catch (error) {
          if (error instanceof ArchiveError) throw error;
          if (error.code === 'ELOOP') {
            throw new ArchiveError(
              `Extracted archive contains a symlink loop: ${path.relative(realRoot, fullPath)}`,
              { code: 'LINK_ESCAPE', entry: path.relative(realRoot, fullPath) },
            );
          }
          if (error.code !== 'ENOENT') {
            throw wrapStreamError(error);
          }
          // Dangling symlink: resolve its deepest existing ancestor to ensure
          // intermediate symlinks along the target path cannot bounce outside.
          let cursor = lexicalTarget;
          const tail = [];
          while (cursor !== realRoot && cursor !== path.dirname(cursor)) {
            try {
              const realAncestor = await realpath(cursor);
              const reconstructed = path.resolve(realAncestor, ...tail);
              if (reconstructed !== realRoot && !reconstructed.startsWith(rootWithSep)) {
                throw new ArchiveError(
                  `Extracted archive contains a dangling symlink escaping the checkout: ${path.relative(realRoot, fullPath)} -> ${rawTarget}`,
                  { code: 'LINK_ESCAPE', entry: path.relative(realRoot, fullPath) },
                );
              }
              break;
            } catch (ancestorErr) {
              if (ancestorErr instanceof ArchiveError) throw ancestorErr;
              if (ancestorErr.code === 'ELOOP') {
                throw new ArchiveError(
                  `Extracted archive contains a symlink loop: ${path.relative(realRoot, fullPath)}`,
                  { code: 'LINK_ESCAPE', entry: path.relative(realRoot, fullPath) },
                );
              }
              tail.unshift(path.basename(cursor));
              cursor = path.dirname(cursor);
            }
          }
        }
      } else if (info.isDirectory()) {
        await checkDir(fullPath);
      } else if (!info.isFile()) {
        throw new ArchiveError(
          `Extracted archive contains an unsupported filesystem entry: ${path.relative(realRoot, fullPath)}`,
          { code: 'UNSUPPORTED_ENTRY_TYPE', entry: path.relative(realRoot, fullPath) },
        );
      }
    }
  };

  await checkDir(realRoot);
}

/**
 * Extract a validated archive using a stream factory.
 */
export async function extractArchive(streamFactory, targetDir, limits = EXTRACTION_LIMITS) {
  if (typeof streamFactory !== 'function') {
    throw new ArchiveError('extractArchive requires a factory returning a fresh stream', {
      code: 'BAD_STREAM_FACTORY',
    });
  }
  const inspectStream = await streamFactory();
  const { stats, allowed } = await inspectArchive(inspectStream, targetDir, limits);
  inspectStream.destroy?.();

  const extractStream = await streamFactory();
  const gunzip = createGunzip();
  const onStreamError = (err) => gunzip.destroy(err);
  extractStream.on?.('error', onStreamError);
  extractStream.pipe(gunzip);
  try {
    await extract({
      input: gunzip,
      cwd: targetDir,
      strip: 0,
      noChmod: true,
      preservePaths: false,
      strict: true,
      filter: (entryPath) => allowed.has(entryPath.replace(/\\/g, '/')),
    });
  } catch (error) {
    extractStream.destroy?.();
    gunzip.destroy();
    throw wrapStreamError(error);
  } finally {
    extractStream.off?.('error', onStreamError);
    extractStream.destroy?.();
  }

  await verifyExtractedTree(targetDir);
  return stats;
}

/**
 * Download-then-extract convenience wrapper.
 *
 * `streamFactory` must return a **fresh** byte stream each time it is called.
 * Extraction is two-pass (validate, then write), followed by post-strip
 * filesystem verification.
 */
export async function extractStreamTo(streamFactory, targetDir, { limits = EXTRACTION_LIMITS, stripTopLevel = true } = {}) {
  if (typeof streamFactory !== 'function') {
    throw new ArchiveError('extractStreamTo requires a factory returning a fresh stream', {
      code: 'BAD_STREAM_FACTORY',
    });
  }

  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  const root = await realpath(targetDir);

  // Validate against a staging directory so we know the top-level name before
  // deciding whether to strip it.
  const staging = path.join(root, '.extract');
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true, mode: 0o700 });

  const finalRoot = path.join(root, 'repo');

  try {
    // --- Pass 1: validate every entry without writing anything. ---------------
    const inspectStream = await streamFactory();
    const { stats, allowed } = await inspectArchive(inspectStream, staging, limits);
    inspectStream.destroy?.();

    // --- Pass 2: extract allowed entries into the staging directory. ----------
    const extractStream = await streamFactory();
    const gunzip = createGunzip();
    const onStreamError = (err) => gunzip.destroy(err);
    extractStream.on?.('error', onStreamError);
    extractStream.pipe(gunzip);

    try {
      await extract({
        input: gunzip,
        cwd: staging,
        strip: 0,
        noChmod: true,
        preservePaths: false,
        strict: true,
        filter: (entryPath) => allowed.has(entryPath.replace(/\\/g, '/')),
      });
    } catch (error) {
      extractStream.destroy?.();
      gunzip.destroy();
      throw wrapStreamError(error);
    } finally {
      extractStream.off?.('error', onStreamError);
      extractStream.destroy?.();
    }

    let entries = [];
    try {
      entries = await readdir(staging);
    } catch {
      entries = [];
    }
    const topLevel = entries.filter((name) => name !== '.extract' && name !== 'repo');

    await rm(finalRoot, { recursive: true, force: true });
    await mkdir(finalRoot, { recursive: true, mode: 0o700 });

    let strippedTopLevel = null;
    if (stripTopLevel && topLevel.length === 1) {
      const inner = path.join(staging, topLevel[0]);
      const innerStat = await lstat(inner);
      if (innerStat.isDirectory()) {
        await renameInto(inner, finalRoot);
        strippedTopLevel = topLevel[0];
      } else {
        await renameInto(staging, finalRoot);
      }
    } else {
      await renameInto(staging, finalRoot);
    }

    // --- Pass 3: verify all extracted symlinks/entries against finalRoot. ----
    await verifyExtractedTree(finalRoot);

    return { ...stats, root: finalRoot, strippedTopLevel };
  } catch (error) {
    await rm(finalRoot, { recursive: true, force: true }).catch(() => {});
    throw error;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function renameInto(from, to) {
  await rename(from, to).catch(async (error) => {
    // `rename` fails across filesystems; fall back to a copy-then-remove so
    // extraction still works when the staging dir is on a different mount.
    if (error.code !== 'EXDEV') throw error;
    await cp(from, to, { recursive: true, force: false, verbatimSymlinks: true });
    await rm(from, { recursive: true, force: true });
  });
}

export { createReadStream };
