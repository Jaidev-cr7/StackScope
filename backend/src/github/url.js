// Parsing a GitHub URL.
//
// One parser, every kind of link, and a strict answer for anything it does
// not understand. The parser's job is to answer three questions and refuse
// everything else:
//
//   1. Which configured instance does this URL belong to? The answer is a
//      lookup in the trusted-instance table, never a substring test. A URL
//      whose host is not configured is refused even if it contains the word
//      "github" - `https://github.com.evil.test/owner/repo` is not GitHub.
//   2. Which repository is it about?
//   3. What kind of CI context does it point at?
//
// The kinds are the ones the product can act on:
//
//   repository     the repository root - "show me what failed here"
//   actions        the Actions tab - "show me the runs"
//   run            one workflow run
//   job            one job of a workflow run
//   workflow       one workflow file
//   pull_request   a pull request
//   commit         a commit
//   branch         a branch
//   file           a source file
//   directory      a directory
//   raw            a raw.githubusercontent.com link
//
// Two things are deliberately *not* decided here:
//
//   - A branch name that contains a slash makes `tree/feature/x/src/a.js`
//     ambiguous: the ref could be `feature` with the path `x/src/a.js`, or
//     the ref `feature/x` with the path `src/a.js`. The parser reports the
//     ambiguity and the resolver settles it against the API. Guessing would
//     silently investigate the wrong code.
//   - Whether a run actually failed. That is the resolver's job, and a
//     successful workflow must never be turned into a "failure".
import { GitHubInstanceError } from './instances.js';

/** The kinds of link the parser understands. */
export const URL_KINDS = Object.freeze({
  REPOSITORY: 'repository',
  ACTIONS: 'actions',
  RUN: 'run',
  JOB: 'job',
  WORKFLOW: 'workflow',
  PULL_REQUEST: 'pull_request',
  COMMIT: 'commit',
  BRANCH: 'branch',
  FILE: 'file',
  DIRECTORY: 'directory',
  RAW: 'raw',
});

/** Raised when a URL cannot be understood or is not trusted. */
export class GitHubUrlError extends Error {
  constructor(message, { code = 'invalid_url', detail = null } = {}) {
    super(message);
    this.name = 'GitHubUrlError';
    this.code = code;
    this.detail = detail;
  }
}

/** GitHub's own naming rules, so a crafted URL cannot name another host. */
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const NUMERIC_ID_RE = /^\d{1,20}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const WORKFLOW_RE = /^[A-Za-z0-9._-]{1,100}$/;

export function isValidOwner(value) {
  return typeof value === 'string' && OWNER_RE.test(value);
}

export function isValidRepo(value) {
  return (
    typeof value === 'string' &&
    REPO_RE.test(value) &&
    value !== '.' &&
    value !== '..' &&
    !value.startsWith('.git')
  );
}

/**
 * Decode one path segment.
 *
 * A segment that decodes to something containing a slash is refused: it is a
 * percent-encoded path separator, and accepting it would let a crafted URL
 * smuggle a path separator past the segment boundary the parser is relying
 * on.
 */
function decodeSegment(segment) {
  let decoded;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    throw new GitHubUrlError(`The URL contains an invalid percent-encoded sequence: "${segment}".`, {
      code: 'invalid_path',
    });
  }
  if (decoded.includes('/') || decoded.includes('\\')) {
    throw new GitHubUrlError(
      `The URL contains an encoded path separator ("${segment}"), which is not accepted.`,
      { code: 'encoded_slash' },
    );
  }
  if (decoded === '.' || decoded === '..') {
    throw new GitHubUrlError(`The URL contains a path traversal segment ("${decoded}").`, {
      code: 'invalid_path',
    });
  }
  if (decoded.includes('\0')) {
    throw new GitHubUrlError('The URL contains a null byte.', { code: 'invalid_path' });
  }
  return decoded;
}

/**
 * Split a path into decoded segments.
 *
 * An empty segment (from a doubled slash) is dropped rather than refused:
 * `https://github.com/owner/repo//actions` is a harmless variation of a
 * valid link.
 */
function splitPath(pathname) {
  return pathname
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => decodeSegment(segment));
}

/**
 * Give a URL a scheme if it does not have one.
 *
 * A trusted host pasted without a scheme (`github.com/owner/repo`) is a
 * reasonable thing for a user to type. Anything that *looks* like it has a
 * scheme is left alone so that `ftp://` and `file://` are rejected as
 * unsupported rather than mangled.
 */
