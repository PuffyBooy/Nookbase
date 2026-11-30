import { z } from 'zod';
import { fqdnSchema } from '../agent-automation.js';
import {
  gitBranchSchema,
  projectNameSchema,
  projectRepoUrlSchema,
  proxyRouteStatusSchema,
  PROJECT_BUILD_MEMORY_MAX_MB,
  PROJECT_BUILD_MEMORY_MIN_MB,
} from '../agent-projects.js';
import { serverIdSchema } from './servers.js';

/**
 * M28 "Projekte hosten" (docs/M27-M28-PLAN.md 8–13). Module `projects` (off by
 * default, step-up to switch on). Repo link in → the core detects the kind with
 * fixed rules (no AI needed), shows the result for editing, builds on the target
 * server with fixed recipes and starts the revision behind a health gate.
 *
 * Routes (admin session; module gate 404 module_disabled):
 * GET    /api/projects                       -> ProjectsResponse
 * POST   /api/projects/detect                ProjectDetectRequest -> ProjectDetectResponse
 * POST   /api/projects                       ProjectCreateRequest -> 202 Project
 * GET    /api/projects/:id                   -> Project
 * PUT    /api/projects/:id/config            ProjectConfigRequest -> Project
 *                                            (step-up when the domain becomes public)
 * PUT    /api/projects/:id/env   (step-up)   ProjectEnvRequest -> Project
 * POST   /api/projects/:id/deploy            ProjectDeployRequest -> 202 Project
 * POST   /api/projects/:id/rollback          ProjectRollbackRequest -> 202 Project
 * POST   /api/projects/:id/start|stop|restart -> 202 Project
 * GET    /api/projects/:id/log               -> ProjectLogResponse (build + deploy, redacted)
 * GET    /api/projects/:id/runtime-log       -> ProjectRuntimeLogResponse (redacted)
 * DELETE /api/projects/:id       (step-up)   ProjectRemoveRequest -> 202
 *
 * Secrets are write-only: responses only carry their keys ("gesetzt"). They are
 * stored with AES-256-GCM, written by the agent into the compose folder's .env
 * (mode 0600) and replaced by *** in every log the core stores or returns.
 */

export const projectIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,32}$/);
export const projectIdParamsSchema = z.strictObject({ id: projectIdSchema });

export const PROJECT_KINDS = ['compose', 'dockerfile', 'node', 'python', 'static'] as const;
export const projectKindSchema = z.enum(PROJECT_KINDS);
export type ProjectKind = z.infer<typeof projectKindSchema>;
export const PROJECT_KIND_LABELS: Record<ProjectKind, string> = {
  compose: 'Compose',
  dockerfile: 'Dockerfile',
  node: 'Node.js',
  python: 'Python',
  static: 'Statische Seite',
};

export const packageManagerSchema = z.enum(['npm', 'pnpm', 'yarn']);
export type PackageManager = z.infer<typeof packageManagerSchema>;
export const pythonFrameworkSchema = z.enum(['fastapi', 'flask', 'discord', 'none']);
export type PythonFramework = z.infer<typeof pythonFrameworkSchema>;

/** Highest number of projects. */
export const PROJECTS_MAX = 50;
/** Revisions kept per project (rollback by button). */
export const PROJECT_REVISIONS_KEPT = 10;
/** Host ports of the two revision slots (bound to the server's Tailscale IP). */
export const PROJECT_PORT_MIN = 21000;
export const PROJECT_PORT_MAX = 21999;

const textLine = z.string().max(300);

/** What the rules found. Shown and editable before anything runs. */
export const projectDetectionSchema = z.strictObject({
  kind: projectKindSchema,
  /** Background service without port (bot): no domain, gate "runs 60 s". */
  worker: z.boolean(),
  /** Port the app listens on inside the container (null: worker). */
  containerPort: z.number().int().min(1).max(65535).nullable(),
  packageManager: packageManagerSchema.nullable(),
  /** Node: scripts.build exists and runs during the image build. */
  build: z.boolean(),
  /** Start command as shown (fixed recipe, display only). */
  start: z.string().max(200).nullable(),
  framework: pythonFrameworkSchema.nullable(),
  /** Why the rules decided like this (German). */
  reasons: z.array(textLine).max(20),
  /** Problems the admin should know about (German). */
  warnings: z.array(textLine).max(20),
});
export type ProjectDetection = z.infer<typeof projectDetectionSchema>;

