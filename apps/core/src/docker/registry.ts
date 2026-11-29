import { STACK_REGISTRY_HOSTS, STACK_REGISTRY_TOKEN_HOSTS, STACK_TAGS_MAX } from '@hz/shared';

/**
 * Image tags from a registry (M24 "Image-Tag wechseln"). Only the hosts in
 * STACK_REGISTRY_HOSTS (Docker Hub, GHCR, LinuxServer, Quay), anonymous pulls
 * only. Every request: HTTPS, no redirects (`redirect: 'error'`), 10 s timeout,
 * at most 1 MB answer. The bearer token comes from the realm in the registry's
 * WWW-Authenticate header, and only from STACK_REGISTRY_TOKEN_HOSTS. Tokens are
 * never logged or returned.
 */

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
export type RegistryHost = (typeof STACK_REGISTRY_HOSTS)[number];

export const REGISTRY_TIMEOUT_MS = 10_000;
export const REGISTRY_MAX_BYTES = 1024 * 1024;
const MAX_PAGES = 5;
const PAGE_SIZE = 1000;
const CACHE_MS = 10 * 60_000;

export class RegistryError extends Error {
  constructor(
    public readonly code: 'not_allowed' | 'unreachable' | 'not_found' | 'bad_answer',
    message: string,
  ) {
    super(message);
    this.name = 'RegistryError';
  }
}

export interface ImageRef {
  host: RegistryHost;
  repository: string;
  tag: string | null;
  digest: string | null;
}

const DOCKER_HUB_ALIASES = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io']);
const ALLOWED_HOSTS: ReadonlySet<string> = new Set(STACK_REGISTRY_HOSTS);
const REPO_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** Splits an image reference; null when its registry is not allowed. */
export function parseImageRef(ref: string): ImageRef | null {
  let rest = ref.trim();
  let digest: string | null = null;
  const at = rest.indexOf('@');
  if (at >= 0) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) return null;
  }
  let tag: string | null = null;
  const slash = rest.lastIndexOf('/');
  const colon = rest.lastIndexOf(':');
  if (colon > slash) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
    if (!TAG_RE.test(tag)) return null;
  }
  const parts = rest.split('/');
  const first = parts[0] ?? '';
  let host: string;
  let repository: string;
  if (parts.length > 1 && (first.includes('.') || first.includes(':') || first === 'localhost')) {
    host = first.toLowerCase();
    repository = parts.slice(1).join('/');
  } else {
    host = 'docker.io';
    repository = rest;
  }
  if (DOCKER_HUB_ALIASES.has(host)) {
    host = 'registry-1.docker.io';
    if (!repository.includes('/')) repository = `library/${repository}`;
  }
  // Exact host match against the allowlist (never a substring check).
  if (!ALLOWED_HOSTS.has(host)) return null;
  if (!REPO_RE.test(repository) || repository.length > 255) return null;
  return { host: host as RegistryHost, repository, tag, digest };
}

async function readLimited(res: Response): Promise<string> {
  const len = Number(res.headers.get('content-length') ?? '0');
  if (len > REGISTRY_MAX_BYTES) throw new RegistryError('bad_answer', 'answer too large');
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > REGISTRY_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new RegistryError('bad_answer', 'answer too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Checks scheme and host of a URL against an allowlist. */
export function allowedUrl(raw: string, hosts: readonly string[]): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  if (!hosts.includes(url.hostname.toLowerCase())) return null;
  return url;
}

/** Bearer realm, service and scope from a WWW-Authenticate header. */
export function parseBearerChallenge(
  header: string | null,
): { realm: string; service?: string; scope?: string } | null {
  if (!header || !/^bearer\s/i.test(header)) return null;
  const out: Record<string, string> = {};
  for (const m of header.slice(7).matchAll(/([a-zA-Z]+)="([^"]*)"/g)) {
    out[(m[1] as string).toLowerCase()] = m[2] as string;
  }
  if (!out.realm) return null;
  return {
    realm: out.realm,
    ...(out.service ? { service: out.service } : {}),
    ...(out.scope ? { scope: out.scope } : {}),
  };
}

/** Sort key: numbers in the tag compared numerically, newest (largest) first. */
export function sortTags(tags: readonly string[]): string[] {
  const parts = (t: string) => t.split(/(\d+)/).map((p) => (/^\d+$/.test(p) ? Number(p) : p));
  return [...tags].sort((a, b) => {
    const pa = parts(a);
    const pb = parts(b);
    for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
      const x = pa[i];
      const y = pb[i];
      if (x === y) continue;
      if (x === undefined) return 1;
      if (y === undefined) return -1;
      if (typeof x === 'number' && typeof y === 'number') return y - x;
      return String(y).localeCompare(String(x));
    }
    return 0;
  });
}

