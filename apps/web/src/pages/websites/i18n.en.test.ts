import { afterEach, describe, expect, it } from 'vitest';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { formatDays } from '../../lib/checks.js';

afterEach(() => resetLanguageForTests('de'));

describe('websites texts (M42)', () => {
  it('speak English and keep German', () => {
    resetLanguageForTests('en');
    expect(formatDays(0)).toBe('today');
    expect(formatDays(61)).toBe('in 61 d');
    resetLanguageForTests('de');
    expect(formatDays(61)).toBe('in 61 T');
  });
});
