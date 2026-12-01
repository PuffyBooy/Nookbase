import type { ServerResponse } from 'node:http';
import type { LightMyRequestResponse } from 'fastify';
import type { Modules } from '@hz/shared';
import type { FinanceDeps } from '../src/finance/index.js';
import type { FinanceService } from '../src/finance/service.js';
import { stepUp } from './agent-helpers.js';
import { authHeaders, completeSetup, emptyDir, makeApp, type TestApp } from './helpers.js';
import { FakeServer, json, type Recorded } from './integrations-helpers.js';

export { FakeServer, json };

/** Sentinel tokens: must never show up in responses, errors or logs. */
// Built from parts so secret scanners do not flag the test sentinels.
export const FF_TOKEN = ['SENTINEL', 'firefly', 'PAT', '0123456789abcdef'].join('-');
export const GF_TOKEN = ['SENTINEL', 'ghostfolio', '0123456789abcdef'].join('-');
export const GF_JWT = 'jwt-ghostfolio-session-0123456789';
const DAY = 24 * 60 * 60_000;

export interface FakeMonth {
  earned: Record<string, string>;
  spent: Record<string, string>;
  categories: { name: string; difference: string; currency_code: string }[];
  noCategory: string | null;
}

/** Data of the Firefly attrappe (mutable per test). */
export interface FireflyData {
  accounts: {
    id: string;
    name: string;
    current_balance: string;
    currency_code: string;
    iban: string | null;
    active?: boolean;
    lastTx: number | null;
    /** Defaults to 'asset'. */
    type?: string;
    opening_balance?: string | null;
    opening_balance_date?: string | null;
  }[];
  piggies: { id: string; name: string; current_amount: string; target_amount: string | null }[];
  months: Record<string, FakeMonth>;
  perPage: number;
}

/** A month without bookings. */
export const EMPTY_MONTH: FakeMonth = { earned: {}, spent: {}, categories: [], noCategory: null };

export function defaultFireflyData(now: number): FireflyData {
  return {
    perPage: 2,
    accounts: [
      {
        id: '1',
        name: 'Girokonto Erste',
        current_balance: '2345.67',
        currency_code: 'EUR',
        iban: 'AT61 1904 3002 3457 3201',
        lastTx: now - DAY,
      },
      {
        id: '2',
        name: 'Sparkonto',
        current_balance: '10000.005',
        currency_code: 'EUR',
        iban: 'AT02 2011 1000 0000 1234',
        lastTx: now - 11 * DAY,
      },
      {
        id: '3',
        name: 'Dollar-Konto',
        current_balance: '100.10',
        currency_code: 'USD',
        iban: null,
        lastTx: now - 40 * DAY,
      },
    ],
    piggies: [
      { id: '7', name: 'Motorrad', current_amount: '4850.50', target_amount: '12900.00' },
      { id: '8', name: 'Urlaub', current_amount: '0', target_amount: null },
    ],
    months: {
      '2026-11': {
        earned: { EUR: '3120.00', USD: '50.00' },
        spent: { EUR: '-2450.35', USD: '-10.00' },
        categories: [
          { name: 'Miete', difference: '-980.00', currency_code: 'EUR' },
          { name: 'Lebensmittel', difference: '-612.40', currency_code: 'EUR' },
          { name: 'Tanken', difference: '-210.05', currency_code: 'EUR' },
          { name: 'Reisen', difference: '-15.00', currency_code: 'USD' },
        ],
        noCategory: '-47.90',
      },
      '2026-10': {
        earned: { EUR: '3120.00' },
        spent: { EUR: '-2101.11' },
        categories: [
          { name: 'Miete', difference: '-980.00', currency_code: 'EUR' },
          { name: 'Lebensmittel', difference: '-480.00', currency_code: 'EUR' },
          { name: 'Tanken', difference: '-140.00', currency_code: 'EUR' },
        ],
        noCategory: null,
      },
      '2026-05': {
        earned: { EUR: '1000.01' },
        spent: { EUR: '-1200.02' },
        categories: [{ name: 'Miete', difference: '-950.00', currency_code: 'EUR' }],
        noCategory: null,
      },
      '2025-12': {
        earned: { EUR: '6240.00' },
        spent: { EUR: '-3000.99' },
        categories: [],
        noCategory: null,
      },
    },
  };
}

