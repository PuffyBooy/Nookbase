import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { AI_LIMITS, AI_PROVIDER_HOSTS, isAllowedOllamaHost, type AiProvider } from '@hz/shared';

/**
 * Provider clients (docs/M24-KI-PLAN.md, Grundsatz 4). One interface,
 * `complete({ system, input, schema, maxTokens })`, answering a JSON string.
 *
 * - Anthropic and OpenAI: only https://api.anthropic.com and https://api.openai.com
 *   (the URL is built from a constant and checked again before each request).
 * - Ollama: only 127.0.0.1, 100.64.0.0/10 or *.ts.net; a *.ts.net name must
 *   resolve to tailnet addresses only, and the connection goes to exactly the
 *   address that was checked (`pin`, no second DNS lookup: no DNS rebinding).
 * - No redirects (`redirect: 'error'`), 60 s total timeout, 1 MB answer cap.
 * - Failures become one AiError kind with a fixed German text. The key, the
 *   request and the provider's answer never reach an error or a log line.
 */

export type AiErrorKind =
  | 'no_key'
  | 'unauthorized'
  | 'rate_limited'
  | 'timeout'
  | 'host_not_allowed'
  | 'provider_error'
  | 'bad_answer'
  | 'refused';

const TEXTS: Record<AiErrorKind, string> = {
  no_key: 'Kein API-Key gesetzt.',
  unauthorized: 'Der Anbieter hat den API-Key abgelehnt.',
  rate_limited: 'Der Anbieter bremst gerade (zu viele Anfragen).',
  timeout: 'Der Anbieter hat nicht rechtzeitig geantwortet (60 s).',
  host_not_allowed: 'Dieser Host ist nicht erlaubt.',
  provider_error: 'Der Anbieter hat mit einem Fehler geantwortet.',
  bad_answer: 'Die Antwort passte nicht zum erwarteten Format und wurde verworfen.',
  refused: 'Das Modell hat die Anfrage abgelehnt.',
};

export class AiError extends Error {
  constructor(readonly kind: AiErrorKind) {
    super(TEXTS[kind]);
    this.name = 'AiError';
  }
  get text(): string {
    return TEXTS[this.kind];
  }
}

export interface AiFetchInit {
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  redirect: 'error';
  /**
   * The checked address of a *.ts.net Ollama host. The transport must connect to
   * it (TLS still checks the certificate for the host name) and never resolve
   * the name again.
   */
  pin?: { address: string; family: 4 | 6 };
}
export interface AiFetchResponse {
  status: number;
  text(): Promise<string>;
}
/** The outgoing transport (tests: a fake that records URLs and never hits the network). */
export type AiFetch = (url: string, init: AiFetchInit) => Promise<AiFetchResponse>;

export type AiLookup = (hostname: string) => Promise<{ address: string; family: number }[]>;

export interface AiRequest {
  system: string;
  input: string;
  schema: Record<string, unknown>;
  maxTokens: number;
}

export interface AiResult {
  /** JSON text as the model answered it (parsed and validated by the caller). */
  json: string;
  inputTokens: number;
  outputTokens: number;
}

export interface AiProviderClient {
  complete(req: AiRequest): Promise<AiResult>;
}

export interface ProviderConfig {
  provider: AiProvider;
  model: string;
  key: string | null;
  ollamaUrl: string | null;
  /** M36: context window of a local Ollama model (num_ctx). */
  numCtx?: number;
}

export interface ProviderDeps {
  fetch: AiFetch;
  lookup?: AiLookup;
  timeoutMs?: number;
}

const MAX_ANSWER_BYTES = 1024 * 1024;
export const ANTHROPIC_VERSION = '2026-10-21';

export function isTailnetAddress(address: string): boolean {
  const a = address.toLowerCase();
  if (a.startsWith('fd7a:115c:a1e0:')) return true;
  const m = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(a);
  return m !== null && Number(m[1]) >= 64 && Number(m[1]) <= 127;
}

