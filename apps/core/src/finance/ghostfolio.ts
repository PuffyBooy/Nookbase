import { z } from 'zod';
import { parseAmountToCents } from '@hz/shared';
import type { Clock } from '../clock.js';
import type { IntegrationHttp } from '../integrations/http.js';
import { FinanceFetchError, requestJson, type Endpoint } from './http.js';

export interface GfPortfolio {
  valueCents: number;
  investedCents: number;
  /** 0.12 = +12 %, null when missing or out of range. */
  performance: number | null;
  currency: string;
}

export interface GhostfolioApi {
  version(): Promise<string | null>;
  portfolio(): Promise<GfPortfolio>;
}

/** Ghostfolio's JWT lives longer; we renew it well before. */
export const GHOSTFOLIO_JWT_TTL_MS = 10 * 60_000;

const authSchema = z.object({ authToken: z.string().min(16).max(8192) });
const num = z.union([z.number(), z.string()]);
const performanceSchema = z.object({
  performance: z.object({
    currentValueInBaseCurrency: num.nullable().optional(),
    currentNetWorth: num.nullable().optional(),
    totalInvestment: num.nullable().optional(),
    netPerformancePercentage: z.number().nullable().optional(),
  }),
});
const userSchema = z.object({
  settings: z
    .object({ baseCurrency: z.string().regex(/^[A-Z]{3}$/) })
    .partial()
    .optional(),
});

function cents(value: unknown): number {
  const c = parseAmountToCents(value);
  if (c === null) throw new FinanceFetchError('bad_response');
  return c;
}

/**
 * Ghostfolio, read only: the security token is exchanged for a short JWT
 * (POST /api/v1/auth/anonymous), which is cached for GHOSTFOLIO_JWT_TTL_MS.
 */
export class GhostfolioClient implements GhostfolioApi {
  private jwt: { value: string; at: number } | null = null;

  constructor(
    private readonly http: IntegrationHttp,
    private readonly ep: Endpoint,
    private readonly token: string,
    private readonly now: Clock,
  ) {}

  private async auth(): Promise<string> {
    if (this.jwt && this.now() - this.jwt.at < GHOSTFOLIO_JWT_TTL_MS) return this.jwt.value;
    const body = await requestJson(this.http, this.ep, {
      method: 'POST',
      path: '/api/v1/auth/anonymous',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ accessToken: this.token }),
    });
    const p = authSchema.safeParse(body);
    if (!p.success) throw new FinanceFetchError('bad_response');
    this.jwt = { value: p.data.authToken, at: this.now() };
    return p.data.authToken;
  }

  private async get(path: string): Promise<unknown> {
    const send = async (): Promise<unknown> =>
      requestJson(this.http, this.ep, {
        path,
        headers: { authorization: `Bearer ${await this.auth()}`, accept: 'application/json' },
      });
    try {
      return await send();
    } catch (err) {
      // An expired JWT: one new login, then give up.
      if (!(err instanceof FinanceFetchError) || err.code !== 'unauthorized' || !this.jwt) {
        throw err;
      }
      this.jwt = null;
      return send();
    }
  }

  async version(): Promise<string | null> {
    await this.portfolio();
    return null;
  }

  async portfolio(): Promise<GfPortfolio> {
    const p = performanceSchema.safeParse(
      await this.get('/api/v2/portfolio/performance?range=max'),
    );
    if (!p.success) throw new FinanceFetchError('bad_response');
    const perf = p.data.performance;
    const value = perf.currentValueInBaseCurrency ?? perf.currentNetWorth;
    if (value === null || value === undefined) throw new FinanceFetchError('bad_response');
    const ratio = perf.netPerformancePercentage;
    let currency = 'EUR';
    try {
      const u = userSchema.safeParse(await this.get('/api/v1/user'));
      if (u.success && u.data.settings?.baseCurrency) currency = u.data.settings.baseCurrency;
    } catch {
      // The base currency is optional; EUR is Ghostfolio's default.
    }
    return {
      valueCents: cents(value),
      investedCents: perf.totalInvestment == null ? 0 : cents(perf.totalInvestment),
      performance:
        typeof ratio === 'number' && Number.isFinite(ratio) && ratio >= -1 && ratio <= 1000
          ? ratio
          : null,
      currency,
    };
  }
}
