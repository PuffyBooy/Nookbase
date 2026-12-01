import { STEAM_APP_IDS, type CatalogEntry } from '@hz/shared';
import { useState, type ReactElement } from 'react';
import { Toggle } from '@hz/ui';
import { GameCover } from '../../components/GameCover.js';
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

/** The game at the top of the store: one with official art that fits a server, rotating daily. */
export function featuredGame(
  entries: readonly CatalogEntry[],
  day = Math.floor(Date.now() / 86_400_000),
): CatalogEntry | undefined {
  const withArt = entries.filter((e) => STEAM_APP_IDS[e.id] !== undefined);
  const fitting = withArt.filter((e) => bestPlacement(e)?.fits);
  const pool = fitting.length ? fitting : withArt.length ? withArt : entries;
  return pool.length ? pool[day % pool.length] : undefined;
}

/** "läuft auf Heimserver, Azure" or why it fits nowhere. */
export function runsOnText(e: CatalogEntry): { text: string; fits: boolean } {
  const best = bestPlacement(e);
  if (best?.fits) return { text: tx('runsOn', { list: e.runsOn.join(', ') }), fits: true };
  if (best) return { text: best.reason ?? tx('fitsNowhere'), fits: false };
  return { text: tx('noServer'), fits: false };
}

/** Store filter: search in name and summary, optionally only games that fit a server. */
export function filterCatalog(
  entries: readonly CatalogEntry[],
  query: string,
  fitsOnly: boolean,
): CatalogEntry[] {
  const q = query.trim().toLowerCase();
  return entries.filter(
    (e) =>
      (!q || e.name.toLowerCase().includes(q) || e.summary.toLowerCase().includes(q)) &&
      (!fitsOnly || runsOnText(e).fits),
  );
}

/**
 * M27 catalog as a store (new design): a big cover per game, players, RAM and where it
 * runs. Picking a game opens its page with profiles and "Bestellen".
 */
export function CatalogGrid({
  entries,
  onPick,
}: {
  entries: readonly CatalogEntry[];
  onPick: (id: string) => void;
}): ReactElement {
  const t = useT(gameUiDict);
  const [query, setQuery] = useState('');
  const [fitsOnly, setFitsOnly] = useState(false);
  const shown = filterCatalog(entries, query, fitsOnly);
  const featured = featuredGame(entries);
  return (
    <div className="app-store">
      {featured && !query ? (
        <button
          type="button"
          className="app-store-hero"
          onClick={() => onPick(featured.id)}
          aria-label={`${featured.name}: ${t('storeOpen')}`}
        >
          <GameCover id={featured.id} photo="hero" className="app-store-hero-art" />
          <span className="app-store-hero-text">
            <span className="app-store-hero-kicker">{t('storeFeatured')}</span>
            <span className="app-store-hero-name">{featured.name}</span>
            <span className="app-store-hero-sum">{featured.summary}</span>
            <span className="hz-btn hz-btn-primary hz-btn-md app-store-hero-btn">
              {t('storeOpen')}
            </span>
          </span>
        </button>
      ) : null}
      <div className="app-store-bar">
        <input
          className="hz-input app-store-search"
          type="search"
          value={query}
          placeholder={t('storeSearch')}
          aria-label={t('storeSearch')}
          onChange={(e) => setQuery(e.target.value)}
        />
        <Toggle label={t('fitsOnly')} checked={fitsOnly} onChange={setFitsOnly} />
        <span className="app-foot-text">{t('storeCount', { n: shown.length })}</span>
      </div>
      {shown.length ? (
        <div className="app-store-grid" data-testid="catalog">
          {shown.map((e) => {
            const runs = runsOnText(e);
            return (
              <button
                key={e.id}
                type="button"
                className="hz-tpl app-store-card"
                onClick={() => onPick(e.id)}
              >
                <GameCover id={e.id} className="app-store-cover" />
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
      ) : (
        <p className="app-empty">{t('noMatch')}</p>
      )}
    </div>
  );
}