const defaultLookup: AiLookup = async (h) => dns.promises.lookup(h, { all: true, verbatim: true });

/**
 * Throws host_not_allowed unless the URL is one this client may call. For a
 * *.ts.net Ollama host it returns the checked address the request must use.
 */
export async function checkUrl(
  url: string,
  provider: AiProvider,
  lookup: AiLookup = defaultLookup,
): Promise<{ address: string; family: 4 | 6 } | null> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new AiError('host_not_allowed');
  }
  if (u.username || u.password) throw new AiError('host_not_allowed');
  if (provider === 'ollama') {
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new AiError('host_not_allowed');
    if (!isAllowedOllamaHost(u.hostname)) throw new AiError('host_not_allowed');
    if (u.hostname.toLowerCase().endsWith('.ts.net')) {
      let addrs: { address: string }[];
      try {
        addrs = await lookup(u.hostname);
      } catch {
        throw new AiError('host_not_allowed');
      }
      if (addrs.length === 0 || !addrs.every((a) => isTailnetAddress(a.address))) {
        throw new AiError('host_not_allowed');
      }
      const first = addrs[0];
      if (!first) throw new AiError('host_not_allowed');
      return { address: first.address, family: first.address.includes(':') ? 6 : 4 };
    }
    return null;
  }
  if (u.protocol !== 'https:' || u.port !== '' || u.hostname !== AI_PROVIDER_HOSTS[provider]) {
    throw new AiError('host_not_allowed');
  }
  return null;
}

async function post(
  deps: ProviderDeps,
  provider: AiProvider,
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<unknown> {
  const pin = await checkUrl(url, provider, deps.lookup);
  let res: AiFetchResponse;
  try {
    res = await deps.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(deps.timeoutMs ?? AI_LIMITS.timeoutMs),
      redirect: 'error',
      ...(pin ? { pin } : {}),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new AiError('timeout');
    }
    throw new AiError('provider_error');
  }
  if (res.status === 401 || res.status === 403) throw new AiError('unauthorized');
  if (res.status === 429) throw new AiError('rate_limited');
  if (res.status < 200 || res.status >= 300) throw new AiError('provider_error');
  let text: string;
  try {
    text = await res.text();
  } catch {
    throw new AiError('provider_error');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_ANSWER_BYTES) throw new AiError('bad_answer');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AiError('bad_answer');
  }
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

function anthropic(cfg: ProviderConfig, deps: ProviderDeps): AiProviderClient {
  return {
    async complete(req) {
      if (!cfg.key) throw new AiError('no_key');
      const data = obj(
        await post(
          deps,
          'anthropic',
          `https://${AI_PROVIDER_HOSTS.anthropic}/v1/messages`,
          { 'x-api-key': cfg.key, 'anthropic-version': ANTHROPIC_VERSION },
          {
            model: cfg.model,
            max_tokens: req.maxTokens,
            system: req.system,
            messages: [{ role: 'user', content: req.input }],
            output_config: { format: { type: 'json_schema', schema: req.schema } },
          },
        ),
      );
      if (data.stop_reason === 'refusal') throw new AiError('refused');
      const content = Array.isArray(data.content) ? data.content : [];
      const json = content
        .map((b) => obj(b))
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text as string)
        .join('');
      const usage = obj(data.usage);
      return {
        json,
        inputTokens: num(usage.input_tokens),
        outputTokens: num(usage.output_tokens),
      };
    },
  };
}

