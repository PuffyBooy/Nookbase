import { afterEach, describe, expect, it } from 'vitest';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { APP_CATEGORY_LABELS } from '../../lib/apps.js';

describe('apps in English (M42)', () => {
  afterEach(() => resetLanguageForTests('de'));

  it('category labels follow the language', () => {
    expect(APP_CATEGORY_LABELS.medien).toBe('Medien');
    resetLanguageForTests('en');
    expect(APP_CATEGORY_LABELS.medien).toBe('Media');
  });
});
