// Display-only vocabulary that mirrors the backend's domain constants.
//
// Nothing in this file *decides* anything. In particular the verification
// statuses below exist so the UI can label a status the backend already
// decided; there is deliberately no helper here that derives a verification
// status from a patch, a diff or a model output.

// The eight seeded fixtures. The backend validates `fixtureId` against the same
// list; this copy is only used to label the picker.
export const FIXTURES = Object.freeze([
  { id: '01-logic-bug', title: 'Cart total ignores item quantity', kind: 'logic bug' },
  { id: '02-missing-dependency', title: 'Missing runtime dependency', kind: 'dependency' },
  { id: '03-syntax-error', title: 'Syntax error in a source file', kind: 'syntax' },
  { id: '04-undefined-variable', title: 'Reference to an undefined variable', kind: 'runtime' },
  { id: '05-missing-config-key', title: 'Missing configuration key', kind: 'config' },
  { id: '06-broken-import', title: 'Import of a module that does not exist', kind: 'import' },
  { id: '07-wrong-test-expectation', title: 'Test asserts the wrong value', kind: 'test' },
  { id: '08-undiagnosable', title: 'Undiagnosable failure', kind: 'negative control' },
]);

export const RUN_STATES = Object.freeze([
  'CREATED',
  'QUEUED',
  'FETCHING_SOURCE',
  'INVESTIGATING',
  'PATCH_PROPOSED',
  'VALIDATING',
  'COMPLETED',
  'FAILED',
  'TRACKING',
  'TRACKING_EXPIRED',
  'CANCELLED',
]);

export const TERMINAL_RUN_STATES = Object.freeze(['COMPLETED', 'FAILED', 'CANCELLED', 'TRACKING_EXPIRED']);

/** The only three verification statuses the backend may report. */
export const VERIFICATION_STATUSES = Object.freeze(['VERIFIED', 'APPLIES_CLEANLY', 'UNVERIFIED']);

export const SSE_EVENT_TYPES = Object.freeze([
  'run.created',
  'run.state',
  'run.failed',
  'job.queued',
  'source.ready',
  'log.ready',
  'step.discovered',
  'agent.started',
  'agent.tool_call',
  'agent.tool_result',
  'agent.diagnosis',
  'patch.ready',
  'verification.started',
  'verification.result',
  'dependency.setup',
  'run.completed',
  'log',
  'tracking.updated',
  'run.cancelled',
]);

/** Events after which the cached run may have changed shape. */
export const RUN_MUTATING_EVENTS = Object.freeze([
  'run.state',
  'run.failed',
  'run.completed',
  'run.cancelled',
  'agent.diagnosis',
  'patch.ready',
  'dependency.setup',
  'verification.result',
  'tracking.updated',
  'log.ready',
]);

