import {
  caCertSchema,
  integrationCertProbeSchema,
  integrationSecretSchema,
  integrationSettingsSchema,
  integrationUrlSchema,
  okResponseSchema,
  proxmoxTokenIdSchema,
  urlOrigin,
  type DnsFilterVariant,
  type IntegrationCertProbe,
  type IntegrationId,
  type IntegrationSettings,
  type IntegrationSettingsRequest,
} from '@hz/shared';
import { useQuery } from '@tanstack/react-query';
import type { IconName, Status } from '@hz/ui';
import { api } from './api.js';
import { formatAgo, formatWhen } from './format.js';
import { tr } from '../i18n/dict.js';
import { trLabels } from './labels.js';
import { settingsIntegrationsDict } from '../pages/settings/i18n-integrations.js';

const it = tr(settingsIntegrationsDict);

/**
 * Einstellungen → Anbindungen (SPEC 16, packages/shared/src/api/integrations.ts).
 * One settings object per integration; the secret is write-only (`secretSet`).
 * Changing url, username, secret, CA or variant needs step-up: api() asks and retries.
 */

export const integrationSettingsKey = (id: IntegrationId) =>
  ['integration', id, 'settings'] as const;

export function fetchIntegrationSettings(
  id: IntegrationId,
  signal?: AbortSignal,
): Promise<IntegrationSettings> {
  return api(`/api/${id}/settings`, { schema: integrationSettingsSchema, signal });
}

export function saveIntegrationSettings(
  id: IntegrationId,
  body: IntegrationSettingsRequest,
): Promise<IntegrationSettings> {
  return api(`/api/${id}/settings`, { method: 'PUT', body, schema: integrationSettingsSchema });
}

/** Forgets url, secret and CA (step-up). */
export async function deleteIntegrationSettings(id: IntegrationId): Promise<void> {
  await api(`/api/${id}/settings`, { method: 'DELETE', schema: okResponseSchema });
}

/** Runs one request now and answers the fresh status. */
export function testIntegration(id: IntegrationId): Promise<IntegrationSettings> {
  return api(`/api/${id}/test`, { method: 'POST', schema: integrationSettingsSchema });
}

/** Reads the certificate the server presents now (nothing is stored or sent). */
export function probeIntegrationCert(id: IntegrationId): Promise<IntegrationCertProbe> {
  return api(`/api/${id}/cert/probe`, {
    method: 'POST',
    body: {},
    schema: integrationCertProbeSchema,
  });
}

/** Pins the certificate the admin confirmed (step-up: api() asks and retries). */
export function trustIntegrationCert(
  id: IntegrationId,
  fingerprint: string,
): Promise<IntegrationSettings> {
  return api(`/api/${id}/cert/trust`, {
    method: 'POST',
    body: { fingerprint },
    schema: integrationSettingsSchema,
  });
}

/** TLS errors where showing and pinning the certificate helps. */
const CERT_ERRORS = new Set([
  'TLS-Fehler (Zertifikat prüfen)',
  'Zertifikat hat sich geändert, bitte neu bestätigen',
]);

/** "Zertifikat anzeigen" makes sense: https and a TLS problem, or a pin to look at. */
export function certTrustOffered(s: IntegrationSettings): boolean {
  if (s.url === null || !s.url.startsWith('https:')) return false;
  return s.certPin !== null || (s.error !== null && CERT_ERRORS.has(s.error));
}

/** "AB:CD:…:EF" in four lines of eight pairs, easier to compare. */
export function fingerprintLines(fp: string): string[] {
  const pairs = fp.split(':');
  const out: string[] = [];
  for (let i = 0; i < pairs.length; i += 8) out.push(pairs.slice(i, i + 8).join(':'));
  return out;
}

/** Where the admin finds the fingerprint on the device itself. */
export const CERT_COMPARE_HINT: Record<IntegrationId, string> = trLabels(settingsIntegrationsDict, {
  fritzbox: 'cmpFritzbox',
  proxmox: 'cmpProxmox',
  dnsfilter: 'cmpDnsfilter',
  uptimekuma: 'cmpUptimekuma',
});

