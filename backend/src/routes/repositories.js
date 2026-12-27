// The repository API.
//
// Repository Mode is the primary workflow of this product, so it has its own
// endpoints rather than being folded into the run API:
//
//   POST /api/repositories/resolve   turn a pasted link into candidates
//   GET  /api/repositories            the repositories this user has imported
//   GET  /api/repositories/:id        one repository and its import history
//   POST /api/repositories/:id/trust  trust, and the saved execution policy
//   GET  /api/repositories/:id/runs   the recent runs of a repository
//
// The resolve endpoint never imports anything. It reads the link, works out
// what it points at, and returns the candidates - so a user can look before
// anything is downloaded, and so an invalid link produces no rows at all.
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';

import { getDb } from '../db/index.js';
import { requireAuth } from '../auth/middleware.js';
import * as repositories from '../db/repos/repositories.js';
import { createGitHubClient, GitHubError } from '../github/client.js';
import { resolveGitHubLink, summariseResolution } from '../github/resolve.js';
import { config, githubRegistry } from '../config.js';
import { ApiError } from '../http/errors.js';
import { asyncHandler } from '../http/asyncHandler.js';
import { redactJson } from '../security/redact.js';

const resolveSchema = z.object({
  url: z.string().trim().min(1, 'Paste a GitHub URL to investigate.'),
  /** Persist the repository so it appears in the user's list. */
  remember: z.boolean().default(true),
  page: z.number().int().min(1).max(20).default(1),
});

const trustSchema = z.object({
  trusted: z.boolean().optional(),
  executionPolicy: z.enum(['prompt', 'allow']).optional(),
});

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

/** Map a GitHub error onto an HTTP status. */
export function githubErrorStatus(code) {
  return (
    {
      invalid_url: 400,
      invalid_run_url: 400,
      not_a_run_url: 400,
      empty_url: 400,
      invalid_path: 400,
      invalid_identifier: 400,
      encoded_slash: 400,
      credentials_in_url: 400,
      unsupported_scheme: 400,
      unsupported_url: 400,
      unexpected_port: 400,
      untrusted_host: 400,
      invalid_github_instance: 500,
      not_found: 404,
      job_run_mismatch: 409,
      workflow_attempt_changed: 409,
      no_jobs: 409,
      run_not_failed: 409,
      no_failure: 409,
      selection_required: 409,
      github_mode_disabled: 503,
      network_error: 502,
      rate_limited: 429,
      unauthorized: 401,
      forbidden: 403,
      archive_too_large: 413,
      log_too_large: 413,
      missing_logs: 409,
    }[code] ?? 502
  );
}

export const REPOSITORY_NOT_FOUND_MESSAGE =
  'The repository does not exist or is unavailable to this account.';

export function requireRepositoryAccess(userId, repository) {
  // The configured GitHub token proves installation access. Explicit local
  // account grants control who can use it to read non-public repositories.
  const nonPublic = repository.private || ['private', 'internal'].includes(repository.visibility);
  if (nonPublic && !config.github.privateUserIds.includes(userId)) {
    throw new GitHubError(REPOSITORY_NOT_FOUND_MESSAGE, { status: 404, code: 'not_found' });
  }
}

export function createRepositoryLimiters({
  resolve = config.isTest ? 1000 : 60,
  runs = config.isTest ? 1000 : 60,
} = {}) {
  return {
    resolveLimiter: rateLimit({
      windowMs: 60 * 1000,
      limit: resolve,
      keyGenerator: (req) => req.userId ?? req.ip,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: 'too_many_requests', message: 'Too many repository resolve requests. Try again shortly.' },
    }),
    repositoryRunsLimiter: rateLimit({
      windowMs: 60 * 1000,
      limit: runs,
      keyGenerator: (req) => req.userId ?? req.ip,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: 'too_many_requests', message: 'Too many repository run lookups. Try again shortly.' },
    }),
  };
}

