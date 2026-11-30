import type { IconName, NavItem } from '@hz/ui';
import { tr } from './i18n/dict.js';
import { navDict, type NavId } from './i18n/shell.js';

const navLabel = tr(navDict);

/**
 * A nav item whose label follows the UI language (M42): `label` is a getter, so every
 * render (and every spread copy) reads the current language.
 */
function item(id: NavId, icon: IconName, href: string, key?: string): NavItem {
  return {
    id,
    icon,
    href,
    ...(key !== undefined ? { key } : {}),
    get label() {
      return navLabel(id);
    },
  };
}

/** Order from design/reference/components/NavRail.md and docs/SPEC.md section 3. */
export const navItems: NavItem[] = [
  item('overview', 'cpu', '/'),
  item('servers', 'server', '/servers'),
  item('containers', 'container', '/containers'),
  item('vms', 'cloud', '/vms'),
  item('games', 'gamepad', '/games'),
  item('github', 'git', '/github'),
  item('websites', 'globe', '/websites'),
  item('network', 'wifi', '/network'),
  item('home', 'home', '/home'),
  item('alerts', 'bell', '/alerts'),
  // Optional modules of M20/M21 (off by default). After Meldungen, so 1–8 keep their pages.
  item('apps', 'cloud', '/apps'),
  item('internet', 'wifi', '/internet'),
  item('automation', 'refresh', '/automation'),
  item('console', 'terminal', '/console', '`'),
  // Operations modules (off by default). After the console, with letter keys, so the
  // digits 1–9 keep their places (docs/QUESTIONS.md).
  item('logs', 'terminal', '/logs', 'l'),
  item('security', 'lock', '/security', 's'),
  // M22, module cloud (off by default).
  item('cloud', 'cloud', '/cloud', 'c'),
  // M30, module printer (off by default).
  item('printer', 'plug', '/printer', 'd'),
  // M24: stage-1 suggestions need no module (the AI on top is module ai).
  item('suggestions', 'check', '/suggestions', 'v'),
  // M37 live map (always on).
  item('map', 'link', '/map', 'm'),
  // M43, module finance (off by default). No money icon in the set: lock (Tresor).
  item('finance', 'lock', '/finance', 'f'),
  // M31, module door (off by default).
  item('door', 'door', '/door', 't'),
  // M28, module projects (off by default).
  item('projects', 'git', '/projects', 'p'),
  // M40, module filerequest (off by default).
  item('files', 'link', '/files', 'u'),
];

/** No gear icon in the design set yet (docs/QUESTIONS.md), so settings is text only. */
export const settingsItem = {
  id: 'settings',
  get label(): string {
    return navLabel('settings');
  },
  href: '/settings',
} as const;

/** Bottom bar on phones (< 700 px), the rest sits behind "Mehr". */
export const bottomBarIds = ['overview', 'servers', 'games', 'alerts'] as const;

function hrefOf(item: NavItem): string {
  return item.href ?? '/';
}

export function activeNavId(pathname: string): string {
  if (pathname === '/') return 'overview';
  if (pathname === settingsItem.href || pathname.startsWith(`${settingsItem.href}/`)) {
    return settingsItem.id;
  }
  const match = navItems.find((it) => {
    const href = hrefOf(it);
    return href !== '/' && (pathname === href || pathname.startsWith(`${href}/`));
  });
  return match?.id ?? 'overview';
}

/** Digits 1–9 go by position; items past the ninth get no digit. */
export const MAX_DIGIT_KEYS = 9;

/** Key cap of a visible nav item: its own key (console: `), else 1–9, else ''. */
export function shortcutLabel(item: NavItem, index: number): string {
  if (item.key) return item.key;
  return index < MAX_DIGIT_KEYS ? String(index + 1) : '';
}

/**
 * Visible items with an explicit key cap each, for NavRail: items past the ninth get an
 * empty key ('' renders an empty, aria-hidden cap) instead of "10", "11" (no such shortcut).
 */
export function withShortcutKeys<T extends NavItem>(items: readonly T[]): T[] {
  return items.map((it, i) => ({ ...it, key: shortcutLabel(it, i) }));
}

/**
 * Target path for a global shortcut key: 1–9 by position of the visible items, ` for
 * the console. `items` are the visible nav items (switched-off modules left out), so the
 * digits match the key caps in the NavRail. Returns undefined for any other key.
 */
export function shortcutTarget(
  key: string,
  items: readonly NavItem[] = navItems,
): string | undefined {
  if (!key.trim()) return undefined;
  const byLabel = items.find((it, i) => shortcutLabel(it, i) === key);
  if (byLabel) return hrefOf(byLabel);
  if (/^[1-9]$/.test(key)) {
    const item = items[Number(key) - 1];
    return item ? hrefOf(item) : undefined;
  }
  return undefined;
}

interface KeyTarget {
  tagName?: string;
  isContentEditable?: boolean;
}

/** True while the user types somewhere, so plain keys must not navigate. */
export function isTypingTarget(target: KeyTarget | null | undefined): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName?.toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  target: KeyTarget | null;
}

export type ShortcutAction = { kind: 'palette' } | { kind: 'navigate'; to: string } | null;

/** Maps a keydown to a shell action. Ctrl/⌘+K works everywhere, digits only outside inputs. */
export function shortcutAction(e: KeyLike, items: readonly NavItem[] = navItems): ShortcutAction {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') {
    return { kind: 'palette' };
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  if (isTypingTarget(e.target)) return null;
  const to = shortcutTarget(e.key, items);
  return to ? { kind: 'navigate', to } : null;
}
