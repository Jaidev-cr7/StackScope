// The Express application.
//
// This module builds the app without starting a listener, so tests can drive
// it with supertest and the server can start it for real. Everything the app
// exposes lives under /api; the frontend dev server proxies that path.
//
// Three rules the wiring below enforces:
//
//   1. Cookies first. The session is an HttpOnly cookie, so `credentials:
//      'include'` has to work. That means CORS must echo an explicit origin
//      (never `*`) and must allow credentials.
//   2. Nothing trusts its input. Bodies are size-limited, ids are validated by
//      the routes themselves, and every run read is scoped by `user_id` in the
//      SQL, not in JavaScript.
//   3. Errors have one shape. The error handler below is the only place that
//      turns a thrown error into a response body, so a client never has to
//      guess whether it got HTML or JSON.
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import pinoHttp from 'pino-http';
import rateLimit from 'express-rate-limit';

import { redactJson, redactSecrets } from './security/redact.js';
import { config, githubRegistry, llmAvailability, githubAvailability } from './config.js';
import { logger } from './logger.js';
import { getDb } from './db/index.js';
import { authRoutes } from './auth/routes.js';
import { optionalAuth } from './auth/middleware.js';
import { runRoutes } from './routes/runs.js';
import { repositoryRoutes } from './routes/repositories.js';
import { githubWebhookRoutes } from './routes/githubWebhook.js';
import { ApiError } from './http/errors.js';

/**
 * @param {object} [options]
 * @param {import('better-sqlite3').Database} [options.db]
 * @param {object} [options.githubClient]  an injectable GitHub client
 * @returns {import('express').Express}
 */
