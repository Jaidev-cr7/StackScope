// Secret redaction.
//
// Two jobs, both done before text is handed to a model, stored in the
// database, pushed over SSE or written to a log:
//
//   - `redactSecrets` scrubs credential-shaped substrings out of free text
//     (CI logs, file contents, model output).
//   - `assertNoToken` is used by tests and by the GitHub client to prove a
//     token never leaked into a payload.
//
// The patterns are deliberately conservative: they should not mangle ordinary
// source code, but they do catch the shapes that actually appear in CI logs -
// `npm ERR! 401 Unauthorized - GET https://user:pass@registry...`, `::set-output
// name=token::ghp_...`, private key blocks, and long high-entropy bearer tokens.
//
// The patterns are split into two families, and the split matters:
//
//   - **Credential patterns** match a credential *shape*. A GitHub token, an
//     AWS key id, a JWT, a private key block. Anything matching one of these
//     is a secret whatever the surrounding text says, so they are applied
//     everywhere - including to a citation excerpt.
//   - **Ambiguous patterns** match a credential *assignment*: a name that
//     looks like a secret followed by `=` and a value. Ordinary source code
//     has these too (`password = validate(input)`, `apiKey: config.key`), and
//     rewriting it corrupts the code - which breaks a citation that quotes
//     it. They are applied to logs and to model prompts, and not to source
//     excerpts.
//
// A pattern-based redactor cannot identify every arbitrary secret. The
// architectural answer to that is the rest of this codebase: credentials are
// never put where they can leak in the first place - not in the workspace,
// not in the environment of an executed process, not in a prompt, not in a
// database row. The redactor is the last line of defence, not the first.
import { createHash } from 'node:crypto';

/**
 * Patterns that match a credential's *shape*.
 *
 * A match is a secret whatever the surrounding text says, so these are safe
 * to apply to any text, including a quotation of source code.
 */
