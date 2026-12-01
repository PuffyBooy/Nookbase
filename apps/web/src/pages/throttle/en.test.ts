import { afterEach, describe, expect, it } from 'vitest';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { priorityLabel } from '../../lib/throttle.js';

describe('throttle in English (M42)', () => {
  afterEach(() => resetLanguageForTests('de'));

  it('priority labels follow the language, the value stays', () => {
    expect(priorityLabel('wichtig')).toBe('wichtig');
    resetLanguageForTests('en');
    expect(priorityLabel('wichtig')).toBe('important');
  });
});
