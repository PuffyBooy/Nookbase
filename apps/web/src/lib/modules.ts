import { modulesResponseSchema, type ModuleId, type Modules } from '@hz/shared';
import type { IconName, NavItem } from '@hz/ui';
import { api } from './api.js';
import { getLang } from '../i18n/lang.js';
import { MODULE_HINT_EN, MODULE_LABEL_EN, MODULE_PAGE_EN } from '../i18n/modules.js';

/**
 * Optional modules (decision 2026-11-26): github, homeassistant, games, the M14
 * Anbindungen proxmox, dnsfilter, fritzbox, uptimekuma, storage (M13), the M18
 * operations modules (api/ops.ts), tasks, selfheal, speedtest, domains (M20), apps (M21)
 * cloud (M22, api/cloud.ts) with its providers (M33) and finance (M43, api/finance.ts). Their nav items, overview tiles, palette entries and
 * settings tiles are hidden while switched off. A page that belongs to several modules
 * (Automatik, Internet, Sicherheit, Netzwerk) stays visible while at least one of them is on.
 */

export const modulesKey = ['settings', 'modules'] as const;

/**
 * Used while the auth state carries no modules (older core): show everything that core
 * can have. The operations modules are newer than the module switch, so they stay off.
 */
export const ALL_MODULES_ON: Modules = {
  github: true,
  homeassistant: true,
  games: true,
  proxmox: true,
  dnsfilter: true,
  fritzbox: true,
  uptimekuma: true,
  storage: true,
  logsearch: false,
  vulnscan: false,
  fail2ban: false,
  discordbot: false,
  voice: false,
  tasks: true,
  selfheal: true,
  speedtest: true,
  domains: true,
  apps: true,
  cloud: false,
  printer: false,
  ai: false,
  finance: false,
  cloudhetzner: false,
  clouddigitalocean: false,
  cloudvultr: false,
  cloudoracle: false,
  door: false,
  projects: false,
  filerequest: false,
  switchbot: false,
};

export const MODULE_LABEL: Record<ModuleId, string> = {
  github: 'GitHub',
  homeassistant: 'Home Assistant',
  games: 'Gameserver',
  proxmox: 'Proxmox',
  dnsfilter: 'DNS-Filter (Pi-hole/AdGuard)',
  fritzbox: 'FRITZ!Box',
  uptimekuma: 'Uptime Kuma',
  storage: 'NAS und Speicher',
  logsearch: 'Log-Suche',
  vulnscan: 'Schwachstellen-Scan',
  fail2ban: 'Fail2ban',
  discordbot: 'Discord-Bot',
  voice: 'Sprachsteuerung',
  tasks: 'Geplante Aufgaben',
  selfheal: 'Selbstheilung',
  speedtest: 'Speedtest',
  domains: 'Domains und Zertifikate',
  apps: 'App-Store',
  cloud: 'Cloud-Server',
  printer: '3D-Drucker',
  ai: 'KI-Vorschläge',
  finance: 'Finanzen',
  cloudhetzner: 'Cloud: Hetzner',
  clouddigitalocean: 'Cloud: DigitalOcean',
  cloudvultr: 'Cloud: Vultr',
  cloudoracle: 'Cloud: Oracle (OCI)',
  door: 'Tür und Gegensprechanlage',
  projects: 'Projekte hosten',
  filerequest: 'Datei-Sammel-Links',
  switchbot: 'SwitchBot',
};