export function createApp({ db = getDb(), limiters, githubClient = null, webhookSecret } = {}) {
  const app = express();

  // Behind a reverse proxy the client IP arrives in X-Forwarded-For; without
  // trusting it, the rate limiter sees every request as coming from the proxy
  // and throttles the whole user base at once.
  //
  // How many hops to trust is a setting rather than a constant, because
  // trusting the header unconditionally is a hole: a client that reaches this
  // application directly can send X-Forwarded-For itself and pick the address
  // the rate limiter keys on - rotating it per request to get out of every
  // limit. With no proxy in front the default is zero hops, which ignores the
  // header entirely.
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');

  app.use(
    helmet({
      // The API serves JSON and the frontend is a separate origin during
      // development, so the default CSP would break the dev proxy. The
      // production server sets these explicitly.
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: 'same-site' },
    }),
  );

  const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
  const isAllowedOrigin = (origin, req = null) => {
    if (!origin) return false;
    if (config.frontendOrigins.includes(origin)) return true;
    // Allow exact same-origin requests (e.g. behind a single-origin reverse proxy).
    const host = req?.get?.('host');
    if (host && (origin === `http://${host}` || origin === `https://${host}`)) return true;
    // In development, treat localhost / 127.0.0.1 / [::1] as equivalent local
    // loopback origins so Vite/local-proxy port or host differences do not
    // falsely trip CSRF protection. Production strictly enforces FRONTEND_ORIGIN.
    if (config.env === 'development') {
      try {
        const parsed = new URL(origin);
        if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)) {
          return true;
        }
      } catch {
        return false;
      }
    }
    return false;
  };

  app.use(
    cors({
      // Echo the request's origin only when it is on the allow list. `*` and
      // credentials are mutually exclusive, and the session cookie needs
      // credentials.
      origin(origin, callback) {
        if (!origin) return callback(null, true); // curl, server-to-server
        if (isAllowedOrigin(origin)) return callback(null, true);
        return callback(null, false);
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Accept', 'Last-Event-ID'],
      exposedHeaders: ['Last-Event-ID'],
    }),
  );

  app.use(cookieParser());
  app.use(pinoHttp({ logger }));

  // A blanket limiter for the API surface. The auth endpoints install their
  // own, much tighter, limiters on top of this one.
  app.use(
    '/api',
    rateLimit({
      windowMs: 60 * 1000,
      limit: 300,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: 'too_many_requests', message: 'Too many requests. Slow down a little.' },
    }),
  );

  app.use('/api/webhooks/github', githubWebhookRoutes({
    db,
    secret: webhookSecret,
    enabled: config.github.mode === 'live' || Boolean(githubClient),
  }));

  // Explicit CSRF protection for state-changing API requests (excluding
  // server-to-server GitHub webhooks above). Rejects cross-origin browser
  // requests, cross-site Fetch Metadata, and same-site requests that omit
  // an allowed Origin header (protecting against sibling-subdomain CSRF).
  const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  app.use('/api', (req, res, next) => {
    if (!STATE_CHANGING_METHODS.has(req.method)) return next();
    const origin = req.get('Origin');
    if (origin && !isAllowedOrigin(origin, req)) {
      return res.status(403).json({
        error: 'csrf_origin_denied',
        message: 'Cross-origin state-changing requests are not allowed.',
      });
    }
    const fetchSite = req.get('Sec-Fetch-Site')?.toLowerCase();
    if (fetchSite) {
      if (fetchSite === 'cross-site') {
        return res.status(403).json({
          error: 'csrf_origin_denied',
          message: 'Cross-site state-changing requests are not allowed.',
        });
      }
      if (!origin && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        return res.status(403).json({
          error: 'csrf_origin_denied',
          message: 'Same-site state-changing requests require an allowed Origin header.',
        });
      }
    }
    return next();
  });

  app.use(express.json({ limit: '256kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'ci-investigator-backend', time: new Date().toISOString() });
  });

  // What the app can currently do, so the UI can be honest instead of
  // pretending an integration is live. Unauthenticated callers receive only
  // minimal public capability flags (omitting internal GHE URLs, model names,
  // and execution policy).
  app.get('/api/system', optionalAuth(db), (req, res) => {
    const llm = llmAvailability();
    const github = githubAvailability();
    if (!req.userId) {
      return res.json({
        llm: { mode: llm.mode, configured: llm.configured, live: llm.live },
        github: { mode: github.mode, configured: github.configured, live: github.live },
      });
    }
    return res.json({
      llm,
      github: { ...github, webUrls: githubRegistry.instances.map((instance) => instance.webUrl) },
      execution: {
        allowed: config.execution.allowed,
        reason: config.execution.allowed
          ? null
          : 'Running repository code is disabled (ALLOW_REPO_EXECUTION=false).',
      },
    });
  });

  app.use('/api/auth', authRoutes({ db, limiters }));
  app.use('/api/runs', runRoutes({ db, client: githubClient, limiters }));
  app.use('/api/repositories', repositoryRoutes({ db, client: githubClient, limiters }));

  // Unknown API path: JSON, not Express's default HTML.
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'not_found', message: 'No such endpoint.' });
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found', message: 'Not found.' });
  });

  // The single error shape. An `ApiError` carries its own status and code;
  // anything else is a bug, so it is logged with its stack and reported as a
  // generic 500 without leaking internals to the client.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err instanceof ApiError) {
      return res.status(err.status).json({ error: err.code, message: redactSecrets(err.message), issues: redactJson(err.issues ?? null) });
    }
    if (err?.code === 'AUTH_OVERLOADED') {
      return res.status(err.status ?? 503).json({
        error: 'auth_overloaded',
        message: 'Authentication service is temporarily overloaded. Try again shortly.',
      });
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'invalid_json', message: 'The request body was not valid JSON.' });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: 'payload_too_large', message: 'The request body was too large.' });
    }
    if (err?.type === 'encoding.unsupported' || err?.type === 'charset.unsupported') {
      return res.status(415).json({ error: 'unsupported_encoding', message: 'The request encoding is unsupported.' });
    }

    req.log?.error({ err }, 'unhandled error');
    return res.status(500).json({ error: 'internal_error', message: 'Something went wrong on our side.' });
  });

  return app;
}

export default createApp;
