import { z } from 'zod';

/**
 * M42: per-installation look and language (setup wizard, Einstellungen → Darstellung).
 * Everything lives in the settings table (no migration):
 *
 * - `appearance` (JSON, AppearanceStored): name, accent, theme, language, start layout,
 *   wizard state.
 * - `appearance.logo` (JSON { mime, base64, version }): the uploaded logo, PNG or WebP
 *   only (no SVG: it can carry script), at most LOGO_MAX_BYTES and LOGO_MAX_SIDE px.
 *
 * Routes (admin session; GET /api/auth/state carries the public subset):
 * - GET    /api/settings/appearance -> AppearanceResponse
 * - PUT    /api/settings/appearance AppearanceUpdateRequest -> AppearanceResponse
 * - PUT    /api/settings/appearance/logo  raw body, Content-Type image/png|image/webp
 *          -> AppearanceResponse. 413 too large, 415 other type, 400 invalid_input when
 *          the bytes do not match the type or the image is too big.
 * - GET    /api/settings/appearance/logo -> the stored image (nosniff, CSP sandbox),
 *          404 not_found without one.
 * - DELETE /api/settings/appearance/logo -> AppearanceResponse
 *
 * The wizard switches modules through the existing PUT /api/settings/modules (its
 * step-up rules stay as they are).
 *
 * Language of an installation: the stored value, else HZ_DEFAULT_LANGUAGE, else
 * DEFAULT_LANGUAGE. An installation whose admin existed before M42 gets `de` stored
 * once at start (so it does not flip to English) and its wizard counts as done.
 */

export const LANGUAGES = ['en', 'de'] as const;
export const languageSchema = z.enum(LANGUAGES);
export type Language = z.infer<typeof languageSchema>;
/** New installations start in English (M42). */
export const DEFAULT_LANGUAGE: Language = 'en';

/**
 * Accent presets. Each one has its values per theme in design/tokens.css
 * (`[data-accent=…]`), checked for contrast by a test. No free colour input: a free
 * colour could break contrast or look like a status colour.
 */
export const ACCENTS = ['amber', 'violet', 'rose'] as const;
export const accentSchema = z.enum(ACCENTS);
export type Accent = z.infer<typeof accentSchema>;

export const INSTANCE_THEMES = ['dark', 'light', 'wall'] as const;
export const instanceThemeSchema = z.enum(INSTANCE_THEMES);
export type InstanceTheme = z.infer<typeof instanceThemeSchema>;

/** Start page presets (order and choice of existing overview tiles, apps/web). */
export const START_LAYOUTS = ['standard', 'compact', 'games', 'home'] as const;
export const startLayoutSchema = z.enum(START_LAYOUTS);
export type StartLayout = z.infer<typeof startLayoutSchema>;

export const INSTANCE_NAME_MAX = 40;
/**
 * Shown in the nav, the brand and the document title. Letters, digits, spaces and a
 * few punctuation marks only: no `<`, `>`, quotes, backslash, slash or control
 * characters. React escapes anyway; this keeps the name harmless in every other
 * context too (title, audit, exports).
 */
export const INSTANCE_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._'&()+-]*$/u;
export const instanceNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(INSTANCE_NAME_MAX)
  .regex(INSTANCE_NAME_RE);

export const wizardStateSchema = z.enum(['pending', 'done', 'skipped']);
export type WizardState = z.infer<typeof wizardStateSchema>;

export const LOGO_MAX_BYTES = 256 * 1024;
/** Largest width and height of an uploaded logo, in pixels. */
export const LOGO_MAX_SIDE = 1024;
export const LOGO_MIME_TYPES = ['image/png', 'image/webp'] as const;
export const logoMimeSchema = z.enum(LOGO_MIME_TYPES);
export type LogoMime = z.infer<typeof logoMimeSchema>;
export const APPEARANCE_LOGO_PATH = '/api/settings/appearance/logo';

/** Stored value of the `appearance` setting. Missing fields fall back to defaults. */
export const appearanceStoredSchema = z.object({
  instanceName: instanceNameSchema.nullable().optional(),
  accent: accentSchema.optional(),
  theme: instanceThemeSchema.nullable().optional(),
  language: languageSchema.optional(),
  startLayout: startLayoutSchema.optional(),
  wizard: wizardStateSchema.optional(),
});
export type AppearanceStored = z.infer<typeof appearanceStoredSchema>;

