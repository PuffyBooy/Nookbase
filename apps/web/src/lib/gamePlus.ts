import {
  autoscaleResponseSchema,
  catalogResponseSchema,
  curseforgeSettingsSchema,
  modpackJobSchema,
  modpackPreviewSchema,
  okResponseSchema,
  ramAdviceResponseSchema,
  shareConsoleConfigResponseSchema,
  worldListResponseSchema,
  type AutoscaleResponse,
  type AutoscaleRule,
  type CatalogEntry,
  type CatalogResponse,
  type ModpackJob,
  type ModpackPreview,
  type RamAdviceResponse,
  type ShareConsoleConfigResponse,
  type WorldListResponse,
  type WorldType,
} from '@hz/shared';
import { api } from './api.js';
import { tr } from '../i18n/dict.js';
import { gameExtrasDict } from '../pages/games/i18n.js';
import { lazyLabels } from './lazyLabels.js';

/** M27 Gameserver Plus: catalog, presets, modpack import, worlds, console blocks, autoscale. */

const enc = encodeURIComponent;

export const catalogKey = ['games', 'catalog'] as const;
export const worldsKey = (id: string) => ['games', id, 'worlds'] as const;
export const packJobKey = (id: string) => ['games', id, 'modpack-import'] as const;
export const curseforgeKey = ['games', 'curseforge'] as const;
export const autoscaleKey = (id: string) => ['games', id, 'autoscale'] as const;
export const shareConsoleKey = (id: string) => ['shares', id, 'console'] as const;

export function fetchCatalog(signal?: AbortSignal): Promise<CatalogResponse> {
  return api('/api/games/catalog', { schema: catalogResponseSchema, signal });
}

export function ramAdvice(body: {
  templateId: string;
  players: number;
  mods: number;
  useAi: boolean;
}): Promise<RamAdviceResponse> {
  return api('/api/games/catalog/ram', {
    method: 'POST',
    body,
    schema: ramAdviceResponseSchema,
  });
}

export async function applyPreset(gameId: string, presetId: string): Promise<void> {
  await api(`/api/games/${enc(gameId)}/preset`, {
    method: 'POST',
    body: { presetId },
    schema: okResponseSchema,
  });
}

// ---- modpacks ------------------------------------------------------------------

export function uploadPack(gameId: string, file: Blob): Promise<ModpackPreview> {
  return api(`/api/games/${enc(gameId)}/modpack/import`, {
    method: 'POST',
    raw: { data: file, contentType: 'application/zip' },
    schema: modpackPreviewSchema,
  });
}

export function linkPack(gameId: string, ref: string): Promise<ModpackPreview> {
  return api(`/api/games/${enc(gameId)}/modpack/import/link`, {
    method: 'POST',
    body: { ref },
    schema: modpackPreviewSchema,
  });
}

export function installPack(gameId: string, planId: string): Promise<ModpackJob> {
  return api(`/api/games/${enc(gameId)}/modpack/import/install`, {
    method: 'POST',
    body: { planId, confirm: true },
    schema: modpackJobSchema,
  });
}

export function fetchPackJob(gameId: string, signal?: AbortSignal): Promise<ModpackJob> {
  return api(`/api/games/${enc(gameId)}/modpack/import/status`, {
    schema: modpackJobSchema,
    signal,
  });
}

export function fetchCurseforge(signal?: AbortSignal): Promise<{ keySet: boolean }> {
  return api('/api/games/curseforge', { schema: curseforgeSettingsSchema, signal });
}

export function saveCurseforgeKey(key: string | null): Promise<{ keySet: boolean }> {
  return key === null
    ? api('/api/games/curseforge', { method: 'DELETE', schema: curseforgeSettingsSchema })
    : api('/api/games/curseforge', {
        method: 'PUT',
        body: { key },
        schema: curseforgeSettingsSchema,
      });
}

export const PACK_STATE_TEXT: Record<ModpackJob['state'], string> = lazyLabels(tr(gameExtrasDict), {
  idle: 'packIdle',
  running: 'packRunning',
  ok: 'packOk',
  rolled_back: 'packRolledBack',
  failed: 'packFailed',
});

/** "Fabric 0.16.5 · Minecraft 1.21.1" */
export function packLine(
  p: Pick<ModpackPreview, 'loader' | 'loaderVersion' | 'gameVersion'>,
): string {
  const loader = { fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge', quilt: 'Quilt' }[
    p.loader
  ];
  return `${loader}${p.loaderVersion ? ` ${p.loaderVersion}` : ''} · Minecraft ${p.gameVersion}`;
}

