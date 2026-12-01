import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  APP_ICON_NAMES,
  MEDIA_HOSTS,
  MEDIA_MAX_BYTES,
  STEAM_APP_IDS,
  type MediaParams,
  type MediaSettings,
} from '@hz/shared';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/index.js';
import { readSetting, writeSetting } from '../db/settings.js';

/**
 * Store pictures (design round 2). Game art comes from Steam (app details, then the
 * pictures they name), app logos from the dashboard-icons project. Only the hosts in
 * MEDIA_HOSTS, never a URL from a request: the request only names a template id.
 * Pictures are checked by their first bytes (JPEG, PNG, WebP; never SVG) and kept in
 * <data>/media. A missing picture is remembered for a day, so the stores stay fast.
 */

export type MediaFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface MediaImage {
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
  data: Buffer;
}

export const MEDIA_SETTING = 'media';
const MISS_TTL_MS = 24 * 3600_000;
const DETAILS_TTL_MS = 30 * 24 * 3600_000;
const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const DETAILS_MAX_BYTES = 2 * 1024 * 1024;

const steamDetailsSchema = z.object({
  success: z.boolean(),
  data: z
    .object({
      header_image: z.string().optional(),
      screenshots: z.array(z.object({ path_full: z.string() })).optional(),
    })
    .optional(),
});

interface SteamPictures {
  cover?: string;
  shots: string[];
}

export function mediaHostAllowed(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.port !== '' || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  return MEDIA_HOSTS.some((h) => (h.startsWith('.') ? host.endsWith(h) : host === h));
}

/** Picture type from the first bytes; null for anything else (SVG, HTML, …). */
export function sniffImage(data: Buffer): MediaImage['mime'] | null {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    return 'image/png';
  }
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString('latin1') === 'RIFF' &&
    data.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/** Steam variant → index into [cover, hero, shots…]. */
function steamUrl(p: SteamPictures, variant: MediaParams['variant']): string | undefined {
  if (variant === 'cover') return p.cover;
  if (variant === 'hero') return p.shots[0];
  const m = /^shot-(\d)$/.exec(variant);
  return m ? p.shots[Number(m[1]) + 1] : undefined;
}

export class MediaService {
  private readonly dir: string;
  private readonly fetch: MediaFetch;
  private readonly inflight = new Map<string, Promise<MediaImage | null>>();

  constructor(
    private readonly db: Db,
    private readonly now: Clock,
    opts: { dataDir: string; fetch?: MediaFetch; defaultOnline: boolean },
  ) {
    this.dir = join(opts.dataDir, 'media');
    this.fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.defaultOnline = opts.defaultOnline;
  }

  private readonly defaultOnline: boolean;

  settings(): MediaSettings {
    const raw = readSetting(this.db, MEDIA_SETTING);
    const parsed = z.object({ online: z.boolean() }).safeParse(raw);
    return { online: parsed.success ? parsed.data.online : this.defaultOnline };
  }

  setSettings(s: MediaSettings): void {
    writeSetting(this.db, MEDIA_SETTING, s, this.now());
  }

  /** The picture, from the cache or loaded now; null when there is none. */
  async get(p: MediaParams): Promise<MediaImage | null> {
    const key = `${p.kind}-${p.id}-${p.variant}`;
    const cached = this.readCache(key);
    if (cached) return cached;
    if (!this.settings().online || this.recentMiss(key)) return null;
    let job = this.inflight.get(key);
    if (!job) {
      job = this.load(p)
        .catch(() => null)
        .then((img) => {
          if (img) this.write(`${key}.img`, img.data);
          else this.write(`${key}.miss`, Buffer.alloc(0));
          return img;
        })
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, job);
    }
    return job;
  }

  private async load(p: MediaParams): Promise<MediaImage | null> {
    if (p.kind === 'app') {
      if (p.variant !== 'icon') return null;
      const name = APP_ICON_NAMES[p.id] ?? p.id;
      return this.image(`https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/${name}.png`);
    }
    if (p.variant === 'icon') return null;
    const appId = STEAM_APP_IDS[p.id];
    if (!appId) return null;
    const pictures = await this.steamPictures(p.id, appId);
    const url = pictures ? steamUrl(pictures, p.variant) : undefined;
    return url ? this.image(url) : null;
  }

  private async steamPictures(id: string, appId: number): Promise<SteamPictures | null> {
    const file = join(this.dir, `game-${id}.json`);
    try {
      if (this.now() - statSync(file).mtimeMs < DETAILS_TTL_MS) {
        return JSON.parse(readFileSync(file, 'utf8')) as SteamPictures;
      }
    } catch {
      // Not cached yet.
    }
    const body = await this.download(
      `https://store.steampowered.com/api/appdetails?appids=${appId}&l=english`,
      DETAILS_MAX_BYTES,
    );
    if (!body) return null;
    const json = z
      .record(z.string(), steamDetailsSchema)
      .safeParse(JSON.parse(body.toString('utf8')));
    const data = json.success ? json.data[String(appId)]?.data : undefined;
    if (!data) return null;
    const pictures: SteamPictures = {
      ...(data.header_image && mediaHostAllowed(data.header_image)
        ? { cover: data.header_image }
        : {}),
      shots: (data.screenshots ?? [])
        .map((s) => s.path_full)
        .filter(mediaHostAllowed)
        .slice(0, 5),
    };
    this.write(`game-${id}.json`, Buffer.from(JSON.stringify(pictures)));
    return pictures;
  }

  private async image(url: string): Promise<MediaImage | null> {
    const data = await this.download(url, MEDIA_MAX_BYTES);
    if (!data) return null;
    const mime = sniffImage(data);
    return mime ? { mime, data } : null;
  }

  /** GET with a time limit, a size limit and redirects only to allowed hosts. */
  private async download(start: string, max: number): Promise<Buffer | null> {
    let url = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!mediaHostAllowed(url)) return null;
      const res = await this.fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { accept: 'image/*, application/json' },
      });
      if (res.status >= 300 && res.status < 400) {
        const next = res.headers.get('location');
        if (!next) return null;
        url = new URL(next, url).toString();
        continue;
      }
      if (res.status !== 200 || !res.body) return null;
      const declared = Number(res.headers.get('content-length') ?? '0');
      if (declared > max) return null;
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > max) return null;
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    }
    return null;
  }

  private readCache(key: string): MediaImage | null {
    try {
      const data = readFileSync(join(this.dir, `${key}.img`));
      const mime = sniffImage(data);
      return mime ? { mime, data } : null;
    } catch {
      return null;
    }
  }

  private recentMiss(key: string): boolean {
    try {
      return this.now() - statSync(join(this.dir, `${key}.miss`)).mtimeMs < MISS_TTL_MS;
    } catch {
      return false;
    }
  }

  private write(name: string, data: Buffer): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(this.dir, name), data, { mode: 0o600 });
    } catch {
      // A read-only data folder only costs the cache.
    }
  }
}
