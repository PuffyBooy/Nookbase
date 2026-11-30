import { afterEach, describe, expect, it } from 'vitest';
import { tr } from '../../i18n/dict.js';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { comfortDict } from './i18n.js';

afterEach(() => resetLanguageForTests('de'));

describe('comfort texts (M42)', () => {
  it('speak English and keep German', () => {
    const t = tr(comfortDict);
    resetLanguageForTests('en');
    expect(t('onServer', { name: 'nextcloud', server: 'heimserver' })).toBe(
      'nextcloud on heimserver',
    );
    resetLanguageForTests('de');
    expect(t('onServer', { name: 'nextcloud', server: 'heimserver' })).toBe(
      'nextcloud auf heimserver',
    );
  });
});