function paged(res: ServerResponse, url: URL, items: unknown[], perPage: number): void {
  const page = Number(url.searchParams.get('page') ?? '1');
  const totalPages = Math.max(1, Math.ceil(items.length / perPage));
  json(res, 200, {
    data: items.slice((page - 1) * perPage, page * perPage),
    meta: {
      pagination: {
        total: items.length,
        per_page: perPage,
        current_page: page,
        total_pages: totalPages,
      },
    },
  });
}

/** Handler of a Firefly III attrappe (API v1 subset). */
export function fireflyHandler(data: FireflyData, token = FF_TOKEN) {
  return (req: Recorded, res: ServerResponse): void => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      json(res, 401, { message: 'Unauthenticated.' });
      return;
    }
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const month = (url.searchParams.get('start') ?? '').slice(0, 7);
    const m = data.months[month] ?? EMPTY_MONTH;
    if (p === '/api/v1/about') {
      json(res, 200, { data: { version: '6.1.21', api_version: '2.1.0', os: 'Linux' } });
    } else if (p === '/api/v1/accounts' && url.searchParams.get('type') === 'asset') {
      paged(
        res,
        url,
        data.accounts.map((a) => ({
          type: 'accounts',
          id: a.id,
          attributes: {
            name: a.name,
            current_balance: a.current_balance,
            currency_code: a.currency_code,
            iban: a.iban,
            active: a.active ?? true,
            type: 'asset',
          },
        })),
        data.perPage,
      );
    } else if (/^\/api\/v1\/accounts\/\d+$/.test(p)) {
      const a = data.accounts.find((x) => x.id === p.split('/')[4]);
      if (!a) {
        json(res, 404, { message: 'Resource not found' });
        return;
      }
      if (req.method === 'PUT') {
        const body = JSON.parse(req.body) as {
          opening_balance: string;
          opening_balance_date: string;
        };
        const toC = (v: string | null | undefined): number => Math.round(Number(v ?? '0') * 100);
        const delta = toC(body.opening_balance) - toC(a.opening_balance);
        a.current_balance = ((toC(a.current_balance) + delta) / 100).toFixed(2);
        a.opening_balance = body.opening_balance;
        a.opening_balance_date = `${body.opening_balance_date}T00:00:00+01:00`;
      }
      json(res, 200, {
        data: {
          type: 'accounts',
          id: a.id,
          attributes: {
            name: a.name,
            type: a.type ?? 'asset',
            current_balance: a.current_balance,
            currency_code: a.currency_code,
            opening_balance: a.opening_balance ?? null,
            opening_balance_date: a.opening_balance_date ?? null,
          },
        },
      });
    } else if (/^\/api\/v1\/accounts\/\d+\/transactions$/.test(p)) {
      const id = p.split('/')[4];
      const a = data.accounts.find((x) => x.id === id);
      json(res, 200, {
        data:
          a?.lastTx == null
            ? []
            : [
                {
                  type: 'transactions',
                  id: '99',
                  attributes: {
                    transactions: [{ date: new Date(a.lastTx).toISOString(), amount: '1.00' }],
                  },
                },
              ],
        meta: { pagination: { total_pages: 1 } },
      });
    } else if (p === '/api/v1/piggy-banks') {
      paged(
        res,
        url,
        data.piggies.map((x) => ({
          type: 'piggy_banks',
          id: x.id,
          attributes: {
            name: x.name,
            current_amount: x.current_amount,
            target_amount: x.target_amount,
            currency_code: 'EUR',
            active: true,
          },
        })),
        data.perPage,
      );
    } else if (p === '/api/v1/summary/basic') {
      const body: Record<string, unknown> = {};
      for (const [cur, v] of Object.entries(m.earned)) {
        body[`earned-in-${cur}`] = {
          key: `earned-in-${cur}`,
          monetary_value: v,
          currency_code: cur,
        };
      }
      for (const [cur, v] of Object.entries(m.spent)) {
        body[`spent-in-${cur}`] = { key: `spent-in-${cur}`, monetary_value: v, currency_code: cur };
      }
      body['balance-in-EUR'] = {
        key: 'balance-in-EUR',
        monetary_value: '1.00',
        currency_code: 'EUR',
      };
      json(res, 200, body);
    } else if (p === '/api/v1/insight/expense/category') {
      json(
        res,
        200,
        m.categories.map((c, i) => ({
          id: String(i + 1),
          name: c.name,
          difference: c.difference,
          difference_float: Number(c.difference),
          currency_code: c.currency_code,
        })),
      );
    } else if (p === '/api/v1/insight/expense/no-category') {
      json(
        res,
        200,
        m.noCategory === null
          ? []
          : [
              {
                difference: m.noCategory,
                difference_float: Number(m.noCategory),
                currency_code: 'EUR',
              },
            ],
      );
    } else {
      json(res, 404, { message: 'not found' });
    }
  };
}

