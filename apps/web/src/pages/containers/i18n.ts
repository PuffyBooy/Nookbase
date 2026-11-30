import { defineDict } from '../../i18n/dict.js';

/**
 * Containers folder (M42). Part 1 only translated the overview tile and the running
 * count; the rest of the folder is part 2 and extends this dictionary.
 */
export const containersDict = defineDict({
  en: {
    tileTitle: 'Containers',
    problemOne: 'problem',
    problemMany: 'problems',
    more: '+{n} more · all containers',
    all: 'All containers',
    none: 'No containers reported.',
    runningOne: '{running} of {total} running',
    runningMany: '{running} of {total} running',
  },
  de: {
    tileTitle: 'Container',
    problemOne: 'Problem',
    problemMany: 'Probleme',
    more: '+{n} weitere · alle Container',
    all: 'Alle Container',
    none: 'Keine Container gemeldet.',
    runningOne: '{running} von {total} läuft',
    runningMany: '{running} von {total} laufen',
  },
});
