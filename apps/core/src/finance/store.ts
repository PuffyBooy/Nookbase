import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  caCertSchema,
  financeErrorSchema,
  integrationUrlSchema,
  urlOrigin,
  type FinanceError,
  type FinanceService,
  type FinanceServiceSettings,
  type FinanceSettingsUpdate,
} from '@hz/shared';
import type { Clock } from '../clock.js';
import { DecryptError, type SecretBox } from '../crypto.js';
import type { Db } from '../db/index.js';
import { settings as settingsTable } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';

const storedSchema = z.object({
  url: integrationUrlSchema.nullable().catch(null),
  caCert: caCertSchema.nullable().catch(null),
});
type Stored = z.infer<typeof storedSchema>;

const statusSchema = z.object({
  lastOkAt: z.number().int().nullable().catch(null),
  lastError: financeErrorSchema.nullable().catch(null),
});
type Status = z.infer<typeof statusSchema>;

export interface ServiceConfig {
  url: string;
  ca: string | null;
  token: string;
}

export interface ServiceUpdateResult {
  urlChanged: boolean;
  tokenChanged: boolean;
  /** Origin changed (or URL set/removed) without a new token: the old one is gone. */
  tokenDropped: boolean;
  caChanged: boolean;
}

type ServiceUpdate = NonNullable<FinanceSettingsUpdate['firefly']>;

/**
 * Settings of one finance service in `settings`:
 * `finance.<svc>.settings` (url, CA), `finance.<svc>.token` (AES-256-GCM, AAD
 * `settings.finance.<svc>.token`) and `finance.<svc>.status` (last poll).
 */
export class FinanceStore {
  private readonly settingsKey: string;
  private readonly tokenKey: string;
  private readonly tokenAad: string;
  private readonly statusKey: string;

  constructor(
    readonly service: FinanceService,
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly now: Clock,
  ) {
    this.settingsKey = `finance.${service}.settings`;
    this.tokenKey = `finance.${service}.token`;
    this.tokenAad = `settings.finance.${service}.token`;
    this.statusKey = `finance.${service}.status`;
  }

  private stored(): Stored {
    const p = storedSchema.safeParse(readSetting(this.db, this.settingsKey) ?? {});
    return p.success ? p.data : { url: null, caCert: null };
  }

  private status(): Status {
    const p = statusSchema.safeParse(readSetting(this.db, this.statusKey) ?? {});
    return p.success ? p.data : { lastOkAt: null, lastError: null };
  }

  tokenSet(): boolean {
    return typeof readSetting(this.db, this.tokenKey) === 'string';
  }

  private token(): string | null {
    const enc = readSetting(this.db, this.tokenKey);
    if (typeof enc !== 'string') return null;
    try {
      return this.box.decrypt(enc, this.tokenAad);
    } catch (err) {
      if (err instanceof DecryptError) return null;
      throw err;
    }
  }

  /** URL and readable token, or null (not configured). */
  config(): ServiceConfig | null {
    const s = this.stored();
    if (s.url === null) return null;
    const token = this.token();
    if (token === null) return null;
    return { url: s.url, ca: s.caCert, token };
  }

  view(): FinanceServiceSettings {
    const s = this.stored();
    const st = this.status();
    return {
      url: s.url,
      tokenSet: this.tokenSet(),
      caCertSet: s.caCert !== null,
      lastOkAt: st.lastOkAt,
      lastError: st.lastError,
    };
  }

  markResult(error: FinanceError | null): void {
    const now = this.now();
    const prev = this.status();
    writeSetting(
      this.db,
      this.statusKey,
      { lastOkAt: error === null ? now : prev.lastOkAt, lastError: error },
      now,
    );
  }

  update(body: ServiceUpdate): ServiceUpdateResult {
    const prev = this.stored();
    const next: Stored = {
      url: body.url === undefined ? prev.url : body.url,
      caCert: body.caCert === undefined ? prev.caCert : body.caCert,
    };
    const now = this.now();
    writeSetting(this.db, this.settingsKey, next, now);
    const originChanged =
      (prev.url === null ? null : urlOrigin(prev.url)) !==
      (next.url === null ? null : urlOrigin(next.url));
    let tokenDropped = false;
    if (body.token !== undefined) {
      writeSetting(this.db, this.tokenKey, this.box.encrypt(body.token, this.tokenAad), now);
    } else if (originChanged && this.tokenSet()) {
      // Never send a token to a host it was not entered for.
      this.deleteKey(this.tokenKey);
      tokenDropped = true;
    }
    if (next.url !== prev.url) this.deleteKey(this.statusKey);
    return {
      urlChanged: next.url !== prev.url,
      tokenChanged: body.token !== undefined,
      tokenDropped,
      caChanged: next.caCert !== prev.caCert,
    };
  }

  clear(): void {
    for (const k of [this.settingsKey, this.tokenKey, this.statusKey]) this.deleteKey(k);
  }

  private deleteKey(key: string): void {
    this.db.delete(settingsTable).where(eq(settingsTable.key, key)).run();
  }
}
