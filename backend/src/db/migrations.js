// Schema migrations.
//
// A migration is `{ version, name, up(db) }`. They run inside one transaction
// each, in version order, and the applied version is recorded in
// `schema_migrations`. Nothing here ever drops a table, so upgrading an
// existing database is safe.
//
// Adding a migration: append to MIGRATIONS with the next version number. Never
// edit a migration that has shipped - write a new one.
import { config } from '../config.js';

const MIGRATIONS = [
  {
    version: 1,
    name: 'initial schema',
    up(db) {
      db.exec(`
        CREATE TABLE users (
          id            TEXT PRIMARY KEY,
          email         TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          created_at    TEXT NOT NULL
        );

        CREATE TABLE runs (
          id                    TEXT PRIMARY KEY,
          user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          source_type           TEXT NOT NULL CHECK (source_type IN ('fixture','github')),
          source_ref            TEXT NOT NULL,
          repository            TEXT,
          commit_sha            TEXT,
          workflow_run_id       TEXT,
          workflow_name         TEXT,
          workflow_status       TEXT,
          workflow_conclusion   TEXT,
          job_name              TEXT,
          job_id                TEXT,
          state                 TEXT NOT NULL,
          error_code            TEXT,
          error_message         TEXT,
          failure_signature     TEXT,
          failure_category      TEXT,
          diagnosis_json        TEXT,
          verification_status   TEXT,
          verification_reason   TEXT,
          confidence            REAL,
          commit_url            TEXT,
          checkout_path         TEXT,
          allow_execution       INTEGER NOT NULL DEFAULT 0,
          tracking              TEXT,
          created_at            TEXT NOT NULL,
          updated_at            TEXT NOT NULL,
          started_at            TEXT,
          completed_at          TEXT
        );

        CREATE TABLE steps (
          id          TEXT PRIMARY KEY,
          run_id      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          seq         INTEGER NOT NULL,
          kind        TEXT NOT NULL,
          title       TEXT NOT NULL,
          detail      TEXT,
          status      TEXT NOT NULL,
          created_at  TEXT NOT NULL
        );

        CREATE TABLE patches (
          id              TEXT PRIMARY KEY,
          run_id          TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          status          TEXT NOT NULL CHECK (status IN ('VERIFIED','APPLIES_CLEANLY','UNVERIFIED')),
          diff            TEXT,
          reason          TEXT NOT NULL,
          files_json      TEXT,
          baseline_json   TEXT,
          patched_json    TEXT,
          citations_json  TEXT,
          runner          TEXT,
          created_at      TEXT NOT NULL,
          updated_at      TEXT NOT NULL
        );

        CREATE TABLE audit_events (
          id          TEXT PRIMARY KEY,
          user_id     TEXT REFERENCES users(id) ON DELETE SET NULL,
          run_id      TEXT,
          action      TEXT NOT NULL,
          outcome     TEXT NOT NULL,
          metadata_json TEXT,
          created_at  TEXT NOT NULL
        );

        CREATE TABLE run_events (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          user_id     TEXT NOT NULL,
          seq         INTEGER NOT NULL,
          type        TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at  TEXT NOT NULL,
          UNIQUE (run_id, seq)
        );

        CREATE TABLE jobs (
          id            TEXT PRIMARY KEY,
          run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          kind          TEXT NOT NULL,
          state         TEXT NOT NULL,
          attempts      INTEGER NOT NULL DEFAULT 0,
          max_attempts  INTEGER NOT NULL DEFAULT 3,
          available_at  TEXT NOT NULL,
          lease_owner   TEXT,
          lease_expires_at TEXT,
          dedupe_key    TEXT,
          payload_json  TEXT,
          last_error    TEXT,
          created_at    TEXT NOT NULL,
          updated_at    TEXT NOT NULL
        );

        CREATE TABLE webhook_deliveries (
          delivery_id   TEXT PRIMARY KEY,
          event         TEXT NOT NULL,
          action        TEXT,
          run_id        TEXT,
          received_at   TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 2,
    name: 'lookup indexes',
    up(db) {
      db.exec(`
        CREATE INDEX idx_runs_user_created   ON runs(user_id, created_at DESC);
        CREATE INDEX idx_runs_user_state     ON runs(user_id, state);
        CREATE INDEX idx_runs_workflow       ON runs(repository, workflow_run_id);
        CREATE INDEX idx_steps_run           ON steps(run_id, seq);
        CREATE INDEX idx_patches_run         ON patches(run_id);
        CREATE INDEX idx_audit_user_created  ON audit_events(user_id, created_at DESC);
        CREATE INDEX idx_audit_run           ON audit_events(run_id, created_at DESC);
        CREATE INDEX idx_events_run_seq      ON run_events(run_id, seq);
        CREATE INDEX idx_events_user_created ON run_events(user_id, created_at DESC);
        CREATE INDEX idx_jobs_state_available ON jobs(state, available_at);
        CREATE INDEX idx_jobs_run            ON jobs(run_id);
        CREATE UNIQUE INDEX idx_jobs_dedupe   ON jobs(dedupe_key) WHERE dedupe_key IS NOT NULL;
      `);
    },
  },
  {
    version: 3,
    name: 'repositories and imports',
    up(db) {
      db.exec(`
        CREATE TABLE repositories (
          id                TEXT PRIMARY KEY,
          user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          instance_id       TEXT NOT NULL,
          owner             TEXT NOT NULL,
          name              TEXT NOT NULL,
          full_name         TEXT NOT NULL,
          default_branch    TEXT,
          visibility        TEXT,
          html_url          TEXT,
          description       TEXT,
          trusted           INTEGER NOT NULL DEFAULT 0,
          execution_policy  TEXT NOT NULL DEFAULT 'prompt'
                              CHECK (execution_policy IN ('prompt','allow')),
          last_commit_sha   TEXT,
          last_accessed_at  TEXT,
          created_at        TEXT NOT NULL,
          updated_at        TEXT NOT NULL,
          UNIQUE (user_id, instance_id, owner, name)
        );

        CREATE TABLE repository_imports (
          id              TEXT PRIMARY KEY,
          repository_id   TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
          run_id          TEXT REFERENCES runs(id) ON DELETE SET NULL,
          workflow_run_id TEXT,
          job_id          TEXT,
          imported_at     TEXT NOT NULL
        );

        CREATE INDEX idx_repositories_user      ON repositories(user_id, last_accessed_at DESC);
        CREATE INDEX idx_repository_imports_repo ON repository_imports(repository_id, imported_at DESC);
        CREATE INDEX idx_repository_imports_run ON repository_imports(run_id);
      `);
    },
  },
  {
    version: 4,
    name: 'patch evidence',
    up(db) {
      // The evidence a verification produced: the runtime that ran the
      // tests, the package manager, the install status, the commands and
      // their exit codes, and the authorisation decisions.
      db.exec(`ALTER TABLE patches ADD COLUMN evidence_json TEXT;`);
    },
  },
  {
    version: 5,
    name: 'validation lifecycle and acknowledgements',
    up(db) {
      db.exec(`
        ALTER TABLE runs ADD COLUMN validation TEXT;
        ALTER TABLE runs ADD COLUMN validation_reason TEXT;
        ALTER TABLE runs ADD COLUMN tests_modified_ack INTEGER NOT NULL DEFAULT 0;
      `);
    },
  },
  {
    version: 6,
    name: 'stable GitHub repository identity and run context',
    up(db) {
      db.exec(`
        ALTER TABLE repositories ADD COLUMN github_repository_id TEXT;
        CREATE UNIQUE INDEX idx_repositories_github_id
          ON repositories(user_id, instance_id, github_repository_id)
          WHERE github_repository_id IS NOT NULL;
        ALTER TABLE runs ADD COLUMN github_repository_id TEXT;
        ALTER TABLE runs ADD COLUMN github_instance_id TEXT;
        ALTER TABLE runs ADD COLUMN source_context_json TEXT;
      `);
    },
  },
  {
    version: 7,
    name: 'revoked sessions',
    up(db) {
      db.exec(`
        CREATE TABLE revoked_sessions (
          digest TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL
        );
        CREATE INDEX idx_revoked_sessions_expiry ON revoked_sessions(expires_at);
      `);
    },
  },
  {
    version: 8,
    name: 'scope webhook deliveries to their instance',
    up(db) {
      db.exec(`
        ALTER TABLE webhook_deliveries RENAME TO previous_webhook_deliveries;
        CREATE TABLE webhook_deliveries (
          instance_scope TEXT NOT NULL DEFAULT '',
          delivery_id    TEXT NOT NULL,
          event          TEXT NOT NULL,
          action         TEXT,
          run_id         TEXT,
          received_at    TEXT NOT NULL,
          PRIMARY KEY (instance_scope, delivery_id)
        );
        INSERT INTO webhook_deliveries (delivery_id, event, action, run_id, received_at)
          SELECT delivery_id, event, action, run_id, received_at FROM previous_webhook_deliveries;
        DROP TABLE previous_webhook_deliveries;
      `);
    },
  },
  {
    version: 9,
    name: 'partial index for tracking webhook lookups',
    up(db) {
      db.exec(`
        CREATE INDEX idx_runs_tracking_lookup
          ON runs(github_instance_id, github_repository_id, workflow_run_id)
          WHERE state = 'TRACKING';
      `);
    },
  },
];

export { MIGRATIONS };

export function currentVersion(db) {
  const table = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'`)
    .get();
  if (!table) return 0;
  const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get();
  return row?.version ?? 0;
}

/**
 * Apply every migration newer than the recorded version. Each runs in its own
 * transaction so a failure half way leaves the database on a known version
 * rather than in an undefined state.
 */
export function migrate(db, { log } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const from = currentVersion(db);
  const pending = MIGRATIONS.filter((m) => m.version > from).sort((a, b) => a.version - b.version);
  const applied = [];

  for (const migration of pending) {
    const run = db.transaction(() => {
      migration.up(db);
      db.prepare(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
      ).run(migration.version, migration.name, new Date().toISOString());
    });
    run();
    applied.push(migration);
    log?.info?.({ version: migration.version, name: migration.name }, 'migration applied');
  }

  return { from, to: currentVersion(db), applied };
}

export function describeMigrations() {
  return MIGRATIONS.map((m) => ({ version: m.version, name: m.name }));
}

export { config as _config };