/** owner/repo/actions/runs/<id> - the only import shape the backend accepts. */
export const RUN_URL_PATTERN =
  /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/actions\/runs\/(\d+)(?:[/?#]\S*)?$/;

export function parseRunUrl(value, origins = []) {
  const trimmed = (value ?? '').trim();
  const match = RUN_URL_PATTERN.exec(trimmed);
  if (match) return { owner: match[1], repo: match[2], workflowRunId: match[3] };
  if (!trimmed || !origins?.length) return null;
  try {
    const url = new URL(trimmed);
    const allowedOrigins = new Set(
      [...PUBLIC_REPOSITORY_ORIGINS, ...origins].map((o) => {
        try { return new URL(o).origin; } catch { return ''; }
      }).filter(Boolean),
    );
    if (!allowedOrigins.has(url.origin)) return null;
    const pathMatch = /^\/([^/\s]+)\/([^/\s]+)\/actions\/runs\/(\d+)(?:\/jobs\/\d+)?\/?$/.exec(url.pathname);
    if (!pathMatch) return null;
    return { owner: pathMatch[1], repo: pathMatch[2], workflowRunId: pathMatch[3] };
  } catch {
    return null;
  }
}

/**
 * The GitHub link shapes the backend accepts in Repository Mode.
 *
 * This is a *convenience* check, so the user finds out that a link is
 * malformed before a request is sent. The server validates every link
 * again, and it is the server's answer that decides what happens.
 */
const PUBLIC_REPOSITORY_ORIGINS = ['https://github.com', 'https://www.github.com'];

/**
 * @typedef {object} RepositoryLink
 * @property {string} kind  what the link points at
 * @property {string} owner
 * @property {string} repo
 */

/**
 * Describe a GitHub link, or return null when it is not one.
 *
 * @param {string} value
 * @returns {RepositoryLink|null}
 */
export function parseRepositoryUrl(value, configuredUrls = []) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
    ? raw
    : `https://${raw.replace(/^\/\//, '')}`;

  let url;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;

  const isRaw = url.origin === 'https://raw.githubusercontent.com';
  const matchingBase = [...PUBLIC_REPOSITORY_ORIGINS, ...configuredUrls]
    .find((base) => url.href.startsWith(`${base}/`));
  if (!isRaw && !matchingBase) return null;
  const pathname = matchingBase ? url.href.slice(matchingBase.length).split(/[?#]/, 1)[0] : url.pathname;
  const segments = pathname.split('/').filter(Boolean).map(decodeSegment);
  if (segments.some((segment) => !segment)) return null;
  if (segments.length < 2) return null;

  const [owner, repo, ...rest] = segments;
  if (!owner || !repo) return null;

  if (isRaw) {
    return rest.length >= 2 ? { kind: 'raw', owner, repo, rest } : null;
  }

  const [head, ...tail] = rest;
  switch (head) {
    case undefined:
      return { kind: 'repository', owner, repo, rest: [] };
    case 'actions':
      if (tail[0] === 'runs' && /^\d+$/.test(tail[1] ?? '')) {
        if (tail[2] === 'job' && /^\d+$/.test(tail[3] ?? '')) {
          return { kind: 'job', owner, repo, rest: tail.slice(1) };
        }
        return { kind: 'run', owner, repo, rest: tail.slice(1) };
      }
      if (tail[0] === 'workflows' && tail[1]) {
        return { kind: 'workflow', owner, repo, rest: tail.slice(1) };
      }
      return { kind: 'actions', owner, repo, rest: tail };
    case 'pull':
    case 'pulls':
      return /^\d+$/.test(tail[0] ?? '') ? { kind: 'pull_request', owner, repo, rest: tail } : null;
    case 'commit':
    case 'commits':
      return /^[0-9a-f]{7,40}$/i.test(tail[0] ?? '') ? { kind: 'commit', owner, repo, rest: tail } : null;
    case 'tree':
      return tail.length ? { kind: tail.length === 1 ? 'branch' : 'directory', owner, repo, rest: tail } : null;
    case 'blob':
      return tail.length >= 2 ? { kind: 'file', owner, repo, rest: tail } : null;
    default:
      return null;
  }
}

function decodeSegment(segment) {
  try {
    const decoded = decodeURIComponent(segment);
    return decoded.includes('/') ? '' : decoded;
  } catch {
    return '';
  }
}

/** The kinds of GitHub link the UI can talk about. */
export const REPOSITORY_LINK_KINDS = Object.freeze([
  'repository',
  'actions',
  'run',
  'job',
  'workflow',
  'pull_request',
  'commit',
  'branch',
  'file',
  'directory',
  'raw',
]);

/** How a candidate run is classified. The backend decides; this only labels. */
export const RUN_CLASSIFICATIONS = Object.freeze([
  'failed',
  'in_progress',
  'successful',
  'cancelled',
  'skipped',
  'unknown',
]);

export const CLASSIFICATION_META = Object.freeze({
  failed: { label: 'Failed', tone: 'danger' },
  in_progress: { label: 'In progress', tone: 'info' },
  successful: { label: 'Successful', tone: 'success' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
  skipped: { label: 'Skipped', tone: 'neutral' },
  unknown: { label: 'Unknown', tone: 'warning' },
});