// ---------------------------------------------------------------------------
// Labels

export const INTEGRATION_TITLE: Record<IntegrationId, string> = trLabels(settingsIntegrationsDict, {
  proxmox: 'titleProxmox',
  dnsfilter: 'titleDnsfilter',
  fritzbox: 'titleFritzbox',
  uptimekuma: 'titleUptimekuma',
});

export const INTEGRATION_ICON: Record<IntegrationId, IconName> = {
  proxmox: 'cloud',
  dnsfilter: 'lock',
  fritzbox: 'wifi',
  uptimekuma: 'globe',
};

export const URL_PLACEHOLDER: Record<IntegrationId, string> = {
  proxmox: 'https://pve.lan:8006',
  dnsfilter: 'http://192.168.1.2',
  fritzbox: 'http://192.168.178.1:49000',
  uptimekuma: 'http://192.168.1.20:3001',
};

export const VARIANT_LABEL: Record<DnsFilterVariant, string> = {
  pihole: 'Pi-hole v6',
  adguard: 'AdGuard Home',
};

/** Label of the user name field, or null when the integration has none. */
export function usernameLabel(id: IntegrationId, variant: DnsFilterVariant | null): string | null {
  if (id === 'proxmox') return it('userProxmox');
  if (id === 'fritzbox') return it('user');
  if (id === 'dnsfilter' && variant === 'adguard') return it('user');
  return null;
}

export function secretLabel(id: IntegrationId, variant: DnsFilterVariant | null): string {
  if (id === 'proxmox') return it('secretProxmox');
  if (id === 'uptimekuma') return it('secretKuma');
  if (id === 'dnsfilter' && variant !== 'adguard') return it('secretAppPw');
  return it('secretPw');
}

export const SECRET_HINT: Record<IntegrationId, string> = trLabels(settingsIntegrationsDict, {
  proxmox: 'hintProxmox',
  dnsfilter: 'hintDnsfilter',
  fritzbox: 'hintFritzbox',
  uptimekuma: 'hintUptimekuma',
});

/** Read where it is shown, so it follows the language. */
export function urlNote(): string {
  return it('urlNote');
}

// ---------------------------------------------------------------------------
// Status

export function integrationTileStatus(s: IntegrationSettings | undefined): Status | undefined {
  if (!s) return undefined;
  if (s.status === 'ok') return 'ok';
  if (s.status === 'error') return 'warn';
  return 'off';
}

/** Proxmox (token id) and AdGuard need a user name; FRITZ!Box may go without one. */
export function usernameRequired(id: IntegrationId, variant: DnsFilterVariant | null): boolean {
  return id === 'proxmox' || (id === 'dnsfilter' && variant === 'adguard');
}

/**
 * URL and secret (and the user name where needed) are stored. The core reports `off`
 * also for a set-up integration that never answered yet, so `status` alone is not enough.
 */
export function isIntegrationConfigured(id: IntegrationId, s: IntegrationSettings): boolean {
  if (s.url === null || !s.secretSet) return false;
  return !usernameRequired(id, s.variant) || s.username !== null;
}

/** "OK", "Fehler: Zeitüberschreitung", "noch nicht geprüft", "nicht eingerichtet". */
export function integrationStatusText(s: IntegrationSettings): string {
  if (s.status === 'ok') return 'OK';
  if (s.status === 'error') return it('errorWith', { error: s.error ?? it('unknown') });
  return s.url !== null && s.secretSet ? it('notChecked') : it('notSetUp');
}

/** "zuletzt OK 23:04 · vor 4 Min" or "noch nie". */
export function lastOkText(s: IntegrationSettings, now: Date = new Date()): string {
  if (!s.lastOkAt) return it('never');
  const d = new Date(s.lastOkAt);
  return `${formatWhen(d, now)} · ${formatAgo(d, now)}`;
}

// ---------------------------------------------------------------------------
// Form

export interface IntegrationForm {
  url: string;
  username: string;
  secret: string;
  caCert: string;
  /** Remove the stored CA (only shown while caSet). */
  removeCa: boolean;
  variant: DnsFilterVariant;
}

