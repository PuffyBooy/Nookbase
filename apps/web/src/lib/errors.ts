import { isApiError } from './api.js';
import { retryMinutes } from './format.js';
import { insufficientRamText } from './throttle.js';
import { errorsDict } from '../i18n/common.js';
import { tr } from '../i18n/dict.js';

/** User-facing text for an API error, following "Stimme und Text". */
export function errorText(err: unknown): string {
  const t = tr(errorsDict);
  if (!isApiError(err)) return t('unexpected');
  // The numbers from the core make the better text (SPEC 6a, ROADMAP M10).
  if (err.error === 'insufficient_ram') return insufficientRamText(err.details);
  // A fixed hint from the core (e.g. "Server-Passwort: mindestens 8 Zeichen") wins.
  if (err.hint) return err.hint;
  switch (err.error) {
    case 'rate_limited':
      return t('rate_limited', { min: retryMinutes(err.retryAfter) });
    case 'bad_origin':
      return t('forbidden');
    case 'invalid_credentials':
    case 'invalid_input':
    case 'network':
    case 'unauthorized':
    case 'forbidden':
    case 'step_up_required':
    case 'setup_invalid':
    case 'setup_done':
    case 'not_found':
    case 'conflict':
    case 'agent_offline':
    case 'agent_error':
    case 'agent_outdated':
    case 'agent_timeout':
    case 'busy':
    case 'ci_not_green':
    case 'github_error':
    case 'ha_error':
    case 'module_disabled':
    case 'price_changed':
    case 'over_budget':
    case 'cloud_error':
    case 'ai_error':
    case 'switchbot_error':
    case 'android_error':
    case 'bad_response':
      if (err.error === 'bad_response' && err.request) {
        return `${t('bad_response')} (${err.request})`;
      }
      return t(err.error);
    default:
      return t('fallback');
  }
}
