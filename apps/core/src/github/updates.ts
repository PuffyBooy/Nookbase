import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { MAX_UPDATE_PRS, type ImageUpdate, type UpdateLevel, type UpdateScan } from '@hz/shared';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import type { GithubRepoRow } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { HttpError } from '../http/errors.js';
import { GithubError, repoPath, type FetchLike } from './client.js';
import { readRepoOptions } from './automation.js';
import type { GithubService } from './service.js';

/**
 * M25 update PRs (Renovate light): reads compose.yml of the default branch,
 * looks up newer tags of each image (Docker Hub and ghcr.io only, anonymous
 * pull token, never the GitHub token) and opens one PR per image and version
 * on `hz/update-<image>-<version>`. At most 5 open update PRs per repo; an
 * update with an open PR or an existing branch is never opened twice.
 */

const SCANS_KEY = 'github.updateScans';
const COMPOSE_FILES = ['compose.yml', 'compose.yaml', 'docker-compose.yml', 'docker-compose.yaml'];
const REGISTRY_TIMEOUT_MS = 15_000;
const MAX_TAG_BYTES = 2 * 1024 * 1024;

/** The only registry hosts the core talks to (anonymous pull tokens). */
export const REGISTRY_HOSTS = {
  dockerhub: { auth: 'https://auth.docker.io', api: 'https://registry-1.docker.io' },
  ghcr: { auth: 'https://ghcr.io', api: 'https://ghcr.io' },
} as const;

export interface ImageRef {
  registry: keyof typeof REGISTRY_HOSTS;
  /** Repository path at the registry (library/nginx, owner/app). */
  path: string;
  /** As written in compose.yml without the tag. */
  name: string;
  tag: string;
}

const NAME_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*){0,2}$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

/** Parses an image reference; null for other registries, digests or invalid names. */
export function parseImage(ref: string): ImageRef | null {
  if (ref.includes('@') || ref.includes('${')) return null;
  const colon = ref.lastIndexOf(':');
  const slash = ref.lastIndexOf('/');
  if (colon <= slash) return null; // no tag (implicit latest): nothing to compare
  const name = ref.slice(0, colon);
  const tag = ref.slice(colon + 1);
  if (!TAG_RE.test(tag)) return null;
  let registry: ImageRef['registry'] = 'dockerhub';
  let path = name;
  if (name.startsWith('ghcr.io/')) {
    registry = 'ghcr';
    path = name.slice('ghcr.io/'.length);
  } else if (name.startsWith('docker.io/')) {
    path = name.slice('docker.io/'.length);
  } else if (name.split('/')[0]?.includes('.') || name.split('/')[0]?.includes(':')) {
    return null; // another registry
  }
  if (!NAME_RE.test(path)) return null;
  if (registry === 'dockerhub' && !path.includes('/')) path = `library/${path}`;
  if (registry === 'ghcr' && !path.includes('/')) return null;
  return { registry, path, name, tag };
}

interface Version {
  prefix: string;
  nums: number[];
  suffix: string;
}

const VERSION_RE = /^(v?)(\d{1,6})\.(\d{1,6})(?:\.(\d{1,6}))?(-[A-Za-z0-9.]{1,40})?$/;

export function parseVersion(tag: string): Version | null {
  const m = VERSION_RE.exec(tag);
  if (!m) return null;
  const nums = [Number(m[2]), Number(m[3])];
  if (m[4] !== undefined) nums.push(Number(m[4]));
  return { prefix: m[1] ?? '', nums, suffix: m[5] ?? '' };
}

