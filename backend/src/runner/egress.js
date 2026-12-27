// The outbound network policy for dependency installation.
//
// Installing dependencies means running a repository's own build logic -
// `postinstall` scripts, `prepare` hooks, a Maven plugin that resolves
// something. That code is untrusted, and the moment it runs it may try to
// reach the network. Where it reaches matters: an install that can talk to
// the internet can also talk to a cloud metadata service, to a database on
// the same network, or to the machine's own internal services.
//
// This module provides the two halves of the answer:
//
//   1. **The policy.** Which destinations are allowed (package registries)
//      and which are refused (loopback, private, link-local, and the cloud
//      metadata addresses). The check is on the *resolved address*, not on
//      the name: a name that resolves to 169.254.169.254 is a metadata
//      request however innocent it looks.
//
//   2. **The enforcement.** A forward proxy that the installer is required
//      to use. It resolves the name itself, checks the address, and
//      connects to the address it checked - so a name that changes its
//      answer between the check and the connection (DNS rebinding) does not
//      help.
//
// A hostname allowlist on its own is not network isolation, and this module
// does not pretend otherwise: the proxy is only isolation when the installer
// *cannot* reach anything else. `provision.js` arranges that by running the
// install inside a container attached only to an internal Docker network,
// with the proxy as its only route out.
//
// The policy fails closed. If the proxy cannot be started, or the address
// check cannot be made, the request is refused - never allowed.
import net from 'node:net';

const globalIPv6 = new net.BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');
import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream';
import { lookup as dnsLookup } from 'node:dns/promises';

/**
 * The destinations that are never allowed, whatever the name.
 *
 * These are the addresses a compromised build script would use to reach the
 * machine it is running on rather than the registry.
 */
export const BLOCKED_IPV4_RANGES = Object.freeze([
  { cidr: '0.0.0.0', bits: 8, label: 'this network' },
  { cidr: '10.0.0.0', bits: 8, label: 'private network' },
  { cidr: '100.64.0.0', bits: 10, label: 'carrier-grade NAT' },
  { cidr: '127.0.0.0', bits: 8, label: 'loopback' },
  { cidr: '169.254.0.0', bits: 16, label: 'link-local, including the cloud metadata address' },
  { cidr: '172.16.0.0', bits: 12, label: 'private network' },
  { cidr: '192.0.0.0', bits: 24, label: 'IETF protocol assignments' },
  { cidr: '192.0.2.0', bits: 24, label: 'documentation range' },
  { cidr: '198.51.100.0', bits: 24, label: 'documentation range' },
  { cidr: '203.0.113.0', bits: 24, label: 'documentation range' },
  { cidr: '192.168.0.0', bits: 16, label: 'private network' },
  { cidr: '198.18.0.0', bits: 15, label: 'benchmarking range' },
  { cidr: '224.0.0.0', bits: 4, label: 'multicast' },
  { cidr: '240.0.0.0', bits: 4, label: 'reserved' },
]);

/** The IPv6 equivalents. */
export const BLOCKED_IPV6_PREFIXES = Object.freeze([
  { prefix: '::1', label: 'loopback' },
  { prefix: 'fc00', label: 'unique local address' },
  { prefix: 'fd00', label: 'unique local address' },
  { prefix: 'fe80', label: 'link-local' },
  { prefix: 'ff00', label: 'multicast' },
]);

