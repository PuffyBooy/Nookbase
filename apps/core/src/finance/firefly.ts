import { z } from 'zod';
import { parseAmountToCents } from '@hz/shared';
import type { IntegrationHttp } from '../integrations/http.js';
import { FinanceFetchError, requestJson, type Endpoint } from './http.js';

/** Raw data the module reads from Firefly III (all amounts in integer cents). */
export interface FfAccount {
  id: string;
  name: string;
  balanceCents: number;
  currency: string;
  /** Normalised IBAN (upper case, no spaces), null when the account has none. */
  iban: string | null;
}

export interface FfPiggy {
  id: string;
  name: string;
  currentCents: number;
  targetCents: number | null;
  currency: string;
}

/** Income/expense of one currency in a date range (expense positive). */
export interface FfSummary {
  currency: string;
  incomeCents: number;
  expenseCents: number;
}

/** Expense of one category in a date range (positive = money spent). */
export interface FfCategory {
  name: string;
  currency: string;
  expenseCents: number;
}

/** What the service needs from Firefly; the demo implements the same. */
export interface FireflyApi {
  version(): Promise<string | null>;
  accounts(): Promise<FfAccount[]>;
  piggyBanks(): Promise<FfPiggy[]>;
  summary(start: string, end: string): Promise<FfSummary[]>;
  categories(start: string, end: string): Promise<FfCategory[]>;
  lastTransactionAt(accountId: string): Promise<number | null>;
}

/** Hard cap of pages per list (50 per page in Firefly). */
export const FIREFLY_MAX_PAGES = 10;
export const NO_CATEGORY = 'Ohne Kategorie';

export const fireflyIdSchema = z.string().regex(/^\d{1,12}$/);
const currencySchema = z.string().regex(/^[A-Z]{3}$/);

const pageSchema = z.object({
  data: z.array(z.unknown()),
  meta: z
    .object({
      pagination: z
        .object({ total_pages: z.number().int().min(1).max(100_000) })
        .partial()
        .optional(),
    })
    .partial()
    .optional(),
});

const accountItemSchema = z.object({
  id: fireflyIdSchema,
  attributes: z.object({
    name: z.string().min(1),
    current_balance: z.union([z.string(), z.number()]),
    currency_code: currencySchema,
    iban: z.string().nullable().optional(),
    active: z.boolean().optional(),
  }),
});

const piggyItemSchema = z.object({
  id: fireflyIdSchema,
  attributes: z.object({
    name: z.string().min(1),
    current_amount: z.union([z.string(), z.number()]).nullable().optional(),
    target_amount: z.union([z.string(), z.number()]).nullable().optional(),
    currency_code: currencySchema.optional(),
    active: z.boolean().optional(),
  }),
});

const summaryEntrySchema = z.object({
  monetary_value: z.union([z.string(), z.number()]),
  currency_code: currencySchema.optional(),
});

const categoryItemSchema = z.object({
  name: z.string().optional(),
  difference: z.union([z.string(), z.number()]).optional(),
  difference_float: z.number().optional(),
  currency_code: currencySchema,
});

const aboutSchema = z.object({ data: z.object({ version: z.string().max(40) }) });

const transactionsSchema = z.object({
  data: z.array(
    z.object({
      attributes: z.object({
        transactions: z.array(z.object({ date: z.string().max(40) })).min(1),
      }),
    }),
  ),
});

function cents(value: unknown): number {
  const c = parseAmountToCents(value);
  if (c === null) throw new FinanceFetchError('bad_response');
  return c;
}

function optionalCents(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  return cents(value);
}

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const p = schema.safeParse(data);
  if (!p.success) throw new FinanceFetchError('bad_response');
  return p.data;
}

const normIban = (iban: string | null | undefined): string | null => {
  const v = (iban ?? '').replace(/\s+/g, '').toUpperCase();
  return /^[A-Z0-9]{4,34}$/.test(v) ? v : null;
};

/**
 * Firefly III REST API v1, read only. Bearer Personal Access Token, JSON:API.
 * Every response goes through a tolerant zod schema, amounts only through
 * parseAmountToCents; anything else is `bad_response`.
 */
export class FireflyClient implements FireflyApi {
  constructor(
    private readonly http: IntegrationHttp,
    private readonly ep: Endpoint,
    private readonly token: string,
  ) {}

