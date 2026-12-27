// A read-only GitHub client.
//
// Deliberately built on plain `fetch` rather than an SDK, and deliberately
// read-only: it can look at a repository, read a workflow run, read a job's
// log and download a source archive. It cannot write, comment, trigger or
// open anything. The product investigates CI failures; it has no business
// pushing to a repository.
//
// Three things this module is careful about:
//
//   1. **The token goes to exactly one origin.** The Authorization header is
//      attached only when the request's origin is the instance's configured
//      API origin. Redirects are followed by hand, and the header is dropped
//      as soon as the redirect leaves that origin - a release asset on a CDN
//      must not receive the token.
//   2. **Only configured instances are reachable.** The base URL of every
//      request comes from the instance registry, never from a URL the user
//      supplied.
//   3. **The token is optional.** A public repository can be read
//      anonymously; without a token the API applies the anonymous rate limit
//      and refuses job logs.
import { Readable } from 'node:stream';

import { registerRuntimeSecret } from '../security/redact.js';
import { config, githubRegistry } from '../config.js';
import { parseGitHubUrl, URL_KINDS } from './url.js';

/**
 * Parse a link that must point at exactly one workflow run.
 *
 * Kept as a narrow helper because "is this a run?" and "what is this
 * repository?" are different questions. A repository link is *not* a run: it
 * returns null rather than being coerced into one.
 *
 * @param {string} value
 * @returns {{owner: string, repo: string, workflowRunId: string}|null}
 */
export function parseRunUrl(value) {
  try {
    const parsed = parseGitHubUrl(value, { registry: githubRegistry });
    if (parsed.kind !== URL_KINDS.RUN && parsed.kind !== URL_KINDS.JOB) return null;
    return { owner: parsed.owner, repo: parsed.repo, workflowRunId: parsed.runId };
  } catch {
    return null;
  }
}

/** The largest source archive that will be downloaded and extracted. */
export const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;

/** How many redirects are followed before giving up. */
export const MAX_REDIRECTS = 5;

export class GitHubError extends Error {
  constructor(message, { status = 0, code = 'github_error' } = {}) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
    this.code = code;
  }
}

/**
 * Create a client.
 *
 * @param {object} [options]
 * @param {string} [options.token]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {object} [options.registry]  the trusted-instance registry
 */
