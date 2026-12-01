import {
  storageListResponseSchema,
  storageServerSchema,
  type PhysicalDisk,
  type RaidArray,
  type StorageServer,
} from '@hz/shared';
import type { Status } from '@hz/ui';
import { api } from './api.js';
import { formatBytes, formatGrouped, formatNumber, formatTemp, plural } from './format.js';
import { tr } from '../i18n/dict.js';
import { trRecord } from '../i18n/record.js';
import { storageDict } from '../pages/storage/i18n.js';

const t = tr(storageDict);

/** M13 NAS und Speicher: GET /api/storage, GET /api/storage/:id. */
export const storageListKey = ['storage'] as const;
export const storageKey = (serverId: string) => ['storage', serverId] as const;

export function fetchStorageList(signal?: AbortSignal): Promise<StorageServer[]> {
  return api('/api/storage', { schema: storageListResponseSchema, signal }).then((r) => r.servers);
}

export function fetchStorage(serverId: string, signal?: AbortSignal): Promise<StorageServer> {
  return api(`/api/storage/${encodeURIComponent(serverId)}`, {
    schema: storageServerSchema,
    signal,
  });
}

/** raid1 -> "RAID 1", linear -> "Linear". */
export function raidLevelLabel(level: string): string {
  const m = /^raid(\d+)$/.exec(level);
  if (m) return `RAID ${m[1]}`;
  if (level === 'unknown') return 'RAID';
  return level.charAt(0).toUpperCase() + level.slice(1);
}

const SYNC_LABEL: Readonly<Record<NonNullable<RaidArray['sync']>['kind'], string>> = trRecord(
  storageDict,
  { resync: 'syncResync', recovery: 'syncRecovery', check: 'syncCheck', reshape: 'syncReshape' },
);

export function arrayView(a: RaidArray): { status: Status; label: string; detail: string } {
  const members = t('members', { active: a.devicesActive, total: a.devicesTotal });
  const size = a.sizeBytes !== undefined ? ` · ${formatBytes(a.sizeBytes)}` : '';
  const sync = a.sync
    ? ` · ${SYNC_LABEL[a.sync.kind]} ${formatNumber(a.sync.percent, 1)} %${
        a.sync.finishMin !== undefined
          ? t('remaining', { time: durationMin(a.sync.finishMin) })
          : ''
      }`
    : '';
  const base = `${raidLevelLabel(a.level)} · ${members}${size}${sync}`;
  switch (a.state) {
    case 'inactive':
      return { status: 'crit', label: t('inactive'), detail: base };
    case 'degraded':
      return { status: 'crit', label: t('degraded'), detail: base };
    case 'syncing':
      return { status: 'busy', label: t('syncing'), detail: base };
    default:
      return { status: 'ok', label: t('ok'), detail: base };
  }
}

function durationMin(min: number): string {
  if (min < 60) return t('min', { n: Math.max(1, Math.round(min)) });
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return m ? t('hMin', { h, m }) : `${h} h`;
}

const KIND: Record<PhysicalDisk['kind'], string> = { hdd: 'HDD', ssd: 'SSD', nvme: 'NVMe' };

export function diskView(d: PhysicalDisk): {
  status: Status;
  label: string;
  title: string;
  sub: string;
  meta: string;
} {
  const sm = d.smart;
  const bad = (sm?.reallocated ?? 0) + (sm?.pending ?? 0) + (sm?.uncorrectable ?? 0);
  const media = sm?.mediaErrors ?? 0;
  let status: Status = 'ok';
  let label = t('ok');
  if (sm?.health === 'failed') {
    status = 'crit';
    label = t('smartFailed');
  } else if (bad > 0) {
    status = 'warn';
    label = plural(bad, t('badSectorOne'), t('badSectorMany'));
  } else if (media > 0) {
    status = 'warn';
    label = plural(media, t('mediaErrorOne'), t('mediaErrorMany'));
  } else if (d.standby) {
    status = 'off';
    label = t('asleep');
  } else if (!sm) {
    status = 'info';
    label = t('noSmart');
  }
  const parts = [`${formatBytes(d.sizeBytes)} ${KIND[d.kind]}`];
  if (sm?.powerOnHours !== undefined)
    parts.push(
      `${formatGrouped(sm.powerOnHours, 0, 0)} ${sm.powerOnHours === 1 ? t('hourOne') : t('hourMany')}`,
    );
  if (sm?.wearPct !== undefined) parts.push(t('worn', { n: formatNumber(sm.wearPct, 0) }));
  return {
    status,
    label,
    title: d.model ? `${d.name} · ${d.model}` : d.name,
    sub: parts.join(' · '),
    meta: d.standby ? t('asleepMeta') : formatTemp(d.tempC),
  };
}

/** Worst status of a snapshot, for the tile header. */
export function storageStatus(s: StorageServer): Status {
  if (s.problems.some((p) => p.level === 'crit')) return 'crit';
  if (s.problems.some((p) => p.level === 'warn')) return 'warn';
  if (s.storage.arrays.some((a) => a.state === 'syncing')) return 'busy';
  return 'ok';
}

export function smartHint(smart: StorageServer['storage']['smart']): string | null {
  if (smart === 'off') return t('smartOff');
  if (smart === 'unavailable') return t('smartUnavailable');
  return null;
}

/** Status text next to the dot, so a row never relies on colour alone. */
export const STORAGE_STATUS_TEXT: Readonly<Record<Status, string>> = trRecord(storageDict, {
  ok: 'stOk',
  warn: 'stWarn',
  crit: 'stCrit',
  busy: 'stBusy',
  info: 'stInfo',
  off: 'stOff',
});
