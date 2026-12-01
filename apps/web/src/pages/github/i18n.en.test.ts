import { afterEach, describe, expect, it } from 'vitest';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { pollText } from '../../lib/github.js';

afterEach(() => resetLanguageForTests('de'));

describe('github texts (M42)', () => {
  it('speak English and keep German', () => {
    resetLanguageForTests('en');
    expect(pollText({ lastPollAt: null, rateRemaining: 4812 })).toBe(
      'Sync every 60 s · no sync yet · 4812 requests left',
    );
    resetLanguageForTests('de');
    expect(pollText({ lastPollAt: null, rateRemaining: 1 })).toBe(
      'Abgleich alle 60 s · noch kein Abgleich · 1 Anfrage übrig',
    );
  });
});