export function createGitHubClient({
  token = config.github.token,
  instanceTokens = config.github.instanceTokens,
  fetchImpl,
  registry = githubRegistry,
} = {}) {
  const doFetch = fetchImpl ?? fetch;
  registerRuntimeSecret(token);
  for (const value of Object.values(instanceTokens ?? {})) registerRuntimeSecret(value);

  function instanceById(id) {
    const instance = id == null ? registry.instances[0] : registry.instances.find((entry) => entry.id === id);
    if (!instance) throw new GitHubError('This GitHub instance is no longer configured.', { code: 'invalid_github_instance' });
    return instance;
  }

  /**
   * Perform one request, following redirects by hand.
   *
   * The Authorization header is attached only for the instance's own API
   * origin. On a redirect the header is re-evaluated against the *new* URL,
   * so a redirect to a different host receives the request without it.
   */
  async function rawRequest(instance, url, { accept = 'application/vnd.github+json', headers = {}, raw = false, method = 'GET', signal } = {}) {
    const credential = Object.hasOwn(instanceTokens ?? {}, instance.id)
      ? instanceTokens[instance.id]
      : instance === registry.instances[0] ? token : null;
    let current = new URL(url, `${instance.apiOrigin}${instance.apiPathPrefix}/`);
    let redirects = 0;

    for (;;) {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }

      const requestHeaders = {
        Accept: accept,
        'User-Agent': 'stackscope',
        ...headers,
      };
      if (redirects === 0 && instance.apiVersion) {
        requestHeaders['X-GitHub-Api-Version'] = instance.apiVersion;
      }
      // The token is sent to the API origin and nowhere else.
      if (credential && redirects === 0 && current.origin === instance.apiOrigin) {
        requestHeaders.Authorization = `Bearer ${credential}`;
      } else if (current.origin !== instance.apiOrigin || redirects > 0) {
        // A redirect left the API origin: the token is dropped, not merely
        // omitted by accident.
        delete requestHeaders.Authorization;
      }

      const requestSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000);

      let response;
      try {
        response = await doFetch(current.toString(), {
          method,
          headers: requestHeaders,
          redirect: 'manual',
          signal: requestSignal,
        });
      } catch (error) {
        if (signal?.aborted) {
          throw signal.reason ?? error;
        }
        throw new GitHubError('Could not reach the GitHub API.', {
          code: 'network_error',
        });
      }

      if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
        if (redirects >= MAX_REDIRECTS) {
          await response.body?.cancel().catch(() => {});
          throw new GitHubError('GitHub redirected too many times.', { code: 'too_many_redirects' });
        }
        redirects += 1;
        let next;
        try {
          next = new URL(response.headers.get('location'), current);
        } catch {
          await response.body?.cancel().catch(() => {});
          throw new GitHubError('GitHub redirected to an address that is not a URL.', {
            code: 'invalid_redirect',
          });
        }
        const publicDownload = !instance.enterprise && raw && !next.port &&
          (next.hostname === 'codeload.github.com' ||
           next.hostname.endsWith('.actions.githubusercontent.com') ||
           next.hostname.endsWith('.blob.core.windows.net') &&
             /^productionresultssa[a-z0-9]+\.blob\.core\.windows\.net$/.test(next.hostname));
        const configuredOrigin = next.origin === instance.apiOrigin ||
          (raw && (next.origin === instance.webOrigin || instance.downloadOrigins?.includes(next.origin)));
        if (next.protocol !== 'https:' || next.username || next.password ||
            (!configuredOrigin && !publicDownload)) {
          await response.body?.cancel().catch(() => {});
          throw new GitHubError('GitHub redirected to a destination outside the configured download origins.', {
            code: 'invalid_redirect',
          });
        }
        await response.body?.cancel().catch(() => {});
        current = next;
        continue;
      }

      return response;
    }
  }

  /** Perform one request and turn a non-2xx answer into a typed error. */
  async function request(instance, path, options = {}) {
    const base = `${instance.apiOrigin}${instance.apiPathPrefix}`;
    const response = await rawRequest(instance, `${base}${path}`, options);

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw toGitHubError(response, path, instance);
    }

    if (options.raw) return response;
    if (response.status === 204) return null;
    return response.json();
  }

  /**
   * Follow a paginated collection.
   *
   * GitHub's `Link` header names the next page. The header is only trusted
   * when it points at the instance's own API origin, so a hostile response
   * cannot steer the client at another host.
   */
  async function paginate(instance, path, { perPage = 100, maxPages = 10, pagination, signal } = {}) {
    const results = [];
    let next = new URL(`${instance.apiOrigin}${instance.apiPathPrefix}${path}`);
    next.searchParams.set('per_page', String(perPage));
    if (pagination?.page > 1) next.searchParams.set('page', String(pagination.page));
    let pages = 0;

    while (next && pages < maxPages) {
      pages += 1;
      const response = await rawRequest(instance, next, {
        accept: 'application/vnd.github+json',
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw toGitHubError(response, next.pathname, instance);
      }

      const data = await response.json();
      const items = Array.isArray(data) ? data : (data.items ?? data.workflow_runs ?? data.workflows ?? data.jobs ?? []);
      results.push(...items);

      const link = response.headers.get('link') ?? '';
      const match = /<([^>]+)>;\s*rel="next"/.exec(link);
      if (!match) break;
      let nextUrl;
      try {
        nextUrl = new URL(match[1]);
      } catch {
        break;
      }
      // GitHub may switch from a named repository URL to its numeric route.
      // Keep the original collection and filters, and use only the page number.
      if (nextUrl.origin !== instance.apiOrigin || nextUrl.username || nextUrl.password ||
          !nextUrl.pathname.startsWith(`${instance.apiPathPrefix}/`)) break;
      const nextPage = Number(nextUrl.searchParams.get('page'));
      const currentPage = Number(next.searchParams.get('page') ?? 1);
      if (nextPage !== currentPage + 1 || nextPage > 20) break;
      if (pagination) {
        pagination.nextPage = nextPage;
        break;
      }
      next.searchParams.set('page', String(nextPage));
    }

    return results;
  }

  return {
    registry,

    /** The instances this client can talk to. */
    instances: registry.instances,

    /** Look up one instance by id. */
    instance(instanceId) {
      return instanceById(instanceId);
    },

    /** The repository's metadata. */
    async getRepository({ owner, repo, instanceId, signal }) {
      const instance = instanceById(instanceId);
      const data = await request(instance, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, { signal });
      const visibility = data.visibility === 'internal' ? 'internal'
        : data.private === true || data.visibility === 'private' ? 'private'
          : data.visibility === 'public' || data.private === false ? 'public' : 'private';
      return {
        id: String(data.id ?? ''),
        owner: data.owner?.login ?? owner,
        name: data.name ?? repo,
        fullName: data.full_name ?? `${owner}/${repo}`,
        private: visibility !== 'public',
        visibility,
        defaultBranch: data.default_branch ?? null,
        description: data.description ?? null,
        htmlUrl: data.html_url ?? null,
        cloneUrl: data.clone_url ?? null,
        archived: Boolean(data.archived),
        disabled: Boolean(data.disabled),
        updatedAt: data.updated_at ?? null,
        pushedAt: data.pushed_at ?? null,
        permissions: data.permissions ?? null,
        instanceId: instance.id,
      };
    },

    /** The workflows the repository has. */
    async listWorkflows({ owner, repo, instanceId }) {
      const instance = instanceById(instanceId);
      const workflows = await paginate(
        instance,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows`,
      );
      return workflows.map((workflow) => ({
        id: String(workflow.id ?? ''),
        name: workflow.name ?? null,
        path: workflow.path ?? null,
        state: workflow.state ?? null,
        instanceId: instance.id,
      }));
    },

    /**
     * The workflow runs of a repository, newest first.
     *
     * The filters mirror the GitHub API's own; an empty filter means "every
     * run", which is what a repository link resolves to.
     */
    async listWorkflowRuns({ owner, repo, instanceId, branch, event, status, workflow, headSha, perPage = 50, maxPages = 5, pagination }) {
      const instance = instanceById(instanceId);
      const query = new URLSearchParams();
      if (branch) query.set('branch', branch);
      if (event) query.set('event', event);
      if (status) query.set('status', status);
      if (headSha) query.set('head_sha', headSha);
      const scope = workflow == null ? 'actions' : `actions/workflows/${encodeURIComponent(workflow)}`;
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${scope}/runs?${query}`;
      const items = await paginate(instance, path, { perPage, maxPages, pagination });
      return items.map((run) => normaliseRun(run, instance.id));
    },

    /** The workflow runs of one pull request. */
    async listPullRequestRuns({ owner, repo, prNumber, instanceId, pagination }) {
      const runs = await this.listWorkflowRuns({ owner, repo, instanceId, pagination });
      return runs.filter((run) => run.pullRequestNumbers.includes(Number(prNumber)));
    },

    /** The workflow runs made from one commit. */
    async listCommitRuns({ owner, repo, sha, instanceId, pagination }) {
      const runs = await this.listWorkflowRuns({ owner, repo, instanceId, headSha: sha, pagination });
      return runs.filter((run) => run.headSha?.toLowerCase() === sha.toLowerCase());
    },

    /** One pull request's metadata. */
    async getPullRequest({ owner, repo, prNumber, instanceId }) {
      const instance = instanceById(instanceId);
      const data = await request(
        instance,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`,
      );
      return {
        number: Number(data.number ?? prNumber),
        title: data.title ?? null,
        state: data.state ?? null,
        headSha: data.head?.sha ?? null,
        headRef: data.head?.ref ?? null,
        baseRef: data.base?.ref ?? null,
        htmlUrl: data.html_url ?? null,
        merged: Boolean(data.merged),
      };
    },

    /** One commit's metadata. */
    async getCommit({ owner, repo, sha, instanceId }) {
      const instance = instanceById(instanceId);
      const data = await request(
        instance,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}`,
      );
      return {
        sha: data.sha ?? sha,
        message: data.commit?.message ?? null,
        htmlUrl: data.html_url ?? null,
        author: data.commit?.author?.name ?? null,
        date: data.commit?.author?.date ?? null,
      };
    },

    /**
     * The branches of a repository.
     *
     * Only the branch names are needed - they are what a `tree/<branch>` link
     * is resolved against - so the listing is by name.
     */
    async listBranches({ owner, repo, instanceId, perPage = 100, maxPages = 10 }) {
      const instance = instanceById(instanceId);
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=${perPage}`;
      const items = await paginate(instance, path, { perPage, maxPages });
      return items.map((branch) => ({
        name: branch.name ?? null,
        sha: branch.commit?.sha ?? null,
      }));
    },

    /** One entry of the repository tree at a ref. */
    async getContents({ owner, repo, path: filePath, ref, instanceId }) {
      const instance = instanceById(instanceId);
      const query = ref ? `?ref=${encodeURIComponent(ref)}` : '';
      const encoded = String(filePath ?? '')
        .split('/')
        .filter(Boolean)
        .map((segment) => encodeURIComponent(segment))
        .join('/');
      const data = await request(
        instance,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encoded}${query}`,
      );
      if (Array.isArray(data)) {
        return data.map((entry) => ({
          type: entry.type ?? 'file',
          name: entry.name ?? null,
          path: entry.path ?? null,
          sha: entry.sha ?? null,
        }));
      }
      return {
        type: data.type ?? 'file',
        name: data.name ?? null,
        path: data.path ?? null,
        sha: data.sha ?? null,
        size: data.size ?? null,
      };
    },

    /** The workflow run's metadata. */
    async getWorkflowRun({ owner, repo, workflowRunId, instanceId, signal }) {
      const instance = instanceById(instanceId);
      const data = await request(
        instance,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${encodeURIComponent(workflowRunId)}`,
        { signal },
      );
      return {
        ...normaliseRun(data, instance.id),
        runNumber: data.run_number ?? null,
        runAttempt: data.run_attempt ?? null,
        htmlUrl: data.html_url ?? null,
        createdAt: data.created_at ?? null,
        updatedAt: data.updated_at ?? null,
        jobsUrl: data.jobs_url ?? null,
      };
    },

    /** The jobs of a workflow run. */
    async listJobs({ owner, repo, workflowRunId, runAttempt, instanceId, signal }) {
      const instance = instanceById(instanceId);
      const attemptPath = Number.isSafeInteger(runAttempt) && runAttempt > 0 ? `/attempts/${runAttempt}` : '';
      const path =
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/` +
        `${encodeURIComponent(workflowRunId)}${attemptPath}/jobs?per_page=100`;
      const items = await paginate(instance, path, { perPage: 100, maxPages: 5, signal });
      return items.map((job) => ({
        id: String(job.id ?? ''),
        name: job.name ?? null,
        status: job.status ?? null,
        conclusion: job.conclusion ?? null,
        startedAt: job.started_at ?? null,
        completedAt: job.completed_at ?? null,
        steps: (job.steps ?? []).map((step) => ({
          number: step.number ?? null,
          name: step.name ?? null,
          status: step.status ?? null,
          conclusion: step.conclusion ?? null,
        })),
      }));
    },

    /**
     * The plain-text log of one job.
     *
     * The run-level log endpoint answers with a zip archive; the job-level
     * endpoint answers with the log itself, which is what the parser wants.
     *
     * This is the one endpoint that needs a token. GitHub lets an anonymous
     * caller read a run's metadata, its jobs and its source archive, but the
     * job log is refused with a 403 - and the log is the thing the whole
     * investigation is about. The error says so, rather than leaving the
     * caller to work it out from a status code.
     */
    async getJobLog({ owner, repo, jobId, instanceId, signal }) {
      const instance = instanceById(instanceId);
      const response = await request(
        instance,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/jobs/${encodeURIComponent(jobId)}/logs`,
        { accept: 'application/vnd.github.v3+json', raw: true, signal },
      );
      const buffer = await readBounded(response, 10 * 1024 * 1024, 'log_too_large', signal);
      if (!buffer.length) throw new GitHubError('GitHub returned an empty job log.', { code: 'missing_logs' });
      return buffer.toString('utf8');
    },

    /**
     * The source archive for a ref, as a gzipped tar.
     *
     * The caller gets a *factory* rather than a stream, because the extraction
     * code needs to read the archive twice: once to validate every entry
     * before writing anything, and once to extract. The archive is therefore
     * buffered, which is also what lets the two passes see the same bytes.
     */
    async getSourceArchive({ owner, repo, ref, instanceId, signal }) {
      const instance = instanceById(instanceId);
      const response = await request(
        instance,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tarball/${encodeURIComponent(ref)}`,
        { accept: 'application/vnd.github+json', raw: true, signal },
      );

      const buffer = await readBounded(response, MAX_ARCHIVE_BYTES, 'archive_too_large', signal);

      return {
        contentType: response.headers.get('content-type'),
        streamFactory: () => Readable.from([buffer]),
      };
    },
  };
}

async function readBounded(response, maxBytes, code, signal) {
  const tooLarge = () => new GitHubError('The GitHub download exceeds the configured size limit.', { code });
  if (signal?.aborted) {
    await response.body?.cancel().catch(() => {});
    throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
  }
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw tooLarge();
  }
  // Production fetch always supplies a stream for a non-empty response.
  if (!response.body) {
    const buffer = Buffer.from(code === 'log_too_large' ? await response.text() : await response.arrayBuffer());
    if (buffer.length > maxBytes) throw tooLarge();
    return buffer;
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    if (signal?.aborted) {
      await response.body?.cancel().catch(() => {});
      throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }
    length += chunk.length;
    if (length > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

/** Normalise a workflow run into the shape the product uses. */
function normaliseRun(data, instanceId) {
  return {
    id: String(data.id ?? ''),
    name: data.name ?? null,
    headSha: data.head_sha ?? null,
    runNumber: data.run_number ?? null,
    runAttempt: data.run_attempt ?? null,
    repositoryId: data.repository?.id == null ? null : String(data.repository.id),
    createdAt: data.created_at ?? null,
    updatedAt: data.updated_at ?? null,
    workflowFile: data.path ?? null,
    pullRequestNumbers: (data.pull_requests ?? []).map((pull) => pull.number),
    pullRequestNumber: data.pull_requests?.[0]?.number ?? null,
    headBranch: data.head_branch ?? null,
    status: data.status ?? null,
    conclusion: data.conclusion ?? null,
    event: data.event ?? null,
    htmlUrl: data.html_url ?? null,
    instanceId,
  };
}

/**
 * Turn a non-2xx answer into a typed, explained error.
 *
 * The code matters more than the message: the API maps codes onto status
 * codes, and a caller needs to tell "not found" from "not allowed" from
 * "slow down".
 */
function toGitHubError(response, path, instance) {
  const status = response.status;

  // GitHub's rate limit is a 403 with a header saying so.
  const remaining = response.headers.get('x-ratelimit-remaining');
  const retryAfter = response.headers.get('retry-after');
  if (status === 403 && (remaining === '0' || retryAfter)) {
    return new GitHubError(
      'GitHub is rate-limiting this installation. Wait for the rate limit to reset and try again.',
      { status, code: 'rate_limited' },
    );
  }
  if (status === 429) {
    return new GitHubError(
      /^\d{1,9}$/.test(retryAfter ?? '')
        ? `GitHub is rate-limiting this installation. Try again in ${retryAfter} seconds.`
        : 'GitHub is rate-limiting this installation. Try again shortly.',
      { status, code: 'rate_limited' },
    );
  }

  if (status === 401) {
    return new GitHubError(
      'GitHub rejected this installation’s credential. Check GITHUB_TOKEN or GITHUB_INSTANCE_TOKENS for an expired or revoked token.',
      { status, code: 'unauthorized' },
    );
  }

  if (status === 404) {
    // Match `requireRepositoryAccess` for repository 404s so an unprivileged
    // user cannot distinguish a non-existent repository from a private
    // repository visible to GITHUB_TOKEN.
    if (/(?:^|\/)repos\/[^/]+\/[^/]+\/?$/.test(path)) {
      return new GitHubError(
        'The repository does not exist or is unavailable to this account.',
        { status, code: 'not_found' },
      );
    }
    return new GitHubError(
      'GitHub answered 404. The repository or run does not exist, or the token cannot see it - ' +
        'a private repository answers 404 to a caller without access.',
      { status, code: 'not_found' },
    );
  }

  if (status === 403) {
    if (/^required(?:;|$)/i.test(response.headers.get('x-github-sso') ?? '')) {
      return new GitHubError('The organization requires SSO authorization for this GitHub credential.', {
        status, code: 'forbidden',
      });
    }
    const message = path.includes('/logs')
      ? 'GitHub refused the job log. Reading it needs a token with repository access and Actions read permission in GITHUB_TOKEN or GITHUB_INSTANCE_TOKENS.'
      : `GitHub answered 403 for ${path}. The token does not have permission for this repository or resource.`;
    return new GitHubError(message, { status, code: 'forbidden' });
  }

  return new GitHubError(`GitHub answered ${status} for ${path} on ${instance.apiOrigin}.`, {
    status,
    code: 'github_error',
  });
}

export default createGitHubClient;
