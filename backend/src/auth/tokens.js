// JWT issuing and verification.
//
// The token is short-lived and carries only the user id - never the email, never
// a role, never anything derived from the token that would need to stay in sync
// with the database. Authorisation decisions always re-read the user row.
import { createHash, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';

export const COOKIE_NAME = 'ci_session';

export function signToken(userId) {
  return jwt.sign({ sub: userId }, config.jwtSecret, {
    algorithm: 'HS256',
    expiresIn: config.jwtTtlSeconds,
    jwtid: randomUUID(),
    issuer: 'ci-investigator',
    audience: 'ci-investigator-web',
  });
}

function decodeSession(token) {
  try {
    const payload = jwt.verify(token, config.jwtSecret, {
      algorithms: ['HS256'],
      issuer: 'ci-investigator',
      audience: 'ci-investigator-web',
    });
    return typeof payload?.sub === 'string' && Number.isFinite(payload.exp) ? payload : null;
  } catch {
    return null;
  }
}

function tokenDigest(token) {
  return createHash('sha256').update(token).digest('hex');
}

export function verifyToken(token, db) {
  const session = decodeSession(token);
  if (!session) return null;
  if (db?.prepare('SELECT 1 FROM revoked_sessions WHERE digest = ?').get(tokenDigest(token))) return null;
  return session.sub;
}

export function revokeToken(db, token) {
  const session = decodeSession(token);
  if (!session) return;
  db.transaction(() => {
    db.prepare('DELETE FROM revoked_sessions WHERE expires_at <= ?').run(Math.floor(Date.now() / 1000));
    db.prepare('INSERT OR IGNORE INTO revoked_sessions (digest, expires_at) VALUES (?, ?)').run(tokenDigest(token), session.exp);
  }).immediate();
}

/**
 * Cookie attributes.
 *
 *   httpOnly  the token is unreadable from JavaScript, so an XSS bug cannot
 *             exfiltrate the session
 *   sameSite  'lax' sends the cookie on top-level navigation but not on
 *             cross-site subrequests, which blocks classic CSRF while keeping
 *             the app usable
 *   secure    required in production; off in development so plain-HTTP localhost
 *             works
 */
export function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    path: '/',
    maxAge: config.jwtTtlSeconds * 1000,
  };
}

export function clearedCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    path: '/',
  };
}

/** Set the session cookie on a response. */
export function setSessionCookie(res, token) {
  res.cookie(COOKIE_NAME, token, sessionCookieOptions());
}

export function clearSessionCookie(res) {
  res.clearCookie(COOKIE_NAME, clearedCookieOptions());
}