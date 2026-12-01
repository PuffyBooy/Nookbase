import { afterEach, describe, expect, it } from 'vitest';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { portAuditSummary } from '../../lib/ports.js';
import { ramText } from '../../lib/recipes.js';
import { HISTORY_RANGE_LABEL, serviceDoneText, statsText } from '../../lib/serverAdmin.js';
import { SERVER_SECTIONS } from './ServerSectionNav.js';

describe('servers in English (M42)', () => {
  afterEach(() => resetLanguageForTests('de'));

  it('server texts follow the language', () => {
    resetLanguageForTests('en');
    expect(statsText(null, String)).toBe('no values');
    expect(HISTORY_RANGE_LABEL['7d']).toBe('7 days');
    expect(serviceDoneText('nginx.service', 'restart')).toBe('nginx.service restarted.');
    expect(portAuditSummary({ open: [] }).label).toBe('none open');
    expect(ramText({ ramNeedMb: 1024, ramFreeMb: null })).toBe('1 GB RAM needed');
    expect(SERVER_SECTIONS[0]?.label).toBe('Overview');
  });
});