function cmp(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Highest newer tag of the same shape (prefix, parts, suffix) the level allows. */
export function pickUpdate(
  current: string,
  tags: readonly string[],
  level: UpdateLevel,
): { to: string; kind: ImageUpdate['kind'] } | null {
  if (level === 'off') return null;
  const cur = parseVersion(current);
  if (!cur) return null;
  let best: { tag: string; v: Version } | null = null;
  for (const t of tags) {
    const v = parseVersion(t);
    if (
      !v ||
      v.prefix !== cur.prefix ||
      v.suffix !== cur.suffix ||
      v.nums.length !== cur.nums.length
    )
      continue;
    if (cmp(v.nums, cur.nums) <= 0) continue;
    const major = v.nums[0] !== cur.nums[0];
    const minor = !major && v.nums[1] !== cur.nums[1];
    if (major && level !== 'major') continue;
    if (minor && level === 'patch') continue;
    if (!best || cmp(v.nums, best.v.nums) > 0) best = { tag: t, v };
  }
  if (!best) return null;
  const kind: ImageUpdate['kind'] =
    best.v.nums[0] !== cur.nums[0] ? 'major' : best.v.nums[1] !== cur.nums[1] ? 'minor' : 'patch';
  return { to: best.tag, kind };
}

/** Image references of the services (from the parsed file). */
export function composeImages(text: string): string[] {
  let doc: unknown;
  try {
    doc = parseYaml(text, { maxAliasCount: 50 });
  } catch {
    return [];
  }
  const services = (doc as { services?: unknown } | null)?.services;
  if (typeof services !== 'object' || services === null) return [];
  const out = new Set<string>();
  for (const s of Object.values(services as Record<string, unknown>)) {
    const image = (s as { image?: unknown } | null)?.image;
    if (typeof image === 'string' && image.length <= 300) out.add(image);
  }
  return [...out];
}

/** Replaces every `image: <from>` line (same image used twice: one PR changes both). */
export function replaceImage(text: string, from: string, to: string): string {
  return text
    .split('\n')
    .map((line) => {
      const m = /^(\s*image:\s*["']?)([^"'\s#]+)(["']?\s*(?:#.*)?)$/.exec(line);
      return m && m[2] === from ? `${m[1]}${to}${m[3]}` : line;
    })
    .join('\n');
}

/** Branch hz/update-<image>-<version>. */
export function updateBranch(name: string, to: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `hz/update-${slug}-${to.replace(/[^A-Za-z0-9._-]/g, '-')}`;
}

function releaseNotesUrl(img: ImageRef): string {
  if (img.registry === 'ghcr') return `https://github.com/${img.path}/releases`;
  const p = img.path.startsWith('library/') ? `_/${img.path.slice(8)}` : `r/${img.path}`;
  return `https://hub.docker.com/${p}/tags`;
}

const fileSchema = z.object({ content: z.string().max(2_000_000), sha: z.string().max(64) });
const refSchema = z.object({ object: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/) }) });
const openPullsSchema = z.array(
  z.object({ number: z.number().int(), head: z.object({ ref: z.string() }) }),
);
const pullCreatedSchema = z.object({ number: z.number().int().positive() });
const scansSchema = z.record(z.string(), z.unknown()).catch({});

export interface UpdaterDeps {
  db: Db;
  now: Clock;
  github: GithubService;
}

export class ImageUpdater {
  constructor(private readonly deps: UpdaterDeps) {}

  private get client() {
    return this.deps.github.client;
  }

  private get fetchImpl(): FetchLike {
    return this.client.fetchImpl;
  }

  last(repoId: string): UpdateScan {
    const all = scansSchema.parse(readSetting(this.deps.db, SCANS_KEY) ?? {});
    const v = all[repoId] as UpdateScan | undefined;
    return v ?? { scannedAt: null, file: null, updates: [], note: null };
  }

  private save(repoId: string, scan: UpdateScan): void {
    const all = scansSchema.parse(readSetting(this.deps.db, SCANS_KEY) ?? {});
    writeSetting(this.deps.db, SCANS_KEY, { ...all, [repoId]: scan }, this.deps.now());
  }

