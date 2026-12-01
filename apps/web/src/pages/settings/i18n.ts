import { defineDict } from '../../i18n/dict.js';

/**
 * M42: the settings shell (section nav, account, sessions, recovery codes, modules,
 * appearance). The other settings tiles keep German until part 2 translates them here.
 */
export const settingsDict = defineDict({
  en: {
    sectionsNav: 'Settings sections',
    cat_konto: 'Account and security',
    catSub_konto: 'Password, two-factor code, sessions',
    cat_darstellung: 'Appearance',
    catSub_darstellung: 'Theme, look, start page, wall mode',
    cat_module: 'Modules',
    catSub_module: 'Switch areas on and off',
    cat_server: 'Servers',
    catSub_server: 'Servers, agents, updates',
    cat_zugang: 'Network and access',
    catSub_zugang: 'Tailscale, friends, ingresses',
    cat_meldungen: 'Alerts',
    catSub_meldungen: 'Checks, push, channels',
    cat_anbindungen: 'Integrations',
    catSub_anbindungen: 'GitHub, Home Assistant, AI and more',
    cat_backup: 'Backup and storage',
    catSub_backup: 'Backups, backup target, NAS',
    sec_konto: 'Account',
    sec_darstellung: 'Appearance',
    sec_module: 'Modules',
    sec_server: 'Servers',
    sec_agents: 'Agents',
    sec_tailscale: 'Tailscale',
    sec_updates: 'Updates',
    sec_github: 'GitHub',
    sec_checks: 'Checks',
    sec_push: 'Push',
    sec_meldungskanaele: 'Alert channels',
    sec_ha: 'Home Assistant',
    sec_sprachsteuerung: 'Voice control',
    sec_anbindungen: 'Integrations',
    sec_wandmodus: 'Wall mode',
    'sec_share-gateway': 'Share gateway',
    sec_eingaenge: 'Ingresses',
    'sec_discord-bot': 'Discord bot',
    sec_ki: 'AI',
    sec_backup: 'Backup',
    integrationsText:
      'Systems on the LAN or the tailnet. Credentials are stored encrypted and never shown again. Changing them needs a code.',
    // Account
    account: 'Account',
    user: 'User',
    secondFactor: 'Second factor',
    totpActive: 'TOTP active',
    confirmation: 'Confirmation',
    validUntil: 'valid until {time}',
    noneActive: 'none active',
    pwChanged: 'Password changed.',
    othersSignedOut: 'All other sessions are signed out.',
    totpRenewed: 'TOTP set up again.',
    totpRenewedText:
      'From now on only the new entry in the app counts. All other sessions are signed out.',
    signOut: 'Sign out',
    changePassword: 'Change password',
    renewTotp: 'Set up TOTP again',
    atLeast: 'At least {min} characters.',
    pwDiffer: 'The two passwords are not the same.',
    currentWrong: 'Current password is wrong.',
    pwDialogText:
      'All other sessions are signed out afterwards. A fresh code from the app is needed.',
    currentPassword: 'Current password',
    newPassword: 'New password',
    newPasswordRepeat: 'Repeat new password',
    change: 'Change',
    cancel: 'Cancel',
    // Sessions
    sessions: 'Active sessions',
    loadingSessions: 'Loading sessions …',
    since: 'since {when} · last {ago}',
    thisSession: 'this session',
    showAllSessions: 'Show all {n}',
    mediaTitle: 'Store pictures',
    mediaText:
      'Game pictures come from Steam, app logos from the dashboard-icons project. The core loads them when they are first shown and keeps them; your browser only talks to the core. Off: generated covers only.',
    mediaOnline: 'Load pictures from the internet',
    revoke: 'Revoke',
    // Recovery
    recovery: 'Recovery codes',
    recoveryNew: 'New codes. The old ones stop working now. They are shown only now.',
    recoverySaved: 'I have saved them',
    recoveryText: 'New codes replace all previous ones. A fresh code from the app is needed.',
    regenerate: 'Generate new',
    // Modules
    modules: 'Modules',
    modulesText:
      'Switched-off modules disappear from the navigation and the overview; their polling and jobs rest. Data and settings stay. Switching on modules with credentials (GitHub, Home Assistant, the integrations, domains), modules that control from outside (Discord bot, voice control), cost money (cloud) or read bank data (finance), and scheduled tasks needs a code.',
    switchWithCode: ' Switching on needs a code.',
    loadingModules: 'Loading modules …',
  },
  de: {
    sectionsNav: 'Bereiche der Einstellungen',
    cat_konto: 'Konto und Sicherheit',
    catSub_konto: 'Passwort, Zwei-Faktor-Code, Sitzungen',
    cat_darstellung: 'Darstellung',
    catSub_darstellung: 'Theme, Look, Startseite, Wandmodus',
    cat_module: 'Module',
    catSub_module: 'Bereiche ein- und ausschalten',
    cat_server: 'Server',
    catSub_server: 'Server, Agents, Updates',
    cat_zugang: 'Netzwerk und Zugang',
    catSub_zugang: 'Tailscale, Freunde, Eingänge',
    cat_meldungen: 'Meldungen',
    catSub_meldungen: 'Checks, Push, Kanäle',
    cat_anbindungen: 'Anbindungen',
    catSub_anbindungen: 'GitHub, Home Assistant, KI und mehr',
    cat_backup: 'Backup und Speicher',
    catSub_backup: 'Sicherungen, Backup-Ziel, NAS',
    sec_konto: 'Konto',
    sec_darstellung: 'Darstellung',
    sec_module: 'Module',
    sec_server: 'Server',
    sec_agents: 'Agents',
    sec_tailscale: 'Tailscale',
    sec_updates: 'Updates',
    sec_github: 'GitHub',
    sec_checks: 'Checks',
    sec_push: 'Push',
    sec_meldungskanaele: 'Meldungskanäle',
    sec_ha: 'Home Assistant',
    sec_sprachsteuerung: 'Sprachsteuerung',
    sec_anbindungen: 'Anbindungen',
    sec_wandmodus: 'Wandmodus',
    'sec_share-gateway': 'Share-Gateway',
    sec_eingaenge: 'Eingänge',
    'sec_discord-bot': 'Discord-Bot',
    sec_ki: 'KI',
    sec_backup: 'Backup',
    integrationsText:
      'Systeme im LAN oder Tailnet. Zugangsdaten werden verschlüsselt gespeichert und nie wieder angezeigt. Ändern braucht einen Code.',
    account: 'Konto',
    user: 'Benutzer',
    secondFactor: 'Zweiter Faktor',
    totpActive: 'TOTP aktiv',
    confirmation: 'Bestätigung',
    validUntil: 'gültig bis {time}',
    noneActive: 'keine aktiv',
    pwChanged: 'Passwort geändert.',
    othersSignedOut: 'Alle anderen Sitzungen sind abgemeldet.',
    totpRenewed: 'TOTP neu eingerichtet.',
    totpRenewedText:
      'Ab jetzt gilt nur noch der neue Eintrag in der App. Alle anderen Sitzungen sind abgemeldet.',
    signOut: 'Abmelden',
    changePassword: 'Passwort ändern',
    renewTotp: 'TOTP neu einrichten',
    atLeast: 'Mindestens {min} Zeichen.',
    pwDiffer: 'Die beiden Passwörter sind nicht gleich.',
    currentWrong: 'Aktuelles Passwort stimmt nicht.',
    pwDialogText:
      'Danach sind alle anderen Sitzungen abgemeldet. Dafür ist ein frischer Code aus der App nötig.',
    currentPassword: 'Aktuelles Passwort',
    newPassword: 'Neues Passwort',
    newPasswordRepeat: 'Neues Passwort wiederholen',
    change: 'Ändern',
    cancel: 'Abbrechen',
    sessions: 'Aktive Sitzungen',
    loadingSessions: 'Lade Sitzungen …',
    since: 'seit {when} · zuletzt {ago}',
    thisSession: 'diese Sitzung',
    showAllSessions: 'Alle {n} zeigen',
    mediaTitle: 'Bilder in den Stores',
    mediaText:
      'Spielbilder kommen von Steam, App-Logos vom Projekt dashboard-icons. Die Zentrale lädt sie beim ersten Anzeigen und speichert sie; dein Browser spricht nur mit der Zentrale. Aus: nur generierte Cover.',
    mediaOnline: 'Bilder aus dem Internet laden',
    revoke: 'Widerrufen',
    recovery: 'Wiederherstellungscodes',
    recoveryNew:
      'Neue Codes. Die alten gelten ab sofort nicht mehr. Sie werden nur jetzt angezeigt.',
    recoverySaved: 'Ich habe sie gesichert',
    recoveryText:
      'Neue Codes ersetzen alle bisherigen. Dafür ist ein frischer Code aus der App nötig.',
    regenerate: 'Neu erzeugen',
    modules: 'Module',
    modulesText:
      'Ausgeschaltete Module verschwinden aus Navigation und Übersicht, ihre Abfragen und Jobs ruhen. Daten und Einstellungen bleiben erhalten. Module mit Zugangsdaten (GitHub, Home Assistant, die Anbindungen, Domains), Module, die von außen steuern (Discord-Bot, Sprachsteuerung), Geld kosten (Cloud) oder Bankdaten lesen (Finanzen), und Geplante Aufgaben einschalten braucht einen Code.',
    switchWithCode: ' Einschalten mit Code.',
    loadingModules: 'Lade Module …',
  },
});

// M42 part 2: one file per tile group, re-exported here so the dictionary test (glob over
// pages/*/i18n.ts) checks them too.
export { settingsAccessDict } from './i18n-access.js';
export { settingsAiDict } from './i18n-ai.js';
export { settingsBackupDict } from './i18n-backup.js';
export { settingsFriendsDict } from './i18n-friends.js';
export { settingsGithubDict } from './i18n-github.js';
export { settingsHaDict } from './i18n-ha.js';
export { settingsIntegrationsDict } from './i18n-integrations.js';
export { settingsMiscDict } from './i18n-misc.js';
export { settingsNasDict } from './i18n-nas.js';
export { settingsNotifyDict } from './i18n-notify.js';
export { settingsOpsDict } from './i18n-ops.js';
export { settingsServersDict } from './i18n-servers.js';