// ---- worlds --------------------------------------------------------------------

export function fetchWorlds(gameId: string, signal?: AbortSignal): Promise<WorldListResponse> {
  return api(`/api/games/${enc(gameId)}/worlds`, { schema: worldListResponseSchema, signal });
}

export function createWorld(
  gameId: string,
  body: { name: string; label: string; seed: string; type: WorldType },
): Promise<WorldListResponse> {
  return api(`/api/games/${enc(gameId)}/worlds`, {
    method: 'POST',
    body,
    schema: worldListResponseSchema,
  });
}

export function activateWorld(gameId: string, world: string): Promise<WorldListResponse> {
  return api(`/api/games/${enc(gameId)}/worlds/${enc(world)}/activate`, {
    method: 'POST',
    schema: worldListResponseSchema,
  });
}

export function renameWorld(
  gameId: string,
  world: string,
  label: string,
): Promise<WorldListResponse> {
  return api(`/api/games/${enc(gameId)}/worlds/${enc(world)}`, {
    method: 'PATCH',
    body: { label },
    schema: worldListResponseSchema,
  });
}

export function deleteWorld(gameId: string, world: string): Promise<WorldListResponse> {
  return api(`/api/games/${enc(gameId)}/worlds/${enc(world)}`, {
    method: 'DELETE',
    body: { confirmName: world },
    schema: worldListResponseSchema,
  });
}

/** "insel" from "Insel am Meer" (folder name suggestion). */
export function worldNameOf(label: string): string {
  return label
    .toLowerCase()
    .normalize('NFKD')
    .replace(/ß/g, 'ss')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '');
}

// ---- console blocks per link ----------------------------------------------------

export function fetchShareConsole(
  shareId: string,
  signal?: AbortSignal,
): Promise<ShareConsoleConfigResponse> {
  return api(`/api/shares/${enc(shareId)}/console`, {
    schema: shareConsoleConfigResponseSchema,
    signal,
  });
}

export function saveShareConsole(
  shareId: string,
  blocks: string[],
): Promise<ShareConsoleConfigResponse> {
  return api(`/api/shares/${enc(shareId)}/console`, {
    method: 'PUT',
    body: { blocks },
    schema: shareConsoleConfigResponseSchema,
  });
}

// ---- autoscale -------------------------------------------------------------------

export function fetchAutoscale(gameId: string, signal?: AbortSignal): Promise<AutoscaleResponse> {
  return api(`/api/games/${enc(gameId)}/autoscale`, { schema: autoscaleResponseSchema, signal });
}

export function saveAutoscale(
  gameId: string,
  rule: AutoscaleRule | null,
): Promise<AutoscaleResponse> {
  return rule === null
    ? api(`/api/games/${enc(gameId)}/autoscale`, {
        method: 'DELETE',
        schema: autoscaleResponseSchema,
      })
    : api(`/api/games/${enc(gameId)}/autoscale`, {
        method: 'PUT',
        body: { rule },
        schema: autoscaleResponseSchema,
      });
}

// ---- catalog art -----------------------------------------------------------------

/**
 * A neutral, generated tile per game (no artwork from the publishers): a 5x5
 * mirror pattern from a hash of the template id, plus up to two letters.
 */
export function catalogArt(id: string, name: string): { cells: [number, number][]; mono: string } {
  let h = 2166136261;
  for (const ch of id) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 16777619) >>> 0;
  }
  const cells: [number, number][] = [];
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 3; x++) {
      if ((h >>> (y * 3 + x)) & 1) {
        cells.push([x, y]);
        if (x < 2) cells.push([4 - x, y]);
      }
    }
  }
  const words = name.split(/[\s-]+/).filter((w) => /^[\p{L}\p{N}]/u.test(w));
  const mono = (
    words.length > 1 ? `${words[0]?.[0] ?? ''}${words[1]?.[0] ?? ''}` : name.slice(0, 2)
  ).toUpperCase();
  return { cells, mono };
}

/** The best placement: the first fitting server, else Azure, else the first one. */
export function bestPlacement(e: CatalogEntry): CatalogEntry['placements'][number] | undefined {
  return e.placements.find((p) => p.fits) ?? e.placements[0];
}