export const appearanceResponseSchema = z.strictObject({
  /** null: show PRODUCT_NAME. */
  instanceName: instanceNameSchema.nullable(),
  accent: accentSchema,
  /**
   * Default theme of the installation; null follows the device (system setting). A
   * device can still pick its own with the theme button.
   */
  theme: instanceThemeSchema.nullable(),
  language: languageSchema,
  startLayout: startLayoutSchema,
  wizard: wizardStateSchema,
  /** Changes with every upload; null without a logo. Used as cache buster. */
  logoVersion: z.number().int().nonnegative().nullable(),
});
export type AppearanceResponse = z.infer<typeof appearanceResponseSchema>;

export const appearanceUpdateRequestSchema = z
  .strictObject({
    instanceName: instanceNameSchema.nullable(),
    accent: accentSchema,
    theme: instanceThemeSchema.nullable(),
    language: languageSchema,
    startLayout: startLayoutSchema,
    /** The wizard ends with done or skipped; Einstellungen can set pending again. */
    wizard: wizardStateSchema,
  })
  .partial()
  .refine((v) => Object.keys(v).length >= 1, { message: 'at least one field' });
export type AppearanceUpdateRequest = z.infer<typeof appearanceUpdateRequestSchema>;

/** Public part in GET /api/auth/state (before login too: language and colours). */
export const publicAppearanceSchema = z.strictObject({
  language: languageSchema,
  accent: accentSchema,
  theme: instanceThemeSchema.nullable(),
});
export type PublicAppearance = z.infer<typeof publicAppearanceSchema>;

// ---------------------------------------------------------------------------
// Logo validation (shared so the web app can pre-check; the core decides).

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export interface LogoInfo {
  mime: LogoMime;
  width: number;
  height: number;
}

const at = (b: Uint8Array, i: number): number => b[i] ?? 0;
const u32be = (b: Uint8Array, o: number): number =>
  ((at(b, o) << 24) | (at(b, o + 1) << 16) | (at(b, o + 2) << 8) | at(b, o + 3)) >>> 0;
const u24le = (b: Uint8Array, o: number): number =>
  at(b, o) | (at(b, o + 1) << 8) | (at(b, o + 2) << 16);
const ascii = (b: Uint8Array, o: number, n: number): string =>
  String.fromCharCode(...b.subarray(o, o + n));

/**
 * Reads type and pixel size from the bytes (magic numbers, never the file name or the
 * claimed type). PNG: signature + IHDR. WebP: RIFF/WEBP with a VP8, VP8L or VP8X chunk.
 * Null for anything else (SVG, HTML, GIF, JPEG, truncated files).
 */
export function sniffLogo(b: Uint8Array): LogoInfo | null {
  if (b.length >= 24 && PNG_SIG.every((v, i) => b[i] === v)) {
    if (ascii(b, 12, 4) !== 'IHDR') return null;
    return { mime: 'image/png', width: u32be(b, 16), height: u32be(b, 20) };
  }
  if (b.length >= 30 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') {
    const chunk = ascii(b, 12, 4);
    if (chunk === 'VP8X') {
      return { mime: 'image/webp', width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
    }
    if (chunk === 'VP8L') {
      if (at(b, 20) !== 0x2f) return null;
      const bits = (at(b, 21) | (at(b, 22) << 8) | (at(b, 23) << 16) | (at(b, 24) << 24)) >>> 0;
      return {
        mime: 'image/webp',
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1,
      };
    }
    if (chunk === 'VP8 ') {
      if (at(b, 23) !== 0x9d || at(b, 24) !== 0x01 || at(b, 25) !== 0x2a) return null;
      return {
        mime: 'image/webp',
        width: (at(b, 26) | (at(b, 27) << 8)) & 0x3fff,
        height: (at(b, 28) | (at(b, 29) << 8)) & 0x3fff,
      };
    }
  }
  return null;
}

export type LogoCheck =
  | { ok: true; info: LogoInfo }
  | { ok: false; reason: 'too_large' | 'unsupported_type' | 'invalid_image' | 'too_big_image' };

/** Full check: claimed type, byte size, magic bytes that match the claim, pixel size. */
export function checkLogo(bytes: Uint8Array, claimedMime: string): LogoCheck {
  const mime = logoMimeSchema.safeParse(claimedMime.split(';')[0]?.trim().toLowerCase());
  if (!mime.success) return { ok: false, reason: 'unsupported_type' };
  if (bytes.length > LOGO_MAX_BYTES) return { ok: false, reason: 'too_large' };
  const info = sniffLogo(bytes);
  if (!info || info.mime !== mime.data) return { ok: false, reason: 'invalid_image' };
  const { width, height } = info;
  if (width < 1 || height < 1 || width > LOGO_MAX_SIDE || height > LOGO_MAX_SIDE) {
    return { ok: false, reason: 'too_big_image' };
  }
  return { ok: true, info };
}
