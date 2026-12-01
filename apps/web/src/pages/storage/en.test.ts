import { afterEach, describe, expect, it } from 'vitest';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { STORAGE_STATUS_TEXT } from '../../lib/storage.js';

describe('storage in English (M42)', () => {
  afterEach(() => resetLanguageForTests('de'));

  it('status texts follow the language', () => {
    expect(STORAGE_STATUS_TEXT.off).toBe('Aus');
    resetLanguageForTests('en');
    expect(STORAGE_STATUS_TEXT.off).toBe('Off');
  });
});
