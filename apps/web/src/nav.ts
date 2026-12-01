import type { IconName, NavItem } from '@hz/ui';
import { tr } from './i18n/dict.js';
import { navDict, navGroupDict, type NavId } from './i18n/shell.js';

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
  // Rack view of all servers (new design, always on).
  item('rack', 'server', '/rack', 'r'),
  // M43, module finance (off by default). No money icon in the set: lock (Tresor).
  item('finance', 'lock', '/finance', 'f'),
  // M31, module door (off by default).
  item('door', 'door', '/door', 't'),
  // M28, module projects (off by default).
  item('projects', 'git', '/projects', 'p'),
  // M40, module filerequest (off by default).
  item('files', 'link', '/files', 'u'),
  // Module switchbot (off by default).
  item('switchbot', 'lock', '/switchbot', 'b'),
  // Friends of the game servers (module games), own entry since the six-group rail.
  item('friends', 'users', '/games/friends', 'g'),
  // M44 accounts and roles of the friends (module games). No own key: past the ninth.
  item('accounts', 'lock', '/games/accounts'),
];

/**
 * Sections of the side navigation: six groups by what the admin wants to do (2026-11-30,
 * "Oberfläche ordnen", regrouped after the design mockups the same day). The flat `navItems`
 * order above stays the source of the shortcut keys (1–9 by position), so muscle memory
 * and the digits keep working; the rail only shows the items grouped. Items of
 * switched-off modules are left out, empty sections disappear.
 */
export interface NavGroup {
  id: string;
  /** Section title; null would render the block without a heading (none uses it now). */
  label: string | null;
  /** Item ids in display order. */
  items: readonly string[];
  /** Folded on first visit (rarely used tools). The section of the open page always unfolds. */
  folded?: boolean;
}

const groupLabel = tr(navGroupDict);

/** A section whose heading follows the UI language (getter, like the nav items). */
function group(
  id: 'overview' | 'servers' | 'games' | 'apps' | 'home' | 'tools',
  items: readonly string[],
  folded?: boolean,
): NavGroup {
  return {
    id,
    items,
    ...(folded ? { folded } : {}),
    get label() {
      return groupLabel(id);
    },
  };
}

export const navGroups: readonly NavGroup[] = [
  group('overview', ['overview', 'alerts', 'map', 'rack']),
  group('servers', ['servers', 'containers', 'vms', 'cloud']),
  group('games', ['games', 'friends', 'accounts']),
  group('apps', ['apps', 'projects', 'github', 'websites']),
  group('home', ['home', 'door', 'switchbot', 'printer', 'finance']),
  group(
    'tools',
    ['console', 'logs', 'network', 'internet', 'automation', 'security', 'files', 'suggestions'],
    true,
  ),
];

export interface NavSection<T extends NavItem> {
  id: string;
  label: string | null;
  items: T[];
  folded: boolean;
}

/**
 * Visible items in their sections. Items no section names land in "Werkzeuge" (a new
 * module never disappears from the rail).
 */
export function groupNavItems<T extends NavItem>(items: readonly T[]): NavSection<T>[] {
  const byId = new Map(items.map((it) => [it.id, it]));
  const placed = new Set<string>();
  const sections = navGroups.map((g) => {
    const list: T[] = [];
    for (const id of g.items) {
      const it = byId.get(id);
      if (it) {
        list.push(it);
        placed.add(id);
      }
    }
    return { id: g.id, label: g.label, items: list, folded: g.folded === true };
  });
  const rest = items.filter((it) => !placed.has(it.id));
  const tools = sections.find((s) => s.id === 'tools');
  if (tools) tools.items.push(...rest);
  return sections.filter((s) => s.items.length > 0);
}

/**
 * Folded state of a section: the user's choice if any, else the default; the section of
 * the active page is always open (a shortcut or link into it unfolds it).
 */
export function isSectionOpen(
  section: Pick<NavSection<NavItem>, 'id' | 'label' | 'items' | 'folded'>,
  active: string,
  choice: Readonly<Record<string, boolean>>,
): boolean {
  if (section.label === null) return true;
  if (section.items.some((it) => it.id === active)) return true;
  const own = choice[section.id];
  return own ?? !section.folded;
}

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
  // Longest match wins: /games/friends is Freunde, not Gameserver.
  let match: NavItem | undefined;
  for (const it of navItems) {
    const href = hrefOf(it);
    if (href === '/' || !(pathname === href || pathname.startsWith(`${href}/`))) continue;
    if (!match || href.length > hrefOf(match).length) match = it;
  }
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
