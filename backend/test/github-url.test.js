// The GitHub URL parser.
//
// The parser is the front door of Repository Mode: it decides what a pasted
// link points at, and it refuses anything that does not belong to a
// configured GitHub instance.
//
// Every case here is a mock or a pure function. Nothing in this file makes
// a network call.
import { describe, it, expect } from 'vitest';

import {
  parseGitHubUrl,
  parseRunUrl,
  URL_KINDS,
  GitHubUrlError,
} from '../src/github/url.js';
import {
  buildInstanceRegistry,
  parseEnterpriseInstances,
  normalizeInstance,
  GitHubInstanceError,
} from '../src/github/instances.js';
import { config, githubRegistry } from '../src/config.js';

const publicRegistry = buildInstanceRegistry({
  webUrl: 'https://github.com',
  apiUrl: 'https://api.github.com',
});

const enterpriseRegistry = buildInstanceRegistry({
  webUrl: 'https://github.com',
  apiUrl: 'https://api.github.com',
  enterpriseInstances: parseEnterpriseInstances(
    JSON.stringify([
      { name: 'acme', webUrl: 'https://git.acme.test', apiUrl: 'https://git.acme.test/api/v3' },
    ]),
  ),
});

function parse(value, registry = publicRegistry) {
  return parseGitHubUrl(value, { registry });
}

describe('the trusted-instance registry', () => {
  it('accepts the public GitHub by default', () => {
    expect(publicRegistry.instances).toHaveLength(1);
    expect(publicRegistry.instances[0].webOrigin).toBe('https://github.com');
    expect(publicRegistry.instances[0].apiOrigin).toBe('https://api.github.com');
    expect(publicRegistry.instances[0].enterprise).toBe(false);
  });

  it('accepts a configured Enterprise instance with an API path prefix', () => {
    const instance = enterpriseRegistry.instances[1];
    expect(instance.webOrigin).toBe('https://git.acme.test');
    expect(instance.apiUrl).toBe('https://git.acme.test/api/v3');
    expect(instance.apiPathPrefix).toBe('/api/v3');
    expect(instance.enterprise).toBe(true);
  });

  it('refuses an instance that is not https', () => {
    expect(() =>
      normalizeInstance({ webUrl: 'http://git.acme.test', apiUrl: 'https://git.acme.test/api/v3' }),
    ).toThrow(GitHubInstanceError);
  });

  it('refuses an instance whose URL carries credentials', () => {
    expect(() =>
      normalizeInstance({
        webUrl: 'https://user:pass@git.acme.test',
        apiUrl: 'https://git.acme.test/api/v3',
      }),
    ).toThrow(/username or password/);
  });

  it('refuses an instance whose URL carries a query string or a fragment', () => {
    expect(() =>
      normalizeInstance({
        webUrl: 'https://git.acme.test?a=1',
        apiUrl: 'https://git.acme.test/api/v3',
      }),
    ).toThrow(/query string or a fragment/);
  });

  it('refuses a malformed instance list', () => {
    expect(() => parseEnterpriseInstances('not json')).toThrow(/must be a JSON array/);
    expect(() => parseEnterpriseInstances('{"a":1}')).toThrow(/must be a JSON array/);
  });

  it('refuses two instances with the same origin', () => {
    expect(() =>
      parseEnterpriseInstances(
        JSON.stringify([
          { webUrl: 'https://git.acme.test', apiUrl: 'https://git.acme.test/api/v3' },
          { webUrl: 'https://git.acme.test', apiUrl: 'https://other.acme.test/api/v3' },
        ]),
      ),
    ).toThrow(/same web origin/);
  });

  it('is validated at startup, not at first use', () => {
    // The configuration builds the registry when the module loads, so a
    // misconfiguration is a startup error.
    expect(githubRegistry.instances.length).toBeGreaterThan(0);
    expect(githubRegistry.byHost.has('github.com')).toBe(true);
  });
});

