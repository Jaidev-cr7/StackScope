import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import { detectPackageManagers } from '../src/runner/packageManager.js';
import { verifyDiff } from '../src/patch/verify.js';
import { INSTALL_ENV_ALLOWLIST } from '../src/runner/provision.js';

describe('Phase 6–8: runner, patch, logger, and nginx hardening regressions', () => {
  it('formats yarn.lock cleanly in conflicting lockfile errors (no undefined)', () => {
    const detected = detectPackageManagers({
      files: ['package.json', 'package-lock.json', 'yarn.lock'],
    });
    expect(detected.conflicts.length).toBeGreaterThan(0);
    expect(detected.conflicts[0]).toContain('package-lock.json');
    expect(detected.conflicts[0]).toContain('yarn.lock');
    expect(detected.conflicts[0]).not.toContain('undefined');
  });

  it('includes PNPM_ENABLE_SCRIPTS in INSTALL_ENV_ALLOWLIST', () => {
    expect(INSTALL_ENV_ALLOWLIST).toContain('PNPM_ENABLE_SCRIPTS');
  });

  it('creates missing parent directories safely when applying a patch adding a nested new file', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'stackscope-p6-'));
    try {
      await writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test' } }),
        'utf8',
      );
      await mkdir(path.join(dir, 'src'), { recursive: true });
      await writeFile(path.join(dir, 'src', 'index.js'), 'export const a = 1;\n', 'utf8');

      const diffText = [
        'diff --git a/src/newdir/helper.js b/src/newdir/helper.js',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/src/newdir/helper.js',
        '@@ -0,0 +1 @@',
        '+export const helper = 2;',
        '',
      ].join('\n');

      const result = await verifyDiff({
        checkoutRoot: dir,
        diffText,
        executionAllowed: false,
        globalExecutionAllowed: false,
      });

      expect(result.status).toBe('APPLIES_CLEANLY');
      expect(result.files).toContain('src/newdir/helper.js');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('defines CSP, X-Frame-Options, Permissions-Policy in nginx.conf and repeats them in /assets/', async () => {
    const nginxConf = await readFile(
      path.resolve(import.meta.dirname, '../../deploy/nginx.conf'),
      'utf8',
    );
    expect(nginxConf).toContain('Content-Security-Policy');
    expect(nginxConf).toContain("frame-ancestors 'none'");
    expect(nginxConf).toContain('X-Frame-Options "DENY" always');
    expect(nginxConf).toContain('Permissions-Policy');

    const assetsBlock = nginxConf.slice(nginxConf.indexOf('location /assets/'), nginxConf.indexOf('location /api/'));
    expect(assetsBlock).toContain('Content-Security-Policy');
    expect(assetsBlock).toContain('X-Frame-Options "DENY" always');
    expect(assetsBlock).toContain('X-Content-Type-Options "nosniff" always');
    expect(assetsBlock).toContain('Referrer-Policy "same-origin" always');
  });

  it('hardens Dockerfile, frontend/Dockerfile, and docker-compose.yml for unprivileged prod runtime', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '../..');
    const backendDockerfile = await readFile(path.join(repoRoot, 'Dockerfile'), 'utf8');
    const frontendDockerfile = await readFile(path.join(repoRoot, 'frontend/Dockerfile'), 'utf8');
    const compose = await readFile(path.join(repoRoot, 'docker-compose.yml'), 'utf8');

    expect(backendDockerfile).toContain('npm --prefix backend ci --omit=dev');
    expect(frontendDockerfile).toContain('nginxinc/nginx-unprivileged:1.27-alpine');
    expect(frontendDockerfile).toContain('EXPOSE 8080');
    expect(compose).toContain('cap_drop:');
    expect(compose).toContain('no-new-privileges:true');
  });
});
