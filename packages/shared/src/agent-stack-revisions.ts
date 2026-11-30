import { z } from 'zod';
import { composeProjectSchema, imagePullRefSchema } from './agent-docker.js';

/**
 * M24 "Docker schnell wechseln": agent actions for stack versions (revisions) and
 * image switches with a health gate. Kept apart from agent-protocol.ts like
 * agent-docker.ts; this file must not import agent-protocol.ts (it is spread into
 * rpcParamsByAction at module load). The API side is in api/stack-revisions.ts.
 *
 * Rules (enforced by the agent, the core checks the stack first like stack.op):
 * - The core never sends a path, a file or a command. It sends the project name and
 *   at most an image reference per compose service. The agent writes these images
 *   into its own override file <homelab root>/stack-overrides/<project>.yml (JSON,
 *   which is valid YAML; nothing but `services.<name>.image`) and runs
 *   `docker compose ... -f <the project's files> -f <override> up -d` the same
 *   way as stack.op (inside /opt/homelab with the agent's compose, elsewhere through
 *   the host's compose). An empty image map removes the override again.
 * - The project's own compose files and its .env are never written or changed.
 *   Volumes are never removed (no `down`, no `--volumes`).
 * - Health gate (like M17): after `up` every container of the project must become
 *   healthy (Docker health check) or, without a health check, keep running 30 s
 *   without a restart; at most 3 min. A one-shot container that exited with code 0
 *   counts as fine. Otherwise the agent writes the rollback images (or the previous
 *   override) back, runs `up` again and waits again.
 * - Secrets never leave the agent: snapshots carry .env values only for keys and
 *   values that do not look secret (isSecretEnvKey / looksLikeSecretValue), compose
 *   files go through redactSecretText. The core runs the same redaction again.
 */

/** Compose service name (compose's own rule). */
export const composeServiceSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/);

export const STACK_SERVICES_MAX = 20;

/** service -> image reference (tag and/or digest). */
export const stackImagesSchema = z
  .record(composeServiceSchema, imagePullRefSchema)
  .refine((m) => Object.keys(m).length <= STACK_SERVICES_MAX, { message: 'too many services' });
export type StackImages = z.infer<typeof stackImagesSchema>;

export const stackRevisionRpcParams = {
  /** The project's compose files (redacted), .env (secret values left out), images and digests. Result: stackSnapshotDataSchema. */
  'stack.snapshot': z.strictObject({ project: composeProjectSchema }),
  /**
   * Sets the images of the agent's override file, `up -d` (pulls only missing images), health gate,
   * rollback on failure (to `rollback` or, when null, the previous override).
   * Result: stackApplyDataSchema.
   */
  'stack.apply': z.strictObject({
    project: composeProjectSchema,
    images: stackImagesSchema,
    rollback: stackImagesSchema.nullable(),
  }),
} as const;

// ---- secrets ------------------------------------------------------------------------

/** Replaces every value that looks secret in a stored compose file. */
export const STACK_SECRET_PLACEHOLDER = '__HZ_SECRET__';

const SECRET_KEY_RE =
  /(PASS|PWD|SECRET|TOKEN|KEY|PRIVATE|CRED|AUTH|SALT|COOKIE|SESSION|SIGNING|CERT|DSN|WEBHOOK|LICENSE|APIKEY|SEED|HASH)/i;

/** Env/compose keys whose values are treated as secret, whatever they look like. */
export function isSecretEnvKey(key: string): boolean {
  return SECRET_KEY_RE.test(key);
}

/** Known token formats, private keys and URLs with credentials. */
const TOKEN_PATTERNS: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9]{16,}/g,
  /github_pat_[A-Za-z0-9_]{16,}/g,
  /glpat-[A-Za-z0-9_-]{16,}/g,
  /xox[abprs]-[A-Za-z0-9-]{8,}/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
  /tskey-[A-Za-z0-9_-]{8,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
];
/** scheme://user:password@ -> the password part. */
// Bounded quantifiers keep the scan linear on long, hostile lines.
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:@/'"]{1,256}:)([^\s@/'"]{1,1024})(@)/gi;

/** A value that looks like a random token (long, mixed letters and digits, no spaces). */
export function looksLikeSecretValue(value: string): boolean {
  const v = value.trim();
  if (v === '') return false;
  for (const re of TOKEN_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(v)) return true;
  }
  URL_CREDENTIALS.lastIndex = 0;
  if (URL_CREDENTIALS.test(v)) return true;
  return v.length >= 24 && /^[A-Za-z0-9+=_-]+$/.test(v) && /\d/.test(v) && /[A-Za-z]/.test(v);
}