describe('parsing a repository link', () => {
  it('accepts a repository root', () => {
    const parsed = parse('https://github.com/acme/widgets');
    expect(parsed.kind).toBe(URL_KINDS.REPOSITORY);
    expect(parsed.owner).toBe('acme');
    expect(parsed.repo).toBe('widgets');
  });

  it('accepts www.github.com', () => {
    expect(parse('https://www.github.com/acme/widgets').kind).toBe(URL_KINDS.REPOSITORY);
  });

  it('accepts surrounding whitespace and a trailing slash', () => {
    expect(parse('   https://github.com/acme/widgets/  ').kind).toBe(URL_KINDS.REPOSITORY);
  });

  it('accepts a query string and a fragment', () => {
    expect(parse('https://github.com/acme/widgets?tab=readme#top').kind).toBe(
      URL_KINDS.REPOSITORY,
    );
  });

  it('accepts a scheme-less trusted URL', () => {
    expect(parse('github.com/acme/widgets').kind).toBe(URL_KINDS.REPOSITORY);
  });

  it('accepts the Actions tab', () => {
    expect(parse('https://github.com/acme/widgets/actions').kind).toBe(URL_KINDS.ACTIONS);
  });

  it('accepts a workflow run', () => {
    const parsed = parse('https://github.com/acme/widgets/actions/runs/42');
    expect(parsed.kind).toBe(URL_KINDS.RUN);
    expect(parsed.runId).toBe('42');
  });

  it('accepts a job of a workflow run', () => {
    const parsed = parse('https://github.com/acme/widgets/actions/runs/42/job/7');
    expect(parsed.kind).toBe(URL_KINDS.JOB);
    expect(parsed.runId).toBe('42');
    expect(parsed.jobId).toBe('7');
  });

  it('accepts a specific workflow', () => {
    const parsed = parse('https://github.com/acme/widgets/actions/workflows/ci.yml');
    expect(parsed.kind).toBe(URL_KINDS.WORKFLOW);
    expect(parsed.workflow).toBe('ci.yml');
  });

  it('accepts a pull request', () => {
    const parsed = parse('https://github.com/acme/widgets/pull/17');
    expect(parsed.kind).toBe(URL_KINDS.PULL_REQUEST);
    expect(parsed.prNumber).toBe(17);
  });

  it('accepts a commit', () => {
    const parsed = parse('https://github.com/acme/widgets/commit/abc1234');
    expect(parsed.kind).toBe(URL_KINDS.COMMIT);
    expect(parsed.sha).toBe('abc1234');
  });

  it('accepts a branch', () => {
    const parsed = parse('https://github.com/acme/widgets/tree/main');
    expect(parsed.kind).toBe(URL_KINDS.BRANCH);
    expect(parsed.ref).toBe('main');
  });

  it('accepts a source file and a directory', () => {
    expect(parse('https://github.com/acme/widgets/blob/main/src/a.js').kind).toBe(URL_KINDS.FILE);
    expect(parse('https://github.com/acme/widgets/tree/main/src').kind).toBe(
      URL_KINDS.DIRECTORY,
    );
  });

  it('accepts a raw source link', () => {
    const parsed = parse(
      'https://raw.githubusercontent.com/acme/widgets/0123456789abcdef0123456789abcdef01234567/src/a.js',
    );
    expect(parsed.kind).toBe(URL_KINDS.RAW);
    expect(parsed.owner).toBe('acme');
    expect(parsed.repo).toBe('widgets');
    expect(parsed.path).toBe('src/a.js');
    // A full SHA is unambiguous, so the ref is settled.
    expect(parsed.ambiguous).toBe(false);
    expect(parsed.ref).toBe('0123456789abcdef0123456789abcdef01234567');
  });

  it('reports an ambiguous raw link rather than guessing', () => {
    const parsed = parse('https://raw.githubusercontent.com/acme/widgets/main/src/a.js');
    expect(parsed.kind).toBe(URL_KINDS.RAW);
    expect(parsed.ambiguous).toBe(true);
    expect(parsed.ref).toBeNull();
    expect(parsed.refPrefix).toBe('main');
  });
});

describe('the parser refuses what it should', () => {
  it('refuses a host that is not a configured instance', () => {
    expect(() => parse('https://gitlab.com/acme/widgets')).toThrow(/not a GitHub instance/);
  });

  it('refuses a lookalike host', () => {
    expect(() => parse('https://github.com.evil.test/acme/widgets')).toThrow(
      /not a GitHub instance/,
    );
    expect(() => parse('https://notgithub.com/acme/widgets')).toThrow(
      /not a GitHub instance/,
    );
  });

  it('refuses a URL with credentials in it', () => {
    expect(() => parse('https://user:pass@github.com/acme/widgets')).toThrow(
      /Remove the credentials/,
    );
  });

  it('refuses an unexpected port', () => {
    expect(() => parse('https://github.com:8443/acme/widgets')).toThrow(
      /not a GitHub instance/,
    );
  });

  it('refuses an unsupported scheme', () => {
    expect(() => parse('ftp://github.com/acme/widgets')).toThrow(/Use an HTTPS/);
  });

  it('refuses an encoded path separator', () => {
    expect(() => parse('https://github.com/acme/widgets%2F..%2Fetc')).toThrow(
      /encoded path separator/,
    );
  });

  it('rejects traversal before URL normalization', () => {
    expect(() => parse('https://github.com/acme/%2e%2e')).toThrow(/path traversal/);
    expect(() => parse('https://github.com/acme/widgets/../../../etc/passwd')).toThrow(/path traversal/);
  });

  it('refuses an invalid owner or repository name', () => {
    expect(() => parse('https://github.com/ac me/widgets')).toThrow();
    expect(() => parse('https://github.com/acme/.git')).toThrow();
  });

  it('refuses a run id that is not a number', () => {
    expect(() => parse('https://github.com/acme/widgets/actions/runs/abc')).toThrow(
      /not a valid workflow run id/,
    );
  });

  it('refuses a malformed path', () => {
    expect(() => parse('https://github.com/')).toThrow(/does not name a repository/);
    expect(() => parse('https://github.com/acme')).toThrow(/does not name a repository/);
  });

  it('refuses an empty link', () => {
    expect(() => parse('   ')).toThrow(/Paste a GitHub URL/);
  });

  it('refuses a path it cannot turn into a CI context', () => {
    expect(() => parse('https://github.com/acme/widgets/issues/3')).toThrow(
      /not something this application can investigate/,
    );
  });
});