function openai(cfg: ProviderConfig, deps: ProviderDeps): AiProviderClient {
  return {
    async complete(req) {
      if (!cfg.key) throw new AiError('no_key');
      const data = obj(
        await post(
          deps,
          'openai',
          `https://${AI_PROVIDER_HOSTS.openai}/v1/chat/completions`,
          { authorization: `Bearer ${cfg.key}` },
          {
            model: cfg.model,
            max_completion_tokens: req.maxTokens,
            messages: [
              { role: 'system', content: req.system },
              { role: 'user', content: req.input },
            ],
            response_format: {
              type: 'json_schema',
              json_schema: { name: 'answer', strict: true, schema: req.schema },
            },
          },
        ),
      );
      const choice = obj(Array.isArray(data.choices) ? data.choices[0] : undefined);
      const msg = obj(choice.message);
      if (typeof msg.refusal === 'string' && msg.refusal) throw new AiError('refused');
      const usage = obj(data.usage);
      return {
        json: typeof msg.content === 'string' ? msg.content : '',
        inputTokens: num(usage.prompt_tokens),
        outputTokens: num(usage.completion_tokens),
      };
    },
  };
}

function ollama(cfg: ProviderConfig, deps: ProviderDeps): AiProviderClient {
  return {
    async complete(req) {
      if (!cfg.ollamaUrl) throw new AiError('host_not_allowed');
      const data = obj(
        await post(
          deps,
          'ollama',
          `${new URL(cfg.ollamaUrl).origin}/api/chat`,
          {},
          {
            model: cfg.model,
            stream: false,
            format: req.schema,
            options: {
              num_predict: req.maxTokens,
              ...(cfg.numCtx !== undefined ? { num_ctx: cfg.numCtx } : {}),
            },
            messages: [
              { role: 'system', content: req.system },
              { role: 'user', content: req.input },
            ],
          },
        ),
      );
      const msg = obj(data.message);
      return {
        json: typeof msg.content === 'string' ? msg.content : '',
        inputTokens: num(data.prompt_eval_count),
        outputTokens: num(data.eval_count),
      };
    },
  };
}

export function createProvider(cfg: ProviderConfig, deps: ProviderDeps): AiProviderClient {
  switch (cfg.provider) {
    case 'anthropic':
      return anthropic(cfg, deps);
    case 'openai':
      return openai(cfg, deps);
    case 'ollama':
      return ollama(cfg, deps);
  }
}

/** Host shown in "Was geht raus?". */
export function providerHost(cfg: Pick<ProviderConfig, 'provider' | 'ollamaUrl'>): string {
  if (cfg.provider === 'ollama') return cfg.ollamaUrl ? new URL(cfg.ollamaUrl).host : '—';
  return AI_PROVIDER_HOSTS[cfg.provider];
}

/** A lookup that answers every name with the one checked address (no DNS). */
export function pinnedLookup(pin: { address: string; family: 4 | 6 }): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) callback(null, [{ address: pin.address, family: pin.family }]);
    else callback(null, pin.address, pin.family);
  };
}

/**
 * POST over node:http(s) to the pinned address. The URL's host stays the Host
 * header and the TLS server name (the certificate is checked for it); the
 * socket connects only to `pin`. Redirects are not followed (a 3xx is a status).
 */
export function pinnedRequest(
  url: string,
  init: AiFetchInit & { pin: { address: string; family: 4 | 6 } },
): Promise<AiFetchResponse> {
  const u = new URL(url);
  const mod = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request(
      u,
      {
        method: init.method,
        headers: { ...init.headers, 'content-length': String(Buffer.byteLength(init.body)) },
        lookup: pinnedLookup(init.pin),
        signal: init.signal,
        // A fresh connection per request: never one resolved for another address.
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          // One byte over the cap is enough to reject the answer.
          if (size > MAX_ANSWER_BYTES + 1) res.destroy();
          else chunks.push(c);
        });
        res.on('error', reject);
        res.on('close', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, text: () => Promise.resolve(text) });
        });
      },
    );
    req.on('error', reject);
    req.end(init.body);
  });
}

/** Default transport: global fetch, never following redirects; pinned hosts over pinnedRequest. */
export const defaultAiFetch: AiFetch = async (url, init) => {
  if (init.pin) return pinnedRequest(url, { ...init, pin: init.pin });
  const { pin: _pin, ...rest } = init;
  void _pin;
  const res = await fetch(url, rest);
  return { status: res.status, text: () => res.text() };
};
