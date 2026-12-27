// Password hashing.
//
// Uses Node's built-in asynchronous `crypto.scrypt` (which runs off the main
// event loop on the libuv threadpool) so concurrent logins never stall HTTP or
// SSE traffic. Legacy bcrypt hashes (`$2a$`, `$2b$`, `$2y$`) remain verifiable
// and are transparently upgraded to scrypt on successful login.
import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';

import { config } from '../config.js';

const PROD_SCRYPT = Object.freeze({ N: 16384, r: 8, p: 1, keylen: 64, maxmem: 32 * 1024 * 1024 });
const TEST_SCRYPT = Object.freeze({ N: 1024, r: 8, p: 1, keylen: 64, maxmem: 16 * 1024 * 1024 });

export const SCRYPT_PARAMS = config.isTest ? TEST_SCRYPT : PROD_SCRYPT;
export const COST = SCRYPT_PARAMS.N;

const SALT_BYTES = 16;
const MAX_CONCURRENT_SCRYPT = 8;
export const MAX_SCRYPT_QUEUE = 64;

let activeDerivations = 0;
const waitQueue = [];

function runLimited(task) {
  return new Promise((resolve, reject) => {
    const start = () => {
      activeDerivations += 1;
      task().then(
        (result) => {
          activeDerivations -= 1;
          if (waitQueue.length > 0) waitQueue.shift()();
          resolve(result);
        },
        (error) => {
          activeDerivations -= 1;
          if (waitQueue.length > 0) waitQueue.shift()();
          reject(error);
        },
      );
    };
    if (activeDerivations < MAX_CONCURRENT_SCRYPT) {
      start();
    } else if (waitQueue.length >= MAX_SCRYPT_QUEUE) {
      const error = new Error('Authentication service is temporarily overloaded. Try again shortly.');
      error.code = 'AUTH_OVERLOADED';
      error.status = 503;
      reject(error);
    } else {
      waitQueue.push(start);
    }
  });
}

function deriveScryptAsync(plain, salt, params) {
  return runLimited(
    () =>
      new Promise((resolve, reject) => {
        scrypt(
          plain,
          salt,
          params.keylen,
          { N: params.N, r: params.r, p: params.p, maxmem: params.maxmem },
          (err, derivedKey) => {
            if (err) reject(err);
            else resolve(derivedKey);
          },
        );
      }),
  );
}

function formatScryptHash(params, salt, derivedKey) {
  return `scrypt$${params.N}$${params.r}$${params.p}$${salt.toString('hex')}$${derivedKey.toString('hex')}`;
}

function parseScryptHash(hash) {
  if (typeof hash !== 'string' || !hash.startsWith('scrypt$')) return null;
  const parts = hash.split('$');
  if (parts.length !== 6) return null;
  const N = Number.parseInt(parts[1], 10);
  const r = Number.parseInt(parts[2], 10);
  const p = Number.parseInt(parts[3], 10);
  if (!Number.isInteger(N) || N < 1024 || (N & (N - 1)) !== 0 || N > 1 << 20) return null;
  if (!Number.isInteger(r) || r < 1 || r > 64) return null;
  if (!Number.isInteger(p) || p < 1 || p > 16) return null;
  if (!/^[0-9a-f]+$/i.test(parts[4]) || !/^[0-9a-f]+$/i.test(parts[5])) return null;
  const salt = Buffer.from(parts[4], 'hex');
  const key = Buffer.from(parts[5], 'hex');
  if (salt.length < 8 || key.length < 16) return null;
  // Ensure maxmem is sufficient for the stored parameters (128 * N * r * 2).
  const maxmem = Math.max(32 * 1024 * 1024, 256 * N * r);
  return { N, r, p, keylen: key.length, maxmem, salt, key };
}

export function isLegacyBcryptHash(hash) {
  return typeof hash === 'string' && /^\$2[aby]\$\d{2}\$/.test(hash);
}

export function needsRehash(hash) {
  if (isLegacyBcryptHash(hash)) return true;
  const parsed = parseScryptHash(hash);
  if (!parsed) return true;
  return (
    parsed.N !== SCRYPT_PARAMS.N ||
    parsed.r !== SCRYPT_PARAMS.r ||
    parsed.p !== SCRYPT_PARAMS.p ||
    parsed.keylen !== SCRYPT_PARAMS.keylen
  );
}

/**
 * A real scrypt hash of a random value nobody knows, generated once at startup
 * at the active `SCRYPT_PARAMS`. Login compares against this when an account
 * does not exist so the miss path spends the same CPU work as the hit path.
 */
const dummySalt = randomBytes(SALT_BYTES);
const dummyKey = scryptSync(
  randomBytes(32).toString('hex'),
  dummySalt,
  SCRYPT_PARAMS.keylen,
  { N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p, maxmem: SCRYPT_PARAMS.maxmem },
);
export const DUMMY_HASH = formatScryptHash(SCRYPT_PARAMS, dummySalt, dummyKey);

export async function hashPassword(plain) {
  const salt = randomBytes(SALT_BYTES);
  const derivedKey = await deriveScryptAsync(String(plain), salt, SCRYPT_PARAMS);
  return formatScryptHash(SCRYPT_PARAMS, salt, derivedKey);
}

export async function verifyPassword(plain, hash) {
  if (typeof plain !== 'string' || typeof hash !== 'string' || hash.length === 0) return false;

  if (hash.startsWith('scrypt$')) {
    const parsed = parseScryptHash(hash);
    if (!parsed) return false;
    try {
      const derived = await deriveScryptAsync(plain, parsed.salt, parsed);
      return derived.length === parsed.key.length && timingSafeEqual(derived, parsed.key);
    } catch (error) {
      if (error?.code === 'AUTH_OVERLOADED') throw error;
      return false;
    }
  }

  if (isLegacyBcryptHash(hash)) {
    try {
      return await bcrypt.compare(plain, hash);
    } catch {
      return false;
    }
  }

  return false;
}