/** Parse an IPv4 address into its four octets. */
export function parseIpv4(address) {
  const parts = String(address).split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

/** Is `address` inside `cidr/bits`? */
function ipv4InRange(octets, cidr, bits) {
  const base = parseIpv4(cidr);
  if (!base) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  const value = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  const baseValue = ((base[0] << 24) | (base[1] << 16) | (base[2] << 8) | base[3]) >>> 0;
  return (value & mask) >>> 0 === (baseValue & mask) >>> 0;
}

/**
 * The verdict on one address.
 *
 * @param {string} address
 * @returns {{allowed: boolean, label: string|null, family: string}}
 */
export function classifyAddress(address) {
  const value = String(address ?? '').trim().toLowerCase();

  if (!value) return { allowed: false, label: 'no address', family: 'unknown' };

  // An IPv4-mapped IPv6 address (`::ffff:10.0.0.1`) is an IPv4 address.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value);
  if (mapped) return classifyAddress(mapped[1]);

  const octets = parseIpv4(value);
  if (octets) {
    for (const range of BLOCKED_IPV4_RANGES) {
      if (ipv4InRange(octets, range.cidr, range.bits)) {
        return { allowed: false, label: range.label, family: 'ipv4' };
      }
    }
    return { allowed: true, label: null, family: 'ipv4' };
  }

  if (value.includes(':')) {
    for (const range of BLOCKED_IPV6_PREFIXES) {
      if (value.startsWith(range.prefix)) {
        return { allowed: false, label: range.label, family: 'ipv6' };
      }
    }
    if (!net.isIPv6(value) || !globalIPv6.check(value, 'ipv6') ||
        /^(?:2001:(?:db8|0):|2002:)/.test(new URL(`http://[${value}]`).hostname.slice(1))) {
      return { allowed: false, label: 'non-public range', family: 'ipv6' };
    }
    return { allowed: true, label: null, family: 'ipv6' };
  }

  // A name that is not an address at all: the caller must resolve it first.
  return { allowed: false, label: 'not an address', family: 'name' };
}

/** The default registries an install is allowed to reach. */
export const DEFAULT_ALLOWED_HOSTS = Object.freeze([
  'registry.npmjs.org',
  'registry.yarnpkg.com',
]);

/** Extra hosts, from the configuration. */
export function allowedHostsFrom(extra = []) {
  const hosts = new Set(DEFAULT_ALLOWED_HOSTS);
  for (const host of extra) {
    if (typeof host !== 'string') continue;
    const trimmed = host.trim().toLowerCase();
    if (/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(trimmed) &&
        !net.isIP(trimmed)) hosts.add(trimmed);
  }
  return [...hosts];
}

/**
 * Is this host allowed by name?
 *
 * The check is exact: a registry is reached by its own name, and a
 * subdomain of an allowed host is not automatically allowed. That keeps the
 * allowlist small and reviewable.
 */
export function isAllowedHost(host, allowedHosts) {
  if (!host) return false;
  const name = String(host).trim().toLowerCase();
  return allowedHosts.includes(name);
}

/**
 * Resolve a host and check every address it resolves to.
 *
 * Every address is checked, not just the first: a name with two A records
 * is only as safe as its worst address.
 *
 * @returns {Promise<{allowed: boolean, addresses: string[], reason: string|null}>}
 */
export async function resolveAndCheck(host, { allowedHosts = DEFAULT_ALLOWED_HOSTS } = {}) {
  if (!isAllowedHost(host, allowedHosts)) {
    return { allowed: false, addresses: [], reason: `"${host}" is not an allowed package registry` };
  }

  let addresses;
  try {
    addresses = await dnsLookup(host, { all: true, verbatim: true });
  } catch (error) {
    return { allowed: false, addresses: [], reason: `"${host}" could not be resolved: ${error.message}` };
  }

  const list = addresses.map((entry) => entry.address);
  for (const address of list) {
    const verdict = classifyAddress(address);
    if (!verdict.allowed) {
      return {
        allowed: false,
        addresses: list,
        reason: `"${host}" resolves to ${address}, which is a ${verdict.label} address`,
      };
    }
  }

  if (!list.length) return { allowed: false, addresses: [], reason: 'the registry returned no addresses' };
  return { allowed: true, addresses: list, reason: null };
}

/**
 * A forward proxy that only reaches the allowed registries.
 *
 * The proxy terminates installer TLS and makes a separate HTTPS request
 * with the approved hostname and a pinned, checked address. This enforces
 * the registry authority even when another website shares the same IP.
 *
 * The proxy is the enforcement point: an installer that cannot reach
 * anything else is confined by the proxy's policy, not by its own good
 * behaviour.
 */
const RESPONSE_HEADERS = ['content-type', 'content-encoding', 'content-length', 'cache-control', 'etag', 'last-modified'];
const REQUEST_HEADERS = ['accept', 'accept-encoding', 'if-none-match', 'if-modified-since'];

function registryRequest(request, response, hostname, address, upstreamRequest) {
  const authority = request.headers.host?.toLowerCase();
  if (!(authority === hostname || authority === `${hostname}:443`) ||
      !['GET', 'HEAD'].includes(request.method) || !/^\/(?!\/)[^\\\s]*$/.test(request.url ?? '') ||
      request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0) !== 0) {
    response.writeHead(403).end();
    return;
  }

  const headers = Object.fromEntries(REQUEST_HEADERS
    .filter((name) => request.headers[name] !== undefined)
    .map((name) => [name, request.headers[name]]));
  const upstream = upstreamRequest({
    hostname,
    servername: hostname,
    port: 443,
    path: request.url,
    method: request.method,
    headers,
    rejectUnauthorized: true,
    agent: false,
    lookup: (_host, options, done) => {
      const family = net.isIP(address);
      if (options.all) done(null, [{ address, family }]);
      else done(null, address, family);
    },
  }, (result) => {
    const safeHeaders = Object.fromEntries(RESPONSE_HEADERS
      .filter((name) => result.headers[name] !== undefined)
      .map((name) => [name, result.headers[name]]));
    // A redirect is a fresh proxy request and must pass the same policy.
    if (result.headers.location) safeHeaders.location = result.headers.location;
    response.writeHead(result.statusCode ?? 502, safeHeaders);
    pipeline(result, response, () => {});
  });
  upstream.setTimeout(30_000, () => upstream.destroy());
  upstream.on('error', () => {
    if (!response.headersSent) response.writeHead(502).end();
    else response.destroy();
  });
  response.on('close', () => upstream.destroy());
  upstream.end();
}

