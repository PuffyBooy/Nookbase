import type { IconName } from '@hz/ui';

/**
 * Settings in categories (design round 2): a list on the left, one category on the right,
 * like the system settings of a phone or a Mac. Old anchors (`/settings#server`,
 * `#anbindung-proxmox`, `#channel-ntfy` …) keep working: each one belongs to exactly one
 * category, which then opens and scrolls to it.
 */
export const SETTINGS_CATEGORIES = [
  { id: 'konto', icon: 'users', anchors: ['konto'] },
  { id: 'darstellung', icon: 'home', anchors: ['darstellung', 'appearance', 'wandmodus'] },
  { id: 'module', icon: 'plug', anchors: ['module', 'modules'] },
  {
    id: 'server',
    icon: 'server',
    anchors: ['server', 'settings-server', 'agents', 'settings-agent', 'updates'],
  },
  {
    id: 'zugang',
    icon: 'lock',
    anchors: ['tailscale', 'freunde-zugang', 'share-gateway', 'eingaenge', 'relay-', 'ingress-'],
  },
  {
    id: 'meldungen',
    icon: 'bell',
    anchors: ['checks', 'push', 'meldungskanaele', 'channel-'],
  },
  {
    id: 'anbindungen',
    icon: 'link',
    anchors: [
      'github',
      'available-repo',
      'ha',
      'ha-',
      'sprachsteuerung',
      'anbindungen',
      'anbindung-',
      'discord-',
      'ki',
      'ki-',
    ],
  },
  { id: 'backup', icon: 'refresh', anchors: ['backup', 'backup-ziel', 'nas', 'nas-'] },
] as const satisfies readonly { id: string; icon: IconName; anchors: readonly string[] }[];

export type SettingsCategory = (typeof SETTINGS_CATEGORIES)[number]['id'];

/**
 * Category for a location hash. An anchor ending in "-" matches as a prefix
 * ("anbindung-" covers "anbindung-proxmox"). Unknown or empty: the first category.
 */
export function categoryOf(hash: string): SettingsCategory {
  const id = decodeURIComponent(hash.replace(/^#/, ''));
  if (id) {
    for (const c of SETTINGS_CATEGORIES) {
      if (c.id === id) return c.id;
    }
    for (const c of SETTINGS_CATEGORIES) {
      const anchors: readonly string[] = c.anchors;
      if (anchors.some((a) => (a.endsWith('-') ? id.startsWith(a) : a === id))) return c.id;
    }
  }
  return 'konto';
}
