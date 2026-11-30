import {
  LOCAL_AI_DISK_EXTRA_MB,
  LOCAL_AI_LARGE,
  LOCAL_AI_MIN,
  LOCAL_AI_MODELS,
  LOCAL_AI_SMALL,
  type LocalAiCheck,
  type LocalAiModelId,
} from '@hz/shared';
import { gigabytes } from '../../format.js';

const MIB = 1024 * 1024;
const formatGb = (mb: number): string => gigabytes(mb * MIB);

/** What the performance check reads about one server. */
export interface CheckInput {
  serverId: string;
  serverName: string;
  online: boolean;
  hasTailscaleIp: boolean;
  arch: string | null;
  cores: number | null;
  cpuModel: string | null;
  avx2: boolean | null;
  /** Free RAM minus the M10 reserve. */
  freeRamMb: number | null;
  totalRamMb: number | null;
  freeDiskMb: number | null;
}

/**
 * Performance check before the install (M36, Grundsatz 2). Pure function.
 *
 * too_weak (refused): offline, no Tailscale IP, not amd64/arm64, fewer than 2
 * cores, x86 without AVX2, less free RAM or disk than LOCAL_AI_MIN, or no model
 * of the list fits. weak: only the small model fits, or a value is unknown.
 * ok: the 3B model fits (4+ cores, enough RAM and disk).
 */
export function assessServer(i: CheckInput): LocalAiCheck {
  const reasons: string[] = [];
  const blockers: string[] = [];
  let unknown = false;

  if (!i.online) blockers.push('Server ist offline');
  if (!i.hasTailscaleIp) blockers.push('Tailscale-IP unbekannt (Ollama lauscht nur im Tailnet)');

  if (i.arch !== null && i.arch !== 'amd64' && i.arch !== 'arm64') {
    blockers.push(`Architektur ${i.arch} wird nicht unterstützt`);
  }

  if (i.cores === null) {
    unknown = true;
    reasons.push('Anzahl der Kerne unbekannt');
  } else if (i.cores < LOCAL_AI_MIN.cores) {
    blockers.push(`Nur ${i.cores} Kern, mindestens ${LOCAL_AI_MIN.cores} nötig`);
  } else {
    reasons.push(`${i.cores} Kerne${i.cpuModel ? ` (${i.cpuModel.slice(0, 80)})` : ''}`);
  }

  if (i.arch === 'amd64') {
    if (i.avx2 === false) blockers.push('CPU ohne AVX2: ein Sprachmodell wäre viel zu langsam');
    else if (i.avx2 === true) reasons.push('AVX2 vorhanden');
    else {
      unknown = true;
      reasons.push('AVX2 unbekannt (Agent zu alt)');
    }
  }

  if (i.freeRamMb === null) {
    unknown = true;
    reasons.push('Freier RAM unbekannt');
  } else if (i.freeRamMb < LOCAL_AI_MIN.freeRamMb) {
    blockers.push(`Nur ${formatGb(i.freeRamMb)} RAM frei (nach Reserve), mindestens 2 GB nötig`);
  } else {
    reasons.push(`${formatGb(i.freeRamMb)} RAM frei (nach Reserve)`);
  }

  if (i.freeDiskMb === null) {
    unknown = true;
    reasons.push('Freier Speicher unbekannt');
  } else if (i.freeDiskMb < LOCAL_AI_MIN.freeDiskMb) {
    blockers.push(`Nur ${formatGb(i.freeDiskMb)} Platte frei, mindestens 4 GB nötig`);
  } else {
    reasons.push(`${formatGb(i.freeDiskMb)} Platte frei`);
  }

  const fits: LocalAiModelId[] = LOCAL_AI_MODELS.filter(
    (m) =>
      (i.cores === null || i.cores >= m.minCores) &&
      (i.freeRamMb === null || i.freeRamMb >= m.ramMb) &&
      (i.freeDiskMb === null ||
        i.freeDiskMb >= Math.ceil(m.sizeBytes / MIB) + LOCAL_AI_DISK_EXTRA_MB),
  ).map((m) => m.id as LocalAiModelId);

  if (blockers.length === 0 && fits.length === 0) {
    blockers.push('Kein Modell der Liste passt in RAM und Platte');
  }
  const tooWeak = blockers.length > 0;
  const recommended: LocalAiModelId | null = tooWeak
    ? null
    : fits.includes(LOCAL_AI_LARGE) && !unknown
      ? LOCAL_AI_LARGE
      : fits.includes(LOCAL_AI_SMALL)
        ? LOCAL_AI_SMALL
        : (fits[0] ?? null);
  const verdict = tooWeak ? 'too_weak' : recommended === LOCAL_AI_LARGE ? 'ok' : 'weak';
  return {
    serverId: i.serverId,
    serverName: i.serverName.slice(0, 64),
    verdict,
    recommended,
    fits: tooWeak ? [] : fits,
    cores: i.cores,
    cpuModel: i.cpuModel ? i.cpuModel.slice(0, 160) : null,
    arch: i.arch ? i.arch.slice(0, 20) : null,
    avx2: i.avx2,
    freeRamMb: i.freeRamMb,
    totalRamMb: i.totalRamMb,
    freeDiskMb: i.freeDiskMb,
    online: i.online,
    hasTailscaleIp: i.hasTailscaleIp,
    reasons: [...blockers, ...reasons].slice(0, 12).map((r) => r.slice(0, 200)),
  };
}

/** Free MiB of the disk that holds `dir` (longest mount prefix), null when unknown. */
export function freeDiskMbFor(
  disks: readonly { mount: string; usedBytes: number; totalBytes: number }[],
  dir: string,
): number | null {
  let best: { mount: string; usedBytes: number; totalBytes: number } | null = null;
  for (const d of disks) {
    const m = d.mount.endsWith('/') && d.mount !== '/' ? d.mount.slice(0, -1) : d.mount;
    const under = m === '/' || dir === m || dir.startsWith(`${m}/`);
    if (under && (best === null || m.length > best.mount.length)) best = { ...d, mount: m };
  }
  if (!best || best.totalBytes <= 0) return null;
  return Math.max(0, Math.floor((best.totalBytes - best.usedBytes) / MIB));
}
