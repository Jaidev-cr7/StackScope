import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, symlink, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { gzipSync } from 'node:zlib';
import { Readable } from 'node:stream';

import { validateCitation } from '../src/agent/citations.js';
import { buildOfflineDiagnosis } from '../src/agent/offlineReasoner.js';
import {
  validateEntry,
  inspectArchive,
  extractStreamTo,
  ArchiveError,
  EXTRACTION_LIMITS,
} from '../src/security/archive.js';

const BLOCK = 512;

function tarHeader({ name, size = 0, typeflag = '0', linkname = '' }) {
  const header = Buffer.alloc(BLOCK, 0);
  header.write(name, 0, Math.min(name.length, 100), 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, 'ascii');
  header.write(linkname, 157, Math.min(linkname.length, 100), 'utf8');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');

  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) sum += header[i];
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function buildRawTarGz(entries, { truncateEnd = false, trailingGarbage = false } = {}) {
  const blocks = [];
  for (const entry of entries) {
    if (entry.typeflag === '2' || entry.typeflag === '1' || entry.typeflag === '5') {
      blocks.push(tarHeader({ name: entry.path, typeflag: entry.typeflag, linkname: entry.linkname ?? '' }));
      continue;
    }
    const content = Buffer.from(entry.content ?? 'hello world\n');
    const size = entry.declaredSize ?? content.length;
    blocks.push(tarHeader({ name: entry.path, size, typeflag: entry.typeflag ?? '0' }));
    if (content.length > 0 && entry.omitBody !== true) {
      blocks.push(content);
      const pad = (BLOCK - (content.length % BLOCK)) % BLOCK;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  if (trailingGarbage) {
    // Non-zero corrupt block after valid entries.
    blocks.push(Buffer.alloc(BLOCK, 0x41));
  }
  if (!truncateEnd) {
    blocks.push(Buffer.alloc(BLOCK * 2, 0));
  }
  return Readable.from([gzipSync(Buffer.concat(blocks))]);
}

describe('Phase 1B: checkout symlink containment in citations & offlineReasoner', () => {
  let root;
  let checkout;
  let secretFile;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'stackscope-p1b-'));
    checkout = path.join(root, 'repo');
    secretFile = path.join(root, 'host-secret.txt');
    await mkdir(path.join(checkout, 'src', 'nested'), { recursive: true });
    await writeFile(secretFile, 'SUPER_SECRET_HOST_LINE=1\n', 'utf8');
    await writeFile(path.join(checkout, 'src', 'index.js'), 'export const answer = 42;\n', 'utf8');
    await writeFile(path.join(checkout, 'src', 'nested', 'util.js'), 'export const nested = true;\n', 'utf8');
    await symlink('index.js', path.join(checkout, 'src', 'inside-link.js'));
    await symlink(secretFile, path.join(checkout, 'src', 'escape-abs.js'));
    await symlink('../../host-secret.txt', path.join(checkout, 'src', 'escape-rel.js'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('accepts normal files, nested files, and symlinks staying inside checkout', async () => {
    const r1 = await validateCitation(
      { file: 'src/index.js', line: 1, quote: 'answer = 42' },
      { checkoutRoot: checkout },
    );
    expect(r1.status).toBe('SUPPORTED');

    const r2 = await validateCitation(
      { file: 'src/nested/util.js', line: 1, quote: 'nested = true' },
      { checkoutRoot: checkout },
    );
    expect(r2.status).toBe('SUPPORTED');

    const r3 = await validateCitation(
      { file: 'src/inside-link.js', line: 1, quote: 'answer = 42' },
      { checkoutRoot: checkout },
    );
    expect(r3.status).toBe('SUPPORTED');
  });

  it('rejects symlinks escaping the checkout and parent traversal in validateCitation', async () => {
    for (const file of ['src/escape-abs.js', 'src/escape-rel.js', '../host-secret.txt', '/etc/passwd']) {
      const res = await validateCitation(
        { file, line: 1, quote: 'SUPER_SECRET_HOST_LINE' },
        { checkoutRoot: checkout },
      );
      expect(res.status, file).toBe('OUTSIDE_CHECKOUT');
      expect(res.actual).toBeUndefined();
    }
  });

  it('prevents offlineReasoner from reading external host files via symlink or traversal', async () => {
    for (const file of ['src/escape-abs.js', 'src/escape-rel.js', '../host-secret.txt', '/etc/passwd']) {
      const diagnosis = await buildOfflineDiagnosis({
        checkoutRoot: checkout,
        analysis: {
          category: 'runtime_error',
          summaryLine: 'boom',
          repoFrames: [{ file, line: 1 }],
        },
      });
      expect(diagnosis.citations, file).toEqual([]);
      expect(JSON.stringify(diagnosis)).not.toContain('SUPER_SECRET_HOST_LINE');
    }
  });
});

describe('Phase 1C: hardened archive extraction', () => {
  let workspace;

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'stackscope-p1c-'));
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('enforces MAX_FILE_BYTES on OldFile and ContiguousFile entries', () => {
    for (const type of ['File', 'OldFile', 'ContiguousFile']) {
      expect(() =>
        validateEntry({ path: 'a.bin', type, size: EXTRACTION_LIMITS.MAX_FILE_BYTES + 1 }, workspace),
      ).toThrow(/per-file limit/);
    }
  });

  it('validates hard-link (Link) targets against the archive root and rejects traversal', () => {
    expect(() =>
      validateEntry({ path: 'dir/hard', type: 'Link', linkname: '../outside.txt' }, workspace),
    ).toThrow(ArchiveError);
    expect(() =>
      validateEntry({ path: 'dir/hard', type: 'Link', linkname: 'a/../../outside.txt' }, workspace),
    ).toThrow(ArchiveError);
    expect(() =>
      validateEntry({ path: 'dir/hard', type: 'Link', linkname: 'dir/target.txt' }, workspace),
    ).not.toThrow();
  });

  it('rejects a symlink that escapes the final root after stripTopLevel', async () => {
    const streamFactory = () =>
      buildRawTarGz([
        { path: 'owner-repo-sha/ok.txt', content: 'ok\n' },
        // Valid relative to staging (`staging/owner-repo-sha/..` === `staging`),
        // but escapes `finalRoot` once `owner-repo-sha/` is stripped!
        { path: 'owner-repo-sha/escape', typeflag: '2', linkname: '..' },
      ]);

    await expect(extractStreamTo(streamFactory, workspace)).rejects.toThrow(ArchiveError);
    await expect(stat(path.join(workspace, 'repo'))).rejects.toThrow();
  });

  it('rejects nested symlink chains escaping the final root', async () => {
    const streamFactory = () =>
      buildRawTarGz([
        { path: 'owner-repo-sha/a/b/c.txt', content: 'ok\n' },
        { path: 'owner-repo-sha/a/up', typeflag: '2', linkname: '../..' },
      ]);

    await expect(extractStreamTo(streamFactory, workspace)).rejects.toThrow(ArchiveError);
    await expect(stat(path.join(workspace, 'repo'))).rejects.toThrow();
  });

  it('rejects trailing corrupt tar data and truncated archives in inspectArchive', async () => {
    const corrupt = buildRawTarGz(
      [{ path: 'repo/ok.txt', content: 'ok\n' }],
      { trailingGarbage: true },
    );
    await expect(inspectArchive(corrupt, workspace)).rejects.toThrow(ArchiveError);

    const truncated = buildRawTarGz(
      [{ path: 'repo/big.txt', declaredSize: 4096, content: 'short', omitBody: false }],
      { truncateEnd: true },
    );
    await expect(inspectArchive(truncated, workspace)).rejects.toThrow(ArchiveError);
  });
});