/** Path of the HTTP health check. */
export const healthPathSchema = z
  .string()
  .max(200)
  .regex(/^\/[A-Za-z0-9._~/-]*$/)
  .refine((p) => !p.includes('..') && !p.includes('//'), { message: 'invalid path' });

export const projectDomainSchema = z.strictObject({
  /** Full name, e.g. app.example.com; must be in a zone of a DNS provider (M20). */
  name: fqdnSchema.refine((n) => !n.startsWith('*.'), { message: 'no wildcard' }),
  /** false (default): only in the tailnet. true: public (step-up). */
  public: z.boolean().default(false),
});
export type ProjectDomain = z.infer<typeof projectDomainSchema>;

export const projectConfigSchema = z
  .strictObject({
    kind: projectKindSchema,
    worker: z.boolean(),
    containerPort: z.number().int().min(1).max(65535).nullable(),
    healthPath: healthPathSchema.default('/'),
    /** Seconds the gate waits for the new revision (HTTP 2xx/3xx or running). */
    healthTimeoutS: z.number().int().min(30).max(600).default(60),
    /** RAM limit of the build and of the running container. */
    memoryMb: z
      .number()
      .int()
      .min(PROJECT_BUILD_MEMORY_MIN_MB)
      .max(PROJECT_BUILD_MEMORY_MAX_MB)
      .default(1024),
    buildTimeoutMin: z.number().int().min(1).max(60).default(20),
    /** New commits on the branch are deployed automatically (polling). */
    autoDeploy: z.boolean().default(true),
    domain: projectDomainSchema.nullable().default(null),
  })
  .refine((c) => c.worker || c.containerPort !== null, {
    message: 'web apps need a port',
    path: ['containerPort'],
  })
  .refine((c) => !c.worker || c.domain === null, {
    message: 'workers have no domain',
    path: ['domain'],
  });
export type ProjectConfig = z.infer<typeof projectConfigSchema>;
export type ProjectConfigInput = z.input<typeof projectConfigSchema>;

/** Variable / secret keys the core sets itself or that Compose and the agent read. */
export const PROJECT_RESERVED_KEYS = [
  'APP_ID',
  'APP_DIR',
  'BIND',
  'TZ',
  'PUID',
  'PGID',
  'PORT',
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'PWD',
  'HOSTNAME',
  'LANG',
] as const;
const RESERVED_PREFIXES = ['COMPOSE_', 'DOCKER_', 'BUILDKIT_', 'HZ_', 'S_A_', 'S_B_', 'IMAGE_'];

export const projectVarKeySchema = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
  .refine(
    (k) =>
      !(PROJECT_RESERVED_KEYS as readonly string[]).includes(k) &&
      !RESERVED_PREFIXES.some((p) => k.startsWith(p)),
    { message: 'reserved key' },
  );
export const PROJECT_VARS_MAX = 50;
export const PROJECT_VAR_VALUE_MAX = 1000;
export const PROJECT_SECRET_VALUE_MAX = 4096;

export const projectVarsSchema = z
  .record(projectVarKeySchema, z.string().max(PROJECT_VAR_VALUE_MAX))
  .refine((v) => Object.keys(v).length <= PROJECT_VARS_MAX, { message: 'too many variables' });

export const projectDetectRequestSchema = z.strictObject({
  name: projectNameSchema,
  serverId: serverIdSchema,
  repoUrl: projectRepoUrlSchema,
  branch: gitBranchSchema.default('main'),
});
export type ProjectDetectRequest = z.input<typeof projectDetectRequestSchema>;

export const projectDetectResponseSchema = z.strictObject({
  /** null: the repository could not be read (problems say why). */
  sha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullable(),
  detection: projectDetectionSchema.nullable(),
  /** git@github.com URLs: public half of the deploy key to add to the repo (read only). */
  deployKey: z.string().max(600).nullable(),
  /** Why the project cannot run like this (German); empty = fine. */
  problems: z.array(textLine).max(40),
});
export type ProjectDetectResponse = z.infer<typeof projectDetectResponseSchema>;

export const projectCreateRequestSchema = z.strictObject({
  name: projectNameSchema,
  serverId: serverIdSchema,
  repoUrl: projectRepoUrlSchema,
  branch: gitBranchSchema.default('main'),
  config: projectConfigSchema,
  /** Start the first deploy right away. */
  deploy: z.boolean().default(true),
});
export type ProjectCreateRequest = z.input<typeof projectCreateRequestSchema>;

export const projectConfigRequestSchema = z.strictObject({ config: projectConfigSchema });