export interface RegistryClientOptions {
  fetch?: FetchLike;
  now?: () => number;
}

export class RegistryClient {
  private readonly fetch: FetchLike;
  private readonly now: () => number;
  private readonly cache = new Map<string, { at: number; tags: string[]; truncated: boolean }>();

  constructor(o: RegistryClientOptions = {}) {
    this.fetch = o.fetch ?? ((url, init) => fetch(url, init));
    this.now = o.now ?? Date.now;
  }

  private async get(url: URL, token: string | null): Promise<Response> {
    try {
      return await this.fetch(url.toString(), {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
        headers: {
          accept: 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      });
    } catch {
      throw new RegistryError('unreachable', 'registry not reachable');
    }
  }

  private async token(challenge: string | null, repository: string): Promise<string> {
    const c = parseBearerChallenge(challenge);
    const realm = c ? allowedUrl(c.realm, STACK_REGISTRY_TOKEN_HOSTS) : null;
    if (!c || !realm) throw new RegistryError('not_allowed', 'token host not allowed');
    if (c.service) realm.searchParams.set('service', c.service);
    realm.searchParams.set('scope', `repository:${repository}:pull`);
    const res = await this.get(realm, null);
    if (!res.ok) throw new RegistryError('unreachable', 'no registry token');
    let body: { token?: unknown; access_token?: unknown };
    try {
      body = JSON.parse(await readLimited(res)) as typeof body;
    } catch (err) {
      if (err instanceof RegistryError) throw err;
      throw new RegistryError('bad_answer', 'invalid token answer');
    }
    const t = typeof body.token === 'string' ? body.token : body.access_token;
    if (typeof t !== 'string' || t.length === 0 || t.length > 8192) {
      throw new RegistryError('bad_answer', 'invalid token answer');
    }
    return t;
  }

  /** Tags of the image's repository, newest first, at most STACK_TAGS_MAX. */
  async tags(ref: ImageRef): Promise<{ tags: string[]; truncated: boolean }> {
    const key = `${ref.host}/${ref.repository}`;
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < CACHE_MS) return { tags: hit.tags, truncated: hit.truncated };
    const all: string[] = [];
    let token: string | null = null;
    let next: URL | null = new URL(
      `https://${ref.host}/v2/${ref.repository}/tags/list?n=${PAGE_SIZE}`,
    );
    let pages = 0;
    let truncated = false;
    while (next) {
      if (pages >= MAX_PAGES) {
        truncated = true;
        break;
      }
      pages += 1;
      let res = await this.get(next, token);
      if (res.status === 401 && token === null) {
        token = await this.token(res.headers.get('www-authenticate'), ref.repository);
        res = await this.get(next, token);
      }
      if (res.status === 404 || res.status === 401) {
        throw new RegistryError('not_found', 'repository not found');
      }
      if (!res.ok) throw new RegistryError('unreachable', `registry answered ${res.status}`);
      let body: { tags?: unknown };
      try {
        body = JSON.parse(await readLimited(res)) as typeof body;
      } catch (err) {
        if (err instanceof RegistryError) throw err;
        throw new RegistryError('bad_answer', 'invalid tag list');
      }
      if (Array.isArray(body.tags)) {
        for (const t of body.tags) if (typeof t === 'string' && TAG_RE.test(t)) all.push(t);
      }
      next = nextPage(res.headers.get('link'), ref.host);
    }
    const sorted = sortTags([...new Set(all)]);
    if (sorted.length > STACK_TAGS_MAX) truncated = true;
    const tags = sorted.slice(0, STACK_TAGS_MAX);
    this.cache.set(key, { at: this.now(), tags, truncated });
    return { tags, truncated };
  }
}

/** `Link: </v2/...?last=x&n=1000>; rel="next"`: only a path on the same host. */
export function nextPage(link: string | null, host: string): URL | null {
  if (!link) return null;
  const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(link);
  if (!m) return null;
  const target = m[1] as string;
  if (!target.startsWith('/v2/')) {
    const abs = allowedUrl(target, [host]);
    return abs && abs.pathname.startsWith('/v2/') ? abs : null;
  }
  try {
    return new URL(target, `https://${host}`);
  } catch {
    return null;
  }
}
