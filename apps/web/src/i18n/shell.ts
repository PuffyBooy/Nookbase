import { defineDict } from './dict.js';

/** Nav labels (by nav item id) and the texts of the shell around every page. */
export const navDict = defineDict({
  en: {
    overview: 'Overview',
    servers: 'Servers',
    containers: 'Containers',
    vms: 'VMs',
    games: 'Game servers',
    github: 'GitHub',
    websites: 'Websites',
    network: 'Network',
    home: 'Home',
    alerts: 'Alerts',
    apps: 'Apps',
    internet: 'Internet',
    automation: 'Automation',
    console: 'Console',
    logs: 'Log search',
    security: 'Security',
    cloud: 'Cloud',
    printer: '3D printer',
    suggestions: 'Suggestions',
    map: 'Map',
    finance: 'Finance',
    door: 'Door',
    projects: 'Projects',
    files: 'File requests',
    switchbot: 'SwitchBot',
    settings: 'Settings',
  },
  de: {
    overview: 'Übersicht',
    servers: 'Server',
    containers: 'Container',
    vms: 'VMs',
    games: 'Gameserver',
    github: 'GitHub',
    websites: 'Websites',
    network: 'Netzwerk',
    home: 'Wohnung',
    alerts: 'Meldungen',
    apps: 'Apps',
    internet: 'Internet',
    automation: 'Automatik',
    console: 'Konsole',
    logs: 'Log-Suche',
    security: 'Sicherheit',
    cloud: 'Cloud',
    printer: '3D-Drucker',
    suggestions: 'Vorschläge',
    map: 'Karte',
    finance: 'Finanzen',
    door: 'Tür',
    projects: 'Projekte',
    files: 'Sammel-Links',
    switchbot: 'SwitchBot',
    settings: 'Einstellungen',
  },
});

export type NavId = keyof typeof navDict.en;

export const shellDict = defineDict({
  en: {
    search: 'Search',
    keyMac: 'Command K',
    keyOther: 'Control K',
    keyOtherCap: 'Ctrl K',
    quickNav: 'Quick navigation',
    more: 'More',
  },
  de: {
    search: 'Suchen',
    keyMac: 'Befehl K',
    keyOther: 'Steuerung K',
    keyOtherCap: 'Strg K',
    quickNav: 'Schnellnavigation',
    more: 'Mehr',
  },
});

/** Sections of the side navigation and the "More" sheet (nav.ts, SideNav, BottomBar). */
export const navGroupDict = defineDict({
  en: {
    mainNav: 'Main navigation',
    servers: 'Servers',
    apps: 'Apps and games',
    network: 'Network and web',
    home: 'Home',
    tools: 'Tools',
    general: 'General',
  },
  de: {
    mainNav: 'Hauptnavigation',
    servers: 'Server',
    apps: 'Apps und Spiele',
    network: 'Netzwerk und Web',
    home: 'Zuhause',
    tools: 'Werkzeuge',
    general: 'Allgemein',
  },
});
