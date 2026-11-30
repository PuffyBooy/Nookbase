import { afterEach, describe, expect, it } from 'vitest';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { intervalLabel } from '../../lib/speedtest.js';

afterEach(() => resetLanguageForTests('de'));

describe('internet texts (M42)', () => {
  it('speak English and keep German', () => {
    resetLanguageForTests('en');
    expect(intervalLabel(1)).toBe('every hour');
    expect(intervalLabel(6)).toBe('every 6 h');
    resetLanguageForTests('de');
    expect(intervalLabel(6)).toBe('alle 6 Std');
  });
});
