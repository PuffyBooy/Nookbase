import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  CLOUD_BILLED_WHILE_OFF,
  CLOUD_ERRORS,
  CLOUD_REGIONS,
  cloudSizeIdSchema,
  ociCompartmentSchema,
  ociFingerprintSchema,
  ociTenancySchema,
  ociUserSchema,
  type CloudErrorText,
  type CloudExtraProvider,
  type CloudProviderSettings,
  type CloudProviderSettingsRequest,
} from '@hz/shared';
import type { Clock } from '../../clock.js';
import { DecryptError, type SecretBox } from '../../crypto.js';
import type { Db } from '../../db/index.js';
import { settings as settingsTable } from '../../db/schema.js';
import { readSetting, writeSetting } from '../../db/settings.js';
import type { Readable } from '../driver.js';

export const UNREADABLE: CloudErrorText = 'Zugangsdaten nicht lesbar, bitte neu eintragen';

/** What a provider driver gets: the secret plus the (Oracle) identity and the region. */
export interface ProviderCredentials {
  provider: CloudExtraProvider;
  /** API token (Hetzner, DigitalOcean), API key (Vultr) or the PEM private key (Oracle). */
  secret: string;
  /** Default region of the account (Oracle: the region of its hosts). */
  region: string;
  tenancyId: string | null;
  userId: string | null;
  compartmentId: string | null;
  fingerprint: string | null;
}

const stored = (provider: CloudExtraProvider) =>
  z.object({
    region: z
      .string()
      .refine((r) => CLOUD_REGIONS[provider].includes(r))
      .catch(CLOUD_REGIONS[provider][0] ?? ''),
    allowedSizes: z.array(cloudSizeIdSchema).max(40).catch([]),
    tenancyId: ociTenancySchema.nullable().catch(null),
    userId: ociUserSchema.nullable().catch(null),
    compartmentId: ociCompartmentSchema.nullable().catch(null),
    fingerprint: ociFingerprintSchema.nullable().catch(null),
  });
type Stored = z.infer<ReturnType<typeof stored>>;

const statusSchema = z.object({
  lastOkAt: z.number().nullable().catch(null),
  error: z.enum(CLOUD_ERRORS).nullable().catch(null),
});

export class KeyError extends Error {
  constructor(readonly userMessage: string) {
    super('key');
    this.name = 'KeyError';
  }
}

/** OCI API key fingerprint: MD5 of the DER public key, colon-separated hex. */
export function ociKeyFingerprint(pem: string): string {
  let key;
  try {
    key = createPrivateKey({ key: pem, format: 'pem' });
  } catch {
    throw new KeyError('Privater Schlüssel nicht lesbar (PEM, ohne Passwort)');
  }
  if (key.asymmetricKeyType !== 'rsa') throw new KeyError('Oracle braucht einen RSA-Schlüssel');
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (bits < 2048) throw new KeyError('Oracle braucht einen RSA-Schlüssel mit mindestens 2048 Bit');
  const der = createPublicKey(key).export({ format: 'der', type: 'spki' });
  return (createHash('md5').update(der).digest('hex').match(/../g) ?? []).join(':');
}

export interface ProviderChange {
  fields: string[];
  /** Identity (Oracle tenancy, user, compartment) or secret changed. */
  accessChanged: boolean;
  identityChanged: boolean;
}

/**
 * Account of one extra provider in `settings` (no own table, no migration):
 * `cloud.<p>.settings` (region, allowed sizes, Oracle identity: not secret),
 * `cloud.<p>.secret` (AES-256-GCM, AAD `settings.cloud.<p>.secret`), `cloud.<p>.status`.
 */
export class ProviderAccountStore {
  private readonly keySettings: string;
  private readonly keySecret: string;
  private readonly keyStatus: string;
  private readonly aad: string;

  constructor(
    readonly provider: CloudExtraProvider,
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly now: Clock,
  ) {
    this.keySettings = `cloud.${provider}.settings`;
    this.keySecret = `cloud.${provider}.secret`;
    this.keyStatus = `cloud.${provider}.status`;
    this.aad = `settings.cloud.${provider}.secret`;
  }

  stored(): Stored {
    const schema = stored(this.provider);
    const p = schema.safeParse(readSetting(this.db, this.keySettings) ?? {});
    return p.success ? p.data : schema.parse({});
  }

  private status(): z.infer<typeof statusSchema> {
    const p = statusSchema.safeParse(readSetting(this.db, this.keyStatus) ?? {});
    return p.success ? p.data : { lastOkAt: null, error: null };
  }

  secretSet(): boolean {
    return typeof readSetting(this.db, this.keySecret) === 'string';
  }

  private identityComplete(s: Stored): boolean {
    if (this.provider !== 'oracle') return true;
    return (
      s.tenancyId !== null &&
      s.userId !== null &&
      s.compartmentId !== null &&
      s.fingerprint !== null
    );
  }

