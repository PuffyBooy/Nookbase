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
import { useEffect } from 'react';
import { api } from './api.js';
import { setInstanceTheme } from './theme.js';
import { useAuthState } from './useAuthState.js';
import { setInstallLanguage } from '../i18n/lang.js';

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

/** Applies language, accent and default theme of the installation to the page. */
export function applyPublicUi(ui: PublicAppearance | undefined): void {
  if (!ui) return;
  setInstallLanguage(ui.language);
  if (ui.accent === 'amber') delete document.documentElement.dataset.accent;
  else document.documentElement.dataset.accent = ui.accent;
  setInstanceTheme(ui.theme);
}

/** Keeps the page in line with the auth state (mounted once in App). */
export function InstanceUiSync(): null {
  const state = useAuthState();
  const ui = state.data?.ui;
  useEffect(() => applyPublicUi(ui), [ui]);
  return null;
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