  private get(path: string): Promise<unknown> {
    return requestJson(this.http, this.ep, {
      path,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: 'application/vnd.api+json',
      },
    });
  }

  /** All items of a paginated list (at most FIREFLY_MAX_PAGES pages). */
  private async list(path: string): Promise<unknown[]> {
    const sep = path.includes('?') ? '&' : '?';
    const items: unknown[] = [];
    for (let page = 1; page <= FIREFLY_MAX_PAGES; page += 1) {
      const p = parse(pageSchema, await this.get(`${path}${sep}page=${page}`));
      items.push(...p.data);
      const total = p.meta?.pagination?.total_pages ?? 1;
      if (page >= total || p.data.length === 0) break;
    }
    return items;
  }

  async version(): Promise<string | null> {
    return parse(aboutSchema, await this.get('/api/v1/about')).data.version;
  }

  async accounts(): Promise<FfAccount[]> {
    const out: FfAccount[] = [];
    for (const raw of await this.list('/api/v1/accounts?type=asset')) {
      const a = parse(accountItemSchema, raw);
      if (a.attributes.active === false) continue;
      out.push({
        id: a.id,
        name: a.attributes.name.slice(0, 120),
        balanceCents: cents(a.attributes.current_balance),
        currency: a.attributes.currency_code,
        iban: normIban(a.attributes.iban),
      });
    }
    return out;
  }

  async piggyBanks(): Promise<FfPiggy[]> {
    const out: FfPiggy[] = [];
    for (const raw of await this.list('/api/v1/piggy-banks')) {
      const p = parse(piggyItemSchema, raw);
      if (p.attributes.active === false) continue;
      out.push({
        id: p.id,
        name: p.attributes.name.slice(0, 120),
        currentCents: optionalCents(p.attributes.current_amount) ?? 0,
        targetCents: optionalCents(p.attributes.target_amount),
        currency: p.attributes.currency_code ?? 'EUR',
      });
    }
    return out;
  }

  async summary(start: string, end: string): Promise<FfSummary[]> {
    const raw = parse(
      z.record(z.string(), z.unknown()),
      await this.get(`/api/v1/summary/basic?start=${start}&end=${end}`),
    );
    const by = new Map<string, FfSummary>();
    for (const [key, value] of Object.entries(raw)) {
      const m = /^(earned|spent)-in-([A-Z]{3})$/.exec(key);
      if (!m) continue;
      const kind = m[1];
      const currency = m[2] ?? '';
      const entry = parse(summaryEntrySchema, value);
      const c = cents(entry.monetary_value);
      const s = by.get(currency) ?? { currency, incomeCents: 0, expenseCents: 0 };
      if (kind === 'earned') s.incomeCents += c;
      // Firefly reports spent money as a negative amount.
      else s.expenseCents += -c;
      by.set(currency, s);
    }
    return [...by.values()];
  }

  async categories(start: string, end: string): Promise<FfCategory[]> {
    const q = `start=${start}&end=${end}`;
    const out: FfCategory[] = [];
    const named = parse(
      z.array(z.unknown()),
      await this.get(`/api/v1/insight/expense/category?${q}`),
    );
    const none = parse(
      z.array(z.unknown()),
      await this.get(`/api/v1/insight/expense/no-category?${q}`),
    );
    for (const [list, fixedName] of [
      [named, null],
      [none, NO_CATEGORY],
    ] as const) {
      for (const raw of list) {
        const c = parse(categoryItemSchema, raw);
        const diff = cents(c.difference ?? c.difference_float);
        const name = (fixedName ?? c.name?.trim() ?? '').slice(0, 120) || NO_CATEGORY;
        out.push({ name, currency: c.currency_code, expenseCents: -diff });
      }
    }
    return out;
  }

  async lastTransactionAt(accountId: string): Promise<number | null> {
    const id = parse(fireflyIdSchema, accountId);
    const r = parse(
      transactionsSchema,
      await this.get(`/api/v1/accounts/${id}/transactions?limit=1&page=1`),
    );
    const date = r.data[0]?.attributes.transactions[0]?.date;
    if (date === undefined) return null;
    const at = Date.parse(date);
    if (!Number.isFinite(at)) throw new FinanceFetchError('bad_response');
    return at;
  }
}
