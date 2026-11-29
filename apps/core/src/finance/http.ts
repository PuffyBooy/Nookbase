import type { FinanceError } from '@hz/shared';
import {
  IntegrationError,
  jsonBody,
  type IntegrationHttp,
  type IntegrationRequest,
} from '../integrations/http.js';

/**
 * Failure of a Firefly/Ghostfolio request with one of the fixed FINANCE_ERRORS.
 * Never carries a remote body, URL or token.
 */
export class FinanceFetchError extends Error {
  constructor(readonly code: FinanceError) {
    super(code);
    this.name = 'FinanceFetchError';
  }
}

/** Any error of a request or of parsing to a fixed code. */
export function financeErrorOf(err: unknown): FinanceError {
  if (err instanceof FinanceFetchError) return err.code;
  if (err instanceof IntegrationError) {
    switch (err.text) {
      case 'Zeitüberschreitung':
        return 'timeout';
      case 'TLS-Fehler (Zertifikat prüfen)':
        return 'tls';
      case 'Weiterleitung nicht erlaubt':
        return 'redirect';
      case 'Zugangsdaten ungültig':
      case 'Keine Berechtigung':
        return 'unauthorized';
      case 'Unerwartete Antwort':
      case 'Antwort zu groß':
        return 'bad_response';
      default:
        return 'unreachable';
    }
  }
  return 'bad_response';
}

export interface Endpoint {
  url: string;
  ca: string | null;
}

/**
 * One request through integrations/http.ts (URL check, no redirects, timeout,
 * size cap, link-local refused after DNS). Returns the parsed JSON of a 2xx.
 */
export async function requestJson(
  http: IntegrationHttp,
  ep: Endpoint,
  req: Omit<IntegrationRequest, 'base' | 'ca'>,
): Promise<unknown> {
  let res;
  try {
    res = await http.request({ ...req, base: ep.url, ca: ep.ca });
  } catch (err) {
    throw new FinanceFetchError(financeErrorOf(err));
  }
  if (res.status === 401 || res.status === 403) throw new FinanceFetchError('unauthorized');
  if (res.status === 502 || res.status === 503 || res.status === 504) {
    throw new FinanceFetchError('unreachable');
  }
  if (res.status < 200 || res.status >= 300) throw new FinanceFetchError('bad_response');
  try {
    return jsonBody(res);
  } catch {
    throw new FinanceFetchError('bad_response');
  }
}