export function repositoryRoutes({ db = getDb(), client = null, limiters } = {}) {
  const router = Router();
  const defaultLimiters = createRepositoryLimiters();
  const resolveLimiter = limiters?.resolveLimiter ?? defaultLimiters.resolveLimiter;
  const repositoryRunsLimiter = limiters?.repositoryRunsLimiter ?? defaultLimiters.repositoryRunsLimiter;

  router.use(requireAuth(db));

  /** Turn a pasted link into a repository and a list of candidates. */
  router.post(
    '/resolve',
    resolveLimiter,
    asyncHandler(async (req, res) => {
      const parsed = resolveSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw ApiError.badRequest('invalid_input', parsed.error.issues[0]?.message ?? 'Invalid input.', parsed.error.issues);
      }

      if (!client && config.github.mode !== 'live') {
        throw new ApiError(
          503,
          'github_mode_disabled',
          'Repository Mode is disabled. Set GITHUB_MODE=live to reach GitHub, and add GITHUB_TOKEN for private repositories.',
        );
      }

      const github = client ?? createGitHubClient();

      let context;
      try {
        context = await resolveGitHubLink({
          input: parsed.data.url,
          page: parsed.data.page,
          client: github,
          registry: githubRegistry,
          authorizeRepository: (entry) => requireRepositoryAccess(req.userId, entry),
        });
      } catch (error) {
        if (error instanceof GitHubError) {
          throw new ApiError(githubErrorStatus(error.code), error.code, error.message);
        }
        throw error;
      }

      const summary = summariseResolution(context);

      // The repository is remembered so the user does not have to paste the
      // link again. This happens for a *valid* link only - an invalid one
      // creates nothing at all.
      let repository = null;
      if (parsed.data.remember && summary.status !== 'ambiguous') {
        const { repository: stored } = repositories.upsertRepository(db, req.userId, {
          id: context.repository.id,
          instanceId: context.repository.instanceId,
          owner: context.repository.owner,
          name: context.repository.name,
          fullName: context.repository.fullName,
          defaultBranch: context.repository.defaultBranch,
          visibility: context.repository.visibility,
          htmlUrl: context.repository.htmlUrl,
          description: context.repository.description,
        });
        repository = repositories.toPublicRepository(stored);
      }

      res.json(redactJson({
        repository,
        resolved: {
          kind: context.parsed.kind,
          owner: context.parsed.owner,
          repo: context.parsed.repo,
          ref: context.ref,
          path: context.path,
          instanceId: context.parsed.instanceId,
          pullRequest: context.pullRequest,
          commit: context.commit,
          workflow: context.workflow ?? null,
        },
        workflows: context.workflows,
        candidates: summary.candidates,
        status: summary.status,
        message: summary.message,
        relevantCount: summary.relevantCount,
        nextPage: context.pagination?.nextPage ?? null,
        ambiguity: context.ambiguity,
      }));
    }),
  );

  /** The repositories this user has imported. */
  router.get('/', (req, res) => {
    const query = listQuerySchema.safeParse(req.query);
    if (!query.success) {
      throw ApiError.badRequest('invalid_query', 'The list query was not valid.', query.error.issues);
    }
    const { rows, total } = repositories.listRepositories(db, req.userId, query.data);
    res.json({
      repositories: rows.map((row) => repositories.toPublicRepository(row)),
      total,
      limit: query.data.limit,
      offset: query.data.offset,
    });
  });

  /** One repository, with its import history. */
  router.get('/:repositoryId', (req, res) => {
    const repository = repositories.getRepository(db, req.userId, req.params.repositoryId);
    if (!repository || !repositories.canReadRepository(req.userId, repository)) {
      // Somebody else's repository is a 404, not a 403: the difference in
      // status code would let a caller probe for the existence of another
      // user's records.
      throw new ApiError(404, 'not_found', 'No such repository.');
    }
    const imports = repositories.listImports(db, req.userId, repository.id);
    res.json({ repository: repositories.toPublicRepository(repository, { imports }) });
  });

  /**
   * Trust, and the saved execution policy.
   *
   * Trust is a decision the user makes about a repository they have imported.
   * It is never inferred from history.
   */
  router.post('/:repositoryId/trust', (req, res) => {
    const parsed = trustSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw ApiError.badRequest('invalid_input', parsed.error.issues[0]?.message ?? 'Invalid input.', parsed.error.issues);
    }
    const repository = repositories.getRepository(db, req.userId, req.params.repositoryId);
    if (!repository || !repositories.canReadRepository(req.userId, repository)) {
      throw new ApiError(404, 'not_found', 'No such repository.');
    }
    if ((parsed.data.trusted || parsed.data.executionPolicy === 'allow') &&
        !repositories.hasRepositoryOwnerGrant(req.userId, repository)) {
      throw new ApiError(403, 'repository_owner_required', 'An owner grant is required to trust this repository.');
    }
    const updated = repositories.setRepositoryTrust(db, req.userId, req.params.repositoryId, parsed.data);
    if (!updated) {
      throw new ApiError(404, 'not_found', 'No such repository.');
    }
    res.json({ repository: repositories.toPublicRepository(updated) });
  });

  /** The recent runs of a repository, for reopening it and picking another failure. */
  router.get(
    '/:repositoryId/runs',
    repositoryRunsLimiter,
    asyncHandler(async (req, res) => {
      const page = z.coerce.number().int().min(1).max(20).default(1).safeParse(req.query.page);
      if (!page.success) throw ApiError.badRequest('invalid_query', 'Invalid workflow results page.');
      const repository = repositories.getRepository(db, req.userId, req.params.repositoryId);
      if (!repository || !repositories.canReadRepository(req.userId, repository)) {
        throw new ApiError(404, 'not_found', 'No such repository.');
      }
      if (!client && config.github.mode !== 'live') {
        throw new ApiError(
          503,
          'github_mode_disabled',
          'Repository Mode is disabled. Set GITHUB_MODE=live to reach GitHub.',
        );
      }

      const github = client ?? createGitHubClient();
      const instance =
        githubRegistry.instances.find((entry) => entry.id === repository.instance_id);
      if (!instance) throw new ApiError(409, 'invalid_github_instance', 'This GitHub instance is no longer configured.');
      if (repository.name.startsWith('#archived-')) {
        throw new ApiError(409, 'repository_identity_changed', 'GitHub assigned this repository name to a different repository.');
      }
      const link = `${instance.webUrl}/${repository.owner}/${repository.name}`;
      try {
        const context = await resolveGitHubLink({
          input: link,
          page: page.data,
          client: github,
          registry: githubRegistry,
          authorizeRepository: (entry) => requireRepositoryAccess(req.userId, entry),
        });
        if (repository.github_repository_id && repository.github_repository_id !== context.repository.id) {
          throw new ApiError(409, 'repository_identity_changed', 'GitHub assigned this repository name to a different repository.');
        }
        const summary = summariseResolution(context);
        res.json(redactJson({
          repository: repositories.toPublicRepository(repositories.upsertRepository(db, req.userId, context.repository).repository),
          candidates: summary.candidates,
          status: summary.status,
          message: summary.message,
          relevantCount: summary.relevantCount,
          nextPage: context.pagination?.nextPage ?? null,
          ambiguity: context.ambiguity,
        }));
      } catch (error) {
        if (error instanceof GitHubError) {
          throw new ApiError(githubErrorStatus(error.code), error.code, error.message);
        }
        throw error;
      }
    }),
  );

  return router;
}

export default repositoryRoutes;