export const CREDENTIAL_PATTERNS = [
  // PEM private key blocks, whole thing (bounded to prevent ReDoS on unclosed headers).
  {
    name: 'private-key',
    pattern: /-----BEGIN[^-\r\n]{0,40}PRIVATE KEY-----[\s\S]{0,16384}?-----END[^-\r\n]{0,40}PRIVATE KEY-----/g,
    replacement: '[REDACTED:private-key]',
  },
  // GitHub tokens: ghp_, gho_, ghu_, ghs_, ghr_, github_pat_.
  {
    name: 'github-token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{16,255}|github_pat_[A-Za-z0-9_]{20,255})\b/g,
    replacement: '[REDACTED:github-token]',
  },
  // GitLab personal access tokens.
  {
    name: 'gitlab-token',
    pattern: /\bglpat-[A-Za-z0-9_-]{16,255}\b/g,
    replacement: '[REDACTED:gitlab-token]',
  },
  // npm access tokens.
  {
    name: 'npm-token',
    pattern: /\bnpm_[A-Za-z0-9]{30,255}\b/g,
    replacement: '[REDACTED:npm-token]',
  },
  // Google / Gemini API keys.
  {
    name: 'gemini-key',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replacement: '[REDACTED:api-key]',
  },
  // OpenAI-style keys.
  {
    name: 'openai-key',
    pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,255}\b/g,
    replacement: '[REDACTED:api-key]',
  },
  // Anthropic-style keys.
  {
    name: 'anthropic-key',
    pattern: /\bsk-ant-[A-Za-z0-9_-]{24,255}\b/g,
    replacement: '[REDACTED:api-key]',
  },
  // Hugging Face tokens.
  {
    name: 'huggingface-token',
    pattern: /\bhf_[A-Za-z0-9]{30,255}\b/g,
    replacement: '[REDACTED:api-key]',
  },
  // AWS access key ids.
  {
    name: 'aws-key-id',
    pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED:aws-key-id]',
  },
  // Slack tokens and webhooks.
  {
    name: 'slack-token',
    pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,250}\b/g,
    replacement: '[REDACTED:slack-token]',
  },
  {
    name: 'slack-webhook',
    pattern: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,}/g,
    replacement: '[REDACTED:slack-webhook]',
  },
  // Discord bot tokens.
  {
    name: 'discord-token',
    pattern: /\b[MNO][A-Za-z0-9_-]{23}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}\b/g,
    replacement: '[REDACTED:discord-token]',
  },
  // Stripe secret keys.
  {
    name: 'stripe-key',
    pattern: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
    replacement: '[REDACTED:stripe-key]',
  },
  // Twilio and SendGrid keys.
  {
    name: 'twilio-key',
    pattern: /\bSK[0-9a-fA-F]{32}\b/g,
    replacement: '[REDACTED:twilio-key]',
  },
  {
    name: 'sendgrid-key',
    pattern: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED:sendgrid-key]',
  },
  // JWTs.
  {
    name: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: '[REDACTED:jwt]',
  },
  // Credentials embedded in a URL: https://user:pass@host/
  {
    name: 'url-credentials',
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    replacement: '$1[REDACTED:url-credentials]@',
  },
  // Connection strings with an embedded password.
  {
    name: 'connection-string',
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^/\s@]{4,}@/gi,
    replacement: '$1[REDACTED:credential]@',
  },
  // `Authorization: Bearer xyz` / `token xyz`.
  {
    name: 'authorization-header',
    pattern:
      /\b(authorization\s*[:=]\s*)(bearer\s+|token\s+|basic\s+)?[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: '$1[REDACTED:authorization]',
  },
  // GitHub Actions step-output syntax that frequently carries secrets.
  {
    name: 'actions-output',
    pattern: /(::(?:add-mask|set-output|set-env)\s*[^:\n]*::\s*)([^\n"']{4,})/g,
    replacement: '$1[REDACTED:step-output]',
  },
];

/**
 * Patterns that match a credential *assignment*.
 *
 * These are ambiguous - ordinary source code has the same shape - so they
 * are applied to logs and to model prompts but not to quoted source.
 */
export const AMBIGUOUS_PATTERNS = [
  {
    name: 'credential-assignment',
    pattern:
      /(["']?[A-Za-z0-9_.-]{0,64}(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|credential)s?[A-Za-z0-9_.-]{0,64}["']?\s*[:=]\s*)(["']?)([^\s"',}]{6,512})\2/gi,
    replacement: '$1$2[REDACTED:credential]$2',
  },
];

/** Every pattern, in the order they are applied. */
export const PATTERNS = [...CREDENTIAL_PATTERNS, ...AMBIGUOUS_PATTERNS];

// Environment values that must never appear in output at all, whatever the
// shape. Registered at boot from the live config.
const registeredSecrets = new Set();

/**
 * Secrets registered at runtime.
 *
 * A secret that is only known for the length of one operation - a token
 * from a webhook, a password from a form - can be registered here and
 * forgotten afterwards, so it does not stay in the process for ever.
 */
const runtimeSecrets = new Map();

/**
 * Register a secret by value.
 *
 * Exact-value registration is the only way to catch a secret that does not
 * look like anything in particular. A private repository's deploy key, a
 * token with an unusual prefix - the patterns cannot be taught those, but
 * the application knows them exactly.
 */
export function registerSecret(value, { scope = 'application', ttlMs = null } = {}) {
  if (typeof value !== 'string' || value.length < 8) return false;
  if (scope === 'runtime') {
    const id = createHash('sha256').update(value).digest('hex').slice(0, 16);
    runtimeSecrets.set(id, { value, expiresAt: ttlMs ? Date.now() + ttlMs : null });
    return true;
  }
  registeredSecrets.add(value);
  return true;
}

/**
 * Register a secret for one operation only.
 *
 * The secret is scrubbed from everything the redactor sees until it
 * expires, and then it is forgotten.
 */
export function registerRuntimeSecret(value, { ttlMs = 60 * 60 * 1000 } = {}) {
  return registerSecret(value, { scope: 'runtime', ttlMs });
}

/** Forget every registered secret. Used by the tests. */
export function clearRegisteredSecrets() {
  registeredSecrets.clear();
  runtimeSecrets.clear();
}

/** The live secret values, with the expired ones dropped. */
function liveSecrets() {
  const now = Date.now();
  const values = [...registeredSecrets];
  for (const [id, entry] of runtimeSecrets) {
    if (entry.expiresAt && entry.expiresAt < now) {
      runtimeSecrets.delete(id);
      continue;
    }
    values.push(entry.value);
  }
  return values;
}

/**
 * Shannon entropy of a string, in bits per character.
 */
export function shannonEntropy(value) {
  const text = String(value ?? '');
  if (text.length === 0) return 0;
  const counts = new Map();
  for (const character of text) counts.set(character, (counts.get(character) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / text.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

/**
 * Does this token look like a hash rather than a secret?
 *
 * A hex digest of 32, 40 or 64 characters is a hash, and a hash in a log is
 * not a credential. Redacting it would corrupt the evidence.
 */
export function looksLikeHash(token) {
  return /^[0-9a-f]{32}$/i.test(token) || /^[0-9a-f]{40}$/i.test(token) || /^[0-9a-f]{64}$/i.test(token);
}

/**
 * Does this token look like ordinary source code rather than a secret?
 *
 * An identifier, a path, a dotted name, a call - none of those is a
 * credential, whatever its entropy.
 */
export function looksLikeSourceCode(token) {
  // An identifier is short. A long run of letters and digits is not an
  // identifier - it is an encoded value, and treating it as an identifier
  // would exempt exactly the thing the heuristic is looking for.
  if (token.length <= 32 && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(token)) return true;
  // A path: it has a separator in it.
  if (token.includes('/')) return true;
  // A call: it has parentheses in it.
  if (/^[a-z][a-zA-Z0-9]*\.[A-Za-z0-9_$]+(\([^()]*\))?$/.test(token)) return true;
  return false;
}

/** The shortest token the entropy heuristic will look at. */
export const ENTROPY_MIN_LENGTH = 24;

/** The entropy a token must have to be considered. */
export const ENTROPY_MIN_BITS = 4.2;

/**
 * Redact high-entropy tokens.
 *
 * This is the *optional* heuristic, and it is off by default. It is
 * conservative on purpose: a token that looks like a hash, like an
 * identifier, like a path or like source code is left alone, because
 * corrupting a hash or a quotation is worse than missing a secret that
 * happens to be shaped like text.
 */
export function redactHighEntropy(text) {
  return String(text ?? '').replace(/[A-Za-z0-9+/=_-]{24,}/g, (token) => {
    if (looksLikeHash(token)) return token;
    if (looksLikeSourceCode(token)) return token;
    if (shannonEntropy(token) < ENTROPY_MIN_BITS) return token;
    return '[REDACTED:high-entropy]';
  });
}

/**
 * Scrub secrets out of text.
 *
 * @param {string} text
 * @param {object} [options]
 * @param {boolean} [options.ambiguous]  apply the assignment-shaped patterns
 * @param {boolean} [options.entropy]    apply the high-entropy heuristic
 * @param {number}  [options.maxLength]
 */
export function redactSecrets(text, { ambiguous = true, entropy = false, maxLength = Number.POSITIVE_INFINITY } = {}) {
  if (typeof text !== 'string' || text.length === 0) return text ?? '';
  let output = text;

  // Exact-value replacement first: this catches a token no regex would guess.
  for (const secret of liveSecrets()) {
    if (output.includes(secret)) output = output.split(secret).join('[REDACTED]');
  }

  const patterns = ambiguous ? PATTERNS : CREDENTIAL_PATTERNS;
  for (const { pattern, replacement } of patterns) {
    pattern.lastIndex = 0;
    output = output.replace(pattern, replacement);
  }

  if (entropy) output = redactHighEntropy(output);

  if (output.length > maxLength) {
    output = `${output.slice(0, maxLength)}\n[truncated ${output.length - maxLength} characters]`;
  }
  return output;
}

/** Redact text fields in a JSON response or stored metadata object. */
export function redactJson(value) {
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redactSecrets(key), redactJson(item)]));
  }
  return value;
}

/**
 * Scrub a quotation of source code.
 *
 * Only the credential *shapes* are removed. The assignment-shaped patterns
 * are not applied, because they rewrite ordinary code - and a citation whose
 * excerpt no longer matches the file it points at is not evidence of
 * anything.
 */
export function redactExcerpt(text) {
  return redactSecrets(text, { ambiguous: false });
}

/** True when `text` contains any registered secret or a credential-shaped token. */
export function containsSecret(text) {
  if (typeof text !== 'string' || text.length === 0) return false;
  for (const secret of liveSecrets()) {
    if (text.includes(secret)) return true;
  }
  for (const { pattern } of PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) return true;
  }
  patternReset();
  return false;
}

/** Inspect individual values so JSON escaping cannot hide an exact secret. */
export function jsonContainsSecret(value) {
  if (typeof value === 'string') return containsSecret(value);
  if (Array.isArray(value)) return value.some(jsonContainsSecret);
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([key, item]) => containsSecret(key) || jsonContainsSecret(item));
  }
  return false;
}

function patternReset() {
  for (const { pattern } of PATTERNS) pattern.lastIndex = 0;
}

/**
 * Non-secret fingerprint of a value, safe to log and to use as part of a cache
 * key. Deliberately one-way: a cache key must not leak the value it was
 * derived from.
 */
export function fingerprint(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 32);
}