export const MODULE_HINT: Record<ModuleId, string> = {
  github: 'Repos, CI, Deploy per Knopf. Braucht einen GitHub-Token.',
  homeassistant: 'Wohnung über Home Assistant: Schalter, Temperatur, Strom.',
  games: 'Gameserver aus Vorlagen und Benutzerlinks für Freunde.',
  proxmox: 'VMs und LXC-Container auf Proxmox: Status, Starten, Herunterfahren.',
  dnsfilter: 'Pi-hole oder AdGuard Home: Anfragen, Blockierte, Blocken pausieren.',
  fritzbox: 'Internet-Status und Geräte im Netz über TR-064, Neustart der Box.',
  uptimekuma: 'Monitore aus Uptime Kuma anzeigen und als eigene Checks übernehmen.',
  storage:
    'RAID, Volumes und Festplatten (SMART, Temperatur) im Serverdetail, z. B. für ein UGREEN-NAS.',
  logsearch: 'Logs aller Container auf allen Servern durchsuchen',
  vulnscan: 'Nachts die Images laufender Container mit Trivy prüfen',
  fail2ban: 'Gesperrte IPs pro Server sehen und entsperren',
  discordbot: 'Freunde starten Gameserver mit /start, mit den Rechten ihres Benutzerlinks',
  voice: 'Echo Show und Alexa über Home Assistant',
  tasks:
    'Container neu starten, Stacks aktualisieren, Docker aufräumen nach Zeitplan. Befehle nur auf Servern mit Agent --tasks.',
  selfheal:
    'Startet hängende Container neu (unhealthy, Absturz, Website DOWN), höchstens 3-mal in 30 Min.',
  speedtest:
    'Misst Download, Upload und Ping gegen speed.cloudflare.com. Jede Messung verbraucht Datenvolumen.',
  domains: 'DNS-Einträge bei Cloudflare oder DuckDNS und Let’s-Encrypt-Zertifikate.',
  apps: 'Jellyfin, Nextcloud, Vaultwarden und Co. aus Vorlagen auf einem Server installieren.',
  cloud: 'Server bei Azure bestellen, die nur laufen, solange gespielt wird. Kostet Geld.',
  printer: 'Bambu-Lab-Drucker im LAN: Status, Kamera, Pause, Dateien und Drucken über den Agent.',
  ai: 'Ein Sprachmodell sortiert und erklärt die Vorschläge und beantwortet Fragen. Braucht einen API-Key, sendet einen geschwärzten Schnappschuss.',
  finance:
    'Einnahmen, Ausgaben und Sparziele aus Firefly III (Bankabgleich) und Ghostfolio (Depot). Nur lesend.',
  cloudhetzner:
    'Server bei Hetzner Cloud bestellen (braucht Cloud-Server). Auch ausgeschaltet kostet er weiter.',
  clouddigitalocean:
    'Droplets bei DigitalOcean bestellen (braucht Cloud-Server). Auch ausgeschaltet kosten sie weiter.',
  cloudvultr:
    'Server bei Vultr bestellen (braucht Cloud-Server). Auch ausgeschaltet kostet er weiter.',
  cloudoracle:
    'VMs bei Oracle Cloud bestellen (braucht Cloud-Server), auch Always Free. Schlafend nur Speicherkosten.',
  door: 'Klingeln mit Bild aufs Handy und an die Wand, Öffnen mit Code. Braucht Home Assistant.',
  projects:
    'Eigene Repos per Link auf einem Server bauen und betreiben, mit Rollback. Standard nur im Tailnet.',
  filerequest:
    'Öffentlicher Link, über den dir andere Dateien schicken (z. B. 3MF/STL). Nur Hochladen, mit Virenscan und Quarantäne. Braucht das Share-Gateway.',
  switchbot:
    'Smart Lock, Bot, Vorhang, Steckdosen und Sensoren über die SwitchBot-Cloud oder Home Assistant. Aufsperren nur mit Code, Push bei jedem Aufsperren.',
};

/** Page of the module, for the "Modul ausgeschaltet" note. */
export const MODULE_PAGE: Record<ModuleId, string> = {
  github: 'GitHub',
  homeassistant: 'Wohnung',
  games: 'Gameserver',
  proxmox: 'VMs',
  dnsfilter: 'Netzwerk',
  fritzbox: 'Netzwerk',
  uptimekuma: 'Websites',
  storage: 'Server',
  logsearch: 'Log-Suche',
  vulnscan: 'Sicherheit',
  fail2ban: 'Sicherheit',
  discordbot: 'Einstellungen',
  voice: 'Einstellungen',
  tasks: 'Automatik',
  selfheal: 'Automatik',
  speedtest: 'Internet',
  domains: 'Internet',
  apps: 'Apps',
  cloud: 'Cloud',
  printer: '3D-Drucker',
  ai: 'Vorschläge',
  finance: 'Finanzen',
  cloudhetzner: 'Cloud',
  clouddigitalocean: 'Cloud',
  cloudvultr: 'Cloud',
  cloudoracle: 'Cloud',
  door: 'Tür',
  projects: 'Projekte',
  filerequest: 'Sammel-Links',
  switchbot: 'SwitchBot',
};

export const MODULE_ICON: Record<ModuleId, IconName> = {
  github: 'git',
  homeassistant: 'home',
  games: 'gamepad',
  proxmox: 'cloud',
  dnsfilter: 'lock',
  fritzbox: 'wifi',
  uptimekuma: 'globe',
  storage: 'server',
  logsearch: 'terminal',
  vulnscan: 'lock',
  fail2ban: 'lock',
  discordbot: 'users',
  voice: 'home',
  tasks: 'refresh',
  selfheal: 'refresh',
  speedtest: 'wifi',
  domains: 'wifi',
  apps: 'cloud',
  cloud: 'cloud',
  printer: 'plug',
  ai: 'check',
  finance: 'lock',
  cloudhetzner: 'cloud',
  clouddigitalocean: 'cloud',
  cloudvultr: 'cloud',
  cloudoracle: 'cloud',
  door: 'door',
  projects: 'git',
  filerequest: 'link',
  switchbot: 'lock',
};

