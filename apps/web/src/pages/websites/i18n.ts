import { defineDict } from '../../i18n/dict.js';

/**
 * Websites folder (M42). Part 1 only translated the overview tile; the rest of the
 * folder is part 2 and extends this dictionary.
 */
export const websitesDict = defineDict({
  en: {
    tileTitle: 'Websites',
    problemOne: 'problem',
    problemMany: 'problems',
    more: '+{n} more · all websites',
    all: 'All websites',
    none: 'No checks yet.',
  },
  de: {
    tileTitle: 'Websites',
    problemOne: 'Problem',
    problemMany: 'Probleme',
    more: '+{n} weitere · alle Websites',
    all: 'Alle Websites',
    none: 'Noch keine Checks.',
  },
});
