import { defineDict } from '../../i18n/dict.js';

/**
 * Servers folder (M42). Part 1 only translated the overview tile (ServerListTile);
 * the rest of the folder is part 2 and extends this dictionary.
 */
export const serversDict = defineDict({
  en: {
    tileTitle: 'Servers',
    withProblem: '{n} · {bad} with a problem',
    add: 'Add server',
    none: 'No server connected yet. Install the agent on a server and it shows up here with CPU, RAM and storage.',
  },
  de: {
    tileTitle: 'Server',
    withProblem: '{n} · {bad} mit Problem',
    add: 'Server hinzufügen',
    none: 'Noch kein Server verbunden. Installier den Agent auf einem Server, dann steht er hier mit CPU, RAM und Speicher.',
  },
});
