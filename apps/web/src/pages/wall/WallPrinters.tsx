import { useQuery } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { Metric, Tile } from '@hz/ui';
import {
  fetchPrinterWall,
  finishText,
  formatMinutes,
  printerWallKey,
  STATE_TEXT,
} from '../../lib/printer.js';
import { PrinterCamera } from '../printer/PrinterCamera.js';
import { useT } from '../../i18n/dict.js';
import { wallDict } from './i18n.js';

/**
 * M30 wall tile per printer: status as text, remaining time, finish time, camera frame
 * (every 10 s, through the core). Renders nothing while the module is off (404) or
 * without printers.
 */
export function WallPrinters(): ReactElement | null {
  const t = useT(wallDict);
  const q = useQuery({
    queryKey: printerWallKey,
    queryFn: ({ signal }) => fetchPrinterWall(signal),
    refetchInterval: 15_000,
    refetchIntervalInBackground: true,
    retry: false,
  });
  const list = q.data?.printers ?? [];
  if (!list.length) return null;
  return (
    <div className="app-wall-grid" data-testid="wall-printers">
      {list.map((p, i) => {
        const active = p.state === 'printing' || p.state === 'paused' || p.state === 'prepare';
        const tone = !p.online
          ? 'off'
          : p.state === 'failed'
            ? 'crit'
            : p.state === 'paused'
              ? 'warn'
              : 'ok';
        const hint = [
          p.online ? STATE_TEXT[p.state] : t('unreachableShort'),
          p.progress !== null && active ? `${p.progress} %` : null,
          finishText(p.finishAt),
        ]
          .filter(Boolean)
          .join(' · ');
        return (
          <Tile key={`${p.name}-${i}`} status={tone} className="app-wall-tile">
            <div data-testid="wall-printer">
              <Metric
                size="wall"
                label={p.name}
                value={active ? formatMinutes(p.remainingMin) : STATE_TEXT[p.state]}
                hint={hint}
              />
              {p.camera && p.online ? (
                <PrinterCamera
                  src={`/api/printer/wall/camera?i=${i}`}
                  everyMs={10_000}
                  label={t('camera', { name: p.name })}
                />
              ) : null}
            </div>
          </Tile>
        );
      })}
    </div>
  );
}