export const projectEnvRequestSchema = z.strictObject({
  vars: projectVarsSchema,
  /** New values; null removes the secret; missing keys stay as they are. */
  secrets: z
    .record(projectVarKeySchema, z.string().min(1).max(PROJECT_SECRET_VALUE_MAX).nullable())
    .refine((v) => Object.keys(v).length <= PROJECT_VARS_MAX, { message: 'too many secrets' })
    .default({}),
  /** Restart the live revision with the new values. */
  restart: z.boolean().default(false),
});
export type ProjectEnvRequest = z.input<typeof projectEnvRequestSchema>;

export const projectDeployRequestSchema = z.strictObject({
  /** Commit to deploy; default: head of the branch. */
  sha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
});
export const projectRollbackRequestSchema = z.strictObject({
  sha: z.string().regex(/^[0-9a-f]{40}$/),
});
export const projectRemoveRequestSchema = z.strictObject({ confirmName: projectNameSchema });

export const projectStatusSchema = z.enum([
  'new',
  'deploying',
  'running',
  'stopped',
  'failed',
  'removing',
]);
export type ProjectStatus = z.infer<typeof projectStatusSchema>;

export const revisionStatusSchema = z.enum(['building', 'starting', 'live', 'failed', 'previous']);
export type RevisionStatus = z.infer<typeof revisionStatusSchema>;

export const projectTriggerSchema = z.enum(['create', 'manual', 'push', 'rollback']);
export type ProjectTrigger = z.infer<typeof projectTriggerSchema>;

export const projectRevisionSchema = z.strictObject({
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  status: revisionStatusSchema,
  trigger: projectTriggerSchema,
  startedAt: z.number().int(),
  finishedAt: z.number().int().nullable(),
  /** German summary (failure reason, "Live"), redacted. */
  summary: z.string().max(300).nullable(),
});
export type ProjectRevision = z.infer<typeof projectRevisionSchema>;

export const projectDomainStatusSchema = z.strictObject({
  name: z.string().max(253),
  public: z.boolean(),
  /** DNS record (M20): ok | pending | error | missing (module off / no provider). */
  dns: z.enum(['ok', 'pending', 'error', 'missing']),
  cert: z.enum(['pending', 'valid', 'renewing', 'error', 'expired', 'missing']),
  proxy: z.union([proxyRouteStatusSchema, z.literal('pending')]),
  url: z.string().max(300),
  lastError: z.string().max(200).nullable(),
});
export type ProjectDomainStatus = z.infer<typeof projectDomainStatusSchema>;

export const projectSchema = z.strictObject({
  id: projectIdSchema,
  name: projectNameSchema,
  serverId: serverIdSchema,
  serverName: z.string().max(64),
  repoUrl: z.string().max(300),
  branch: z.string().max(100),
  config: projectConfigSchema,
  detection: projectDetectionSchema.nullable(),
  status: projectStatusSchema,
  liveSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullable(),
  /** Tailnet URL of the live revision (http://<tailscale-ip>:<port>), null for workers. */
  tailnetUrl: z.string().max(300).nullable(),
  domain: projectDomainStatusSchema.nullable(),
  vars: z.record(z.string(), z.string()),
  /** Keys of the stored secrets (values are never returned). */
  secretKeys: z.array(z.string()).max(PROJECT_VARS_MAX),
  revisions: z.array(projectRevisionSchema).max(PROJECT_REVISIONS_KEPT + 5),
  containers: z
    .array(
      z.strictObject({
        name: z.string().max(128),
        state: z.string().max(32),
        cpuPercent: z.number().nullable(),
        memBytes: z.number().nullable(),
      }),
    )
    .max(20),
  lastError: z.string().max(300).nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type Project = z.infer<typeof projectSchema>;

export const projectsResponseSchema = z.strictObject({ projects: z.array(projectSchema) });
export type ProjectsResponse = z.infer<typeof projectsResponseSchema>;

export const projectLogChunkSchema = z.strictObject({
  channel: z.enum(['stdout', 'stderr', 'progress']),
  text: z.string(),
});
export const projectLogResponseSchema = z.strictObject({
  running: z.boolean(),
  chunks: z.array(projectLogChunkSchema),
});
export type ProjectLogResponse = z.infer<typeof projectLogResponseSchema>;

export const projectRuntimeLogResponseSchema = z.strictObject({ text: z.string() });
export type ProjectRuntimeLogResponse = z.infer<typeof projectRuntimeLogResponseSchema>;
