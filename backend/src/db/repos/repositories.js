// Repositories the user has imported.
//
// Repository Mode is persistent: a user who has investigated a repository
// should be able to come back to it without re-typing the link. This table
// is that memory.
//
// Two rules govern every query here:
//
//   1. **Everything is scoped by `user_id`.** A repository record belongs to
//      the user who imported it. Another user's private repository must be
//      invisible - not "visible but forbidden", invisible. The scope is in
//      the WHERE clause, so it cannot be forgotten by a caller who forgets
//      to check.
//   2. **No credential is ever stored.** The table holds the repository's
//      identity, not the token used to reach it. The token stays in the
//      server's configuration and is never copied into a row.
import { config } from '../../config.js';
import { redactJson } from '../../security/redact.js';
import { newId, nowIso, boolToInt, intToBool } from './helpers.js';

/** The execution policies a repository can have. */
export const EXECUTION_POLICIES = Object.freeze(['prompt', 'allow']);

/**
 * Find the user's record of a repository, creating it if it does not exist.
 *
 * The identity is the tuple (instance, owner, name): the same repository on
 * two different GitHub installations is two different things.
 */
export function upsertRepository(db, userId, repository) {
  const metadata = redactJson({
    fullName: repository.fullName,
    defaultBranch: repository.defaultBranch,
    htmlUrl: repository.htmlUrl,
    description: repository.description,
  });
  const instanceId = repository.instanceId ?? 'github.com';
  const owner = repository.owner;
  const name = repository.name;
  const ts = nowIso();

  return db.transaction(() => {
    const githubId = /^\d+$/.test(String(repository.id ?? '')) ? String(repository.id) : null;
    const byIdentity = githubId ? db.prepare(
      'SELECT * FROM repositories WHERE user_id = ? AND instance_id = ? AND github_repository_id = ?',
    ).get(userId, instanceId, githubId) : null;
    const byName = findRepository(db, userId, { instanceId, owner, name });
    const existing = byIdentity ?? byName;
    if (githubId && byName?.github_repository_id && byName.github_repository_id !== githubId) {
      // A name can be reused. Preserve the original record and its history.
      db.prepare('UPDATE repositories SET name = ? WHERE id = ? AND user_id = ?')
        .run(`#archived-${byName.id}`, byName.id, userId);
    }
    const current = existing && (!githubId || !existing.github_repository_id || existing.github_repository_id === githubId)
      ? existing
      : null;
    if (current) {
      db.prepare(
        `UPDATE repositories SET
           owner = ?, name = ?, full_name = ?,
           github_repository_id = COALESCE(?, github_repository_id),
           trusted = CASE WHEN github_repository_id IS NULL AND ? IS NOT NULL THEN 0 ELSE trusted END,
           default_branch = COALESCE(?, default_branch),
           visibility = COALESCE(?, visibility),
           html_url = COALESCE(?, html_url),
           description = COALESCE(?, description),
           last_commit_sha = COALESCE(?, last_commit_sha),
           last_accessed_at = ?,
           updated_at = ?
         WHERE id = ? AND user_id = ?`,
      ).run(
        owner, name, metadata.fullName ?? `${owner}/${name}`, githubId, githubId,
        metadata.defaultBranch ?? null,
        repository.visibility ?? null,
        metadata.htmlUrl ?? null,
        metadata.description ?? null,
        repository.lastCommitSha ?? null,
        ts,
        ts,
        current.id,
        userId,
      );
      return { repository: getRepository(db, userId, current.id), created: false };
    }

    const id = newId();
    db.prepare(
      `INSERT INTO repositories (
         id, user_id, instance_id, owner, name, full_name, default_branch,
         visibility, html_url, description, trusted, execution_policy,
         last_commit_sha, last_accessed_at, created_at, updated_at, github_repository_id
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      userId,
      instanceId,
      owner,
      name,
      metadata.fullName ?? `${owner}/${name}`,
      metadata.defaultBranch ?? null,
      repository.visibility ?? null,
      metadata.htmlUrl ?? null,
      metadata.description ?? null,
      0,
      'prompt',
      repository.lastCommitSha ?? null,
      ts,
      ts,
      ts,
      githubId,
    );
    return { repository: getRepository(db, userId, id), created: true };
  }).immediate();
}

/** Ownership-scoped lookup by the repository's identity. */
export function findRepository(db, userId, { instanceId, owner, name }) {
  return (
    db
      .prepare(
        `SELECT * FROM repositories
         WHERE user_id = ? AND instance_id = ? AND owner = ? AND name = ?`,
      )
      .get(userId, instanceId, owner, name) ?? null
  );
}

/** Ownership-scoped lookup by id. Returns null for somebody else's record. */
export function canReadRepository(userId, repository) {
  return !['private', 'internal'].includes(repository.visibility) || config.github.privateUserIds.includes(userId);
}

export function getRepository(db, userId, repositoryId) {
  return (
    db.prepare('SELECT * FROM repositories WHERE id = ? AND user_id = ?').get(repositoryId, userId) ?? null
  );
}

/** Every repository the user has imported, most recently used first. */
export function listRepositories(db, userId, { limit = 50, offset = 0 } = {}) {
  const rows = db
    .prepare(
      `SELECT * FROM repositories
       WHERE user_id = ? AND (? OR visibility NOT IN ('private', 'internal') OR visibility IS NULL)
       ORDER BY COALESCE(last_accessed_at, created_at) DESC
       LIMIT ? OFFSET ?`,
    )
    .all(userId, Number(config.github.privateUserIds.includes(userId)), limit, offset);
  const total = db.prepare(`SELECT COUNT(*) AS count FROM repositories
    WHERE user_id = ? AND (? OR visibility NOT IN ('private', 'internal') OR visibility IS NULL)`)
    .get(userId, Number(config.github.privateUserIds.includes(userId))).count;
  return { rows, total };
}

/**
 * Mark a repository as trusted, or not.
 *
 * Trust is a per-user decision about a repository they have imported. It is
 * never inferred from history: having imported a repository ten times does
 * not mean the eleventh import should not ask.
 */
export function setRepositoryTrust(db, userId, repositoryId, { trusted, executionPolicy = null }) {
  const repository = getRepository(db, userId, repositoryId);
  if (!repository) return null;

  const policy =
    executionPolicy && EXECUTION_POLICIES.includes(executionPolicy) ? executionPolicy : repository.execution_policy;
  const nextTrusted = trusted === undefined ? repository.trusted : boolToInt(trusted);

  db.prepare(
    `UPDATE repositories SET trusted = ?, execution_policy = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
  ).run(nextTrusted, policy, nowIso(), repositoryId, userId);
  return getRepository(db, userId, repositoryId);
}

export function hasRepositoryOwnerGrant(userId, repository) {
  if (!repository?.github_repository_id) return false;
  const grants = config.github.repositoryOwners;
  return Object.hasOwn(grants, userId) &&
    grants[userId].includes(`${repository.instance_id}:${repository.github_repository_id}`);
}

/**
 * The execution policy that applies to a repository.
 *
 * A trusted repository with the `allow` policy does not have to be asked
 * again on every run. Everything else is asked every time.
 */
export function executionPolicyFor(db, userId, repositoryId) {
  const repository = getRepository(db, userId, repositoryId);
  if (!repository) return 'prompt';
  if (!repository.trusted) return 'prompt';
  return repository.execution_policy ?? 'prompt';
}

/** Record that a run was imported from a repository. */
export function recordImport(db, userId, { repositoryId, runId = null, workflowRunId = null, jobId = null, commitSha = null }) {
  const repository = getRepository(db, userId, repositoryId);
  if (!repository) return null;

  const id = newId();
  db.prepare(
    `INSERT INTO repository_imports (id, repository_id, run_id, workflow_run_id, job_id, imported_at)
     VALUES (?,?,?,?,?,?)`,
  ).run(id, repositoryId, runId, workflowRunId, jobId, nowIso());
  if (commitSha) recordImportedCommit(db, userId, repositoryId, commitSha);
  return { id, repositoryId, runId, workflowRunId, jobId };
}

export function recordImportedCommit(db, userId, repositoryId, commitSha) {
  if (!commitSha) return;
  db.prepare('UPDATE repositories SET last_commit_sha = ?, last_accessed_at = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .run(commitSha, nowIso(), nowIso(), repositoryId, userId);
}

export function completeTrackedImport(db, userId, repositoryId, runId, { jobId, commitSha }) {
  const updated = db.prepare(`UPDATE repository_imports SET job_id = ?
    WHERE run_id = ? AND repository_id IN (SELECT id FROM repositories WHERE id = ? AND user_id = ?)`)
    .run(jobId, runId, repositoryId, userId);
  if (updated.changes) recordImportedCommit(db, userId, repositoryId, commitSha);
}

/** The import history of a repository, newest first. */
export function listImports(db, userId, repositoryId, { limit = 50 } = {}) {
  const repository = getRepository(db, userId, repositoryId);
  if (!repository) return [];
  return db
    .prepare(
      `SELECT * FROM repository_imports
       WHERE repository_id = ?
       ORDER BY imported_at DESC
       LIMIT ?`,
    )
    .all(repositoryId, limit);
}

/** The repository a run was imported from, if any. */
export function repositoryForRun(db, userId, runId) {
  const row = db
    .prepare(
      `SELECT r.* FROM repository_imports i
       JOIN repositories r ON r.id = i.repository_id
       WHERE i.run_id = ? AND r.user_id = ?
       ORDER BY i.imported_at DESC
       LIMIT 1`,
    )
    .get(runId, userId);
  return row ?? null;
}

/** The public shape of a repository record. */
export function toPublicRepository(row, { imports = null } = {}) {
  if (!row) return null;
  return redactJson({
    id: row.id,
    instanceId: row.instance_id,
    owner: row.owner,
    name: row.name.startsWith('#archived-') ? row.full_name.split('/').at(-1) : row.name,
    archivedIdentity: row.name.startsWith('#archived-'),
    fullName: row.full_name,
    defaultBranch: row.default_branch,
    visibility: row.visibility,
    htmlUrl: row.html_url,
    description: row.description,
    trusted: intToBool(row.trusted),
    executionPolicy: row.execution_policy,
    lastCommitSha: row.last_commit_sha,
    lastAccessedAt: row.last_accessed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    imports: imports
      ? imports.map((entry) => ({
          id: entry.id,
          runId: entry.run_id,
          workflowRunId: entry.workflow_run_id,
          jobId: entry.job_id,
          importedAt: entry.imported_at,
        }))
      : undefined,
  });
}
