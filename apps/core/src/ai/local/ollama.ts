import { isIPv4 } from 'node:net';
import { LOCAL_AI_LIMITS, OLLAMA_PATHS, OLLAMA_PORT, type OllamaCall } from '@hz/shared';
import { isTailnetAddress } from '../providers.js';

/**
 * The core's only way to Ollama for management (M36): tags, show, pull,
 * generate (benchmark), chat (requests go through providers.ts with the same
 * host and port).
 *
 * - Host: exactly the Tailscale IPv4 of the chosen server (100.64.0.0/10), no
 *   names (no DNS), port OLLAMA_PORT, plain http inside the tailnet.
 * - Method + path only from OLLAMA_PATHS, no query string.
 * - No redirects (`redirect: 'error'`; a 3xx is an error), answer capped at
 *   LOCAL_AI_LIMITS.maxAnswerBytes, a timeout per call.
 * - Errors are one OllamaError with a fixed German text (never the body).
 */

export type OllamaErrorKind =
  'host_not_allowed' | 'unreachable' | 'timeout' | 'bad_status' | 'bad_answer';

const TEXTS: Record<OllamaErrorKind, string> = {
  host_not_allowed: 'Nur die Tailnet-IP des Servers ist erlaubt.',
  unreachable: 'Ollama ist nicht erreichbar.',
  timeout: 'Ollama hat nicht rechtzeitig geantwortet.',
  bad_status: 'Ollama hat mit einem Fehler geantwortet.',
  bad_answer: 'Die Antwort von Ollama passte nicht.',
};

export class OllamaError extends Error {
  constructor(readonly kind: OllamaErrorKind) {
    super(TEXTS[kind]);
    this.name = 'OllamaError';
  }
  get text(): string {
    return TEXTS[this.kind];
  }
}

export interface LocalFetchInit {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  redirect: 'error';
}
export interface LocalFetchResponse {
  status: number;
  /** The body, at most `maxBytes` (+1 to detect an oversize answer). */
  text(maxBytes: number): Promise<string>;
}
/** Transport (tests: a fake Ollama that never touches the network). */
export type LocalFetch = (url: string, init: LocalFetchInit) => Promise<LocalFetchResponse>;

/** Base URL for a server's Tailscale IP; throws host_not_allowed for anything else. */
export function ollamaBase(ip: string | null): string {
  if (ip === null || !isIPv4(ip) || !isTailnetAddress(ip)) {
    throw new OllamaError('host_not_allowed');
  }
  return `http://${ip}:${OLLAMA_PORT}`;
}

export async function ollamaCall(
  fetchFn: LocalFetch,
  ip: string | null,
  call: OllamaCall,
  body: Record<string, unknown> | null,
  timeoutMs: number,
): Promise<unknown> {
  const base = ollamaBase(ip);
  const def = OLLAMA_PATHS[call];
  const url = `${base}${def.path}`;
  let res: LocalFetchResponse;
  try {
    res = await fetchFn(url, {
      method: def.method,
      headers: def.method === 'POST' ? { 'content-type': 'application/json' } : {},
      ...(def.method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new OllamaError('timeout');
    }
    throw new OllamaError('unreachable');
  }
  if (res.status < 200 || res.status >= 300) throw new OllamaError('bad_status');
  let text: string;
  try {
    text = await res.text(LOCAL_AI_LIMITS.maxAnswerBytes);
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new OllamaError('timeout');
    }
    throw new OllamaError('unreachable');
  }
  if (Buffer.byteLength(text, 'utf8') > LOCAL_AI_LIMITS.maxAnswerBytes) {
    throw new OllamaError('bad_answer');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new OllamaError('bad_answer');
  }
}

/** Default transport: global fetch without redirects, body read with a byte cap. */
export const defaultLocalFetch: LocalFetch = async (url, init) => {
  const res = await fetch(url, init);
  return {
    status: res.status,
    text: async (maxBytes) => {
      if (!res.body) return '';
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        chunks.push(value);
        if (size > maxBytes) {
          await reader.cancel();
          break;
        }
      }
      return Buffer.concat(chunks).toString('utf8');
    },
  };
};
