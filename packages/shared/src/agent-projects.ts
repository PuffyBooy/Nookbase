import { z } from 'zod';
import { certNameSchema, fqdnSchema } from './agent-automation.js';

/**
 * M28 "Projekte hosten": agent actions for projects (docs/M27-M28-PLAN.md 8–13).
 * Merged into the allowlist of agent-protocol.ts with `...projectRpcParams`.
 *
 * Every path is built by the agent from the validated project name, never taken
 * from the wire:
 *   /opt/homelab/projects/<name>/src           git checkout (project.inspect, project.build)
 *   /opt/homelab/projects/<name>/hz.Dockerfile generated Dockerfile (project.build)
 *   /opt/homelab/projects/<name>/hzp-<name>/   compose folder the core writes with
 *                                               compose.write + compose.up (M21 checked)
 *   /opt/homelab/proxy/                         Caddy reverse proxy (proxy.set, hz.role=proxy)
 *
 * The agent never runs a build command from the repository. A build is always
 * `docker build` (classic builder, so --memory applies) with fixed flags: no
 * --privileged (does not exist for builds), no host mounts, no Docker socket,
 * no build secrets, no --network host, memory and time limits. Which Dockerfile
 * is built is either the repository's own `Dockerfile` or one the core rendered
 * from the fixed templates in templates/runtimes (node, python, static).
 *
 * This module imports only zod and agent-automation.ts (no cycle with agent-protocol.ts).
 */

export const PROJECTS_ROOT = '/opt/homelab/projects/';
export const PROXY_ROOT = '/opt/homelab/proxy/';

/** Roles of hz.role containers; a project may never carry one of these names. */
export const HZ_ROLE_NAMES = ['agent', 'core', 'updater', 'proxy', 'share', 'relay'] as const;

/**
 * Project name: folder, compose project (`hzp-<name>`), image (`hz-project-<name>`)
 * and subdomain label. Lower case letters, digits and `-` only, 2–24 chars, no
 * `hz`/`homelab` prefix, never an hz.role name.
 */
export const projectNameSchema = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])$/)
  .refine((n) => !n.includes('--'), { message: 'no double dash' })
  .refine((n) => !n.startsWith('hz') && !n.startsWith('homelab'), { message: 'reserved prefix' })
  .refine((n) => !(HZ_ROLE_NAMES as readonly string[]).includes(n), {
    message: 'reserved name',
  });
export type ProjectName = z.infer<typeof projectNameSchema>;

const projectShaSchema = z.string().regex(/^[0-9a-f]{40}$/);

/** GitHub owner/repo segment: no leading dash or dot. */
const GH_SEG = '[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}';
/** A path segment of a generic https repo URL (Gitea, GitLab, Codeberg …). */
const PATH_SEG = '[A-Za-z0-9_][A-Za-z0-9_.~-]{0,99}';
const GITHUB_RE = new RegExp(
  `^(https://github\\.com/${GH_SEG}/${GH_SEG}|git@github\\.com:${GH_SEG}/${GH_SEG})$`,
);
const HTTPS_RE = new RegExp(`^https://([a-z0-9.-]{3,253})((?:/${PATH_SEG}){2,5})$`);

/**
 * Repository of a project. Works without the GitHub module:
 *  - `https://github.com/<owner>/<repo>[.git]` (public) or `git@github.com:<owner>/<repo>[.git]`
 *    with a deploy key (deploy.key; GitHub's bundled host keys),
 *  - any other public repository over `https://<host>/<path>` (2–5 path segments,
 *    no user info, no port, no query, no fragment).
 */
export const projectRepoUrlSchema = z
  .string()
  .max(300)
  .refine(
    (u) => {
      if (GITHUB_RE.test(u)) return true;
      const m = HTTPS_RE.exec(u);
      if (!m) return false;
      return fqdnSchema.safeParse(m[1]).success && !(m[1] ?? '').startsWith('*');
    },
    { message: 'invalid repo url' },
  )
  .refine(
    (u) => {
      const rest = u.replace(/^git@github\.com:/, '/').replace(/^https:\/\/[^/]+/, '');
      return rest
        .split('/')
        .slice(1)
        .every((s) => s.replace(/\.git$/, '').length > 0 && s !== '.' && !s.includes('..'));
    },
    { message: 'invalid repo url' },
  );

