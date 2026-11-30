import type { ReactElement } from 'react';
import { otherTheme, useTheme } from '../lib/theme.js';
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