describe('a branch name that contains a slash', () => {
  it('is reported as ambiguous rather than guessed', () => {
    const parsed = parse('https://github.com/acme/widgets/blob/feature/x/src/a.js');
    expect(parsed.kind).toBe(URL_KINDS.FILE);
    expect(parsed.ambiguous).toBe(true);
    // Every possible split is offered, longest ref first: the ref may be
    // `feature/x/src`, `feature/x` or `feature`, and the API decides.
    expect(parsed.refCandidates[0]).toEqual({ ref: 'feature/x/src', path: 'a.js' });
    expect(parsed.refCandidates).toContainEqual({ ref: 'feature/x/src', path: 'a.js' });
    expect(parsed.refCandidates).toContainEqual({ ref: 'feature/x', path: 'src/a.js' });
    expect(parsed.refCandidates).toContainEqual({ ref: 'feature', path: 'x/src/a.js' });
  });

  it('is ambiguous when the branch could have a path too', () => {
    // `tree/feature/x` is the branch `feature/x` or the branch `feature`
    // with a directory called `x`. The resolver settles it against the API.
    const parsed = parse('https://github.com/acme/widgets/tree/feature/x');
    expect(parsed.kind).toBe(URL_KINDS.DIRECTORY);
    expect(parsed.ambiguous).toBe(true);
    expect(parsed.refCandidates[0]).toEqual({ ref: 'feature/x', path: '' });
    expect(parsed.refCandidates).toContainEqual({ ref: 'feature', path: 'x' });
  });

  it('is unambiguous when there is only one segment', () => {
    const parsed = parse('https://github.com/acme/widgets/tree/main');
    expect(parsed.kind).toBe(URL_KINDS.BRANCH);
    expect(parsed.ref).toBe('main');
    expect(parsed.ambiguous).toBe(false);
  });
});

describe('a repository link is never a run', () => {
  it('parseRunUrl refuses a repository link', () => {
    expect(parseRunUrl('https://github.com/acme/widgets', { registry: publicRegistry })).toBeNull();
  });

  it('parseRunUrl accepts a run link', () => {
    expect(parseRunUrl('https://github.com/acme/widgets/actions/runs/42', {
      registry: publicRegistry,
    })).toEqual({ owner: 'acme', repo: 'widgets', workflowRunId: '42' });
  });
});

describe('Enterprise links', () => {
  it('are accepted for a configured instance', () => {
    const parsed = parse('https://git.acme.test/acme/widgets', enterpriseRegistry);
    expect(parsed.kind).toBe(URL_KINDS.REPOSITORY);
    expect(parsed.instanceId).toBe('acme');
    expect(parsed.apiOrigin).toBe('https://git.acme.test');
  });

  it('are refused for an instance that is not configured', () => {
    expect(() => parse('https://git.other.test/acme/widgets', enterpriseRegistry)).toThrow(
      /not a GitHub instance/,
    );
  });

  it('are refused for public GitHub when only Enterprise is configured', () => {
    const onlyEnterprise = buildInstanceRegistry({
      webUrl: 'https://git.acme.test',
      apiUrl: 'https://git.acme.test/api/v3',
      enterpriseInstances: [],
    });
    expect(() => parse('https://github.com/acme/widgets', onlyEnterprise)).toThrow(
      /not a GitHub instance/,
    );
  });
});

describe('the parser needs a registry', () => {
  it('refuses to work without one', () => {
    expect(() => parseGitHubUrl('https://github.com/acme/widgets')).toThrow(
      GitHubInstanceError,
    );
  });
});