export interface GhostfolioData {
  value: number;
  invested: number;
  perf: number;
}

export function ghostfolioHandler(data: GhostfolioData, token = GF_TOKEN) {
  return (req: Recorded, res: ServerResponse): void => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'POST' && url.pathname === '/api/v1/auth/anonymous') {
      let ok: boolean;
      try {
        ok = (JSON.parse(req.body) as { accessToken?: string }).accessToken === token;
      } catch {
        ok = false;
      }
      if (ok) json(res, 201, { authToken: GF_JWT });
      else json(res, 403, { message: 'Forbidden' });
      return;
    }
    if (req.headers.authorization !== `Bearer ${GF_JWT}`) {
      json(res, 401, { message: 'Unauthorized' });
      return;
    }
    if (
      url.pathname === '/api/v2/portfolio/performance' &&
      url.searchParams.get('range') === 'max'
    ) {
      json(res, 200, {
        chart: [],
        firstOrderDate: '2021-03-01T00:00:00.000Z',
        hasErrors: false,
        performance: {
          currentNetWorth: data.value,
          currentValueInBaseCurrency: data.value,
          netPerformance: data.value - data.invested,
          netPerformancePercentage: data.perf,
          totalInvestment: data.invested,
        },
      });
    } else if (url.pathname === '/api/v1/user') {
      json(res, 200, { id: 'u1', settings: { baseCurrency: 'EUR', locale: 'de-AT' } });
    } else {
      json(res, 404, {});
    }
  };
}

export interface FinanceSetup {
  t: TestApp;
  cookie: string;
  secret: string;
  dataDir: string;
  svc: FinanceService;
  req: (
    method: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    payload?: unknown,
  ) => Promise<LightMyRequestResponse>;
  raw: (url: string, body: Buffer, contentType: string) => Promise<LightMyRequestResponse>;
  stepUp: () => Promise<void>;
  /** PUT /api/finance/settings with step-up. */
  configure: (body: Record<string, unknown>) => Promise<LightMyRequestResponse>;
}

export async function withFinance(
  opts: {
    captureLogs?: boolean;
    modules?: Partial<Modules>;
    env?: Record<string, string>;
    finance?: FinanceDeps;
  } = {},
): Promise<FinanceSetup> {
  const dataDir = emptyDir();
  const t = await makeApp({
    captureLogs: opts.captureLogs ?? false,
    env: { HZ_DATA_DIR: dataDir, ...opts.env },
    modules: { finance: true, ...opts.modules },
    features: { finance: { pollMs: 60_000, httpOptions: { timeoutMs: 2_000 }, ...opts.finance } },
  });
  const { cookie, secret } = await completeSetup(t);
  const req: FinanceSetup['req'] = (method, url, payload) =>
    t.app.inject({
      method,
      url,
      headers: authHeaders(cookie),
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  return {
    t,
    cookie,
    secret,
    dataDir,
    svc: t.app.hzCore.features.finance.service,
    req,
    raw: (url, body, contentType) =>
      t.app.inject({
        method: 'PUT',
        url,
        headers: { ...authHeaders(cookie), 'content-type': contentType },
        payload: body,
      }),
    stepUp: () => stepUp(t, secret, cookie),
    configure: async (body) => {
      await stepUp(t, secret, cookie);
      return req('PUT', '/api/finance/settings', body);
    },
  };
}

/** Smallest valid-looking PNG / JPEG / WebP headers plus padding. */
export const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 7),
]);
export const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
export const WEBP = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x40, 0, 0, 0]),
  Buffer.from('WEBPVP8 '),
  Buffer.alloc(52, 2),
]);
