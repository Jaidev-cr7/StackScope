import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { Router } from 'express';
import { z } from 'zod';

import { config, githubRegistry } from '../config.js';
import { nowIso } from '../db/repos/helpers.js';

const numericId = z.union([
  z.string().regex(/^[1-9]\d{0,19}$/),
  z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
]).transform(String);

const workflowCompleted = z.object({
  action: z.literal('completed'),
  repository: z.object({ id: numericId }),
  workflow_run: z.object({ id: numericId }),
});

function validSignature(secret, body, signature) {
  if (!Buffer.isBuffer(body) || !/^sha256=[a-f0-9]{64}$/i.test(signature ?? '')) return false;
  const received = Buffer.from(signature.slice(7), 'hex');
  const expected = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(received, expected);
}

export function githubWebhookRoutes({
  db, secret = config.github.webhookSecret, instanceSecrets = config.github.instanceWebhookSecrets,
  enabled, registry = githubRegistry,
}) {
  const router = Router();
  const [primary, ...additional] = registry.instances;
  router.post(['/', '/:instanceId'], (req, res, next) => {
    const scope = req.params.instanceId;
    const instance = scope === undefined ? primary : additional.find((entry) => entry.id === scope);
    const signingSecret = scope === undefined ? secret :
      Object.hasOwn(instanceSecrets, scope) ? instanceSecrets[scope] : null;
    if (!enabled || !instance || !signingSecret) {
      return res.status(503).json({ error: 'webhook_disabled' });
    }
    res.locals.githubWebhook = { instanceId: instance.id, scope: scope ?? '', signingSecret };
    if (!req.is('application/json')) {
      return res.status(415).json({ error: 'unsupported_webhook_media_type' });
    }
    return next();
  }, express.raw({ type: 'application/json', limit: '1mb', inflate: false }), (req, res) => {
    const { instanceId, scope, signingSecret } = res.locals.githubWebhook;

    if (!validSignature(signingSecret, req.body, req.get('X-Hub-Signature-256'))) {
      return res.status(401).json({ error: 'invalid_webhook_signature' });
    }
    const delivery = req.get('X-GitHub-Delivery');
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(delivery ?? '')) {
      return res.status(400).json({ error: 'invalid_webhook_delivery' });
    }
    if (req.get('X-GitHub-Event') !== 'workflow_run') return res.sendStatus(202);

    let payload;
    try {
      payload = JSON.parse(req.body.toString('utf8'));
    } catch {
      return res.status(400).json({ error: 'invalid_webhook_payload' });
    }
    const completed = workflowCompleted.safeParse(payload);
    if (!completed.success) {
      return payload?.action === 'completed'
        ? res.status(400).json({ error: 'invalid_webhook_payload' })
        : res.sendStatus(202);
    }

    db.transaction(() => {
      const now = nowIso();
      // Prune webhook delivery IDs older than 7 days to keep replay table bounded.
      const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      db.prepare('DELETE FROM webhook_deliveries WHERE received_at < ?').run(cutoff);
      const inserted = db.prepare(
        'INSERT OR IGNORE INTO webhook_deliveries (instance_scope, delivery_id, event, action, received_at) VALUES (?, ?, ?, ?, ?)',
      ).run(scope, delivery.toLowerCase(), 'workflow_run', 'completed', now);
      if (!inserted.changes) return;

      // The worker still checks GitHub and local access. The signed message
      // can wake tracking work only for a run somebody already selected.
      db.prepare(`
        UPDATE jobs SET available_at = ?, updated_at = ?
        WHERE kind = 'track_workflow' AND state = 'QUEUED' AND available_at > ?
          AND run_id IN (
            SELECT id FROM runs WHERE state = 'TRACKING' AND github_instance_id = ?
              AND github_repository_id = ? AND workflow_run_id = ?
          )
      `).run(now, now, now, instanceId, completed.data.repository.id, completed.data.workflow_run.id);
    }).immediate();
    return res.sendStatus(202);
  });
  return router;
}
