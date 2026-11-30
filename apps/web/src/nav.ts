import type { NavItem } from '@hz/ui';

/** Order from design/reference/components/NavRail.md and docs/SPEC.md section 3. */
export const navItems: NavItem[] = [
  { id: 'overview', label: 'Übersicht', icon: 'cpu', href: '/' },
  { id: 'servers', label: 'Server', icon: 'server', href: '/servers' },
  { id: 'containers', label: 'Container', icon: 'container', href: '/containers' },
  { id: 'vms', label: 'VMs', icon: 'cloud', href: '/vms' },
  { id: 'games', label: 'Gameserver', icon: 'gamepad', href: '/games' },
  { id: 'github', label: 'GitHub', icon: 'git', href: '/github' },
  { id: 'websites', label: 'Websites', icon: 'globe', href: '/websites' },
  { id: 'network', label: 'Netzwerk', icon: 'wifi', href: '/network' },
  { id: 'home', label: 'Wohnung', icon: 'home', href: '/home' },
  { id: 'alerts', label: 'Meldungen', icon: 'bell', href: '/alerts' },
  // Optional modules of M20/M21 (off by default). After Meldungen, so 1–8 keep their pages.
  { id: 'apps', label: 'Apps', icon: 'cloud', href: '/apps' },
  { id: 'internet', label: 'Internet', icon: 'wifi', href: '/internet' },
  { id: 'automation', label: 'Automatik', icon: 'refresh', href: '/automation' },
  { id: 'console', label: 'Konsole', icon: 'terminal', href: '/console', key: '`' },
  // Operations modules (off by default). After the console, with letter keys, so the
  // digits 1–9 keep their places (docs/QUESTIONS.md).
  { id: 'logs', label: 'Log-Suche', icon: 'terminal', href: '/logs', key: 'l' },
  { id: 'security', label: 'Sicherheit', icon: 'lock', href: '/security', key: 's' },
  // M22, module cloud (off by default).
  { id: 'cloud', label: 'Cloud', icon: 'cloud', href: '/cloud', key: 'c' },
  // M30, module printer (off by default).
  { id: 'printer', label: '3D-Drucker', icon: 'plug', href: '/printer', key: 'd' },
  // M24: stage-1 suggestions need no module (the AI on top is module ai).
  { id: 'suggestions', label: 'Vorschläge', icon: 'check', href: '/suggestions', key: 'v' },
  // M37 live map (always on).
  { id: 'map', label: 'Karte', icon: 'link', href: '/map', key: 'm' },
  // M43, module finance (off by default). No money icon in the set: lock (Tresor).
  { id: 'finance', label: 'Finanzen', icon: 'lock', href: '/finance', key: 'f' },
  // M31, module door (off by default).
  { id: 'door', label: 'Tür', icon: 'door', href: '/door', key: 't' },
  // M28, module projects (off by default).
  { id: 'projects', label: 'Projekte', icon: 'git', href: '/projects', key: 'p' },
  // M40, module filerequest (off by default).
  { id: 'files', label: 'Sammel-Links', icon: 'link', href: '/files', key: 'u' },
  // Friends of the game servers (module games), own entry since the six-group rail.
  { id: 'friends', label: 'Freunde', icon: 'users', href: '/games/friends', key: 'g' },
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

export const navGroups: readonly NavGroup[] = [
  { id: 'overview', label: 'Übersicht', items: ['overview', 'alerts', 'map'] },
  { id: 'servers', label: 'Server', items: ['servers', 'containers', 'vms', 'cloud'] },
  { id: 'games', label: 'Spiele und Freunde', items: ['games', 'friends'] },
  { id: 'apps', label: 'Apps und Projekte', items: ['apps', 'projects', 'github', 'websites'] },
  { id: 'home', label: 'Zuhause', items: ['home', 'door', 'printer', 'finance'] },
  {
    id: 'tools',
    label: 'Werkzeuge',
    items: [
      'console',
      'logs',
      'network',
      'internet',
      'automation',
      'security',
      'files',
      'suggestions',
    ],
    folded: true,
  },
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
  label: 'Einstellungen',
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