function withScheme(input) {
  const trimmed = input.trim();
  if (trimmed === '') return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    // A scheme with no `//`, e.g. `mailto:` or `javascript:`.
    return trimmed;
  }
  return `https://${trimmed}`;
}

/**
 * Parse a GitHub URL.
 *
 * @param {string} input  the pasted link
 * @param {object} options
 * @param {object} options.registry  the trusted-instance registry
 * @returns {object} the parsed link
 * @throws {GitHubUrlError} when the link is not a link this application can act on
 */
export function parseGitHubUrl(input, { registry } = {}) {
  if (!registry) {
    throw new GitHubInstanceError('parseGitHubUrl needs a trusted-instance registry.');
  }

  const raw = typeof input === 'string' ? input.trim() : '';
  if (raw === '') {
    throw new GitHubUrlError('Paste a GitHub URL to investigate.', { code: 'empty_url' });
  }

  const candidate = withScheme(raw);
  if (candidate === null) {
    throw new GitHubUrlError('Paste a GitHub URL to investigate.', { code: 'empty_url' });
  }

  // Validate the raw path before WHATWG URL resolves dot segments.
  const inputParts = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)([^?#]*)/i.exec(candidate);
  if (/[\u0000-\u0020\\]/.test(inputParts?.[1] ?? '') ||
      /[\u0000-\u001f\\]/.test(inputParts?.[2] ?? '')) {
    throw new GitHubUrlError('The URL contains an invalid path.', { code: 'invalid_path' });
  }
  if (inputParts?.[1].includes('@')) {
    throw new GitHubUrlError('Remove the credentials from the GitHub URL.', { code: 'credentials_in_url' });
  }
  if (inputParts) splitPath(inputParts[2]);

  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw new GitHubUrlError(`The GitHub link is not a valid URL.`, { code: 'invalid_url' });
  }

  if (url.protocol !== 'https:') {
    throw new GitHubUrlError(
      `The GitHub link uses the "${url.protocol}" scheme. Use an HTTPS GitHub link.`,
      { code: 'unsupported_scheme' },
    );
  }

  // Credentials in a URL are never legitimate here, and they are a classic
  // way of making a link *look* like it points somewhere else.
  if (url.username || url.password) {
    throw new GitHubUrlError(
      'That link contains a username or password. Remove it - the GitHub token is configured on the server.',
      { code: 'credentials_in_url' },
    );
  }

  // The raw host is the one GitHub uses for file contents. It is trusted only
  // for the public instance, and only for the `raw` path shape.
  const isRawHost = url.hostname.toLowerCase() === 'raw.githubusercontent.com';
  const isPublicRaw = isRawHost && registry.instances.some((instance) => instance.webOrigin === 'https://github.com' && !instance.enterprise);

  let instance = null;
  if (isRawHost) {
    if (!isPublicRaw) {
      throw new GitHubUrlError(
        `"${url.hostname}" is not a host this application is configured to trust.`,
        { code: 'untrusted_host' },
      );
    }
    // The public instance, matched by its web host, provides the API origin.
    instance = registry.instances.find((candidateInstance) => candidateInstance.webOrigin === 'https://github.com' && !candidateInstance.enterprise) ?? null;
    if (!instance) {
      throw new GitHubUrlError('No public GitHub instance is configured.', { code: 'untrusted_host' });
    }
  } else {
    instance = registry.byHost.get(url.host.toLowerCase()) ?? null;
    if (!instance) {
      throw new GitHubUrlError(
        `"${url.host}" is not a GitHub instance this application is configured to trust. ` +
          `The configured instances are: ${[...registry.byHost.keys()].join(', ')}.`,
        { code: 'untrusted_host' },
      );
    }
  }

  // A port is only acceptable when the configured instance has that port.
  // `https://github.com:8443/owner/repo` is not GitHub.
  const configuredPort = isRawHost ? '' : new URL(instance.webUrl).port;
  if (url.port !== '' && url.port !== configuredPort) {
    throw new GitHubUrlError(
      `"${url.host}" is not a GitHub instance this application is configured to trust.`,
      { code: 'unexpected_port' },
    );
  }

  const segments = splitPath(url.pathname);

  if (isRawHost) {
    return parseRawPath(segments, instance, url, raw);
  }

  const prefix = instance.webPathPrefix;
  if (prefix && !url.pathname.startsWith(`${prefix}/`)) {
    throw new GitHubUrlError('The URL is outside the configured GitHub path.', { code: 'invalid_path' });
  }
  return parseRepositoryPath(prefix ? splitPath(url.pathname.slice(prefix.length)) : segments, instance, url, raw);
}