/** Branch name: refs/heads/<branch>. No leading `-`, no `..`, no `@{`, no `//`, no `.lock`. */
export const gitBranchSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/)
  .refine(
    (b) =>
      !b.includes('..') &&
      !b.includes('//') &&
      !b.endsWith('/') &&
      !b.endsWith('.') &&
      !b.endsWith('.lock') &&
      !b.split('/').some((s) => s.startsWith('.') || s === ''),
    { message: 'invalid branch' },
  );

/** Deploy key name (deploy.key) for git@github.com URLs. */
const keyNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/)
  .refine((n) => !n.includes('..'), { message: 'invalid file name' });

/** Files project.inspect returns the content of (only these names, never one from the repo). */
export const PROJECT_INSPECT_FILES = [
  'package.json',
  'requirements.txt',
  'pyproject.toml',
  'Procfile',
  'Dockerfile',
  'compose.yml',
  'compose.yaml',
  'docker-compose.yml',
  'docker-compose.yaml',
  'main.py',
  'app.py',
  'bot.py',
] as const;
export type ProjectInspectFile = (typeof PROJECT_INSPECT_FILES)[number];
/** Largest file content project.inspect returns (bigger files are reported as `tooLarge`). */
export const PROJECT_INSPECT_FILE_MAX = 64 * 1024;
export const PROJECT_INSPECT_ENTRIES_MAX = 300;

export const projectEntryTypeSchema = z.enum(['file', 'dir', 'link', 'other']);
const entryNameSchema = z.string().min(1).max(255);

/** Result of project.inspect. */
export const projectInspectDataSchema = z.strictObject({
  /** The commit the files were read from. */
  sha: projectShaSchema,
  /** Top-level entries of the commit (at most PROJECT_INSPECT_ENTRIES_MAX). */
  entries: z
    .array(z.strictObject({ name: entryNameSchema, type: projectEntryTypeSchema }))
    .max(PROJECT_INSPECT_ENTRIES_MAX),
  /** Names directly below public/ and dist/ when they are folders (static sites). */
  sub: z.strictObject({
    public: z.array(entryNameSchema).max(PROJECT_INSPECT_ENTRIES_MAX),
    dist: z.array(entryNameSchema).max(PROJECT_INSPECT_ENTRIES_MAX),
  }),
  /** Contents of the PROJECT_INSPECT_FILES that exist as regular files and are small enough. */
  files: z.partialRecord(z.enum(PROJECT_INSPECT_FILES), z.string().max(PROJECT_INSPECT_FILE_MAX)),
  tooLarge: z.array(z.enum(PROJECT_INSPECT_FILES)).max(PROJECT_INSPECT_FILES.length),
});
export type ProjectInspectData = z.infer<typeof projectInspectDataSchema>;

/** Largest generated Dockerfile. */
export const PROJECT_DOCKERFILE_MAX = 16 * 1024;
export const PROJECT_BUILD_MEMORY_MIN_MB = 256;
export const PROJECT_BUILD_MEMORY_MAX_MB = 8192;
export const PROJECT_BUILD_TIMEOUT_MAX_MIN = 60;

/** Image tag of a revision: hz-project-<name>:<first 12 hex of the commit>. */
export function projectImageTag(name: string, sha: string): string {
  return `hz-project-${name}:${sha.slice(0, 12)}`;
}

export const projectImageTagSchema = z
  .string()
  .regex(/^hz-project-[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9]):[0-9a-f]{12}$/);

/** Status of one proxy route after proxy.set. */
export const proxyRouteStatusSchema = z.enum(['ok', 'waiting_cert', 'refused']);
export type ProxyRouteStatus = z.infer<typeof proxyRouteStatusSchema>;

const tailnetV4 = z
  .string()
  .regex(
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/,
  );

export const proxyRouteSchema = z.strictObject({
  /** Host name the proxy answers for (no wildcard). */
  host: fqdnSchema.refine((h) => !h.startsWith('*.'), { message: 'no wildcard' }),
  /** Upstream: a Tailscale IPv4 of a server and the revision's host port. */
  upstream: z.strictObject({
    ip: tailnetV4,
    port: z.number().int().min(1024).max(65535),
  }),
  /** Certificate folder /opt/homelab/certs/<certName>/ (written by cert.write, M20). */
  certName: certNameSchema,
  /**
   * false (default): only clients from the tailnet (100.64.0.0/10, fd7a:115c:a1e0::/48).
   * true: everyone; needs step-up in the core and HZ_AGENT_ALLOW_PUBLIC_PROXY=1 on the agent.
   */
  public: z.boolean().default(false),
});
export type ProxyRoute = z.infer<typeof proxyRouteSchema>;
export const PROXY_MAX_ROUTES = 64;

