// Trusted GitHub instances.
//
// The application talks to exactly the GitHub installations an administrator
// has configured. That is the whole trust model for the URL parser: a link
// is accepted because its host is *this* host, not because it contains the
// word "github".
//
// Two origins are kept apart for every instance:
//
//   - the **web origin** is where a human browses the repository. It is used
//     to build the links the UI shows and to decide whether a pasted URL
//     belongs to this instance.
//   - the **api origin** is where the token is sent. It is the only origin
//     the Authorization header is ever attached to.
//
// Keeping them apart is what makes a redirect safe: an API response may point
// at an object on a different host (a release asset on a CDN, a log archive
// on a blob store), and the redirect is followed *without* the token.
//
// A GitHub Enterprise Server installation puts its API under a path prefix -
// usually `/api/v3` - so the prefix is part of the instance and every request
// path is built underneath it.
//
// Configuration errors are startup errors. An instance whose web URL is not
// HTTPS, or which carries credentials in its URL, is refused rather than
// quietly half-working.

/** Raised when an instance's configuration is not usable. */
export class GitHubInstanceError extends Error {
  constructor(message, { code = 'invalid_github_instance' } = {}) {
    super(message);
    this.name = 'GitHubInstanceError';
    this.code = code;
  }
}

const HOSTNAME_RE = /^(?=.{1,253}$)([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

/**
 * The public GitHub instance.
 *
 * Its web and API origins are different hosts, which is exactly the case the
 * redirect handling has to get right: `github.com` is where a human goes,
 * `api.github.com` is where the token goes.
 */
export const PUBLIC_INSTANCE = Object.freeze({
  id: 'github.com',
  webUrl: 'https://github.com',
  webOrigin: 'https://github.com',
  webPathPrefix: '',
  apiUrl: 'https://api.github.com',
  apiOrigin: 'https://api.github.com',
  apiPathPrefix: '',
  apiVersion: '2022-11-28',
  downloadOrigins: Object.freeze([]),
  enterprise: false,
});

function assertHttps(url, label) {
  if (url.protocol !== 'https:') {
    throw new GitHubInstanceError(
      `${label} must use https (it is "${url.protocol}//"). A GitHub instance reached over plain ` +
        'http would send the token in clear text.',
    );
  }
}

function assertNoUserInfo(url, label) {
  if (url.username || url.password) {
    throw new GitHubInstanceError(
      `${label} must not contain a username or password. Put the credentials in the token, not in the URL.`,
    );
  }
}

function assertNoQueryOrFragment(url, label) {
  if (/[?#]/.test(url.href)) {
    throw new GitHubInstanceError(
      `${label} must not contain a query string or a fragment. Both are ignored by GitHub and would ` +
        'only hide a misconfiguration.',
    );
  }
}

function assertValidHost(url, label) {
  if (!HOSTNAME_RE.test(url.hostname)) {
    throw new GitHubInstanceError(`${label} has an invalid host name: "${url.hostname}".`);
  }
}

function apiVersionFor(value, enterprise) {
  if (value == null) return enterprise ? null : PUBLIC_INSTANCE.apiVersion;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new GitHubInstanceError('The configured GitHub API version must have the form YYYY-MM-DD.');
  }
  return value;
}

function normalizeDownloadOrigins(values = []) {
  if (!Array.isArray(values)) {
    throw new GitHubInstanceError('GitHub download origins must be a list of HTTPS origins.');
  }
  return Object.freeze([...new Set(values.map((value) => {
    if (typeof value !== 'string' || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(value)) {
      throw new GitHubInstanceError('GitHub download origins must be exact HTTPS origins.');
    }
    let url;
    try {
      url = new URL(value);
    } catch {
      throw new GitHubInstanceError('A configured GitHub download origin is invalid.');
    }
    assertValidHost(url, 'A configured GitHub download origin');
    return url.origin;
  }))]);
}

/**
 * Normalise one configured instance.
 *
 * @param {object} spec
 * @param {string} [spec.name]   a stable id for the instance
 * @param {string} spec.webUrl   where a human browses the installation
 * @param {string} spec.apiUrl   where the API lives
 * @returns {object} the normalised instance
 */
export function normalizeInstance(spec) {
  if (!spec || typeof spec !== 'object') {
    throw new GitHubInstanceError('An instance entry must be an object.');
  }

  const { webUrl, apiUrl } = spec;
  if (typeof webUrl !== 'string' || webUrl.trim() === '') {
    throw new GitHubInstanceError('An instance entry must have a webUrl.');
  }
  if (typeof apiUrl !== 'string' || apiUrl.trim() === '') {
    throw new GitHubInstanceError('An instance entry must have an apiUrl.');
  }

  let web;
  let api;
  try {
    web = new URL(webUrl.trim());
  } catch {
    throw new GitHubInstanceError(`The instance webUrl is not a valid URL: "the configured value".`);
  }
  try {
    api = new URL(apiUrl.trim());
  } catch {
    throw new GitHubInstanceError(`The instance apiUrl is not a valid URL: "the configured value".`);
  }

  assertHttps(web, 'An instance webUrl');
  assertHttps(api, 'An instance apiUrl');
  assertNoUserInfo(web, 'An instance webUrl');
  assertNoUserInfo(api, 'An instance apiUrl');
  assertNoQueryOrFragment(web, 'An instance webUrl');
  assertNoQueryOrFragment(api, 'An instance apiUrl');
  assertValidHost(web, 'An instance webUrl');
  assertValidHost(api, 'An instance apiUrl');

  const webPathPrefix = web.pathname.replace(/\/+$/, '');
  const apiPathPrefix = api.pathname.replace(/\/+$/, '');

  return {
    id: typeof spec.name === 'string' && spec.name.trim() !== '' ? spec.name.trim() : web.hostname,
    webUrl: web.origin + webPathPrefix,
    webOrigin: web.origin,
    webPathPrefix,
    apiUrl: api.origin + apiPathPrefix,
    apiOrigin: api.origin,
    apiPathPrefix,
    apiVersion: apiVersionFor(spec.apiVersion, true),
    downloadOrigins: normalizeDownloadOrigins(spec.downloadOrigins),
    webHost: web.host,
    enterprise: true,
  };
}

/**
 * Parse the `GITHUB_ENTERPRISE_INSTANCES` setting.
 *
 * It is a JSON array of `{ name?, webUrl, apiUrl }` objects. JSON rather than
 * a packed string, because a packed string needs its own escaping rules and
 * those rules are a second way to get a host wrong.
 *
 * @param {string|undefined} raw
 * @returns {object[]} the normalised instances
 */
export function parseEnterpriseInstances(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return [];

  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    throw new GitHubInstanceError(
      `GITHUB_ENTERPRISE_INSTANCES must be a JSON array of {name, webUrl, apiUrl} objects.`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new GitHubInstanceError('GITHUB_ENTERPRISE_INSTANCES must be a JSON array.');
  }

  const seen = new Set();
  return parsed.map((entry, index) => {
    const instance = normalizeInstance(entry);
    if (seen.has(instance.webOrigin)) {
      throw new GitHubInstanceError(
        `GITHUB_ENTERPRISE_INSTANCES contains two instances with the same web origin (${instance.webOrigin}).`,
      );
    }
    seen.add(instance.webOrigin);
    return { ...instance, id: instance.id || `enterprise-${index}` };
  });
}

/**
 * Build the registry of trusted instances.
 *
 * @param {object} options
 * @param {string} options.webUrl     the public GitHub web URL
 * @param {string} options.apiUrl     the public GitHub API URL
 * @param {object[]} [options.enterpriseInstances]
 * @returns {{instances: object[], byWebOrigin: Map<string, object>, byHost: Map<string, object>}}
 */
export function buildInstanceRegistry({ webUrl, apiUrl, apiVersion, downloadOrigins, enterpriseInstances = [] }) {
  const publicInstance = normalizePublicInstance({ webUrl, apiUrl, apiVersion, downloadOrigins });
  const instances = [publicInstance, ...enterpriseInstances];

  const byWebOrigin = new Map();
  const byHost = new Map();
  const ids = new Set();
  for (const instance of instances) {
    if (ids.has(instance.id) || byWebOrigin.has(instance.webOrigin.toLowerCase())) {
      throw new GitHubInstanceError('GitHub instance origins and names must be unique.');
    }
    ids.add(instance.id);
    byWebOrigin.set(instance.webOrigin.toLowerCase(), instance);
    // The host is the key a pasted URL is matched on. The port is part of it
    // only when it is not the scheme default, so `https://github.com` and
    // `https://github.com:443` are the same key.
    byHost.set(instance.webHost.toLowerCase(), instance);
  }

  // `www.github.com` is the same installation as `github.com`, and a link
  // with the `www.` in it is a link somebody copied out of a browser. It is
  // an alias, not a second instance: the API origin is still the one that
  // was configured.
  const alias = instances.find((instance) => !instance.enterprise);
  if (alias) {
    const host = alias.webHost.toLowerCase();
    if (!host.startsWith('www.')) {
      const aliasHost = `www.${host}`;
      if (byHost.has(aliasHost)) {
        throw new GitHubInstanceError('A configured GitHub instance conflicts with the public GitHub web alias.');
      }
      byHost.set(aliasHost, alias);
    }
  }

  return { instances, byWebOrigin, byHost };
}

/**
 * Normalise the public instance.
 *
 * It is not an Enterprise instance, so it has no path prefix: the public API
 * lives at the root of `api.github.com`.
 */
export function normalizePublicInstance({ webUrl, apiUrl, apiVersion, downloadOrigins }) {
  let web;
  let api;
  try {
    web = new URL(String(webUrl ?? '').trim());
  } catch {
    throw new GitHubInstanceError(`GITHUB_WEB_URL is not a valid URL: "the configured value".`);
  }
  try {
    api = new URL(String(apiUrl ?? '').trim());
  } catch {
    throw new GitHubInstanceError(`GITHUB_API_URL is not a valid URL: "the configured value".`);
  }

  assertHttps(web, 'GITHUB_WEB_URL');
  assertHttps(api, 'GITHUB_API_URL');
  assertNoUserInfo(web, 'GITHUB_WEB_URL');
  assertNoUserInfo(api, 'GITHUB_API_URL');
  assertNoQueryOrFragment(web, 'GITHUB_WEB_URL');
  assertNoQueryOrFragment(api, 'GITHUB_API_URL');
  assertValidHost(web, 'GITHUB_WEB_URL');
  assertValidHost(api, 'GITHUB_API_URL');

  const webPathPrefix = web.pathname.replace(/\/+$/, '');
  const apiPathPrefix = api.pathname.replace(/\/+$/, '');
  const enterprise = web.origin !== PUBLIC_INSTANCE.webOrigin || api.origin !== PUBLIC_INSTANCE.apiOrigin;

  return {
    id: web.host,
    webUrl: web.origin + webPathPrefix,
    webOrigin: web.origin,
    webPathPrefix,
    apiUrl: api.origin + apiPathPrefix,
    apiOrigin: api.origin,
    apiPathPrefix,
    apiVersion: apiVersionFor(apiVersion, enterprise),
    downloadOrigins: normalizeDownloadOrigins(downloadOrigins),
    webHost: web.host,
    enterprise,
  };
}

/**
 * The instance a pasted URL belongs to, or null.
 *
 * @param {string} host  a URL's `host` (host plus a non-default port)
 * @param {Map<string, object>} byHost
 */
export function instanceForHost(host, byHost) {
  if (!host) return null;
  return byHost.get(String(host).toLowerCase()) ?? null;
}

export default buildInstanceRegistry;
