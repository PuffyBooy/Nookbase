import {
  oneClickInstallSchema,
  oneClickResponseSchema,
  oneClickSecretsResponseSchema,
  type OneClickInstall,
  type OneClickInstallRequest,
  type OneClickKind,
  type OneClickPhase,
  type OneClickResponse,
  type OneClickSecretsResponse,
} from '@hz/shared';
import type { Status } from '@hz/ui';
import { api } from './api.js';

/** M34 "Alles per Klick installieren" (packages/shared/src/api/oneclick.ts). */

export type { OneClickInstall, OneClickKind, OneClickResponse };

export const oneClickKey = ['apps', 'oneclick'] as const;
const enc = encodeURIComponent;

export function fetchOneClick(signal?: AbortSignal): Promise<OneClickResponse> {
  return api('/api/apps/oneclick', { schema: oneClickResponseSchema, signal });
}

/** Step-up (api() asks). 202. */
export function installOneClick(
  kind: OneClickKind,
  body: OneClickInstallRequest,
): Promise<OneClickInstall> {
  return api(`/api/apps/oneclick/${enc(kind)}`, {
    method: 'POST',
    body,
    schema: oneClickInstallSchema,
  });
}

/** Step-up. Kuma: with the API key; others: try again. */
export function connectOneClick(id: string, apiKey?: string): Promise<OneClickInstall> {
  return api(`/api/apps/oneclick/installs/${enc(id)}/connect`, {
    method: 'POST',
    body: apiKey === undefined ? {} : { apiKey },
    schema: oneClickInstallSchema,
  });
}

/** Step-up, audited. */
export function fetchOneClickSecrets(id: string): Promise<OneClickSecretsResponse> {
  return api(`/api/apps/oneclick/installs/${enc(id)}/secrets`, {
    schema: oneClickSecretsResponseSchema,
  });
}

/** Status with form and text (never colour alone). */
export const PHASE_STATUS: Record<OneClickPhase, Status> = {
  installing: 'busy',
  starting: 'busy',
  connecting: 'busy',
  connected: 'ok',
  guided: 'warn',
  manual: 'warn',
  error: 'crit',
};

export const PHASE_TEXT: Record<OneClickPhase, string> = {
  installing: 'Wird installiert …',
  starting: 'Startet, wartet auf Antwort …',
  connecting: 'Wird verbunden …',
  connected: 'Verbunden',
  guided: 'Dein Schritt fehlt noch',
  manual: 'War schon eingerichtet, bitte von Hand verbinden',
  error: 'Fehler',
};

/** What the connected integration is called in the settings. */
export const TARGET_TEXT: Record<OneClickKind, string> = {
  homeassistant: 'Home Assistant',
  pihole: 'DNS-Filter (Pi-hole)',
  adguard: 'DNS-Filter (AdGuard Home)',
  uptimekuma: 'Uptime Kuma',
  ntfy: 'Meldungskanal ntfy',
};

/**
 * FRITZ!Box: the Zentrale never changes the router's DNS. Menu path of FRITZ!OS
 * 7.5x/8.x (Heimnetz → Netzwerk → Netzwerkeinstellungen).
 */
export const FRITZ_DNS_STEPS: readonly string[] = [
  'In der FRITZ!Box anmelden (http://fritz.box).',
  'Heimnetz → Netzwerk → Reiter „Netzwerkeinstellungen“.',
  'Unten „weitere Einstellungen“ aufklappen, dann „IPv4-Einstellungen“.',
  'Bei „Lokaler DNS-Server“ die Heimnetz-IP dieses Servers eintragen und „OK“.',
  'Für IPv6: „IPv6-Einstellungen“ → „DNSv6-Server im Heimnetz“ → „Lokaler DNSv6-Server“ ebenso.',
  'Geräte holen die neue Adresse beim nächsten Verbinden (WLAN kurz aus und ein).',
];

/** HACS: the official install is a script inside the container, so only the guide. */
export const HACS_STEPS: readonly string[] = [
  'Optional. HACS ist ein Community-Store für Home Assistant und nicht offiziell geprüft.',
  'Die offizielle Installation läuft als Skript im Container (Anleitung auf hacs.xyz → „Download HACS“ → „Container“). Die Zentrale führt keine beliebigen Befehle aus, daher hier nur die Anleitung.',
  'Danach Home Assistant neu starten, dann Einstellungen → Geräte & Dienste → „Integration hinzufügen“ → „HACS“ und mit dem GitHub-Konto bestätigen.',
];

export const BTICINO_STEPS: readonly string[] = [
  'Optional, für die Tür (Modul Tür, M31). Braucht HACS.',
  'In HACS nach „BTicino Intercom“ suchen und herunterladen, dann Home Assistant neu starten.',
  'Einstellungen → Geräte & Dienste → „Integration hinzufügen“ → „BTicino Intercom“ und mit dem BTicino/Netatmo-Konto anmelden.',
  'Danach in der Zentrale unter Einstellungen → Home Assistant die Klingel und den Türöffner wählen.',
];

export const KUMA_STEPS: readonly string[] = [
  'Uptime Kuma öffnen und das Admin-Konto anlegen (Datenbank: SQLite).',
  'Einstellungen → API-Schlüssel → „API-Schlüssel hinzufügen“, Name „Homelab-Zentrale“, ohne Ablauf.',
  'Den Schlüssel unten einfügen. Die Adresse setzt die Zentrale selbst.',
];

export const NTFY_STEPS: readonly string[] = [
  'Zugriff ist ab Werk gesperrt. Unter Docker → Container „ntfy“ → Konsole: ntfy user add --role=admin zentrale',
  'Token anlegen: ntfy token add zentrale (Ausgabe kopieren).',
  'Einstellungen → Meldungskanäle → ntfy: Server = Adresse unten, Thema frei wählen, Token einfügen, „Test“.',
];

export const HA_MANUAL_STEPS: readonly string[] = [
  'Home Assistant öffnen und mit deinem bestehenden Konto anmelden.',
  'Profil → Sicherheit → „Langlebige Zugangstoken“ → „Token erstellen“.',
  'In der Zentrale unter Einstellungen → Home Assistant Adresse und Token eintragen.',
];

export const DNS_MANUAL_STEPS: readonly string[] = [
  'Die App war schon eingerichtet; die Zentrale hat nichts überschrieben.',
  'Einstellungen → DNS-Filter: Adresse unten, Variante und Passwort eintragen.',
];

/** Shown when a fresh install was already set up (someone else in the tailnet?). */
export const MANUAL_WARNING =
  'Die Zentrale hat nichts überschrieben. Wenn du das nicht selbst warst: App mit Daten entfernen und neu installieren.';

/** A web port in 1024-65535 (digits only), like the install schema. */
export function validPort(v: string): boolean {
  if (!/^\d{1,5}$/.test(v)) return false;
  const n = Number(v);
  return n >= 1024 && n <= 65535;
}
