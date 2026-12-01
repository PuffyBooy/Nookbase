import { afterEach, describe, expect, it } from 'vitest';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { ACTION_LABEL } from '../../lib/proxmox.js';

describe('vms in English (M42)', () => {
  afterEach(() => resetLanguageForTests('de'));

  it('action labels follow the language', () => {
    expect(ACTION_LABEL.shutdown).toBe('Herunterfahren');
    resetLanguageForTests('en');
    expect(ACTION_LABEL.shutdown).toBe('Shut down');
  });
});