  /** Tags of an image at its registry (anonymous pull token; fixed hosts, no redirects). */
  async tags(img: ImageRef): Promise<string[]> {
    const host = REGISTRY_HOSTS[img.registry];
    const scope = encodeURIComponent(`repository:${img.path}:pull`);
    const tokenUrl =
      img.registry === 'dockerhub'
        ? `${host.auth}/token?service=registry.docker.io&scope=${scope}`
        : `${host.auth}/token?scope=${scope}`;
    const get = async (url: string, headers: Record<string, string>): Promise<unknown> => {
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method: 'GET',
          headers: { 'user-agent': 'homelab-zentrale', ...headers },
          redirect: 'error',
          signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
        });
      } catch {
        throw new GithubError('network', 'Registry nicht erreichbar');
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        throw new GithubError('not_found', 'Image in der Registry nicht gefunden');
      }
      const text = await res.text();
      if (text.length > MAX_TAG_BYTES) throw new GithubError('invalid', 'Antwort zu groß');
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new GithubError('invalid', 'Unerwartete Antwort der Registry');
      }
    };
    const token = z.object({ token: z.string().min(1).max(8000) }).parse(await get(tokenUrl, {}));
    const list = await get(`${host.api}/v2/${img.path}/tags/list?n=1000`, {
      authorization: `Bearer ${token.token}`,
      accept: 'application/json',
    });
    return (
      z
        .object({ tags: z.array(z.string().max(128)).nullish() })
        .parse(list)
        .tags?.slice(0, 5000) ?? []
    );
  }

  /** Scan (and with write access open PRs). Daily for repos with updates on, or by button. */
  async scan(repoId: string): Promise<UpdateScan> {
    const repo = this.deps.github.repoRow(repoId);
    if (!repo) throw new HttpError(404, 'not_found');
    const level = readRepoOptions(this.deps.db, repoId).updates;
    const base = repoPath(repo.fullName);
    let file: string | null = null;
    let content: { text: string; sha: string } | null = null;
    try {
      for (const name of COMPOSE_FILES) {
        try {
          const f = await this.client.send(
            'GET',
            `${base}/contents/${name}?ref=${encodeURIComponent(repo.defaultBranch)}`,
            (j) => fileSchema.parse(j),
            { etag: true },
          );
          file = name;
          content = { text: Buffer.from(f.content, 'base64').toString('utf8'), sha: f.sha };
          break;
        } catch (err) {
          if (err instanceof GithubError && err.kind === 'not_found') continue;
          throw err;
        }
      }
    } catch (err) {
      throw this.deps.github.httpError(err);
    }
    const now = new Date(this.deps.now()).toISOString();
    if (!file || !content) {
      const scan = { scannedAt: now, file: null, updates: [], note: 'Kein compose.yml im Repo' };
      this.save(repoId, scan);
      return scan;
    }
    const updates: ImageUpdate[] = [];
    let note: string | null = level === 'off' ? 'Update-PRs sind für dieses Repo aus' : null;
    if (level !== 'off') {
      for (const ref of composeImages(content.text).slice(0, 30)) {
        const img = parseImage(ref);
        if (!img) continue;
        let tags: string[];
        try {
          tags = await this.tags(img);
        } catch {
          continue;
        }
        const pick = pickUpdate(img.tag, tags, level);
        if (pick)
          updates.push({
            image: img.name,
            from: img.tag,
            to: pick.to,
            kind: pick.kind,
            pull: null,
            branch: null,
          });
      }
    }
    if (updates.length > 0 && this.deps.github.writeEnabled(repoId)) {
      try {
        await this.openPulls(repo, file, content, updates);
      } catch (err) {
        if (!(err instanceof GithubError)) throw err;
        note = err.reason;
      }
    } else if (updates.length > 0) {
      note = 'Schreibzugriff aus: Updates nur angezeigt';
    }
    const scan: UpdateScan = { scannedAt: now, file, updates, note };
    this.save(repoId, scan);
    return scan;
  }

  private async openPulls(
    repo: GithubRepoRow,
    file: string,
    content: { text: string; sha: string },
    updates: ImageUpdate[],
  ): Promise<void> {
    const base = repoPath(repo.fullName);
    const open = await this.client.send(
      'GET',
      `${base}/pulls?state=open&per_page=100`,
      (j) => openPullsSchema.parse(j),
      {
        etag: false,
      },
    );
    let openCount = open.filter((p) => p.head.ref.startsWith('hz/update-')).length;
    for (const u of updates) {
      const branch = updateBranch(u.image, u.to);
      u.branch = branch;
      const existing = open.find((p) => p.head.ref === branch);
      if (existing) {
        u.pull = existing.number;
        continue;
      }
      if (openCount >= MAX_UPDATE_PRS) continue;
      const head = await this.client.send(
        'GET',
        `${base}/git/ref/heads/${repo.defaultBranch}`,
        (j) => refSchema.parse(j),
        { etag: false },
      );
      try {
        await this.client.send('POST', `${base}/git/refs`, () => null, {
          body: { ref: `refs/heads/${branch}`, sha: head.object.sha },
          ok: [201],
        });
      } catch (err) {
        // The branch exists already (an older run): never a second PR for it.
        if (err instanceof GithubError && err.kind === 'invalid') continue;
        throw err;
      }
      const next = replaceImage(content.text, `${u.image}:${u.from}`, `${u.image}:${u.to}`);
      await this.client.send('PUT', `${base}/contents/${file}`, () => null, {
        body: {
          message: `chore(deps): ${u.image} ${u.from} -> ${u.to}`,
          content: Buffer.from(next, 'utf8').toString('base64'),
          sha: content.sha,
          branch,
        },
        ok: [200, 201],
      });
      const img = parseImage(`${u.image}:${u.to}`);
      const pr = await this.client.send(
        'POST',
        `${base}/pulls`,
        (j) => pullCreatedSchema.parse(j),
        {
          body: {
            title: `${u.image}: ${u.from} → ${u.to}`,
            head: branch,
            base: repo.defaultBranch,
            body: [
              `Update von \`${u.image}\` (${u.kind}) in \`${file}\`, geöffnet von der Homelab-Zentrale.`,
              '',
              img ? `Release-Notes: ${releaseNotesUrl(img)}` : '',
              '',
              'Nach dem Merge greift Auto-Deploy, wenn es für das Ziel eingeschaltet ist.',
            ].join('\n'),
          },
          ok: [201],
        },
      );
      u.pull = pr.number;
      openCount += 1;
      writeAudit(this.deps.db, this.deps.now(), {
        actor: 'system',
        action: 'github.update_pr',
        target: repo.id,
        details: { repo: repo.fullName, image: u.image, from: u.from, to: u.to, number: pr.number },
      });
    }
  }

  /** Daily: every repo with updates on and write access. */
  async daily(): Promise<void> {
    for (const repo of this.deps.github.repoList()) {
      if (readRepoOptions(this.deps.db, repo.id).updates === 'off') continue;
      if (!this.deps.github.writeEnabled(repo.id)) continue;
      try {
        await this.scan(repo.id);
      } catch {
        // Next day again; the reason shows on the button scan.
      }
    }
  }
}
