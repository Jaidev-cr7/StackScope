// Bring the shipped fixture recordings up to the current cache format.
//
// A recording is only reusable if it was made against the *same* repository
// content. The old format identified a recording by the source and the log,
// which was not enough: an edit to a fixture's source left the recording
// matching anyway, and the recorded answer - including its patch - was then
// replayed for code it was never written for.
//
// This script recomputes the content fingerprint of every fixture's
// materialised checkout and writes it into the recording. Re-run it after
// changing a fixture:
//
//   node fixtures/scripts/migrate-recordings.js
//
// Recordings that cannot be brought up to date are reported, not silently
// left in the old format: an old-format recording is rejected by the replay
// provider, which is the behaviour we want.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { fingerprintRepository, FINGERPRINT_ALGORITHM, CACHE_NAMESPACE } from '../../backend/src/agent/fingerprint.js';
import { analyzeFailure } from '../../backend/src/analysis/failure.js';
import { fixtureRecordingKey } from '../../backend/src/agent/provider.js';
import { redactSecrets } from '../../backend/src/security/redact.js';
import { logsDir } from './capture.js';
import { recordingsDir, reposDir } from './paths.js';
import { fixtures } from '../definitions/index.js';

async function main() {
  let updated = 0;
  let failed = 0;

  for (const fixture of fixtures) {
    const recordingPath = path.join(recordingsDir, `${fixture.id}.json`);
    let record;
    try {
      record = JSON.parse(await readFile(recordingPath, 'utf8'));
    } catch (error) {
      console.error(`skip ${fixture.id}: the recording could not be read (${error.message})`);
      failed += 1;
      continue;
    }

    const repoPath = path.join(reposDir, fixture.id);
    const fingerprint = await fingerprintRepository(repoPath);
    if (!fingerprint.stable) {
      console.error(`skip ${fixture.id}: ${fingerprint.reason}`);
      failed += 1;
      continue;
    }

    record.namespace = CACHE_NAMESPACE;
    record.algorithmVersion = FINGERPRINT_ALGORITHM;
    record.contentFingerprint = fingerprint.fingerprint;
    record.sourceRef = fixture.id;
    const logText = redactSecrets(await readFile(path.join(logsDir, `${fixture.id}.log`), 'utf8'));
    const analysis = analyzeFailure(logText, { roots: [repoPath] });
    record.cacheKey = fixtureRecordingKey({
      sourceRef: fixture.id, contentFingerprint: fingerprint.fingerprint, logText, analysis,
    });

    await writeFile(recordingPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    console.log(`updated ${fixture.id.padEnd(28)} ${fingerprint.fingerprint.slice(0, 16)}  ${fingerprint.files} files`);
    updated += 1;
  }

  console.log(`\n${updated} recordings updated, ${failed} skipped`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