  credentials(): Readable<ProviderCredentials> {
    const s = this.stored();
    if (!this.identityComplete(s)) return { kind: 'missing' };
    const enc = readSetting(this.db, this.keySecret);
    if (typeof enc !== 'string') return { kind: 'missing' };
    let secret: string;
    try {
      secret = this.box.decrypt(enc, this.aad);
    } catch (err) {
      if (err instanceof DecryptError) return { kind: 'unreadable' };
      throw err;
    }
    return {
      kind: 'ok',
      value: {
        provider: this.provider,
        secret,
        region: s.region,
        tenancyId: s.tenancyId,
        userId: s.userId,
        compartmentId: s.compartmentId,
        fingerprint: s.fingerprint,
      },
    };
  }

  configured(): boolean {
    return this.credentials().kind === 'ok';
  }

  markOk(): void {
    writeSetting(this.db, this.keyStatus, { lastOkAt: this.now(), error: null }, this.now());
  }

  markError(text: CloudErrorText): void {
    writeSetting(
      this.db,
      this.keyStatus,
      { lastOkAt: this.status().lastOkAt, error: text },
      this.now(),
    );
  }

  view(): CloudProviderSettings {
    const s = this.stored();
    const st = this.status();
    const creds = this.credentials();
    const known = creds.kind !== 'missing';
    const error: CloudErrorText | null = creds.kind === 'unreadable' ? UNREADABLE : st.error;
    let status: CloudProviderSettings['status'] = 'off';
    if (known && error !== null) status = 'error';
    else if (creds.kind === 'ok' && st.lastOkAt !== null) status = 'ok';
    const oracle = this.provider === 'oracle';
    return {
      provider: this.provider,
      region: s.region,
      allowedSizes: s.allowedSizes,
      secretSet: this.secretSet(),
      tenancyId: oracle ? s.tenancyId : null,
      userId: oracle ? s.userId : null,
      compartmentId: oracle ? s.compartmentId : null,
      fingerprint: oracle ? s.fingerprint : null,
      status,
      error: known ? error : null,
      lastOkAt: st.lastOkAt === null ? null : new Date(st.lastOkAt).toISOString(),
      billedWhileOff: CLOUD_BILLED_WHILE_OFF[this.provider],
    };
  }

  /** The stored values with a request applied (not written). Checks the Oracle key. */
  preview(req: CloudProviderSettingsRequest): { next: Stored; secret: string | null } {
    const prev = this.stored();
    const next: Stored = {
      region: req.region ?? prev.region,
      allowedSizes: req.allowedSizes ?? prev.allowedSizes,
      tenancyId: req.tenancyId ?? prev.tenancyId,
      userId: req.userId ?? prev.userId,
      compartmentId: req.compartmentId ?? prev.compartmentId,
      fingerprint: req.fingerprint ?? prev.fingerprint,
    };
    const secret = (this.provider === 'oracle' ? req.privateKey : req.apiToken) ?? null;
    if (this.provider === 'oracle' && secret !== null) {
      const fp = ociKeyFingerprint(secret);
      if (req.fingerprint !== undefined && req.fingerprint !== fp) {
        throw new KeyError('Fingerabdruck passt nicht zum Schlüssel');
      }
      next.fingerprint = fp;
    }
    return { next, secret };
  }

  identityChanges(req: CloudProviderSettingsRequest): boolean {
    const s = this.stored();
    return (
      (req.tenancyId !== undefined && req.tenancyId !== s.tenancyId) ||
      (req.userId !== undefined && req.userId !== s.userId) ||
      (req.compartmentId !== undefined && req.compartmentId !== s.compartmentId) ||
      (this.provider === 'oracle' && req.region !== undefined && req.region !== s.region)
    );
  }

  update(req: CloudProviderSettingsRequest): ProviderChange {
    const identityChanged = this.identityChanges(req);
    const { next, secret } = this.preview(req);
    const now = this.now();
    writeSetting(this.db, this.keySettings, next, now);
    if (secret !== null) {
      writeSetting(this.db, this.keySecret, this.box.encrypt(secret, this.aad), now);
    } else if (identityChanged && this.secretSet()) {
      // Never sign for an identity the key was not entered for.
      this.deleteKey(this.keySecret);
    }
    const accessChanged = identityChanged || secret !== null;
    if (accessChanged) this.deleteKey(this.keyStatus);
    return {
      fields: Object.keys(req).sort(),
      accessChanged,
      identityChanged,
    };
  }

  clear(): void {
    for (const k of [this.keySettings, this.keySecret, this.keyStatus]) this.deleteKey(k);
  }

  private deleteKey(key: string): void {
    this.db.delete(settingsTable).where(eq(settingsTable.key, key)).run();
  }
}
