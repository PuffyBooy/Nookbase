import { afterEach, describe, expect, it } from 'vitest';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { PROJECT_STATUS_TEXT } from '../../lib/projects.js';

afterEach(() => resetLanguageForTests('de'));

describe('projects texts (M42)', () => {
  it('status labels follow the language', () => {
    resetLanguageForTests('en');
    expect(PROJECT_STATUS_TEXT.stopped).toBe('stopped');
    resetLanguageForTests('de');
    expect(PROJECT_STATUS_TEXT.stopped).toBe('gestoppt');
  });
});
