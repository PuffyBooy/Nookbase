import type { CatalogEntry } from '@hz/shared';
import type { ReactElement } from 'react';
import { bestPlacement, catalogArt } from '../../lib/gamePlus.js';
import { tr, useT } from '../../i18n/dict.js';
import { gameUiDict } from './i18n.js';

const tx = tr(gameUiDict);

/** Neutral generated tile per game (no publisher artwork): mirror pattern plus letters. */
export function CatalogArt({ id, name }: { id: string; name: string }): ReactElement {
  const art = catalogArt(id, name);
  return (
    <span className="app-gcat-art" aria-hidden="true">
      <svg viewBox="0 0 5 5" className="app-gcat-art-cells" focusable="false">
        {art.cells.map(([x, y]) => (
          <rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" />
        ))}
      </svg>
      <span className="app-gcat-art-mono">{art.mono}</span>
    </span>
  );
}

/** "läuft auf Heimserver, Azure" or why it fits nowhere. */
export function runsOnText(e: CatalogEntry): { text: string; fits: boolean } {
  const best = bestPlacement(e);
  if (best?.fits) return { text: tx('runsOn', { list: e.runsOn.join(', ') }), fits: true };
  if (best) return { text: best.reason ?? tx('fitsNowhere'), fits: false };
  return { text: tx('noServer'), fits: false };
}

/** M27 catalog: a tile per game with image, players, RAM and where it runs. */
export function CatalogGrid({
  entries,
  onPick,
}: {
  entries: readonly CatalogEntry[];
  onPick: (id: string) => void;
}): ReactElement {
  const t = useT(gameUiDict);
  return (
    <div className="hz-tpl-grid app-gcat" data-testid="catalog">
      {entries.map((e) => {
        const runs = runsOnText(e);
        return (
          <button
            key={e.id}
            type="button"
            className="hz-tpl app-gcat-tile"
            onClick={() => onPick(e.id)}
          >
            <CatalogArt id={e.id} name={e.name} />
            <span className="hz-tpl-name">{e.name}</span>
            <span className="app-gcat-summary">{e.summary}</span>
            <span className="hz-tpl-req">
              <span>{`RAM ${e.ramRecommendedGb} GB`}</span>
              <span>{t('players', { n: e.players })}</span>
            </span>
            <span className={runs.fits ? 'hz-tpl-meta' : 'hz-tpl-warn'}>{runs.text}</span>
          </button>
        );
      })}
    </div>
  );
}
