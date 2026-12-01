import {
  appearanceResponseSchema,
  appearanceStoredSchema,
  DEFAULT_LANGUAGE,
  logoMimeSchema,
  type AppearanceResponse,
  type AppearanceStored,
  type AppearanceUpdateRequest,
  type Language,
  type LogoMime,
  type PublicAppearance,
} from '@hz/shared';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/index.js';
import { readSetting, writeSetting } from '../db/settings.js';

export const APPEARANCE_SETTING = 'appearance';
export const APPEARANCE_LOGO_SETTING = 'appearance.logo';
/** Written once at the first start of a core with M42 (see migrateLegacyInstall). */
export const APPEARANCE_MARKER_SETTING = 'appearance.m42';

const storedLogoSchema = z.object({
  mime: logoMimeSchema,
  base64: z.string().max(400_000),
  version: z.number().int().nonnegative(),
});

export interface StoredLogo {
  mime: LogoMime;
  data: Buffer;
  version: number;
}

/**
 * M42: name, colours, language, start layout and logo of this installation
 * (packages/shared/src/api/appearance.ts). Settings table only.
 */
export class AppearanceService {
  constructor(
    private readonly db: Db,
    private readonly now: Clock,
    /** HZ_DEFAULT_LANGUAGE and HZ_SETUP_WIZARD, used while nothing is stored. */
    private readonly defaults: { language: Language; wizard: boolean } = {
      language: DEFAULT_LANGUAGE,
      wizard: true,
    },
  ) {}

  /**
   * Runs once per database. An installation whose admin already existed before M42
   * keeps German (it was the only language) and is not sent through the wizard. A
   * fresh database only gets the marker, so a later restart never flips the language.
   * Once an admin exists, the effective language and wizard state are stored (see
   * pinDefaults), so a later change of HZ_DEFAULT_LANGUAGE or HZ_SETUP_WIZARD cannot
   * flip them.
   */
  migrateLegacyInstall(adminExists: boolean): void {
    if (readSetting(this.db, APPEARANCE_MARKER_SETTING) === undefined) {
      if (adminExists) {
        const stored = this.stored();
        this.write({
          ...stored,
          language: stored.language ?? 'de',
          wizard: stored.wizard ?? 'done',
        });
      }
      writeSetting(this.db, APPEARANCE_MARKER_SETTING, true, this.now());
    }
    if (adminExists) this.pinDefaults();
  }

  /**
   * Stores the effective language and wizard state where nothing is stored yet. Called
   * when the first admin is created and at every start with an admin.
   */
  pinDefaults(): void {
    const stored = this.stored();
    if (stored.language !== undefined && stored.wizard !== undefined) return;
    const effective = this.get();
    this.write({
      ...stored,
      language: stored.language ?? effective.language,
      wizard: stored.wizard ?? effective.wizard,
    });
  }

  private stored(): AppearanceStored {
    const parsed = appearanceStoredSchema.safeParse(readSetting(this.db, APPEARANCE_SETTING) ?? {});
    return parsed.success ? parsed.data : {};
  }

  private write(v: AppearanceStored): void {
    writeSetting(this.db, APPEARANCE_SETTING, v, this.now());
  }

  get(): AppearanceResponse {
    const s = this.stored();
    return appearanceResponseSchema.parse({
      instanceName: s.instanceName ?? null,
      accent: s.accent ?? 'amber',
      theme: s.theme ?? null,
      language: s.language ?? this.defaults.language,
      startLayout: s.startLayout ?? 'standard',
      wizard: s.wizard ?? (this.defaults.wizard ? 'pending' : 'skipped'),
      logoVersion: this.logoVersion(),
    });
  }

  publicPart(): PublicAppearance {
    const a = this.get();
    return { language: a.language, accent: a.accent, theme: a.theme };
  }

  /** Returns the names of the fields that changed. */
  update(patch: AppearanceUpdateRequest): string[] {
    const prev = this.stored();
    const next: AppearanceStored = { ...prev };
    const changed: string[] = [];
    for (const [k, v] of Object.entries(patch) as [keyof AppearanceStored, unknown][]) {
      if (v === undefined) continue;
      if (prev[k] !== v) changed.push(k);
      (next as Record<string, unknown>)[k] = v;
    }
    if (changed.length > 0) this.write(next);
    return changed;
  }

  private logoRow(): z.infer<typeof storedLogoSchema> | null {
    const parsed = storedLogoSchema.safeParse(readSetting(this.db, APPEARANCE_LOGO_SETTING));
    return parsed.success ? parsed.data : null;
  }

  logoVersion(): number | null {
    return this.logoRow()?.version ?? null;
  }

  logo(): StoredLogo | null {
    const row = this.logoRow();
    if (!row) return null;
    return { mime: row.mime, data: Buffer.from(row.base64, 'base64'), version: row.version };
  }

  /** The bytes must have passed checkLogo() already. */
  setLogo(mime: LogoMime, data: Buffer): void {
    const version = Math.max((this.logoVersion() ?? 0) + 1, Math.floor(this.now() / 1000));
    writeSetting(
      this.db,
      APPEARANCE_LOGO_SETTING,
      { mime, base64: data.toString('base64'), version },
      this.now(),
    );
  }

  removeLogo(): boolean {
    if (!this.logoRow()) return false;
    writeSetting(this.db, APPEARANCE_LOGO_SETTING, null, this.now());
    return true;
  }
}
