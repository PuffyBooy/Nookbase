import { useMemo, useState, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Icon, type NavItem } from '@hz/ui';
import { Dialog } from '../components/Dialog.js';
import { bottomBarIds, groupNavItems, navItems, settingsItem } from '../nav.js';
import { LookButton, ThemeButton } from './ThemeButton.js';
import { useT } from '../i18n/dict.js';
import { navGroupDict, shellDict } from '../i18n/shell.js';

const inBar = (it: NavItem): boolean => (bottomBarIds as readonly string[]).includes(it.id);

export interface BottomBarProps {
  /** Visible nav items (switched-off modules left out). */
  items?: readonly NavItem[] | undefined;
  active: string;
  onNavigate: (to: string) => void;
  onSearch: () => void;
}

/** Phone navigation (< 700 px). Proposed for packages/ui as `BottomBar` (docs/QUESTIONS.md). */
export function BottomBar({
  items = navItems,
  active,
  onNavigate,
  onSearch,
}: BottomBarProps): ReactElement {
  const [more, setMore] = useState(false);
  const t = useT(shellDict);
  const tg = useT(navGroupDict);
  const barItems = useMemo(() => items.filter(inBar), [items]);
  const moreSections = useMemo(() => groupNavItems(items.filter((it) => !inBar(it))), [items]);
  const moreActive = !barItems.some((it) => it.id === active);

  return (
    <>
      <nav className="hz-bottombar" aria-label={t('quickNav')}>
        {barItems.map((it) => (
          <Link
            key={it.id}
            to={it.href ?? '/'}
            className="hz-bottombar-item"
            aria-current={it.id === active ? 'page' : undefined}
          >
            <Icon name={it.icon} size={18} />
            <span>{it.label}</span>
          </Link>
        ))}
        <button
          type="button"
          className="hz-bottombar-item"
          aria-haspopup="dialog"
          aria-expanded={more}
          aria-current={moreActive ? 'page' : undefined}
          onClick={() => setMore(true)}
        >
          <Icon name="plus" size={18} />
          <span>{t('more')}</span>
        </button>
      </nav>
      <Dialog
        open={more}
        onClose={() => setMore(false)}
        title={t('more')}
        className="hz-dialog-sheet"
      >
        <div className="hz-dialog-body">
          {moreSections.map((sec) => (
            <div key={sec.id}>
              {sec.label ? <h3 className="app-sheet-head">{sec.label}</h3> : null}
              <ul className="app-sheet-list">
                {sec.items.map((it) => (
                  <li key={it.id}>
                    <SheetLink
                      label={it.label}
                      current={it.id === active}
                      onClick={() => {
                        setMore(false);
                        onNavigate(it.href ?? '/');
                      }}
                    />
                  </li>
                ))}
              </ul>
            </div>
          ))}
          <h3 className="app-sheet-head">{tg('general')}</h3>
          <ul className="app-sheet-list">
            <li>
              <SheetLink
                label={settingsItem.label}
                current={active === settingsItem.id}
                onClick={() => {
                  setMore(false);
                  onNavigate(settingsItem.href);
                }}
              />
            </li>
            <li>
              <button
                type="button"
                className="hz-nav-item"
                onClick={() => {
                  setMore(false);
                  onSearch();
                }}
              >
                <span className="hz-nav-key" aria-hidden={true} />
                <span>{t('search')}</span>
              </button>
            </li>
            <li>
              <ThemeButton />
            </li>
            <li>
              <LookButton />
            </li>
          </ul>
        </div>
      </Dialog>
    </>
  );
}

function SheetLink({
  label,
  current,
  onClick,
}: {
  label: string;
  current: boolean;
  onClick: () => void;
}): ReactElement {
  return (
    <button
      type="button"
      className={current ? 'hz-nav-item hz-nav-active' : 'hz-nav-item'}
      aria-current={current ? 'page' : undefined}
      onClick={onClick}
    >
      <span className="hz-nav-key" aria-hidden={true} />
      <span>{label}</span>
    </button>
  );
}