/**
 * `raw.githubusercontent.com/<owner>/<repo>/<ref>/<path...>`
 *
 * The ref is a single path segment, so a branch name with a slash cannot be
 * expressed here without ambiguity. A 40-character SHA is unambiguous; a
 * shorter ref is reported as ambiguous so the resolver can settle it against
 * the API rather than the parser guessing.
 */
function parseRawPath(segments, instance, url, raw) {
  if (segments.length < 4) {
    throw new GitHubUrlError(
      `The GitHub link does not name a file. A raw link looks like https://raw.githubusercontent.com/OWNER/REPO/REF/PATH.`,
      { code: 'invalid_path' },
    );
  }
  const [owner, repo, ...rest] = segments;
  assertOwnerRepo(owner, repo, raw);

  const ref = rest[0];
  const path = rest.slice(1).join('/');
  if (!path) {
    throw new GitHubUrlError(`The GitHub link does not name a file.`, { code: 'invalid_path' });
  }

  const unambiguous = /^[0-9a-f]{40}$/i.test(ref);
  return {
    kind: URL_KINDS.RAW,
    raw: true,
    instanceId: instance.id,
    webOrigin: instance.webOrigin,
    apiOrigin: instance.apiOrigin,
    owner,
    repo,
    runId: null,
    jobId: null,
    workflow: null,
    prNumber: null,
    sha: null,
    ref: unambiguous ? ref : null,
    refPrefix: ref,
    path,
    ambiguous: !unambiguous,
    refCandidates: unambiguous ? [{ ref, path }] : [],
    url: url.toString(),
  };
}

/** Check the owner and the repository name against GitHub's own rules. */
function assertOwnerRepo(owner, repo, raw) {
  if (!isValidOwner(owner)) {
    throw new GitHubUrlError(`"${owner}" is not a valid GitHub owner name.`, {
      code: 'invalid_identifier',
    });
  }
  if (!isValidRepo(repo)) {
    throw new GitHubUrlError(`"${repo}" is not a valid GitHub repository name.`, {
      code: 'invalid_identifier',
    });
  }
}

function base(segments, instance, url, owner, repo) {
  return {
    instanceId: instance.id,
    webOrigin: instance.webOrigin,
    apiOrigin: instance.apiOrigin,
    owner,
    repo,
    runId: null,
    jobId: null,
    workflow: null,
    prNumber: null,
    sha: null,
    ref: null,
    refPrefix: null,
    path: null,
    ambiguous: false,
    raw: false,
    url: url.toString(),
  };
}

/**
 * Parse the path of a repository link.
 *
 * The path shapes are read in the order GitHub's own router reads them:
 * the more specific prefixes first, so `/actions/runs/123` is not mistaken
 * for a directory called `actions`.
 */