export type IntegrationFormErrors = Partial<
  Record<'url' | 'username' | 'secret' | 'caCert', string>
>;

export function integrationToForm(s: IntegrationSettings): IntegrationForm {
  return {
    url: s.url ?? '',
    username: s.username ?? '',
    secret: '',
    caCert: '',
    removeCa: false,
    variant: s.variant ?? 'pihole',
  };
}

const PLAIN_USER_RE = /^[A-Za-z0-9._@-]{1,64}$/;

/**
 * Builds the PUT body from the form: only fields that changed. Errors in German, per
 * field. When the URL origin changes the core drops the stored secret, so a new one is
 * required in the same request (a token is never sent to a host it was not entered for).
 */
export function buildIntegrationPatch(
  id: IntegrationId,
  s: IntegrationSettings,
  f: IntegrationForm,
): { patch: IntegrationSettingsRequest; errors: IntegrationFormErrors } {
  const patch: IntegrationSettingsRequest = {};
  const errors: IntegrationFormErrors = {};

  const variant = id === 'dnsfilter' ? f.variant : null;
  if (id === 'dnsfilter' && f.variant !== s.variant) patch.variant = f.variant;

  const url = f.url.trim();
  const urlChanged = url !== (s.url ?? '');
  if (urlChanged) {
    if (!url) errors.url = it('urlMissing', { example: URL_PLACEHOLDER[id] });
    else if (!integrationUrlSchema.safeParse(url).success) errors.url = it('urlInvalid');
    else patch.url = url;
  }

  const userLabel = usernameLabel(id, variant);
  if (userLabel) {
    const u = f.username.trim();
    if (u !== (s.username ?? '')) {
      if (!u && !usernameRequired(id, variant)) patch.username = null;
      else if (!u) errors.username = it('missing', { label: userLabel.split(' (')[0] ?? '' });
      else if (id === 'proxmox' && !proxmoxTokenIdSchema.safeParse(u).success)
        errors.username = it('proxmoxFormat');
      else if (id !== 'proxmox' && !PLAIN_USER_RE.test(u)) errors.username = it('plainUser');
      else patch.username = u;
    } else if (!u && usernameRequired(id, variant) && (url || s.url)) {
      errors.username = it('missing', { label: userLabel.split(' (')[0] ?? '' });
    }
  } else if (s.username !== null && id === 'dnsfilter') {
    // Pi-hole has only a password.
    patch.username = null;
  }

  const secret = f.secret;
  const originChanged =
    urlChanged &&
    !!s.url &&
    !!url &&
    urlOrigin(url) !== null &&
    urlOrigin(url) !== urlOrigin(s.url);
  if (secret) {
    if (!integrationSecretSchema.safeParse(secret).success) errors.secret = it('printable');
    else patch.secret = secret;
  } else if (originChanged && s.secretSet) {
    errors.secret = it('newAddress');
  } else if (!s.secretSet && (url || s.url)) {
    errors.secret = it('missing', { label: secretLabel(id, variant) });
  }
  if (!url && !s.url && (secret || f.username.trim())) {
    errors.url = it('urlMissing', { example: URL_PLACEHOLDER[id] });
  }

  const ca = f.caCert.trim();
  if (ca) {
    if (!caCertSchema.safeParse(ca).success) errors.caCert = it('pemExpected');
    else patch.caCert = ca;
  } else if (f.removeCa && s.caSet) {
    patch.caCert = null;
  }

  return { patch, errors };
}

export function hasErrors(errors: object): boolean {
  return Object.keys(errors).length > 0;
}

/** Settings of one integration; `ready` once it has URL and secret (status not `off`). */
export function useIntegrationSettings(id: IntegrationId, enabled = true) {
  const q = useQuery({
    queryKey: integrationSettingsKey(id),
    queryFn: ({ signal }) => fetchIntegrationSettings(id, signal),
    enabled,
    staleTime: 30_000,
  });
  return {
    query: q,
    /** null while unknown. */
    configured: q.data ? isIntegrationConfigured(id, q.data) : null,
  };
}