/**
 * Nav item id -> modules that own it. The item is visible while at least one of them is
 * on ("Netzwerk" shows FRITZ!Box and DNS-Filter tiles, either is enough).
 */
const NAV_MODULES: Record<string, readonly ModuleId[]> = {
  games: ['games'],
  github: ['github'],
  home: ['homeassistant'],
  logs: ['logsearch'],
  security: ['vulnscan', 'fail2ban'],
  vms: ['proxmox'],
  network: ['fritzbox', 'dnsfilter'],
  apps: ['apps'],
  internet: ['speedtest', 'domains'],
  automation: ['tasks', 'selfheal'],
  cloud: ['cloud'],
  printer: ['printer'],
  finance: ['finance'],
  door: ['door'],
  projects: ['projects'],
  files: ['filerequest'],
  switchbot: ['switchbot'],
  friends: ['games'],
  accounts: ['games'],
};

/** First path segment -> modules behind the page ("Netzwerk" gates itself, isNetworkOn). */
const PATH_MODULES: Record<string, readonly ModuleId[]> = {
  github: ['github'],
  home: ['homeassistant'],
  games: ['games'],
  vms: ['proxmox'],
  logs: ['logsearch'],
  security: ['vulnscan', 'fail2ban'],
  apps: ['apps'],
  internet: ['speedtest', 'domains'],
  automation: ['tasks', 'selfheal'],
  cloud: ['cloud'],
  printer: ['printer'],
  finance: ['finance'],
  door: ['door'],
  projects: ['projects'],
  files: ['filerequest'],
  switchbot: ['switchbot'],
};

/** First module of a nav item, if any. */
export function navModule(navId: string): ModuleId | undefined {
  return navModules(navId)[0];
}

export function navModules(navId: string): readonly ModuleId[] {
  return Object.hasOwn(NAV_MODULES, navId) ? (NAV_MODULES[navId] ?? []) : [];
}

/** All modules behind a path (`/github/…`, `/vms`, `/security`, `/automation`, `/cloud` …). */
export function modulesOfPath(pathname: string): readonly ModuleId[] {
  const first = pathname.split('/')[1] ?? '';
  return Object.hasOwn(PATH_MODULES, first) ? (PATH_MODULES[first] ?? []) : [];
}

/** Module that owns a path, if any (the first one for pages shared by two modules). */
export function moduleOfPath(pathname: string): ModuleId | undefined {
  return modulesOfPath(pathname)[0];
}

export function isModuleOn(modules: Modules | undefined, id: ModuleId): boolean {
  return (modules ?? ALL_MODULES_ON)[id];
}

/** True while at least one of `ids` is on (no ids: always). */
export function anyModuleOn(modules: Modules | undefined, ids: readonly ModuleId[]): boolean {
  return ids.length === 0 || ids.some((id) => isModuleOn(modules, id));
}

/** Name of a module in the current language (M42). */
export function moduleLabel(id: ModuleId): string {
  return getLang() === 'de' ? MODULE_LABEL[id] : MODULE_LABEL_EN[id];
}

export function moduleHint(id: ModuleId): string {
  return getLang() === 'de' ? MODULE_HINT[id] : MODULE_HINT_EN[id];
}

export function modulePage(id: ModuleId): string {
  return getLang() === 'de' ? MODULE_PAGE[id] : MODULE_PAGE_EN[id];
}

/** "GitHub", "Schwachstellen-Scan und Fail2ban" / "Vulnerability scan and Fail2ban". */
export function moduleLabels(ids: readonly ModuleId[]): string {
  return ids.map(moduleLabel).join(getLang() === 'de' ? ' und ' : ' and ');
}

/** "Netzwerk" page and the overview tile "Heimnetz": FRITZ!Box or DNS-Filter is on. */
export function isNetworkOn(modules: Modules | undefined): boolean {
  return isModuleOn(modules, 'fritzbox') || isModuleOn(modules, 'dnsfilter');
}

/** Nav items without the ones of switched-off modules. */
export function visibleNavItems<T extends NavItem>(
  items: readonly T[],
  modules: Modules | undefined,
): T[] {
  return items.filter((it) => anyModuleOn(modules, navModules(it.id)));
}

export function fetchModules(signal?: AbortSignal): Promise<Modules> {
  return api('/api/settings/modules', { schema: modulesResponseSchema, signal });
}

/**
 * Step-up when switching GitHub, Home Assistant, Discord-Bot, Sprachsteuerung, tasks,
 * domains, Cloud or Finanzen on (MODULES_ENABLE_STEP_UP); api() asks and retries.
 */
export function saveModules(body: Partial<Modules>): Promise<Modules> {
  return api('/api/settings/modules', {
    method: 'PUT',
    body,
    schema: modulesResponseSchema,
  });
}
