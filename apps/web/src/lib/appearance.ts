import {
  APPEARANCE_LOGO_PATH,
  appearanceResponseSchema,
  PRODUCT_NAME,
  PRODUCT_SHORT_NAME,
  type AppearanceResponse,
  type AppearanceUpdateRequest,
  type AuthState,
  type LogoMime,
  type PublicAppearance,
  type StartLayout,
} from '@hz/shared';
import { createElement, useEffect, type ReactElement } from 'react';
import { useLocation } from 'react-router';
import { api } from './api.js';
import { setInstanceTheme } from './theme.js';
import { useAuthState } from './useAuthState.js';
import { previewLanguage, setInstallLanguage } from '../i18n/lang.js';

/** M42: look, name and language of the installation (packages/shared/src/api/appearance.ts). */

export const appearanceKey = ['settings', 'appearance'] as const;

export function fetchAppearance(signal?: AbortSignal): Promise<AppearanceResponse> {
  return api('/api/settings/appearance', { schema: appearanceResponseSchema, signal });
}

export function saveAppearance(body: AppearanceUpdateRequest): Promise<AppearanceResponse> {
  return api('/api/settings/appearance', {
    method: 'PUT',
    body,
    schema: appearanceResponseSchema,
  });
}

export function uploadLogo(file: Blob, mime: LogoMime): Promise<AppearanceResponse> {
  return api(APPEARANCE_LOGO_PATH, {
    method: 'PUT',
    raw: { contentType: mime, data: file },
    schema: appearanceResponseSchema,
  });
}

export function removeLogo(): Promise<AppearanceResponse> {
  return api(APPEARANCE_LOGO_PATH, { method: 'DELETE', schema: appearanceResponseSchema });
}

/** Same-origin URL of the logo with a cache buster, or null. */
export function logoUrl(version: number | null | undefined): string | null {
  return version == null ? null : `${APPEARANCE_LOGO_PATH}?v=${String(version)}`;
}

/** Saved look of the installation and the wizard's unsaved preview on top of it. */
let saved: PublicAppearance | undefined;
let preview: PublicAppearance | null = null;

function applyLook(): void {
  const look = preview ?? saved;
  if (!look) return;
  if (look.accent === 'amber') delete document.documentElement.dataset.accent;
  else document.documentElement.dataset.accent = look.accent;
  setInstanceTheme(look.theme);
}

/** Applies language, accent and default theme of the installation to the page. */
export function applyPublicUi(ui: PublicAppearance | undefined): void {
  if (!ui) return;
  saved = ui;
  setInstallLanguage(ui.language);
  applyLook();
}

/**
 * Setup wizard: shows accent, theme and language before they are saved, without
 * touching the stored language cache. The language is previewed only once the admin
 * picked one (`withLanguage`), so a device's own language stays until then. null ends
 * the preview and the saved look returns.
 */
export function previewPublicUi(ui: PublicAppearance | null, withLanguage = true): void {
  preview = ui;
  previewLanguage(ui && withLanguage ? ui.language : null);
  applyLook();
}

/** Keeps the page in line with the auth state (mounted once in App). */
/**
 * Pages that run without the admin app: the wall tablet (only the wall cookie, talks to
 * /api/wall/* only) and the dev gallery (no core behind it). They never load the auth state.
 */
const STANDALONE_PATHS = ['/wall', '/dev/ui'];

export function isStandalonePath(pathname: string): boolean {
  return STANDALONE_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

function SyncFromAuthState(): null {
  const state = useAuthState();
  const ui = state.data?.ui;
  useEffect(() => applyPublicUi(ui), [ui]);
  return null;
}

export function InstanceUiSync(): ReactElement | null {
  const { pathname } = useLocation();
  return isStandalonePath(pathname) ? null : createElement(SyncFromAuthState);
}

export interface InstanceName {
  /** Instance name or the product name: document title, brand. */
  full: string;
  /** Nav rail title (lower case like the brand mark). */
  short: string;
}

export function instanceNameOf(state: AuthState | undefined): InstanceName {
  const name = state?.appearance?.instanceName ?? null;
  return name === null
    ? { full: PRODUCT_NAME, short: PRODUCT_SHORT_NAME }
    : { full: name, short: name };
}

export function useInstanceName(): InstanceName {
  return instanceNameOf(useAuthState().data);
}

export function useStartLayout(): StartLayout {
  return useAuthState().data?.appearance?.startLayout ?? 'standard';
}