/** Result of proxy.set. */
export const proxySetDataSchema = z.strictObject({
  routes: z
    .array(z.strictObject({ host: z.string().max(253), status: proxyRouteStatusSchema }))
    .max(PROXY_MAX_ROUTES),
  /** Proxy container running (false without routes). */
  running: z.boolean(),
});
export type ProxySetData = z.infer<typeof proxySetDataSchema>;

/** Result of project.status. */
export const projectStatusDataSchema = z.strictObject({
  containers: z
    .array(
      z.strictObject({
        name: z.string().max(128),
        /** Compose service (app-a, app-b, or the repo's own service names). */
        service: z.string().max(64),
        state: z.string().max(32),
        running: z.boolean(),
        startedAt: z.string().max(40).nullable(),
        restartCount: z.number().int().min(0),
      }),
    )
    .max(20),
  /** Image tags of this project on the server. */
  images: z.array(projectImageTagSchema).max(100),
});
export type ProjectStatusData = z.infer<typeof projectStatusDataSchema>;

export const projectRpcParams = {
  /**
   * Fetches the repository into projects/<name>/src (git init + remote add on first
   * use, hardened git as deploy.run) and reads the commit `sha` (default: the head of
   * `branch`) without checking it out: the top-level entries, public/ and dist/, and
   * the contents of PROJECT_INSPECT_FILES (regular files only, never symlinks).
   * `fresh`: removes an existing src folder first (new project, another repo).
   * Result: projectInspectDataSchema.
   */
  'project.inspect': z.strictObject({
    name: projectNameSchema,
    repoUrl: projectRepoUrlSchema,
    branch: gitBranchSchema,
    sha: projectShaSchema.optional(),
    keyName: keyNameSchema.optional(),
    fresh: z.boolean().default(false),
  }),
  /**
   * Stream. Checks out `sha` in projects/<name>/src (fetched by project.inspect) and
   * builds the image hz-project-<name>:<sha12>: `docker build` with DOCKER_BUILDKIT=0,
   * --memory/--memory-swap memoryMb, --force-rm, fixed labels, the context src/ and
   * either src/Dockerfile (regular file) or the generated Dockerfile written to
   * projects/<name>/hz.Dockerfile. The build gets no secrets and no host mounts.
   */
  'project.build': z.strictObject({
    name: projectNameSchema,
    sha: projectShaSchema,
    dockerfile: z.discriminatedUnion('source', [
      z.strictObject({ source: z.literal('repo') }),
      z.strictObject({
        source: z.literal('generated'),
        content: z
          .string()
          .min(1)
          .max(PROJECT_DOCKERFILE_MAX)
          .refine((t) => !t.includes('\0'), { message: 'NUL' }),
      }),
    ]),
    memoryMb: z.number().int().min(PROJECT_BUILD_MEMORY_MIN_MB).max(PROJECT_BUILD_MEMORY_MAX_MB),
    timeoutMin: z.number().int().min(1).max(PROJECT_BUILD_TIMEOUT_MAX_MIN),
  }),
  /** Containers of compose project hzp-<name> and the project's images. */
  'project.status': z.strictObject({ name: projectNameSchema }),
  /** Removes images hz-project-<name>:* that are not in `keep` and not used by a container. */
  'project.cleanup': z.strictObject({
    name: projectNameSchema,
    keep: z.array(projectImageTagSchema).max(20),
  }),
  /**
   * Removes projects/<name>/ (src, generated Dockerfile, compose folder after compose.down
   * by the core) and every image hz-project-<name>:*. Containers of hzp-<name> must be gone.
   */
  'project.remove': z.strictObject({ name: projectNameSchema, confirmName: projectNameSchema }),
  /**
   * Sets the routes of the Caddy proxy on this server (/opt/homelab/proxy, container
   * label hz.role=proxy, host network). The proxy listens on bindIp:443 only, which must
   * be this server's Tailscale address. With a public route (agent flag
   * HZ_AGENT_ALLOW_PUBLIC_PROXY=1, else `refused`) it listens on :443 and every non-public
   * site answers only clients from the tailnet. A route whose certificate files are
   * missing is left out (`waiting_cert`). No routes: the proxy is stopped.
   * Result: proxySetDataSchema.
   */
  'proxy.set': z.strictObject({
    bindIp: tailnetV4,
    routes: z.array(proxyRouteSchema).max(PROXY_MAX_ROUTES),
  }),
} as const;
