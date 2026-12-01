import { useCallback, useState, type ReactElement } from 'react';
import { cx, type NavItem } from '@hz/ui';
import { groupNavItems, isSectionOpen } from '../nav.js';
import { useT } from '../i18n/dict.js';
import { navGroupDict } from '../i18n/shell.js';

const STORE_KEY = 'hz.nav.sections';

/** Folded/unfolded choices per section, kept in this browser only (a convenience). */
function readChoice(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'boolean' && /^[a-z]{1,20}$/.test(k)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeChoice(choice: Record<string, boolean>): void {
  try {
    window.localStorage.setItem(STORE_KEY, JSON.stringify(choice));
  } catch {
    // Private window or blocked storage: the choice lasts until reload.
  }
}

export interface SideNavProps {
  /** Visible items with their key caps (withShortcutKeys). */
  items: readonly NavItem[];
  active: string;
  title?: string | undefined;
}

/**
 * The NavRail of the design system with section headings (2026-11-30). Same markup and
 * classes as packages/ui NavRail per item; a heading folds its section. The section of
 * the open page always shows.
 */
export function SideNav({ items, active, title }: SideNavProps): ReactElement {
  const t = useT(navGroupDict);
  const [choice, setChoice] = useState<Record<string, boolean>>(readChoice);
  const sections = groupNavItems(items);

  const toggle = useCallback((id: string, open: boolean) => {
    setChoice((c) => {
      const next = { ...c, [id]: !open };
      writeChoice(next);
      return next;
    });
  }, []);

  return (
    <nav className="hz-nav app-nav" aria-label={t('mainNav')}>
      <div className="hz-nav-brand">
        <span className="hz-mark" aria-hidden={true}>
          <span />
        </span>
        <span>{title ?? 'homelab'}</span>
      </div>
      {sections.map((s) => {
        const open = isSectionOpen(s, active, choice);
        const listId = `nav-section-${s.id}`;
        const holdsActive = s.items.some((it) => it.id === active);
        return (
          <div key={s.id} className="app-nav-section">
            {s.label !== null ? (
              <button
                type="button"
                className="app-nav-head"
                aria-expanded={open}
                aria-controls={listId}
                onClick={() => {
                  // The section of the open page stays open.
                  if (!holdsActive) toggle(s.id, open);
                }}
              >
                <span>{s.label}</span>
                <span className="app-nav-fold" aria-hidden={true}>
                  {open ? '−' : `+${s.items.length}`}
                </span>
              </button>
            ) : null}
            <ul id={listId} hidden={!open}>
              {s.items.map((it) => (
                <li key={it.id}>
                  <a
                    href={it.href ?? '#'}
                    className={cx('hz-nav-item', it.id === active && 'hz-nav-active')}
                    aria-current={it.id === active ? 'page' : undefined}
                  >
                    <span className="hz-nav-key" aria-hidden={it.key === '' ? true : undefined}>
                      {it.key ?? ''}
                    </span>
                    <span>{it.label}</span>
                    {it.count ? <span className="hz-nav-count">{it.count}</span> : null}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </nav>
  );
}
