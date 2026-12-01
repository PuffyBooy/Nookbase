import { afterEach, describe, expect, it } from 'vitest';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { containerSentence } from '../../lib/containers.js';
import { STACK_LABEL, removeBlocked } from '../../lib/docker.js';
import { container } from '../../test-fixtures.js';

describe('containers in English (M42)', () => {
  afterEach(() => resetLanguageForTests('de'));

  it('status sentence, stack labels and block reasons follow the language', () => {
    resetLanguageForTests('en');
    const list = [container({ name: 'web' }), container({ name: 'db', state: 'exited' })];
    expect(containerSentence(list).rest).toBe('1 of 2 containers running');
    expect(STACK_LABEL.down).toBe('Remove');
    expect(removeBlocked(container({ name: 'web' }))).toBe('running');
  });
});
