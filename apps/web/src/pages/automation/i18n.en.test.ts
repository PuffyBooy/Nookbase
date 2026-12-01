import { afterEach, describe, expect, it } from 'vitest';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { intervalText } from '../../lib/tasks.js';

afterEach(() => resetLanguageForTests('de'));

describe('automation texts (M42)', () => {
  it('speak English and keep German', () => {
    resetLanguageForTests('en');
    expect(intervalText(60)).toBe('every hour');
    expect(intervalText(30)).toBe('every 30 min');
    resetLanguageForTests('de');
    expect(intervalText(30)).toBe('alle 30 Min');
  });
});
