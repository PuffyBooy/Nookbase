import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { Button } from '@hz/ui';
import { galleryCards } from './cards.js';
import { tr, useT } from '../../i18n/dict.js';
import { devUiDict } from './i18n.js';
import { previewLanguage } from '../../i18n/lang.js';

// The gallery mirrors design/reference/previews, which are German: the cards render in
// German regardless of the device (this module only loads for /dev/ui, in dev builds).
previewLanguage('de');

const tt = tr(devUiDict);

export type GalleryTheme = 'dark' | 'light' | 'wall';

const THEMES: Array<{ id: GalleryTheme; label: string }> = [
  {
    id: 'dark',
    get label() {
      return tt('dark');
    },
  },
  {
    id: 'light',
    get label() {
      return tt('light');
    },
  },
  {
    id: 'wall',
    get label() {
      return tt('wall');
    },
  },
];

function isTheme(v: string | null | undefined): v is GalleryTheme {
  return v === 'dark' || v === 'light' || v === 'wall';
}

function initialTheme(): GalleryTheme {
  const fromQuery = new URLSearchParams(window.location.search).get('theme');
  if (isTheme(fromQuery)) return fromQuery;
  const current = document.documentElement.dataset.theme;
  return isTheme(current) ? current : 'dark';
}

/**
 * Dev-only component gallery (`/dev/ui`). One card per design/reference/previews/*.html,
 * each marked with `data-card="<Name>"`, plus a theme switch that sets `data-theme` on <html>.
 */
export function DevUiPage(): ReactElement {
  const tt = useT(devUiDict);
  const [theme, setTheme] = useState<GalleryTheme>(initialTheme);

  useEffect(() => {
    const root = document.documentElement;
    const previous = root.dataset.theme;
    root.dataset.theme = theme;
    return () => {
      if (previous === undefined) delete root.dataset.theme;
      else root.dataset.theme = previous;
    };
  }, [theme]);

  return (
    <main className="hz-demo-col">
      <header className="hz-page-top">
        <div>
          <h1 className="hz-page-title">{tt('uiGallery')}</h1>
          <div className="hz-page-sub">
            {tt('previewsFromDesignReference', { length: galleryCards.length })}
          </div>
        </div>
        <div className="hz-demo" role="group" aria-label={tt('theme')}>
          {THEMES.map((t) => (
            <Button
              key={t.id}
              size="sm"
              variant={t.id === theme ? 'primary' : 'ghost'}
              aria-pressed={t.id === theme}
              data-theme-option={t.id}
              onClick={() => setTheme(t.id)}
            >
              {t.label}
            </Button>
          ))}
        </div>
      </header>
      {galleryCards.map(({ name, rootClass, Demo }) => (
        <section key={name} data-card={name} aria-labelledby={'card-' + name}>
          <h2 className="hz-label" id={'card-' + name}>
            {name}
          </h2>
          <div className={rootClass || undefined} data-preview-root="">
            <Demo />
          </div>
        </section>
      ))}
    </main>
  );
}
