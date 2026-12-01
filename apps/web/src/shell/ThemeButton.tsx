import type { ReactElement } from 'react';
import { otherLook, otherTheme, useLook, useTheme } from '../lib/theme.js';
import { common } from '../i18n/common.js';
import { useT } from '../i18n/dict.js';

const NAME = { dark: 'themeDark', light: 'themeLight' } as const;

/** Switches between dark and light. Styled like a nav item. */
export function ThemeButton(): ReactElement {
  const [theme, setTheme] = useTheme();
  const next = otherTheme(theme);
  const t = useT(common);
  return (
    <button type="button" className="hz-nav-item" onClick={() => setTheme(next)}>
      <span className="hz-nav-key" aria-hidden={true} />
      <span>{t('theme')}</span> <span className="app-rail-hint">{t(NAME[theme])}</span>
      <span className="hz-sr">{t('themeSwitchTo', { name: t(NAME[next]) })}</span>
    </button>
  );
}

const LOOK_NAME = { glass: 'lookGlass', classic: 'lookClassic' } as const;

/** Switches between the glass look and the classic, quiet look. Styled like a nav item. */
export function LookButton(): ReactElement {
  const [look, setLook] = useLook();
  const next = otherLook(look);
  const t = useT(common);
  return (
    <button type="button" className="hz-nav-item" onClick={() => setLook(next)}>
      <span className="hz-nav-key" aria-hidden={true} />
      <span>{t('look')}</span> <span className="app-rail-hint">{t(LOOK_NAME[look])}</span>
      <span className="hz-sr">{t('themeSwitchTo', { name: t(LOOK_NAME[next]) })}</span>
    </button>
  );
}
