import {
  haOwnerSchema,
  oneClickInstallSchema,
  oneClickPasswordSchema,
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
import { tr } from '../i18n/dict.js';
import { trList, trRecord } from '../i18n/record.js';
import { oneClickDict } from '../pages/apps/i18n.js';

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

export const PHASE_TEXT: Readonly<Record<OneClickPhase, string>> = trRecord(oneClickDict, {
  installing: 'phInstalling',
  starting: 'phStarting',
  connecting: 'phConnecting',
  connected: 'phConnected',
  guided: 'phGuided',
  manual: 'phManual',
  error: 'phError',
});

/** What the connected integration is called in the settings. */
export const TARGET_TEXT: Readonly<Record<OneClickKind, string>> = trRecord(oneClickDict, {
  homeassistant: 'tgHa',
  pihole: 'tgPihole',
  adguard: 'tgAdguard',
  uptimekuma: 'tgKuma',
  ntfy: 'tgNtfy',
});

/**
 * FRITZ!Box: the Zentrale never changes the router's DNS. Menu path of FRITZ!OS
 * 7.5x/8.x (Heimnetz → Netzwerk → Netzwerkeinstellungen).
 */
export const FRITZ_DNS_STEPS: readonly string[] = trList(oneClickDict, [
  'fritz1',
  'fritz2',
  'fritz3',
  'fritz4',
  'fritz5',
  'fritz6',
]);

/** HACS: the official install is a script inside the container, so only the guide. */
export const HACS_STEPS: readonly string[] = trList(oneClickDict, ['hacs1', 'hacs2', 'hacs3']);

export const BTICINO_STEPS: readonly string[] = trList(oneClickDict, ['bt1', 'bt2', 'bt3', 'bt4']);

export const KUMA_STEPS: readonly string[] = trList(oneClickDict, ['kuma1', 'kuma2', 'kuma3']);

export const NTFY_STEPS: readonly string[] = trList(oneClickDict, ['ntfy1', 'ntfy2', 'ntfy3']);

export const HA_MANUAL_STEPS: readonly string[] = trList(oneClickDict, ['ha1', 'ha2', 'ha3']);

export const DNS_MANUAL_STEPS: readonly string[] = trList(oneClickDict, ['dns1', 'dns2']);

/** Shown when a fresh install was already set up (someone else in the tailnet?). */
export function manualWarning(): string {
  return tr(oneClickDict)('manualWarning');
}

/** A web port in 1024-65535 (digits only), like the install schema. */
/**
 * Home Assistant login names are lower case only. Typing "Alex" becomes "alex",
 * so the wizard never blocks on a capital letter.
 */
export function normalizeHaUsername(v: string): string {
  return v.toLowerCase();
}

/** Why a Home Assistant user name is refused (dictionary key), or null when it is fine. */
export function haUsernameProblem(
  v: string,
): 'usernameRequired' | 'usernameChars' | 'usernameLong' | null {
  const u = v.trim();
  if (u === '') return 'usernameRequired';
  if (u.length > 40) return 'usernameLong';
  return haOwnerSchema.shape.username.safeParse(u).success ? null : 'usernameChars';
}

/** Why a self-chosen app password is refused (dictionary key), or null when it is fine. */
export function oneClickPasswordProblem(v: string): 'tooShort' | 'pwLong' | 'pwChars' | null {
  if (v.length < 16) return 'tooShort';
  if (v.length > 128) return 'pwLong';
  return oneClickPasswordSchema.safeParse(v).success ? null : 'pwChars';
}

export function validPort(v: string): boolean {
  if (!/^\d{1,5}$/.test(v)) return false;
  const n = Number(v);
  return n >= 1024 && n <= 65535;
}