function parseRepositoryPath(segments, instance, url, raw) {
  if (segments.length < 2) {
    throw new GitHubUrlError(
      `The GitHub link does not name a repository. A repository link looks like https://github.com/OWNER/REPO.`,
      { code: 'invalid_path' },
    );
  }

  const [owner, repo] = segments;
  assertOwnerRepo(owner, repo, raw);

  const result = base(segments, instance, url, owner, repo);
  const rest = segments.slice(2);

  if (rest.length === 0) {
    return { ...result, kind: URL_KINDS.REPOSITORY };
  }

  const [head, ...tail] = rest;

  switch (head) {
    case 'actions': {
      if (tail.length === 0) return { ...result, kind: URL_KINDS.ACTIONS };
      if (tail[0] === 'runs') {
        const afterRuns = tail.slice(1);
        if (afterRuns.length === 0) {
          throw new GitHubUrlError(`The GitHub link names the runs list but no run.`, { code: 'invalid_path' });
        }
        const runId = afterRuns[0];
        if (!NUMERIC_ID_RE.test(runId)) {
          throw new GitHubUrlError(`"${runId}" is not a valid workflow run id.`, {
            code: 'invalid_identifier',
          });
        }
        const afterRun = afterRuns.slice(1);
        // `/actions/runs/<id>/job/<jobId>` and `/actions/runs/<id>/jobs`.
        if (afterRun[0] === 'job') {
          const jobId = afterRun[1];
          if (afterRun.length !== 2 || !NUMERIC_ID_RE.test(jobId)) {
            throw new GitHubUrlError(`"${jobId}" is not a valid job id.`, {
              code: 'invalid_identifier',
            });
          }
          return { ...result, kind: URL_KINDS.JOB, runId, jobId };
        }
        if (afterRun.length === 1 && afterRun[0] === 'jobs') {
          return { ...result, kind: URL_KINDS.RUN, runId };
        }
        // `/attempts/<n>` and anything else GitHub adds later still identifies
        // the run itself.
        return { ...result, kind: URL_KINDS.RUN, runId };
      }
      if (tail[0] === 'workflows') {
        const workflow = tail[1];
        if (tail.length !== 2 || !workflow || !WORKFLOW_RE.test(workflow)) {
          throw new GitHubUrlError(`The GitHub link does not name a workflow.`, {
            code: 'invalid_identifier',
          });
        }
        return { ...result, kind: URL_KINDS.WORKFLOW, workflow };
      }
      throw new GitHubUrlError('This Actions path is unsupported.', { code: 'unsupported_url' });
    }

    case 'pull':
    case 'pulls': {
      const number = tail[0];
      if (!number || !NUMERIC_ID_RE.test(number) || !Number.isSafeInteger(Number(number))) {
        throw new GitHubUrlError(`The GitHub link does not name a pull request number.`, {
          code: 'invalid_identifier',
        });
      }
      return { ...result, kind: URL_KINDS.PULL_REQUEST, prNumber: Number(number) };
    }

    case 'commit':
    case 'commits': {
      const sha = tail[0];
      if (!sha || !SHA_RE.test(sha)) {
        throw new GitHubUrlError(`"${sha ?? ''}" is not a valid commit SHA.`, {
          code: 'invalid_identifier',
        });
      }
      return { ...result, kind: URL_KINDS.COMMIT, sha };
    }

    case 'tree': {
      if (tail.length === 0) {
        throw new GitHubUrlError(`The GitHub link does not name a branch or a directory.`, {
          code: 'invalid_path',
        });
      }
      if (tail.length === 1) {
        return { ...result, kind: URL_KINDS.BRANCH, ref: tail[0], refPrefix: tail[0] };
      }
      // More than one segment: the ref may contain a slash. The parser cannot
      // tell, so it reports the ambiguity and every candidate split.
      return {
        ...result,
        kind: URL_KINDS.DIRECTORY,
        refPrefix: tail[0],
        path: tail.slice(1).join('/'),
        ambiguous: true,
        refCandidates: buildRefCandidates(tail),
      };
    }

    case 'blob': {
      if (tail.length < 2) {
        throw new GitHubUrlError(`The GitHub link does not name a file.`, { code: 'invalid_path' });
      }
      return {
        ...result,
        kind: URL_KINDS.FILE,
        refPrefix: tail[0],
        path: tail.slice(1).join('/'),
        ambiguous: true,
        refCandidates: buildRefCandidates(tail).filter((candidate) => candidate.path),
      };
    }

    default:
      // The repository is identified, but the path is not something this
      // application can turn into a CI context.
      throw new GitHubUrlError(
        `The GitHub link points at ${owner}/${repo}, but the part after the repository name ` +
          '("' + head + '") is not something this application can investigate.',
        { code: 'unsupported_url', detail: { owner, repo, path: head } },
      );
  }
}

/**
 * Every way the tail of a `tree`/`blob` path can be split into a ref and a
 * path.
 *
 * The ref candidates run from the longest prefix to the shortest, because
 * GitHub resolves a slash in a branch name against the longest ref that
 * actually exists. The first candidate is the whole tail as the ref - the
 * reading that a branch called `feature/x` produces - and the rest split
 * the tail into a shorter ref and a path.
 */
function buildRefCandidates(tail) {
  const candidates = [{ ref: tail.join('/'), path: '' }];
  for (let length = tail.length - 1; length >= 1; length -= 1) {
    candidates.push({ ref: tail.slice(0, length).join('/'), path: tail.slice(length).join('/') });
  }
  return candidates;
}

/**
 * Parse a link to a workflow run only.
 *
 * Kept as a separate entry point because the import path needs a run and
 * nothing else: a repository URL must never be silently treated as a run id.
 */
export function parseRunUrl(input, { registry } = {}) {
  let parsed;
  try {
    parsed = parseGitHubUrl(input, { registry });
  } catch {
    return null;
  }
  if (parsed.kind !== URL_KINDS.RUN && parsed.kind !== URL_KINDS.JOB) return null;
  return { owner: parsed.owner, repo: parsed.repo, workflowRunId: parsed.runId };
}

export default parseGitHubUrl;
