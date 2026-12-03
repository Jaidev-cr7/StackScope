// The egress proxy, as a standalone script.
//
// This runs inside a container: the container is attached to an *internal*
// Docker network, which has no route to the internet, and to the default
// bridge, which does. The installer container is attached only to the
// internal network, so the proxy is the only thing it can reach - and the
// proxy only forwards to the package registries it was configured with.
//
//   node egress-proxy.js
//
// The listen address and the allowed hosts come from the environment.
import { readFile } from 'node:fs/promises';
import { createEgressProxy, allowedHostsFrom } from './egress.js';

const port = Number(process.env.STACKSCOPE_PROXY_PORT || 3128);
const allowedHosts = allowedHostsFrom(
  (process.env.STACKSCOPE_ALLOWED_HOSTS || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean),
);

const proxy = createEgressProxy({
  allowedHosts,
  tlsOptions: {
    key: await readFile('/stackscope-registry/key.pem'),
    cert: await readFile('/stackscope-registry/ca.pem'),
  },
  logger: {
    warn: (_payload, message) => console.error(message),
  },
});

const address = await proxy.listen({ host: '0.0.0.0', port });
console.log(`egress proxy listening on ${address.host}:${address.port}`);
console.log(`allowed hosts: ${allowedHosts.join(', ')}`);