export function createEgressProxy({
  allowedHosts = DEFAULT_ALLOWED_HOSTS,
  tlsOptions = null,
  logger = null,
  resolveHost = resolveAndCheck,
  upstreamRequest = https.request,
} = {}) {
  const sockets = new Set();
  const server = http.createServer((_request, response) => {
    response.writeHead(403);
    response.end('HTTPS registry tunnels are required');
  });

  server.on('connect', async (request, clientSocket, head) => {
    const target = /^([a-z0-9.-]+):443$/i.exec(request.url ?? '');
    clientSocket.on('error', () => {});
    if (!target || !tlsOptions || !isAllowedHost(target[1], allowedHosts) || sockets.size >= 256) {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }

    const host = target[1].toLowerCase();
    sockets.add(clientSocket);
    clientSocket.on('close', () => sockets.delete(clientSocket));
    clientSocket.setTimeout(60_000, () => clientSocket.destroy());
    try {
      const verdict = await resolveHost(host, { allowedHosts });
      const address = verdict.addresses[0];
      if (!verdict.allowed || !address || !classifyAddress(address).allowed) {
        logger?.warn?.({ host, reason: verdict.reason }, 'the egress proxy refused a tunnel');
        clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      if (clientSocket.destroyed) return;
      const inner = https.createServer({
        ...tlsOptions, minVersion: 'TLSv1.2', handshakeTimeout: 10_000,
        headersTimeout: 10_000, requestTimeout: 30_000,
      }, (incoming, outgoing) => registryRequest(incoming, outgoing, host, address, upstreamRequest));
      inner.on('connect', (_request, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
      inner.on('upgrade', (_request, socket) => socket.destroy());
      inner.on('tlsClientError', () => clientSocket.destroy());
      clientSocket.once('close', () => {
        try {
          inner.close();
        } catch {
          // Already closed.
        }
      });
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) clientSocket.unshift(head);
      inner.emit('connection', clientSocket);
    } catch {
      clientSocket.destroy();
    }
  });

  return {
    server,
    allowedHosts,
    async listen({ host = '127.0.0.1', port = 0 } = {}) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve());
      });
      const address = server.address();
      return { host, port: typeof address === 'object' ? address.port : port, url: `http://${host}:${address.port}` };
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export default createEgressProxy;