const ONLY_REFERENCES = /^["']?(?:\$\{[A-Za-z_][A-Za-z0-9_]*\})+["']?$/;
const ENTRY_RE = /^(\s*(?:-\s+)?["']?)([A-Za-z_][A-Za-z0-9_.-]*)(["']?\s*(?::\s|=))(.*)$/;

/** Splits `value  # comment` into value and comment without a backtracking regex. */
function splitComment(rest: string): [string, string] {
  const hash = rest.search(/\s#/);
  if (hash < 0) return [rest, ''];
  let start = hash;
  while (start > 0 && /\s/.test(rest[start - 1] as string)) start--;
  return [rest.slice(0, start), rest.slice(start)];
}

function redactValue(key: string, value: string): string | null {
  const v = value.trim();
  if (v === '' || v === '|' || v === '>' || ONLY_REFERENCES.test(v)) return null;
  if (isSecretEnvKey(key) || looksLikeSecretValue(v.replace(/^["']|["']$/g, ''))) {
    return STACK_SECRET_PLACEHOLDER;
  }
  return null;
}

/**
 * Removes secrets from a compose (or env) file text, line by line:
 * `KEY: value`, `- KEY=value` and `KEY=value` with a secret key or a secret-looking
 * value, known token formats anywhere, passwords in URLs, and private key blocks.
 * `${VAR}` references stay (their values live in .env on the server).
 */
export function redactSecretText(text: string): string {
  const out: string[] = [];
  let inKey = false;
  for (const raw of text.split('\n')) {
    if (inKey) {
      if (/-----END [A-Z ]*PRIVATE KEY-----/.test(raw)) inKey = false;
      continue;
    }
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(raw)) {
      inKey = !/-----END [A-Z ]*PRIVATE KEY-----/.test(raw);
      out.push(raw.replace(/-----BEGIN[\s\S]*$/, STACK_SECRET_PLACEHOLDER));
      continue;
    }
    let line = raw;
    const m = ENTRY_RE.exec(line);
    if (m) {
      const [value, comment] = splitComment(m[4] as string);
      const replaced = redactValue(m[2] as string, value);
      if (replaced !== null) line = `${m[1]}${m[2]}${m[3]}${replaced}${comment}`;
    }
    for (const re of TOKEN_PATTERNS) line = line.replace(re, STACK_SECRET_PLACEHOLDER);
    line = line.replace(URL_CREDENTIALS, `$1${STACK_SECRET_PLACEHOLDER}$3`);
    out.push(line);
  }
  return out.join('\n');
}

// ---- result data --------------------------------------------------------------------

export const STACK_FILE_MAX_BYTES = 256 * 1024;
export const STACK_ENV_MAX = 200;

export const stackFileSchema = z.strictObject({
  /** File name only (never the path). */
  name: z.string().min(1).max(255),
  /** Redacted text. */
  text: z.string().max(STACK_FILE_MAX_BYTES),
});
export type StackFile = z.infer<typeof stackFileSchema>;

export const stackEnvEntrySchema = z.strictObject({
  key: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
  /** null for a secret: the value stays in .env on the server and is never stored. */
  value: z.string().max(1000).nullable(),
  secret: z.boolean(),
});
export type StackEnvEntry = z.infer<typeof stackEnvEntrySchema>;

export const stackServiceStateSchema = z.strictObject({
  service: composeServiceSchema,
  container: z.string().max(256),
  /** Image reference the container was created with ("nginx:1.27"). */
  image: z.string().max(300),
  imageId: z.string().max(80),
  /** Registry digest of that image (sha256:<64 hex>), null for local builds. */
  digest: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .nullable(),
  state: z.string().max(20),
});
export type StackServiceState = z.infer<typeof stackServiceStateSchema>;

export const stackSnapshotDataSchema = z.strictObject({
  via: z.enum(['inside', 'host']),
  /** Compose working dir from the labels (shown to the admin). */
  workingDir: z.string().max(1024),
  /** The project's own compose files (not the agent's override), redacted. */
  files: z.array(stackFileSchema).max(8),
  /** .env of the working dir; null when there is none. */
  env: z.array(stackEnvEntrySchema).max(STACK_ENV_MAX).nullable(),
  services: z.array(stackServiceStateSchema).max(STACK_SERVICES_MAX),
  /** Images in the agent's override file; null without one. */
  override: stackImagesSchema.nullable(),
});
export type StackSnapshotData = z.infer<typeof stackSnapshotDataSchema>;

export const stackApplyOutcomeSchema = z.enum(['applied', 'rolled_back', 'rollback_failed']);
export type StackApplyOutcome = z.infer<typeof stackApplyOutcomeSchema>;

export const stackApplyDataSchema = z.strictObject({
  outcome: stackApplyOutcomeSchema,
  /** Fixed English reason when the new images failed (health gate, compose error). */
  reason: z.string().max(300).nullable(),
  /** State after the run (null when it could not be read). */
  snapshot: stackSnapshotDataSchema.nullable(),
});
export type StackApplyData = z.infer<typeof stackApplyDataSchema>;
